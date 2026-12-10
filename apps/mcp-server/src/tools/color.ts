import { rm } from "node:fs/promises";
import path from "node:path";
import * as z from "zod/v4";
import { StudioError } from "@video-studio/core";
import {
  type FrameColorStats,
  SCOPE_KINDS,
  autoCorrection,
  averageStats,
  colorIssues,
  colorStats,
  extractFrame,
  frameRgb,
  matchCorrection,
  renderFrame,
  renderScopes,
  sideBySide
} from "@video-studio/media-engine";
import { type Asset, type EffectInstance, type Ticks, type VideoProject, TICKS_PER_SECOND, getEffectDefinition } from "@video-studio/project-schema";
import { applyEffect, clipEnd, edit, projectDuration, requireAsset, requireClip, updateEffect } from "@video-studio/timeline";
import type { Studio } from "../studio.js";
import { ExpectedRevision, Seconds, checkRevision, respond, sec, ticks } from "../util.js";
import { projectHeader } from "../views.js";
import { ProjectId } from "./project.js";
import { EDIT, type ToolModule, outputPath, preflightAssets, requireOnline } from "./shared.js";

const ClipId = z.string().min(1).max(64).describe('Clip id, e.g. "clip_ab12cd34ef56" (from get_timeline)');
const Samples = z.number().int().min(1).max(12).default(4).describe("Frames sampled (evenly spread) and averaged");
const MEASURE_HEIGHT = 360;

const r3 = (x: number) => Math.round(x * 1000) / 1000;
const tri = (v: readonly number[]) => ({ r: r3(v[0]!), g: r3(v[1]!), b: r3(v[2]!) });

export function statsView(s: FrameColorStats): Record<string, unknown> {
  return {
    mean_rgb: tri(s.mean),
    contrast_sd_rgb: tri(s.sd),
    black_point_rgb: tri(s.low),
    white_point_rgb: tri(s.high),
    luma: { mean: r3(s.luma.mean), p01: r3(s.luma.p01), p99: r3(s.luma.p99) },
    crushed_blacks: r3(s.crushedBlacks),
    clipped_highlights: r3(s.clippedHighlights),
    saturation: r3(s.saturation),
    cast: { cb: r3(s.cb), cr: r3(s.cr), strength: r3(Math.hypot(s.cb, s.cr)) }
  };
}

/** How far apart two looks are: mean absolute difference of channel means and contrasts (0..1). */
function lookDistance(a: FrameColorStats, b: FrameColorStats): number {
  let d = 0;
  for (let c = 0; c < 3; c++) d += Math.abs(a.mean[c]! - b.mean[c]!) + Math.abs(a.sd[c]! - b.sd[c]!);
  return r3(d / 6);
}

/** Evenly spread times inside [start, end), clear of the very edges (transitions, fades). */
function spread(start: number, end: number, n: number): number[] {
  return Array.from({ length: n }, (_, i) => start + ((end - start) * (i + 0.5)) / n);
}

const COLOR_EFFECTS = new Set(["lift_gamma_gain", "exposure", "color_adjust", "color_temperature", "color_balance", "curves", "lut", "black_and_white", "tonemap_sdr"]);

