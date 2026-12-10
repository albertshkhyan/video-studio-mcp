import * as z from "zod/v4";
import { StudioError } from "@video-studio/core";
import { boxSheet, trackRegion } from "@video-studio/media-engine";
import { type AnalysisResult, InterpolationSchema, KeyframePropertySchema, TICKS_PER_SECOND, type VideoProject } from "@video-studio/project-schema";
import {
  type EditTools,
  canvasToSource,
  clampKeyframeValue,
  fittedSize,
  randomId,
  removeKeyframes,
  requireAsset,
  requireClip,
  setKeyframes,
  simplifyPoints,
  sourceFrameSize,
  sourceToCanvas,
  speedRamp,
  transformValueAt
} from "@video-studio/timeline";
import type { Studio } from "../studio.js";
import { ExpectedRevision, Seconds, WaitSeconds, checkRevision, jobView, respond, sec, ticks, waitForJob } from "../util.js";
import { ProjectId } from "./project.js";
import { EDIT, type ToolModule, outputPath, requireOnline } from "./shared.js";
import { ClipId, clipResult } from "./timeline.js";

const MOTIONS = ["zoom_in", "zoom_out", "pan_left", "pan_right", "pan_up", "pan_down"] as const;

export const motionTools: ToolModule = (server, studio: Studio) => {
  const { store, jobs, ffmpeg } = studio;

  const change = <T>(projectId: string, label: string, expected: number | undefined, fn: (draft: VideoProject, tools: EditTools) => T) =>
    store.mutate(projectId, label, (draft, tools) => {
      checkRevision(draft, expected);
      return fn(draft, tools);
    });

  server.registerTool(
    "remove_keyframes",
    {
      title: "Remove keyframes",
      description: "Remove a clip's keyframes: all of them, those of one property, or the one at a given time. A property without keyframes goes back to the clip's static value (volume, transform scale/offset/opacity).",
      inputSchema: z.strictObject({
        project_id: ProjectId,
        clip_id: ClipId,
        property: KeyframePropertySchema.optional().describe("Only this property (default: all)"),
        at: Seconds("Only the keyframe at this clip-relative time").optional(),
        expected_revision: ExpectedRevision
      }),
      annotations: EDIT
    },
    async ({ project_id, clip_id, property, at, expected_revision }) =>
      respond(async () => {
        const out = await change(project_id, "Remove keyframes", expected_revision, (draft) => removeKeyframes(draft, clip_id, property, at === undefined ? undefined : ticks(at)));
        return { data: clipResult(out.project, clip_id, out.warnings, { removed: out.result }) };
      })
  );

  server.registerTool(
    "animate_clip",
    {
      title: "Animate a clip (Ken Burns)",
      description: `Give a clip a slow camera-style move with scale and offset keyframes (editable afterwards with add_keyframe / remove_keyframes).
- zoom_in / zoom_out: scale grows (or shrinks) by "amount" (0.15 = 15 %) between start and end.
- pan_left / pan_right / pan_up / pan_down: the view travels that way across the picture. The clip is enlarged by "amount" and the offset moves across the part that sticks out of the frame, so no edge shows.
Replaces the clip's existing scale and offset keyframes. Works on stills and video; on a picture-in-picture clip the move is relative to its own size. Example: {clip_id, motion: "zoom_in", amount: 0.12}.`,
      inputSchema: z.strictObject({
        project_id: ProjectId,
        clip_id: ClipId,
        motion: z.enum(MOTIONS),
        amount: z.number().min(0.02).max(1).default(0.15).describe("How far: extra scale for zooms, enlargement used for pans"),
        easing: InterpolationSchema.exclude(["hold"]).default("ease_in_out"),
        start: Seconds("Clip-relative start of the move").default(0),
        end: Seconds("Clip-relative end of the move (default: the clip's end)").optional(),
        expected_revision: ExpectedRevision
      }),
      annotations: EDIT
    },
    async (args) =>
      respond(async () => {
        const out = await change(args.project_id, `Animate ${args.motion}`, args.expected_revision, (draft) => {
          const { clip, track } = requireClip(draft, args.clip_id);
          if (track.kind !== "video") throw new StudioError("invalid_input", "Only clips on video tracks have a picture to animate.");
          const asset = requireAsset(draft, clip.assetId);
          const from = ticks(args.start);
          const to = args.end === undefined ? clip.duration : Math.min(clip.duration, ticks(args.end));
          if (to <= from) throw new StudioError("invalid_input", "The move must end after it starts, inside the clip.", `The clip is ${sec(clip.duration)} s long.`);
          const canvas = { width: draft.settings.width, height: draft.settings.height };
          const s0 = clip.transform.scale;
          const ox = clip.transform.offsetX;
          const oy = clip.transform.offsetY;
          const kf = (a: number, b: number) => [
            { at: from, value: a, interpolation: args.easing },
            { at: to, value: b, interpolation: "linear" as const }
          ];
          removeKeyframes(draft, clip.id, "scale");
          removeKeyframes(draft, clip.id, "offset_x");
          removeKeyframes(draft, clip.id, "offset_y");
          let detail: Record<string, unknown>;
          if (args.motion === "zoom_in" || args.motion === "zoom_out") {
            const big = clampKeyframeValue("scale", s0 * (1 + args.amount));
            setKeyframes(draft, clip.id, "scale", args.motion === "zoom_in" ? kf(s0, big) : kf(big, s0));
            detail = { scale: args.motion === "zoom_in" ? [s0, big] : [big, s0] };
          } else {
            const big = clampKeyframeValue("scale", s0 * (1 + args.amount));
            const size = fittedSize(clip, asset, canvas, big);
            const horizontal = args.motion === "pan_left" || args.motion === "pan_right";
            const overflow = horizontal ? (size.width - canvas.width) / 2 : (size.height - canvas.height) / 2;
            // A picture that does not fill the frame still moves, by its own enlargement.
            const range = Math.round(overflow > 4 ? overflow * 0.98 : ((horizontal ? size.width : size.height) * args.amount) / 2);
            setKeyframes(draft, clip.id, "scale", [{ at: from, value: big, interpolation: "linear" }]);
            // Picture moves opposite to the view: panning left shows more of the left, so the picture moves right.
            const [a, b] = args.motion === "pan_left" || args.motion === "pan_up" ? [-range, range] : [range, -range];
            const base = horizontal ? ox : oy;
            setKeyframes(draft, clip.id, horizontal ? "offset_x" : "offset_y", kf(clampKeyframeValue("offset_x", base + a), clampKeyframeValue("offset_x", base + b)));
            detail = { scale: big, [horizontal ? "offset_x" : "offset_y"]: [base + a, base + b], picture_size: size, ...(overflow <= 4 ? { note: "The picture does not fill the frame, so it moves within the frame (edges may show)." } : {}) };
          }
          return detail;
        });
        return { data: clipResult(out.project, args.clip_id, out.warnings, { motion: args.motion, ...out.result, next_step: "Check with render_frame at the start and end of the move, or preview_project." }) };
      })
  );

  server.registerTool(
    "speed_ramp",
    {
      title: "Speed ramp",
      description: `Change a clip's speed gradually: from its current speed to to_speed over a stretch of the clip, then stay at to_speed. Built as "steps" constant-speed pieces of equal source length (a stepped ramp, not a continuous time curve), grouped together; each stays an ordinary editable clip. Audio keeps its pitch per piece. Later clips on the same track ripple; other tracks do not move, so check sync with linked audio on other tracks. Example: speed up to 4x over 1 s starting 2 s in: {clip_id, start: 2, length: 1, to_speed: 4}. Ramp back down by calling it again on the last piece.`,
      inputSchema: z.strictObject({
        project_id: ProjectId,
        clip_id: ClipId,
        to_speed: z.number().min(0.1).max(16),
        start: Seconds("Clip-relative time where the ramp begins").default(0),
        length: z.number().positive().max(600).default(1).describe("Length of the ramp in the clip's current timing (seconds)"),
        steps: z.number().int().min(2).max(24).default(8),
        easing: z.enum(["linear", "ease_in_out"]).default("ease_in_out"),
        expected_revision: ExpectedRevision
      }),
      annotations: EDIT
    },
    async (args) =>
      respond(async () => {
        const out = await change(args.project_id, `Speed ramp to ${args.to_speed}x`, args.expected_revision, (draft, tools) =>
          speedRamp(draft, tools.ctx, args.clip_id, { at: ticks(args.start), length: ticks(args.length), toSpeed: args.to_speed, steps: args.steps, easing: args.easing }).map((c) => c.id)
        );
        const pieces = out.result.map((id) => requireClip(out.project, id).clip);
        return {
          data: {
            project_id: out.project.id,
            revision: out.project.revision,
            pieces: pieces.map((c) => ({ clip_id: c.id, start: sec(c.start), end: sec(c.start + c.duration), speed: Number((c.speed.num / c.speed.den).toFixed(3)) })),
            group_id: pieces[0]?.groupId,
            ...(out.warnings.length ? { warnings: out.warnings } : {})
          }
        };
      })
  );

  server.registerTool(
    "track_motion",
    {
      title: "Track motion",
      description: `Follow a region of a clip's picture through the clip (template matching on small greyscale frames, forward and backward from "at"). Give the region as a box in canvas pixels as it appears at timeline time "at" (look at render_frame first).
Stores a motion_track analysis (box per sample in source pixels, with match confidence; measured) and returns a sheet of frames with the tracked box drawn, to check by eye. With attach_clip_id, another clip (a label, blur patch, arrow, sticker) gets offset_x/offset_y keyframes so it moves with the region, keeping its current position relative to it at "at".
Limits: it follows a patch of texture, not an object: big changes of size, rotation, fast blur or occlusion make it stop (it reports where) instead of guessing. The tracked clip must not be rotated by quarter turns.`,
      inputSchema: z.strictObject({
        project_id: ProjectId,
        clip_id: ClipId.describe("Clip whose picture contains the region"),
        at: Seconds("Timeline time the box refers to (default: the clip's start)").optional(),
        box: z
          .strictObject({ x: z.number(), y: z.number(), width: z.number().positive(), height: z.number().positive() })
          .describe("Region in canvas pixels at time `at`: left, top, width, height"),
        fps: z.number().min(2).max(60).default(15).describe("Samples per second of source"),
        min_confidence: z.number().min(0.2).max(0.95).default(0.5).describe("Stop when the best match is weaker than this (normalised cross-correlation)"),
        attach_clip_id: z.string().max(64).optional().describe("Clip to move along with the region"),
        expected_revision: ExpectedRevision,
        wait_seconds: WaitSeconds
      }),
      annotations: EDIT
    },
    async (args, ctx) =>
      respond(async () => {
        const project = await store.load(args.project_id);
        checkRevision(project, args.expected_revision);
        const { clip, track } = requireClip(project, args.clip_id);
        if (track.kind !== "video") throw new StudioError("invalid_input", "Track a clip on a video track.");
        const asset = requireOnline(requireAsset(project, clip.assetId));
        if (!asset.media.hasVideo || asset.media.isStillImage) throw new StudioError("invalid_input", `"${asset.name}" is a still image: nothing moves in it.`);
        if (clip.transform.rotation !== 0) throw new StudioError("unsupported", "Tracking a clip rotated by quarter turns is not supported.", "Track it before rotating, or rotate the source.");
        const src = sourceFrameSize(asset);
        if (!src) throw new StudioError("invalid_input", `"${asset.name}" has no picture size.`);
        if (args.attach_clip_id) {
          if (args.attach_clip_id === clip.id) throw new StudioError("invalid_input", "attach_clip_id must be another clip.");
          requireClip(project, args.attach_clip_id);
        }
        const atTicks = args.at === undefined ? clip.start : ticks(args.at);
        if (atTicks < clip.start || atTicks >= clip.start + clip.duration) throw new StudioError("invalid_input", "at must fall inside the clip.", `The clip spans ${sec(clip.start)}–${sec(clip.start + clip.duration)} s.`);
        const canvas = { width: project.settings.width, height: project.settings.height };
        const local = atTicks - clip.start;
        const speed = clip.speed.num / clip.speed.den;
        const toSourceSeconds = (timelineLocal: number) => (clip.sourceIn + timelineLocal * speed) / TICKS_PER_SECOND;
        const a = canvasToSource(clip, asset, canvas, local, { x: args.box.x, y: args.box.y });
        const b = canvasToSource(clip, asset, canvas, local, { x: args.box.x + args.box.width, y: args.box.y + args.box.height });
        const box = { x: Math.max(0, Math.min(a.x, b.x)), y: Math.max(0, Math.min(a.y, b.y)), width: Math.abs(b.x - a.x), height: Math.abs(b.y - a.y) };
        box.width = Math.min(box.width, src.width - box.x);
        box.height = Math.min(box.height, src.height - box.y);
        if (box.width < 4 || box.height < 4) throw new StudioError("invalid_input", "The box does not cover enough of the clip's picture.", "Check the box against render_frame at that time.");

        const job = jobs.submit(
          "analysis",
          `Track motion in ${asset.name}`,
          async (jctx) => {
            const sourceStart = clip.sourceIn / TICKS_PER_SECOND;
            const sourceEnd = toSourceSeconds(clip.duration);
            const atSource = toSourceSeconds(local);
            const tracked = await trackRegion(ffmpeg, asset.path, src, {
              at: atSource,
              start: sourceStart,
              end: sourceEnd,
              box,
              fps: args.fps,
              minConfidence: args.min_confidence,
              signal: jctx.signal,
              onProgress: (f) => jctx.progress(0.85 * f, "Tracking")
            });
            const { samples } = tracked;
            const toTicks = (s: number) => Math.max(0, Math.round(s * TICKS_PER_SECOND));
            const result: AnalysisResult = {
              id: randomId("analysis"),
              projectId: project.id,
              assetId: asset.id,
              kind: "motion_track",
              provenance: "measured",
              createdAt: new Date().toISOString(),
              parameters: { clipId: clip.id, fps: args.fps, minConfidence: args.min_confidence, atSource: Number(atSource.toFixed(3)) },
              tool: { name: "template-ncc", version: "1" },
              segments: samples.map((s) => ({ start: toTicks(s.time), end: toTicks(s.time + 1 / args.fps), confidence: Number(s.confidence.toFixed(3)), box: s.box })),
              summary: {
                samples: samples.length,
                lostForwardAt: tracked.lostForward ?? null,
                lostBackwardAt: tracked.lostBackward ?? null,
                meanConfidence: Number((samples.reduce((acc, s) => acc + s.confidence, 0) / Math.max(1, samples.length)).toFixed(3))
              }
            };
            await store.saveAnalysis(result);

            let attached: Record<string, unknown> | undefined;
            if (args.attach_clip_id) {
              jctx.progress(0.88, "Writing keyframes");
              const attachId = args.attach_clip_id;
              const out = await store.mutate(project.id, "Attach to motion track", (draft) => {
                const tracker = requireClip(draft, clip.id).clip;
                const target = requireClip(draft, attachId).clip;
                const centre = (s: (typeof samples)[number], timelineLocal: number) =>
                  sourceToCanvas(tracker, asset, canvas, timelineLocal, { x: s.box.x + s.box.width / 2, y: s.box.y + s.box.height / 2 });
                const localOf = (s: (typeof samples)[number]) => Math.round((s.time * TICKS_PER_SECOND - tracker.sourceIn) / speed);
                const ref = samples.reduce((best, s) => (Math.abs(s.time - atSource) < Math.abs(best.time - atSource) ? s : best), samples[0]!);
                const p0 = centre(ref, localOf(ref));
                const targetLocalAt = atTicks - target.start;
                const base = {
                  x: transformValueAt(target, "offset_x", Math.max(0, Math.min(target.duration, targetLocalAt))),
                  y: transformValueAt(target, "offset_y", Math.max(0, Math.min(target.duration, targetLocalAt)))
                };
                const xs: Array<{ at: number; value: number }> = [];
                const ys: Array<{ at: number; value: number }> = [];
                for (const s of samples) {
                  const trackerLocal = localOf(s);
                  const timeline = tracker.start + trackerLocal;
                  const tLocal = timeline - target.start;
                  if (tLocal < 0 || tLocal > target.duration) continue;
                  const p = centre(s, trackerLocal);
                  xs.push({ at: tLocal, value: clampKeyframeValue("offset_x", base.x + p.x - p0.x) });
                  ys.push({ at: tLocal, value: clampKeyframeValue("offset_y", base.y + p.y - p0.y) });
                }
                if (xs.length < 2) throw new StudioError("invalid_input", "The tracked region and the attached clip do not overlap in time.", "Place the attached clip over the tracked clip's time range.");
                let tolerance = 0.75;
                let sx = simplifyPoints(xs, tolerance);
                let sy = simplifyPoints(ys, tolerance);
                while ((sx.length > 400 || sy.length > 400) && tolerance < 20) {
                  tolerance *= 2;
                  sx = simplifyPoints(xs, tolerance);
                  sy = simplifyPoints(ys, tolerance);
                }
                setKeyframes(draft, target.id, "offset_x", sx.map((p) => ({ ...p, interpolation: "linear" as const })));
                setKeyframes(draft, target.id, "offset_y", sy.map((p) => ({ ...p, interpolation: "linear" as const })));
                return { clip_id: target.id, keyframes: { offset_x: sx.length, offset_y: sy.length }, follows_from: sec(target.start + xs[0]!.at), follows_to: sec(target.start + xs[xs.length - 1]!.at) };
              });
              attached = { ...out.result, revision: out.project.revision };
            }

            jctx.progress(0.92, "Drawing the track sheet");
            const shownCount = Math.min(6, samples.length);
            const shown = Array.from({ length: shownCount }, (_, i) => samples[Math.round((i * (samples.length - 1)) / Math.max(1, shownCount - 1))]!);
            const latest = await store.load(project.id);
            const sheetPath = await outputPath(studio, latest, { kind: "frames", baseName: `${latest.name}-track`, extension: "jpg" });
            const sheet = await boxSheet(
              ffmpeg,
              shown.map((s) => ({ file: asset.path, at: s.time, box: s.box, sourceWidth: src.width })),
              sheetPath,
              { columns: 3, tileWidth: 400, signal: jctx.signal }
            );
            const timelineOf = (sourceSeconds: number) => sec(clip.start + Math.round((sourceSeconds * TICKS_PER_SECOND - clip.sourceIn) / speed));
            return {
              analysis_id: result.id,
              asset_id: asset.id,
              provenance: "measured",
              samples: samples.length,
              tracked_from: samples.length ? timelineOf(samples[0]!.time) : null,
              tracked_to: samples.length ? timelineOf(samples[samples.length - 1]!.time) : null,
              mean_confidence: result.summary.meanConfidence,
              ...(tracked.lostForward !== undefined ? { lost_forward_at: timelineOf(tracked.lostForward) } : {}),
              ...(tracked.lostBackward !== undefined ? { lost_backward_at: timelineOf(tracked.lostBackward) } : {}),
              source_box_at_start: { x: Math.round(box.x), y: Math.round(box.y), width: Math.round(box.width), height: Math.round(box.height) },
              ...(attached ? { attached } : {}),
              track_sheet: { path: sheet.output, frames: sheet.tiles, note: "Yellow box = tracked region at evenly spaced times. Check it follows the right thing before relying on it." },
              basis: "Template matching (normalised cross-correlation) is a measurement of where the patch's pixels moved; whether that is the object you meant is for you to check on the sheet."
            };
          },
          { projectId: project.id, params: { clipId: clip.id } }
        );
        const record = await waitForJob(jobs, job.id, args.wait_seconds, ctx.mcpReq.signal);
        const sheet = (record.result as { track_sheet?: { path: string } } | undefined)?.track_sheet?.path;
        return { data: jobView(record), ...(sheet ? { images: [{ path: sheet }] } : {}) };
      })
  );
};
