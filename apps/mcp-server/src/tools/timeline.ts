import { readFile } from "node:fs/promises";
import path from "node:path";
import * as z from "zod/v4";
import { StudioError } from "@video-studio/core";
import { parseSubtitles } from "@video-studio/subtitle-engine";
import {
  EFFECT_CATALOG,
  InterpolationSchema,
  KeyframePropertySchema,
  TRANSITION_TYPES,
  type Transform,
  type VideoProject,
  getEffectDefinition,
  rationalFromNumber
} from "@video-studio/project-schema";

/** Transfer characteristics (ffprobe color_transfer) of HDR video. */
export const HDR_TRANSFERS = new Set(["smpte2084", "arib-std-b67"]);

/** Refuse tone mapping on clips whose source is not tagged as HDR: the result would be wrong, not just different. */
export function assertHdrSource(project: VideoProject, clipId: string): void {
  const { clip } = requireClip(project, clipId);
  const asset = project.assets.find((a) => a.id === clip.assetId);
  const transfer = asset?.media.streams.find((s) => s.type === "video")?.colorTransfer;
  if (!transfer || !HDR_TRANSFERS.has(transfer)) {
    throw new StudioError(
      "unsupported",
      `tonemap_sdr is for HDR sources, but "${asset?.name ?? clip.assetId}" is tagged ${transfer ? `"${transfer}"` : "with no transfer characteristic"}.`,
      "HDR video is tagged smpte2084 (PQ) or arib-std-b67 (HLG); check inspect_media. For SDR footage use exposure, curves or lift_gamma_gain."
    );
  }
}
import {
  type EditTools,
  addClip,
  addKeyframe,
  addMarker,
  addTransition,
  applyEffect,
  createTrack,
  moveClip,
  removeClip,
  removeEffect,
  removeMarker,
  removeTrack,
  removeTransition,
  requireClip,
  rippleDelete,
  rollEdit,
  setClipSpeed,
  setSubtitleCues,
  slideClip,
  slipClip,
  splitClip,
  trimClip,
  updateClip,
  updateEffect,
  updateTrack
} from "@video-studio/timeline";
import type { Studio } from "../studio.js";
import { ExpectedRevision, Seconds, SignedSeconds, checkRevision, respond, sec, signedTicks, ticks } from "../util.js";
import { projectHeader, timelineView, trackView } from "../views.js";
import { AssetId } from "./media.js";
import { ProjectId } from "./project.js";
import { EDIT, READ_ONLY, type ToolModule } from "./shared.js";

const TrackId = z.string().min(1).max(64).describe('Track id, e.g. "track_ab12cd34ef56" (from get_timeline)');
export const ClipId = z.string().min(1).max(64).describe('Clip id, e.g. "clip_ab12cd34ef56" (from get_timeline)');

const TransformInput = z
  .strictObject({
    fit: z.enum(["contain", "cover", "stretch", "none"]).optional().describe("How the source fills the canvas before scaling: contain (letterbox), cover (crop to fill), stretch, none (native pixels)"),
    scale: z.number().min(0.01).max(10).optional().describe("Size multiplier after fitting (0.35 = picture-in-picture)"),
    offset_x: z.number().min(-16384).max(16384).optional().describe("Horizontal offset of the clip centre from the canvas centre, pixels (+ right)"),
    offset_y: z.number().min(-16384).max(16384).optional().describe("Vertical offset of the clip centre, pixels (+ down)"),
    rotation: z.union([z.literal(0), z.literal(90), z.literal(180), z.literal(270)]).optional().describe("Clockwise rotation in degrees"),
    flip_horizontal: z.boolean().optional(),
    flip_vertical: z.boolean().optional(),
    crop: z
      .strictObject({ left: z.number().int().min(0), top: z.number().int().min(0), right: z.number().int().min(0), bottom: z.number().int().min(0) })
      .optional()
      .describe("Crop in source pixels"),
    opacity: z.number().min(0).max(1).optional()
  })
  .describe("Position, size and look of the clip on the canvas");