export const colorTools: ToolModule = (server, studio: Studio) => {
  const { store, ffmpeg, guard } = studio;

  /** Write a frame file, read it back as statistics, delete it. */
  async function statsOfFile(file: string, signal: AbortSignal): Promise<FrameColorStats> {
    try {
      return colorStats(await frameRgb(ffmpeg, file, undefined, signal));
    } finally {
      await rm(file, { force: true });
    }
  }

  /**
   * A copy of the project holding only one clip, filling the frame (no other
   * tracks, no letterbox, full opacity), optionally with effects changed.
   * Measurements on it describe the clip itself.
   */
  function isolate(project: VideoProject, clipId: string, change?: (effects: EffectInstance[]) => void): VideoProject {
    return edit(project, (draft) => {
      const { track, clip } = requireClip(draft, clipId);
      if (track.kind !== "video") throw new StudioError("invalid_input", `Clip ${clipId} is on an audio track; colour tools work on video clips.`);
      clip.transform = { ...clip.transform, fit: "stretch", scale: 1, offsetX: 0, offsetY: 0, opacity: 1 };
      delete clip.transitionIn;
      clip.enabled = true;
      change?.(clip.effects);
      track.clips = [clip];
      track.hidden = false;
      draft.tracks = [track];
    }).project;
  }

  async function clipTimes(project: VideoProject, clipId: string, n: number): Promise<Ticks[]> {
    const { clip } = requireClip(project, clipId);
    const frame = (TICKS_PER_SECOND * project.settings.frameRate.den) / project.settings.frameRate.num;
    return spread(clip.start, clipEnd(clip) - frame, n).map((t) => Math.round(t) as Ticks);
  }

  async function measureProjectAt(project: VideoProject, times: readonly Ticks[], label: string, signal: AbortSignal): Promise<FrameColorStats[]> {
    const out: FrameColorStats[] = [];
    for (const t of times) {
      const file = await outputPath(studio, project, { kind: "frames", baseName: `${label}-measure`, extension: "png" });
      await renderFrame(ffmpeg, project, t, file, MEASURE_HEIGHT, signal, undefined, studio.renderCache);
      out.push(await statsOfFile(file, signal));
    }
    return out;
  }

  async function measureClip(project: VideoProject, clipId: string, n: number, signal: AbortSignal, change?: (effects: EffectInstance[]) => void) {
    const times = await clipTimes(project, clipId, n);
    const frames = await measureProjectAt(isolate(project, clipId, change), times, clipId, signal);
    return { times, frames, average: averageStats(frames) };
  }

  async function measureAsset(asset: Asset, times: readonly number[] | undefined, n: number, signal: AbortSignal) {
    if (!asset.media.hasVideo) throw new StudioError("unsupported", `"${asset.name}" has no picture.`);
    const duration = asset.media.durationTicks ? sec(asset.media.durationTicks) : 0;
    const at = asset.kind === "image" ? [0] : times?.length ? [...times] : spread(0, Math.max(0, duration - 0.05), n);
    const frames: FrameColorStats[] = [];
    for (const t of at) {
      if (asset.kind !== "image" && duration > 0 && t >= duration) throw new StudioError("out_of_bounds", `${t} s is past the end of "${asset.name}" (${duration} s).`);
      frames.push(colorStats(await frameRgb(ffmpeg, asset.path, asset.kind === "image" ? undefined : t, signal)));
    }
    return { times: at, frames, average: averageStats(frames) };
  }

  /** The clip's last effect of a type, if any. */
  const lastOf = (project: VideoProject, clipId: string, type: string) => requireClip(project, clipId).clip.effects.filter((e) => e.type === type).at(-1);

  /** Add or update (all parameters of) one effect on a clip, in one undoable edit. */
  async function setEffect(projectId: string, clipId: string, type: string, params: Record<string, number | string>, label: string, expected: number | undefined) {
    return store.mutate(projectId, label, (draft, tools) => {
      checkRevision(draft, expected);
      const existing = lastOf(draft, clipId, type);
      return existing ? { effect: updateEffect(draft, clipId, existing.id, { params, enabled: true }), updated: true } : { effect: applyEffect(draft, tools.ctx, clipId, type, params), updated: false };
    });
  }

  server.registerTool(
    "analyze_colors",
    {
      title: "Analyse colours",
      description: `Measure exposure, contrast, black/white points, saturation and colour cast of a video asset, a clip (as rendered with its effects, on its own) or the timeline (all tracks) at given times, and flag likely problems: crushed blacks, clipped highlights, low contrast, under/over-exposure, colour cast, muted colours.

Statistics are measured on downscaled frames (values 0–1). The issue rules are conventions (heuristic), and a "cast" or a dark image may be the intended look: check the frames before changing them. Use apply_color_correction or match_color_grade to fix, generate_color_scopes to see the scopes.`,
      inputSchema: z.strictObject({
        project_id: ProjectId,
        asset_id: z.string().max(64).optional().describe("Analyse this asset's source frames"),
        clip_id: ClipId.optional().describe("Analyse this clip as rendered (its effects applied, other tracks ignored)"),
        timeline_times: z.array(Seconds("Timeline time")).min(1).max(12).optional().describe("Analyse the full timeline picture at these times"),
        source_times: z.array(Seconds("Source time")).min(1).max(12).optional().describe("With asset_id: exact source times to sample"),
        samples: Samples
      }),
      annotations: EDIT
    },
    async (args, ctx) =>
      respond(async () => {
        const chosen = [args.asset_id, args.clip_id, args.timeline_times].filter((x) => x !== undefined).length;
        if (chosen !== 1) throw new StudioError("invalid_input", "Choose exactly one of asset_id, clip_id or timeline_times.");
        const signal = ctx.mcpReq.signal;
        let measured: { times: readonly number[]; frames: FrameColorStats[]; average: FrameColorStats };
        let subject: Record<string, unknown>;
        if (args.asset_id) {
          const project = await store.load(args.project_id);
          const asset = requireOnline(requireAsset(project, args.asset_id));
          measured = await measureAsset(asset, args.source_times, args.samples, signal);
          subject = { asset_id: asset.id, name: asset.name, times_are: "source seconds" };
        } else if (args.clip_id) {
          const project = await preflightAssets(studio, args.project_id);
          const m = await measureClip(project, args.clip_id, args.samples, signal);
          measured = { ...m, times: m.times.map(sec) };
          subject = { clip_id: args.clip_id, effects: requireClip(project, args.clip_id).clip.effects.filter((e) => e.enabled).map((e) => e.type), times_are: "timeline seconds" };
        } else {
          const project = await preflightAssets(studio, args.project_id);
          const total = projectDuration(project);
          const times = args.timeline_times!.map((t) => {
            if (ticks(t) >= total) throw new StudioError("out_of_bounds", `${t} s is past the end of the timeline (${sec(total)} s).`);
            return ticks(t);
          });
          const frames = await measureProjectAt(project, times, "timeline", signal);
          measured = { times: args.timeline_times!, frames, average: averageStats(frames) };
          subject = { timeline: true, revision: project.revision, times_are: "timeline seconds" };
        }
        const issues = colorIssues(measured.average);
        return {
          data: {
            ...subject,
            frames_measured: measured.frames.length,
            average: statsView(measured.average),
            per_frame: measured.frames.map((f, i) => ({ at: r3(measured.times[i]!), luma_mean: r3(f.luma.mean), mean_rgb: tri(f.mean), cast: r3(Math.hypot(f.cb, f.cr)) })),
            issues,
            provenance: "Statistics are measured; issues are heuristic rules over them. No frame was looked at by a vision model.",
            ...(issues.length ? { next_step: "Look at a frame (render_frame) before correcting: some 'issues' are intended looks." } : {})
          }
        };
      })
  );

  server.registerTool(
    "apply_color_correction",
    {
      title: "Apply colour correction",
      description: `Correct a video clip's colour as one undoable edit.

mode "auto": measures the clip (as rendered, on its own), sets per-channel black and white points (stretching contrast and neutralising casts in shadows and highlights) and nudges mid-tone brightness toward normal, then writes the result to a lift_gamma_gain effect (updated if the clip has one) and measures again. strength 0–1 blends with no change. Best on footage that should look neutral; it will remove an intended tint.
mode "manual": set any of exposure (stops), brightness, contrast, saturation, gamma (color_adjust), temperature (Kelvin, color_temperature), and colour balance per tonal zone. Each updates its effect if present, else adds it.
All values stay editable afterwards (update_effect, remove_effect). Check with render_before_after.`,
      inputSchema: z.strictObject({
        project_id: ProjectId,
        clip_id: ClipId,
        mode: z.enum(["auto", "manual"]).default("auto"),
        strength: z.number().min(0).max(1).default(0.8).describe("auto: how much of the computed correction to apply"),
        samples: Samples,
        exposure: z.number().min(-3).max(3).optional().describe("manual: exposure change in stops"),
        brightness: z.number().min(-1).max(1).optional().describe("manual: added to luma"),
        contrast: z.number().min(0).max(3).optional().describe("manual: contrast multiplier"),
        saturation: z.number().min(0).max(3).optional().describe("manual: saturation multiplier"),
        gamma: z.number().min(0.1).max(10).optional().describe("manual: gamma"),
        temperature: z.number().min(1000).max(40000).optional().describe("manual: target white point in Kelvin (lower = warmer)"),
        balance: z
          .strictObject(
            Object.fromEntries(
              ["shadows", "midtones", "highlights"].flatMap((zone) => ["red", "green", "blue"].map((c) => [`${zone}_${c}`, z.number().min(-1).max(1).optional()]))
            ) as Record<"shadows_red" | "shadows_green" | "shadows_blue" | "midtones_red" | "midtones_green" | "midtones_blue" | "highlights_red" | "highlights_green" | "highlights_blue", z.ZodOptional<z.ZodNumber>>
          )
          .optional()
          .describe('manual: colour balance, e.g. {"highlights_blue": -0.1, "shadows_blue": 0.05}'),
        expected_revision: ExpectedRevision
      }),
      annotations: EDIT
    },
    async (args, ctx) =>
      respond(async () => {
        const signal = ctx.mcpReq.signal;
        if (args.mode === "auto") {
          const project = await preflightAssets(studio, args.project_id);
          const existing = lastOf(project, args.clip_id, "lift_gamma_gain");
          const before = await measureClip(project, args.clip_id, args.samples, signal, (fx) => {
            if (existing) fx.splice(fx.indexOf(fx.find((e) => e.id === existing.id)!), 1);
          });
          const { params, explanation } = autoCorrection(before.average, args.strength);
          const out = await setEffect(args.project_id, args.clip_id, "lift_gamma_gain", params, "Auto colour correction", args.expected_revision);
          const after = await measureClip(out.project, args.clip_id, args.samples, signal);
          return {
            data: {
              ...projectHeader(out.project),
              clip_id: args.clip_id,
              effect_id: out.result.effect.id,
              action: out.result.updated ? "updated lift_gamma_gain" : "added lift_gamma_gain",
              params: out.result.effect.params,
              explanation,
              before: { ...statsView(before.average), issues: colorIssues(before.average).map((i) => i.kind) },
              after: { ...statsView(after.average), issues: colorIssues(after.average).map((i) => i.kind) },
              provenance: "Before and after are measured on rendered frames of the clip. Whether it looks right is a visual judgement: check render_before_after.",
              next_step: "Look at render_before_after; tune with update_effect or lower strength."
            }
          };
        }
        const changes: Array<{ type: string; params: Record<string, number> }> = [];
        if (args.exposure !== undefined) changes.push({ type: "exposure", params: { exposure: args.exposure } });
        const adjust: Record<string, number> = {};
        for (const k of ["brightness", "contrast", "saturation", "gamma"] as const) if (args[k] !== undefined) adjust[k] = args[k];
        if (Object.keys(adjust).length) changes.push({ type: "color_adjust", params: adjust });
        if (args.temperature !== undefined) changes.push({ type: "color_temperature", params: { temperature: args.temperature } });
        if (args.balance && Object.keys(args.balance).length) changes.push({ type: "color_balance", params: args.balance as Record<string, number> });
        if (changes.length === 0) throw new StudioError("invalid_input", "manual mode needs at least one of exposure, brightness, contrast, saturation, gamma, temperature or balance.");
        const caps = await ffmpeg.capabilities();
        for (const c of changes) {
          const missing = (getEffectDefinition(c.type)?.requirements.ffmpegFilters ?? []).filter((f) => !caps.filters.has(f));
          if (missing.length) throw new StudioError("dependency_missing", `This FFmpeg build lacks ${missing.join(", ")} (needed by ${c.type}).`);
        }
        const out = await store.mutate(args.project_id, "Colour correction", (draft, tools) => {
          checkRevision(draft, args.expected_revision);
          if (requireClip(draft, args.clip_id).track.kind !== "video") throw new StudioError("invalid_input", "Colour correction needs a clip on a video track.");
          return changes.map((c) => {
            const existing = lastOf(draft, args.clip_id, c.type);
            const effect = existing ? updateEffect(draft, args.clip_id, existing.id, { params: c.params, enabled: true }) : applyEffect(draft, tools.ctx, args.clip_id, c.type, c.params);
            return { effect_id: effect.id, type: effect.type, action: existing ? "updated" : "added", params: effect.params };
          });
        });
        return { data: { ...projectHeader(out.project), clip_id: args.clip_id, effects: out.result, next_step: "Check with render_before_after or analyze_colors." } };
      })
  );

  server.registerTool(
    "apply_lut",
    {
      title: "Apply LUT",
      description: "Apply a 3D LUT (.cube or .3dl, inside the allowed folders) to a video clip, with an intensity to blend it with the original. Same as apply_effect with the lut effect. LUTs assume a particular input (e.g. a camera log profile); on other footage they look wrong, so check with render_before_after.",
      inputSchema: z.strictObject({
        project_id: ProjectId,
        clip_id: ClipId,
        lut_path: z.string().min(1).max(4096).describe("Absolute path to the .cube or .3dl file"),
        intensity: z.number().min(0).max(1).default(1),
        expected_revision: ExpectedRevision
      }),
      annotations: EDIT
    },
    async ({ project_id, clip_id, lut_path, intensity, expected_revision }) =>
      respond(async () => {
        const real = await guard.readableFile(lut_path, "LUT file");
        if (![".cube", ".3dl"].includes(path.extname(real).toLowerCase())) throw new StudioError("invalid_input", "LUT files must be .cube or .3dl.");
        const caps = await ffmpeg.capabilities();
        if (!caps.filters.has("lut3d")) throw new StudioError("dependency_missing", "This FFmpeg build lacks the lut3d filter.");
        const out = await store.mutate(project_id, `Apply LUT ${path.basename(real)}`, (draft, tools) => {
          checkRevision(draft, expected_revision);
          return applyEffect(draft, tools.ctx, clip_id, "lut", { file: real, intensity });
        });
        return { data: { ...projectHeader(out.project), clip_id, effect_id: out.result.id, lut: path.basename(real), intensity, next_step: "Check with render_before_after." } };
      })
  );

  server.registerTool(
    "match_color_grade",
    {
      title: "Match colour grade",
      description: `Make a clip's colour match a reference (another clip as rendered, frames of an asset, or a still image): measures both, then sets the target's per-channel brightness and contrast to the reference's with a lift_gamma_gain effect (updated if the clip has one, so it replaces an earlier auto correction), and measures the result.

This is a statistical match of averages and spreads (Reinhard-style in RGB): good for shots of the same scene from different cameras or settings. It cannot match different content (a sunset to an office) meaningfully, nor selective looks (skin tones, secondaries). Check with render_before_after.`,
      inputSchema: z.strictObject({
        project_id: ProjectId,
        clip_id: ClipId.describe("The clip to change"),
        reference_clip_id: ClipId.optional().describe("Match this clip as rendered"),
        reference_asset_id: z.string().max(64).optional().describe("Match frames of this asset"),
        reference_times: z.array(Seconds("Source time")).min(1).max(12).optional().describe("With reference_asset_id: source times to sample"),
        reference_image: z.string().max(4096).optional().describe("Match a still image file (e.g. a graded frame)"),
        strength: z.number().min(0).max(1).default(1),
        samples: Samples,
        expected_revision: ExpectedRevision
      }),
      annotations: EDIT
    },
    async (args, ctx) =>
      respond(async () => {
        const signal = ctx.mcpReq.signal;
        const refs = [args.reference_clip_id, args.reference_asset_id, args.reference_image].filter((x) => x !== undefined).length;
        if (refs !== 1) throw new StudioError("invalid_input", "Give exactly one of reference_clip_id, reference_asset_id or reference_image.");
        if (args.reference_clip_id === args.clip_id) throw new StudioError("invalid_input", "The reference must be a different clip.");
        const project = await preflightAssets(studio, args.project_id);
        let reference: FrameColorStats;
        let referenceLabel: string;
        if (args.reference_clip_id) {
          reference = (await measureClip(project, args.reference_clip_id, args.samples, signal)).average;
          referenceLabel = `clip ${args.reference_clip_id}`;
        } else if (args.reference_asset_id) {
          const asset = requireOnline(requireAsset(project, args.reference_asset_id));
          reference = (await measureAsset(asset, args.reference_times, args.samples, signal)).average;
          referenceLabel = `asset ${asset.name}`;
        } else {
          const real = await guard.readableFile(args.reference_image, "Reference image");
          reference = colorStats(await frameRgb(ffmpeg, real, undefined, signal));
          referenceLabel = path.basename(real);
        }
        const existing = lastOf(project, args.clip_id, "lift_gamma_gain");
        const before = await measureClip(project, args.clip_id, args.samples, signal, (fx) => {
          if (existing) fx.splice(fx.indexOf(fx.find((e) => e.id === existing.id)!), 1);
        });
        const params = matchCorrection(reference, before.average, args.strength);
        const out = await setEffect(args.project_id, args.clip_id, "lift_gamma_gain", params, `Match colour to ${referenceLabel}`, args.expected_revision);
        const after = await measureClip(out.project, args.clip_id, args.samples, signal);
        return {
          data: {
            ...projectHeader(out.project),
            clip_id: args.clip_id,
            reference: referenceLabel,
            effect_id: out.result.effect.id,
            action: out.result.updated ? "updated lift_gamma_gain" : "added lift_gamma_gain",
            params: out.result.effect.params,
            distance_to_reference: { before: lookDistance(before.average, reference), after: lookDistance(after.average, reference), note: "Mean absolute difference of channel means and spreads, 0–1; lower is closer." },
            reference_stats: statsView(reference),
            before: statsView(before.average),
            after: statsView(after.average),
            provenance: "Measured on rendered frames. A closer statistical match is not proof the shots look alike: check render_before_after."
          }
        };
      })
  );

  server.registerTool(
    "generate_color_scopes",
    {
      title: "Generate colour scopes",
      description: `Render video scopes for one frame, tiled with the picture into one image (returned inline): histogram (RGB levels), waveform (luma by image column), RGB parade (each channel's waveform side by side) and vectorscope (hue and saturation; the skin-tone line is not drawn).
Frame: the timeline at "at" (all tracks), a clip at "at" (rendered on its own), or an asset at source_time.`,
      inputSchema: z.strictObject({
        project_id: ProjectId,
        at: Seconds("Timeline time (timeline or clip)").optional(),
        clip_id: ClipId.optional().describe("Scope this clip on its own (default time: its middle)"),
        asset_id: z.string().max(64).optional().describe("Scope a source frame of this asset"),
        source_time: Seconds("With asset_id: source time").default(0),
        scopes: z.array(z.enum(SCOPE_KINDS)).min(1).max(4).default([...SCOPE_KINDS]),
        include_image: z.boolean().default(true)
      }),
      annotations: EDIT
    },
    async (args, ctx) =>
      respond(async () => {
        const signal = ctx.mcpReq.signal;
        const project = await preflightAssets(studio, args.project_id);
        const frame = await outputPath(studio, project, { kind: "frames", baseName: `${project.name}-scope-src`, extension: "png" });
        let subject: Record<string, unknown>;
        if (args.asset_id) {
          const asset = requireOnline(requireAsset(project, args.asset_id));
          if (!asset.media.hasVideo) throw new StudioError("unsupported", `"${asset.name}" has no picture.`);
          await extractFrame(ffmpeg, asset, ticks(asset.kind === "image" ? 0 : args.source_time), frame, 720, signal);
          subject = { asset_id: asset.id, source_time: args.source_time };
        } else if (args.clip_id) {
          const { clip } = requireClip(project, args.clip_id);
          const t = args.at !== undefined ? ticks(args.at) : (Math.round((clip.start + clipEnd(clip)) / 2) as Ticks);
          if (t < clip.start || t >= clipEnd(clip)) throw new StudioError("out_of_bounds", `${sec(t)} s is outside clip ${args.clip_id} (${sec(clip.start)}–${sec(clipEnd(clip))} s).`);
          await renderFrame(ffmpeg, isolate(project, args.clip_id), t, frame, 720, signal, undefined, studio.renderCache);
          subject = { clip_id: args.clip_id, at: sec(t) };
        } else {
          if (args.at === undefined) throw new StudioError("invalid_input", "Give at (timeline), clip_id or asset_id.");
          if (ticks(args.at) >= projectDuration(project)) throw new StudioError("out_of_bounds", `${args.at} s is past the end of the timeline.`);
          await renderFrame(ffmpeg, project, ticks(args.at), frame, 720, signal, undefined, studio.renderCache);
          subject = { timeline: true, at: args.at, revision: project.revision };
        }
        try {
          const stats = colorStats(await frameRgb(ffmpeg, frame, undefined, signal));
          const output = await outputPath(studio, project, { kind: "frames", baseName: `${project.name}-scopes`, extension: "png" });
          const { panels } = await renderScopes(ffmpeg, frame, output, args.scopes, signal);
          return {
            data: { ...subject, path: output, panels, layout: "Panels left to right, top to bottom in the order listed; 640x360 each.", stats: statsView(stats) },
            ...(args.include_image ? { images: [{ path: output }] } : {})
          };
        } finally {
          await rm(frame, { force: true });
        }
      })
  );

  server.registerTool(
    "render_before_after",
    {
      title: "Render before/after",
      description: `Render the timeline at one moment twice, without and with a clip's colour effects (or the listed effects), and put the two frames side by side (before left, after right), returned inline. Also measures both frames. Use it to check any correction, grade or LUT before exporting.`,
      inputSchema: z.strictObject({
        project_id: ProjectId,
        clip_id: ClipId,
        at: Seconds("Timeline time (default: the clip's middle)").optional(),
        effect_ids: z.array(z.string().max(64)).min(1).max(32).optional().describe("Effects to toggle (default: all colour effects on the clip)"),
        include_image: z.boolean().default(true)
      }),
      annotations: EDIT
    },
    async (args, ctx) =>
      respond(async () => {
        const signal = ctx.mcpReq.signal;
        const project = await preflightAssets(studio, args.project_id);
        const { clip } = requireClip(project, args.clip_id);
        const ids = args.effect_ids ?? clip.effects.filter((e) => e.enabled && COLOR_EFFECTS.has(e.type)).map((e) => e.id);
        const unknown = ids.filter((id) => !clip.effects.some((e) => e.id === id));
        if (unknown.length) throw new StudioError("not_found", `Effect(s) ${unknown.join(", ")} are not on clip ${args.clip_id}.`, "get_timeline lists effect ids.");
        if (ids.length === 0) throw new StudioError("invalid_input", `Clip ${args.clip_id} has no enabled colour effects to compare.`, "Pass effect_ids to compare other effects.");
        const t = args.at !== undefined ? ticks(args.at) : (Math.round((clip.start + clipEnd(clip)) / 2) as Ticks);
        if (t < clip.start || t >= clipEnd(clip)) throw new StudioError("out_of_bounds", `${sec(t)} s is outside clip ${args.clip_id}.`);
        const without = edit(project, (draft) => {
          for (const e of requireClip(draft, args.clip_id).clip.effects) if (ids.includes(e.id)) e.enabled = false;
        }).project;
        const beforeFile = await outputPath(studio, project, { kind: "frames", baseName: `${project.name}-before`, extension: "png" });
        const afterFile = await outputPath(studio, project, { kind: "frames", baseName: `${project.name}-after`, extension: "png" });
        try {
          await renderFrame(ffmpeg, without, t, beforeFile, 720, signal, undefined, studio.renderCache);
          await renderFrame(ffmpeg, project, t, afterFile, 720, signal, undefined, studio.renderCache);
          const before = colorStats(await frameRgb(ffmpeg, beforeFile, undefined, signal));
          const after = colorStats(await frameRgb(ffmpeg, afterFile, undefined, signal));
          const output = await outputPath(studio, project, { kind: "frames", baseName: `${project.name}-before-after`, extension: "jpg" });
          await sideBySide(ffmpeg, beforeFile, afterFile, output, signal);
          return {
            data: {
              project_id: args.project_id,
              revision: project.revision,
              clip_id: args.clip_id,
              at: sec(t),
              toggled_effects: clip.effects.filter((e) => ids.includes(e.id)).map((e) => ({ effect_id: e.id, type: e.type })),
              path: output,
              layout: "Before (effects off) on the left, after on the right.",
              before: statsView(before),
              after: statsView(after),
              note: "The numbers are measured; whether the result looks better is for you to judge from the image."
            },
            ...(args.include_image ? { images: [{ path: output }] } : {})
          };
        } finally {
          await rm(beforeFile, { force: true });
          await rm(afterFile, { force: true });
        }
      })
  );
};