function toTransform(t: z.infer<typeof TransformInput> | undefined): Partial<Transform> | undefined {
  if (!t) return undefined;
  const out: Partial<Transform> = {};
  if (t.fit !== undefined) out.fit = t.fit;
  if (t.scale !== undefined) out.scale = t.scale;
  if (t.offset_x !== undefined) out.offsetX = t.offset_x;
  if (t.offset_y !== undefined) out.offsetY = t.offset_y;
  if (t.rotation !== undefined) out.rotation = t.rotation;
  if (t.flip_horizontal !== undefined) out.flipHorizontal = t.flip_horizontal;
  if (t.flip_vertical !== undefined) out.flipVertical = t.flip_vertical;
  if (t.crop !== undefined) out.crop = t.crop;
  if (t.opacity !== undefined) out.opacity = t.opacity;
  return out;
}

const availableEffects = EFFECT_CATALOG.filter((e) => e.status === "available" && e.category !== "transition");

export function clipResult(project: VideoProject, clipId: string, warnings: string[], extra: Record<string, unknown> = {}): Record<string, unknown> {
  const { track } = requireClip(project, clipId);
  const assets = new Map(project.assets.map((a) => [a.id, a]));
  const view = trackView({ ...track, clips: track.clips.filter((c) => c.id === clipId) }, assets, 0) as { clips: unknown[] };
  return {
    ...projectHeader(project),
    clip: view.clips[0],
    track_id: track.id,
    ...extra,
    ...(warnings.length ? { warnings } : {})
  };
}

export const timelineTools: ToolModule = (server, studio: Studio) => {
  const { store, guard } = studio;

  /** One undoable edit, guarded by the optional expected revision. */
  const change = <T>(projectId: string, label: string, expected: number | undefined, fn: (draft: VideoProject, tools: EditTools) => T) =>
    store.mutate(projectId, label, (draft, tools) => {
      checkRevision(draft, expected);
      return fn(draft, tools);
    });

  server.registerTool(
    "get_timeline",
    {
      title: "Get timeline",
      description: `The full edit: tracks (bottom to top), clips with timeline start/end and source in/out, speed, transforms, effects, transitions, keyframes, subtitle cues and markers. All times are in seconds.

Call this before editing to get track and clip ids, and after editing to verify the result.`,
      inputSchema: z.strictObject({
        project_id: ProjectId,
        track_id: TrackId.optional().describe("Only this track"),
        cue_limit: z.number().int().min(0).max(1000).default(50).describe("Maximum subtitle cues listed per track")
      }),
      annotations: READ_ONLY
    },
    async ({ project_id, track_id, cue_limit }) =>
      respond(async () => {
        const project = await store.load(project_id);
        if (track_id && !project.tracks.some((t) => t.id === track_id)) throw new StudioError("not_found", `Track ${track_id} not found.`);
        return { data: timelineView(project, { ...(track_id ? { trackId: track_id } : {}), cueLimit: cue_limit }) };
      })
  );

  server.registerTool(
    "create_track",
    {
      title: "Create track",
      description: "Add a video, audio or subtitle track. Video tracks later in the order are composited on top (V2 over V1). Video tracks also carry their clips' audio unless audio_enabled is false on the clip.",
      inputSchema: z.strictObject({
        project_id: ProjectId,
        kind: z.enum(["video", "audio", "subtitle"]),
        name: z.string().min(1).max(64).optional().describe('Track name; default V1/A1/S1 style'),
        index: z.number().int().min(0).optional().describe("Position in the track list; default is the end (topmost)"),
        language: z.string().max(16).optional().describe('Subtitle language code, e.g. "en"'),
        expected_revision: ExpectedRevision
      }),
      annotations: EDIT
    },
    async (args) =>
      respond(async () => {
        const out = await change(args.project_id, `Create ${args.kind} track`, args.expected_revision, (draft, tools) =>
          createTrack(draft, tools.ctx, { kind: args.kind, ...(args.name ? { name: args.name } : {}), ...(args.index !== undefined ? { index: args.index } : {}), ...(args.language ? { language: args.language } : {}) })
        );
        return { data: { ...projectHeader(out.project), track: { track_id: out.result.id, kind: out.result.kind, name: out.result.name } } };
      })
  );

  server.registerTool(
    "update_track",
    {
      title: "Update track",
      description: "Rename a track, or set mute, solo, lock, hide or track volume. Locked tracks refuse edits and are skipped by ripple operations.",
      inputSchema: z.strictObject({
        project_id: ProjectId,
        track_id: TrackId,
        name: z.string().min(1).max(64).optional(),
        muted: z.boolean().optional(),
        solo: z.boolean().optional(),
        locked: z.boolean().optional(),
        hidden: z.boolean().optional().describe("Hide a video track's picture"),
        volume: z.number().min(0).max(8).optional().describe("Track gain, linear (1 = unchanged)"),
        expected_revision: ExpectedRevision
      }),
      annotations: EDIT
    },
    async ({ project_id, track_id, expected_revision, ...patch }) =>
      respond(async () => {
        const out = await change(project_id, "Update track", expected_revision, (draft) => updateTrack(draft, track_id, patch));
        const assets = new Map(out.project.assets.map((a) => [a.id, a]));
        return { data: { ...projectHeader(out.project), track: trackView(out.result, assets, 0) } };
      })
  );

  server.registerTool(
    "remove_track",
    {
      title: "Remove track",
      description: "Delete a track. A track with clips or cues is only removed with force: true. Undoable.",
      inputSchema: z.strictObject({ project_id: ProjectId, track_id: TrackId, force: z.boolean().default(false).describe("Also delete the clips on it"), expected_revision: ExpectedRevision }),
      annotations: EDIT
    },
    async ({ project_id, track_id, force, expected_revision }) =>
      respond(async () => {
        const out = await change(project_id, "Remove track", expected_revision, (draft) => removeTrack(draft, track_id, force));
        return { data: { ...projectHeader(out.project), removed: track_id } };
      })
  );

  server.registerTool(
    "add_clip",
    {
      title: "Add clip",
      description: `Place part of an asset on a track. Times are seconds and snap to the project's frame grid.

- start: timeline position. source_in: where in the source to begin (default 0). duration: timeline length (default: the rest of the source, 5 s for images).
- mode "fail" (default) refuses to overlap other clips; "overwrite" replaces what is under it; "insert" pushes later clips right.
- Picture-in-picture: put the clip on a higher video track with transform {scale: 0.35, offset_x: 600, offset_y: -300}.
Example: first 10 s of an interview at the start of V1 -> {track_id, asset_id, start: 0, duration: 10}.`,
      inputSchema: z.strictObject({
        project_id: ProjectId,
        track_id: TrackId,
        asset_id: AssetId,
        start: Seconds("Timeline position"),
        source_in: Seconds("Source in-point").optional(),
        duration: z.number().positive().max(7 * 24 * 3600).optional().describe("Timeline duration (seconds)"),
        speed: z.number().min(0.1).max(16).optional().describe("Playback speed, 0.5 = half speed, 2 = double"),
        mode: z.enum(["fail", "overwrite", "insert"]).default("fail"),
        name: z.string().max(256).optional(),
        volume: z.number().min(0).max(8).optional().describe("Clip gain, linear (1 = unchanged)"),
        audio_enabled: z.boolean().optional().describe("false mutes this clip's audio (e.g. B-roll)"),
        transform: TransformInput.optional(),
        expected_revision: ExpectedRevision
      }),
      annotations: EDIT
    },
    async (args) =>
      respond(async () => {
        const transform = toTransform(args.transform);
        const out = await change(args.project_id, "Add clip", args.expected_revision, (draft, tools) =>
          addClip(draft, tools, {
            trackId: args.track_id,
            assetId: args.asset_id,
            start: ticks(args.start),
            ...(args.source_in !== undefined ? { sourceIn: ticks(args.source_in) } : {}),
            ...(args.duration !== undefined ? { duration: ticks(args.duration) } : {}),
            ...(args.speed !== undefined ? { speed: rationalFromNumber(args.speed) } : {}),
            mode: args.mode,
            ...(args.name ? { name: args.name } : {}),
            ...(args.volume !== undefined ? { volume: args.volume } : {}),
            ...(args.audio_enabled !== undefined ? { audioEnabled: args.audio_enabled } : {}),
            ...(transform ? { transform } : {})
          })
        );
        return { data: clipResult(out.project, out.result.id, out.warnings) };
      })
  );

  server.registerTool(
    "update_clip",
    {
      title: "Update clip",
      description: "Change a clip's name, enabled state, volume, audio on/off, transform (position, scale, crop, rotation, flip, opacity) or group. Use trim_clip, move_clip and set_clip_speed for timing.",
      inputSchema: z.strictObject({
        project_id: ProjectId,
        clip_id: ClipId,
        name: z.string().max(256).optional(),
        enabled: z.boolean().optional().describe("Disabled clips are kept but not rendered"),
        volume: z.number().min(0).max(8).optional(),
        audio_enabled: z.boolean().optional(),
        transform: TransformInput.optional().describe("Only the fields given are changed"),
        group_id: z.string().max(64).nullable().optional().describe("Group id to link clips; null removes the clip from its group"),
        expected_revision: ExpectedRevision
      }),
      annotations: EDIT
    },
    async (args) =>
      respond(async () => {
        const transform = toTransform(args.transform);
        const out = await change(args.project_id, "Update clip", args.expected_revision, (draft) =>
          updateClip(draft, args.clip_id, {
            ...(args.name !== undefined ? { name: args.name } : {}),
            ...(args.enabled !== undefined ? { enabled: args.enabled } : {}),
            ...(args.volume !== undefined ? { volume: args.volume } : {}),
            ...(args.audio_enabled !== undefined ? { audioEnabled: args.audio_enabled } : {}),
            ...(transform ? { transform } : {}),
            ...(args.group_id !== undefined ? { groupId: args.group_id } : {})
          })
        );
        return { data: clipResult(out.project, args.clip_id, out.warnings) };
      })
  );

  server.registerTool(
    "remove_clip",
    {
      title: "Remove clip",
      description: "Delete a clip. With ripple: true, later clips on the same track move left to close the gap (other tracks are not moved; use ripple_delete to cut a range across all tracks).",
      inputSchema: z.strictObject({ project_id: ProjectId, clip_id: ClipId, ripple: z.boolean().default(false), expected_revision: ExpectedRevision }),
      annotations: EDIT
    },
    async ({ project_id, clip_id, ripple, expected_revision }) =>
      respond(async () => {
        const out = await change(project_id, ripple ? "Ripple remove clip" : "Remove clip", expected_revision, (draft) => removeClip(draft, clip_id, ripple));
        return { data: { ...projectHeader(out.project), removed: clip_id, ...(out.warnings.length ? { warnings: out.warnings } : {}) } };
      })
  );

  server.registerTool(
    "split_clip",
    {
      title: "Split clip",
      description: "Cut a clip in two at a timeline time (the blade tool). Returns both halves' ids. Fade-in stays on the left part, fade-out on the right part.",
      inputSchema: z.strictObject({ project_id: ProjectId, clip_id: ClipId, at: Seconds("Timeline time of the cut"), expected_revision: ExpectedRevision }),
      annotations: EDIT
    },
    async ({ project_id, clip_id, at, expected_revision }) =>
      respond(async () => {
        const out = await change(project_id, "Split clip", expected_revision, (draft, tools) => splitClip(draft, tools.ctx, clip_id, ticks(at)));
        return { data: { ...clipResult(out.project, out.result.left.id, out.warnings), right_clip: clipResult(out.project, out.result.right.id, []).clip } };
      })
  );

  server.registerTool(
    "trim_clip",
    {
      title: "Trim clip (trim / ripple / roll / slip / slide)",
      description: `Professional trim modes:
- trim: move one edge (edge "start"|"end") to timeline time "to". Neighbours do not move; fails if it would overlap.
- ripple: like trim, but later clips on the track shift to close or open the gap.
- roll: move the cut between this clip and the next adjacent clip to timeline time "to"; total length unchanged.
- slip: show a different part of the source (shift source in/out by "delta" seconds) without moving the clip.
- slide: move the clip by "delta" seconds; the neighbours shorten/extend so nothing else moves.`,
      inputSchema: z.strictObject({
        project_id: ProjectId,
        clip_id: ClipId,
        mode: z.enum(["trim", "ripple", "roll", "slip", "slide"]),
        edge: z.enum(["start", "end"]).optional().describe("trim/ripple only: which edge to move"),
        to: Seconds("trim/ripple/roll: new timeline time of the edge or cut").optional(),
        delta: SignedSeconds("slip/slide: amount to shift").optional(),
        expected_revision: ExpectedRevision
      }),
      annotations: EDIT
    },
    async ({ project_id, clip_id, mode, edge, to, delta, expected_revision }) =>
      respond(async () => {
        if ((mode === "trim" || mode === "ripple") && (!edge || to === undefined)) throw new StudioError("invalid_input", `${mode} needs edge and to.`);
        if (mode === "roll" && to === undefined) throw new StudioError("invalid_input", "roll needs to (the new cut time).");
        if ((mode === "slip" || mode === "slide") && delta === undefined) throw new StudioError("invalid_input", `${mode} needs delta (seconds, may be negative).`);
        const out = await change(project_id, `${mode[0]!.toUpperCase()}${mode.slice(1)} clip`, expected_revision, (draft) => {
          switch (mode) {
            case "trim":
            case "ripple":
              trimClip(draft, clip_id, edge!, ticks(to!), mode === "ripple");
              return [clip_id];
            case "roll": {
              const r = rollEdit(draft, clip_id, ticks(to!));
              return [r.left.id, r.right.id];
            }
            case "slip":
              slipClip(draft, clip_id, signedTicks(delta!));
              return [clip_id];
            case "slide":
              slideClip(draft, clip_id, signedTicks(delta!));
              return [clip_id];
          }
        });
        const [first, second] = out.result;
        return { data: { ...clipResult(out.project, first!, out.warnings), ...(second ? { next_clip: clipResult(out.project, second, []).clip } : {}) } };
      })
  );

  server.registerTool(
    "move_clip",
    {
      title: "Move clip",
      description: 'Move a clip to a new timeline start, optionally onto another compatible track. mode "fail" refuses overlaps; "overwrite" replaces what is underneath.',
      inputSchema: z.strictObject({
        project_id: ProjectId,
        clip_id: ClipId,
        start: Seconds("New timeline start"),
        track_id: TrackId.optional().describe("Destination track (default: same track)"),
        mode: z.enum(["fail", "overwrite"]).default("fail"),
        expected_revision: ExpectedRevision
      }),
      annotations: EDIT
    },
    async ({ project_id, clip_id, start, track_id, mode, expected_revision }) =>
      respond(async () => {
        const out = await change(project_id, "Move clip", expected_revision, (draft, tools) => moveClip(draft, tools.ctx, clip_id, { start: ticks(start), ...(track_id ? { trackId: track_id } : {}), mode }));
        return { data: clipResult(out.project, clip_id, out.warnings) };
      })
  );

  server.registerTool(
    "ripple_delete",
    {
      title: "Ripple delete range",
      description: "Cut a timeline range out of every unlocked track (or the given tracks) and close the gap, keeping all tracks in sync. Markers after the range move too. Example: remove 12.5–14.0 s -> {start: 12.5, end: 14}.",
      inputSchema: z.strictObject({
        project_id: ProjectId,
        start: Seconds("Range start"),
        end: Seconds("Range end"),
        track_ids: z.array(TrackId).min(1).optional().describe("Only these tracks (others may fall out of sync; a warning says which)"),
        expected_revision: ExpectedRevision
      }),
      annotations: EDIT
    },
    async ({ project_id, start, end, track_ids, expected_revision }) =>
      respond(async () => {
        const out = await change(project_id, `Ripple delete ${start}-${end}s`, expected_revision, (draft, tools) => rippleDelete(draft, tools, { start: ticks(start), end: ticks(end), ...(track_ids ? { trackIds: track_ids } : {}) }));
        return { data: { ...projectHeader(out.project), removed_seconds: sec(out.result.removedTicks), tracks_changed: out.result.tracks, ...(out.warnings.length ? { warnings: out.warnings } : {}) } };
      })
  );

  server.registerTool(
    "set_clip_speed",
    {
      title: "Set clip speed",
      description: "Play a clip faster or slower (0.1x–16x) over the same source range; its timeline duration changes. Audio is time-stretched without pitch change. With ripple, later clips on the track follow the new end.",
      inputSchema: z.strictObject({
        project_id: ProjectId,
        clip_id: ClipId,
        speed: z.number().min(0.1).max(16).describe("2 = twice as fast, 0.5 = slow motion"),
        ripple: z.boolean().default(true),
        expected_revision: ExpectedRevision
      }),
      annotations: EDIT
    },
    async ({ project_id, clip_id, speed, ripple, expected_revision }) =>
      respond(async () => {
        const out = await change(project_id, `Speed ${speed}x`, expected_revision, (draft) => setClipSpeed(draft, clip_id, rationalFromNumber(speed), ripple));
        return { data: clipResult(out.project, clip_id, out.warnings) };
      })
  );

  server.registerTool(
    "add_keyframe",
    {
      title: "Add keyframe",
      description: `Add a keyframe at a clip-relative time. Properties:
- volume: linear gain 0–8, multiplied with the clip volume (audio envelope; ducking).
- scale (0.01–10), offset_x / offset_y (project pixels from the canvas centre, + right/down), opacity (0–1): while a property has keyframes they replace the clip's static transform value.
interpolation sets how the value moves from this keyframe to the next: linear, hold, ease_in, ease_out, ease_in_out. Two keyframes make a move, e.g. scale 1 → 1.15 over the clip with ease_in_out (Ken Burns; animate_clip does this for you). Replaces a keyframe of the same property at the same time. Remove with remove_keyframes.`,
      inputSchema: z.strictObject({
        project_id: ProjectId,
        clip_id: ClipId,
        property: KeyframePropertySchema.default("volume"),
        at: Seconds("Time from the clip's start"),
        value: z.number().min(-16384).max(16384),
        interpolation: InterpolationSchema.default("linear"),
        expected_revision: ExpectedRevision
      }),
      annotations: EDIT
    },
    async ({ project_id, clip_id, property, at, value, interpolation, expected_revision }) =>
      respond(async () => {
        const out = await change(project_id, `Add ${property} keyframe`, expected_revision, (draft) => addKeyframe(draft, clip_id, { property, at: ticks(at), value, interpolation }));
        return { data: clipResult(out.project, clip_id, out.warnings) };
      })
  );

  server.registerTool(
    "add_transition",
    {
      title: "Add transition",
      description: `Add a transition into a clip from the clip that ends exactly where it starts on the same track. Type "none" removes it.
- cross_dissolve (on an audio track: an audio crossfade)
- dip_to_black, dip_to_white: out to a colour and back, half each; need no extra media
- wipe_left/right/up/down: a straight edge moves in that direction, revealing the new clip
- slide_left/right/up/down: the new clip slides in moving that way, covering the old one
- push_left/right/up/down: the new clip pushes the old one out, both moving that way
- zoom: the old clip zooms in while the new one zooms out from 1.4x and fades in
- circle_open, circle_close, radial: shape reveals (soft edges)
All but the dips play the previous clip's unused media (its handle) under the start of this clip and fail with a hint when there is not enough. Audio crossfades under every overlapping transition. Wipes, slides and shapes run across the clip's own picture; on a full-frame clip that is the frame.`,
      inputSchema: z.strictObject({
        project_id: ProjectId,
        clip_id: ClipId.describe("The incoming (right-hand) clip"),
        type: z.enum([...TRANSITION_TYPES, "none"]),
        duration: z.number().positive().max(10).default(0.5).describe("Seconds"),
        expected_revision: ExpectedRevision
      }),
      annotations: EDIT
    },
    async ({ project_id, clip_id, type, duration, expected_revision }) =>
      respond(async () => {
        const out = await change(project_id, type === "none" ? "Remove transition" : `Add ${type}`, expected_revision, (draft) =>
          type === "none" ? removeTransition(draft, clip_id) : addTransition(draft, clip_id, type, ticks(duration))
        );
        return { data: clipResult(out.project, clip_id, out.warnings) };
      })
  );

  server.registerTool(
    "apply_effect",
    {
      title: "Apply effect",
      description: `Add an effect to a clip. Parameters are validated against the effect catalog; unknown or planned effects are refused, never approximated.

Available: ${availableEffects.map((e) => `${e.id} (${e.params.map((p) => p.name).join(", ") || "no params"})`).join("; ")}.
Call list_capabilities for ranges, defaults and whether this FFmpeg build supports each one. Use add_transition for transitions.`,
      inputSchema: z.strictObject({
        project_id: ProjectId,
        clip_id: ClipId,
        effect: z.string().min(1).max(64).describe('Effect id, e.g. "color_adjust"'),
        params: z.record(z.string().max(64), z.union([z.number(), z.string().max(4096), z.boolean()])).default({}).describe('Effect parameters, e.g. {"saturation": 1.2}'),
        expected_revision: ExpectedRevision
      }),
      annotations: EDIT
    },
    async ({ project_id, clip_id, effect, params, expected_revision }) =>
      respond(async () => {
        const def = getEffectDefinition(effect);
        const resolved = { ...params };
        for (const spec of def?.params ?? []) {
          if (spec.type !== "path" || resolved[spec.name] === undefined) continue;
          const real = await guard.readableFile(resolved[spec.name], `Effect parameter "${spec.name}"`);
          if (effect === "lut" && ![".cube", ".3dl"].includes(path.extname(real).toLowerCase())) {
            throw new StudioError("invalid_input", "LUT files must be .cube or .3dl.");
          }
          resolved[spec.name] = real;
        }
        if (def?.requirements.ffmpegFilters.length) {
          const caps = await studio.ffmpeg.capabilities();
          const missing = def.requirements.ffmpegFilters.filter((f) => !caps.filters.has(f));
          if (missing.length) throw new StudioError("dependency_missing", `This FFmpeg build lacks filter(s) ${missing.join(", ")} needed by "${effect}".`, "Install an FFmpeg build with those filters, or choose another effect.");
        }
        const out = await change(project_id, `Apply ${effect}`, expected_revision, (draft, tools) => {
          if (effect === "tonemap_sdr") assertHdrSource(draft, clip_id);
          if (effect === "channels" && resolved.mode !== "mono_mix") {
            const { clip } = requireClip(draft, clip_id);
            const asset = draft.assets.find((a) => a.id === clip.assetId);
            const channels = asset?.media.streams.find((s) => s.type === "audio")?.channels ?? 0;
            if (channels < 2) throw new StudioError("unsupported", `"${asset?.name ?? clip.assetId}" has ${channels === 1 ? "mono" : "no"} audio, so there is no left/right to pick or swap.`, 'Mono sources need no channel fix; use mode "mono_mix" only for stereo sources.');
          }
          return applyEffect(draft, tools.ctx, clip_id, effect, resolved);
        });
        return { data: { ...clipResult(out.project, clip_id, out.warnings), effect_id: out.result.id } };
      })
  );

  server.registerTool(
    "update_effect",
    {
      title: "Update effect",
      description:
        "Change some parameters of an effect already on a clip, or switch it off/on (enabled) without losing its settings. Parameters not given keep their values; the result is validated like apply_effect. Effect ids are listed by get_timeline. Example: {clip_id, effect_id, params: {gain: 1.1}}.",
      inputSchema: z.strictObject({
        project_id: ProjectId,
        clip_id: ClipId,
        effect_id: z.string().min(1).max(64),
        params: z.record(z.string().max(64), z.union([z.number(), z.string().max(4096), z.boolean()])).optional().describe("Parameters to change"),
        enabled: z.boolean().optional().describe("false keeps the effect but skips it when rendering"),
        expected_revision: ExpectedRevision
      }),
      annotations: EDIT
    },
    async ({ project_id, clip_id, effect_id, params, enabled, expected_revision }) =>
      respond(async () => {
        if (params === undefined && enabled === undefined) throw new StudioError("invalid_input", "Nothing to change.", "Give params, enabled, or both.");
        const project = await store.load(project_id);
        const existing = requireClip(project, clip_id).clip.effects.find((e) => e.id === effect_id);
        const resolved = { ...(params ?? {}) };
        for (const spec of getEffectDefinition(existing?.type ?? "")?.params ?? []) {
          if (spec.type === "path" && resolved[spec.name] !== undefined) resolved[spec.name] = await guard.readableFile(resolved[spec.name], `Effect parameter "${spec.name}"`);
        }
        const out = await change(project_id, enabled === false ? "Disable effect" : "Update effect", expected_revision, (draft) =>
          updateEffect(draft, clip_id, effect_id, { ...(params ? { params: resolved } : {}), ...(enabled !== undefined ? { enabled } : {}) })
        );
        return { data: { ...clipResult(out.project, clip_id, out.warnings), effect: { effect_id: out.result.id, type: out.result.type, enabled: out.result.enabled, params: out.result.params } } };
      })
  );

  server.registerTool(
    "remove_effect",
    {
      title: "Remove effect",
      description: "Remove one effect from a clip (effect ids are listed by get_timeline).",
      inputSchema: z.strictObject({ project_id: ProjectId, clip_id: ClipId, effect_id: z.string().min(1).max(64), expected_revision: ExpectedRevision }),
      annotations: EDIT
    },
    async ({ project_id, clip_id, effect_id, expected_revision }) =>
      respond(async () => {
        const out = await change(project_id, "Remove effect", expected_revision, (draft) => removeEffect(draft, clip_id, effect_id));
        return { data: clipResult(out.project, clip_id, out.warnings) };
      })
  );

  server.registerTool(
    "add_marker",
    {
      title: "Add marker",
      description: "Add a timeline marker (chapter point, note, review comment). Markers move with ripple edits.",
      inputSchema: z.strictObject({
        project_id: ProjectId,
        at: Seconds("Timeline time"),
        label: z.string().min(1).max(256),
        color: z.string().max(32).optional(),
        note: z.string().max(2000).optional(),
        expected_revision: ExpectedRevision
      }),
      annotations: EDIT
    },
    async ({ project_id, at, label, color, note, expected_revision }) =>
      respond(async () => {
        const out = await change(project_id, "Add marker", expected_revision, (draft, tools) => addMarker(draft, tools.ctx, { at: ticks(at), label, ...(color ? { color } : {}), ...(note ? { note } : {}) }));
        return { data: { ...projectHeader(out.project), marker: { marker_id: out.result.id, at: sec(out.result.at), label } } };
      })
  );

  server.registerTool(
    "remove_marker",
    {
      title: "Remove marker",
      description: "Delete a timeline marker.",
      inputSchema: z.strictObject({ project_id: ProjectId, marker_id: z.string().min(1).max(64), expected_revision: ExpectedRevision }),
      annotations: EDIT
    },
    async ({ project_id, marker_id, expected_revision }) =>
      respond(async () => {
        const out = await change(project_id, "Remove marker", expected_revision, (draft) => removeMarker(draft, marker_id));
        return { data: { ...projectHeader(out.project), removed: marker_id } };
      })
  );

  server.registerTool(
    "update_subtitles",
    {
      title: "Update subtitles",
      description: `Set the cues of a subtitle track, from a list (timeline seconds) or by importing an .srt/.vtt file. mode "replace" swaps all cues, "append" adds to them. Cue text is stored as plain text.
Export with export_timeline (srt/vtt). Burned-in captions need an FFmpeg build with libass, which is detected by list_capabilities.`,
      inputSchema: z.strictObject({
        project_id: ProjectId,
        track_id: TrackId.describe("A subtitle track (create_track kind subtitle)"),
        cues: z
          .array(z.strictObject({ start: Seconds("Cue start"), end: Seconds("Cue end"), text: z.string().min(1).max(2000), speaker: z.string().max(128).optional() }))
          .max(5000)
          .optional(),
        file: z.string().max(4096).optional().describe("Absolute path of an .srt or .vtt file to import instead of cues"),
        offset: SignedSeconds("Shift imported cues by this much").default(0),
        mode: z.enum(["replace", "append"]).default("replace"),
        expected_revision: ExpectedRevision
      }),
      annotations: EDIT
    },
    async ({ project_id, track_id, cues, file, offset, mode, expected_revision }) =>
      respond(async () => {
        if (!cues === !file) throw new StudioError("invalid_input", "Pass either cues or file, not both or neither.");
        let input: Array<{ start: number; end: number; text: string; speaker?: string }>;
        if (file) {
          const real = await guard.readableFile(file, "Subtitle file");
          if (![".srt", ".vtt"].includes(path.extname(real).toLowerCase())) throw new StudioError("invalid_input", "Only .srt and .vtt files can be imported.");
          const text = await readFile(real, "utf8");
          if (text.length > 5_000_000) throw new StudioError("unsupported", "The subtitle file is larger than 5 MB.");
          const shift = signedTicks(offset);
          input = parseSubtitles(text)
            .map((c) => ({ ...c, start: c.start + shift, end: c.end + shift }))
            .filter((c) => c.end > 0)
            .map((c) => ({ ...c, start: Math.max(0, c.start) }));
          if (input.length === 0) throw new StudioError("invalid_input", "No cues could be read from the file.", "Check that it is valid SRT or WebVTT.");
        } else {
          input = cues!.map((c) => ({ start: ticks(c.start + offset), end: ticks(c.end + offset), text: c.text, ...(c.speaker ? { speaker: c.speaker } : {}) }));
        }
        const out = await change(project_id, "Update subtitles", expected_revision, (draft, tools) => setSubtitleCues(draft, tools, track_id, input, mode));
        const track = out.project.tracks.find((t) => t.id === track_id)!;
        return { data: { ...projectHeader(out.project), track_id, cues_added: out.result.length, cue_count: track.cues.length, ...(out.warnings.length ? { warnings: out.warnings.slice(0, 20) } : {}) } };
      })
  );
};
