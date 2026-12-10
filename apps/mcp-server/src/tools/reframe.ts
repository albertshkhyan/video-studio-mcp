import * as z from "zod/v4";
import { type ReframeAspect, type ReframePiece, coverFraming, reframeCanvas, reframePieces } from "@video-studio/edit-planner";
import { bestWindow, columnSaliency, cropMapSheet } from "@video-studio/media-engine";
import { type Asset, TICKS_PER_SECOND } from "@video-studio/project-schema";
import { setKeyframes, simplifyPoints, smoothValues, splitClip } from "@video-studio/timeline";
import type { Studio } from "../studio.js";
import { WaitSeconds, jobView, respond, sec, waitForJob } from "../util.js";
import { ProjectId } from "./project.js";
import { EDIT, type ToolModule, outputPath, preflightAssets, runAnalysis } from "./shared.js";

const MAX_SHOWN = 24;

interface Decision {
  piece: ReframePiece;
  asset: Asset;
  framing: ReturnType<typeof coverFraming>;
  confidence: number | undefined;
  centred: boolean;
  motion: number | undefined;
  /** Following crop: offset_x per clip-local time (ticks from the piece start). */
  path?: Array<{ at: number; value: number }>;
}

/** Fastest the following crop may travel, as a share of the source width per second. */
const MAX_PAN_SPEED = 0.3;

export const reframeTools: ToolModule = (server, studio: Studio) => {
  const { store, jobs, ffmpeg } = studio;

  server.registerTool(
    "reframe_video",
    {
      title: "Reframe to vertical or square",
      description: `Make a copy of the project on a narrower canvas (9:16, 4:5 or 1:1) and choose a crop for every shot of its full-frame clips. The original project is not changed.

How: clips are split at detected scene cuts; each shot is sampled at three times and scored column by column for detail and motion (measured), and the crop window holding the most of it is kept, unless moving off-centre gains less than min_gain (then it stays centred). Choosing that window as "the subject" is a heuristic: faces, text and the speaker are not recognised. By default one fixed crop per shot; with motion "follow" the interest is measured every follow_interval seconds and the crop pans within the shot (smoothed, speed-limited, eased offset_x keyframes), staying put when the interest hardly moves.
Returns the new project id, each shot's crop (offset_x in project pixels, kept share of the width, confidence) and a crop map (each shot's source frame with the kept window outlined) to check by eye. Adjust a shot with update_clip transform.offset_x on the copy. Scaled or offset overlays, rotated clips and captions are left as they are and listed: restyle captions with apply_caption_style.
Example: {project_id, aspect: "9:16"}.`,
      inputSchema: z.strictObject({
        project_id: ProjectId,
        aspect: z.enum(["9:16", "4:5", "1:1"]).default("9:16"),
        name: z.string().min(1).max(200).optional().describe("Name of the reframed copy (default: original name + aspect)"),
        framing: z.enum(["auto", "center"]).default("auto").describe("auto: per-shot saliency; center: plain centre crop"),
        min_gain: z.number().min(0).max(0.5).default(0.05).describe("auto: leave a shot centred unless an off-centre window holds this much more of the measured interest"),
        min_shot_seconds: z.number().min(0.2).max(60).default(1).describe("Ignore scene cuts that would make shots shorter than this"),
        motion: z.enum(["static", "follow"]).default("static").describe("static: one crop per shot; follow: the crop pans within a shot to keep the measured interest in frame"),
        follow_interval: z.number().min(0.2).max(5).default(0.5).describe("follow: seconds between measurements"),
        wait_seconds: WaitSeconds
      }),
      annotations: EDIT
    },
    async (args, ctx) =>
      respond(async () => {
        const source = await preflightAssets(studio, args.project_id);
        const canvas = reframeCanvas(source, args.aspect as ReframeAspect);
        const job = jobs.submit(
          "analysis",
          `Reframe ${source.name} to ${args.aspect}`,
          async (jctx) => {
            const copy = await store.duplicate(source.id, args.name ?? `${source.name} (${args.aspect})`);
            // Scene cuts decide where crops may change (the copy starts without analyses).
            const videoAssets = [...new Set(copy.tracks.filter((t) => t.kind === "video").flatMap((t) => t.clips.map((c) => c.assetId)))]
              .map((id) => copy.assets.find((a) => a.id === id)!)
              .filter((a) => a && a.status === "online" && a.media.hasVideo && !a.media.isStillImage);
            const analysesRun: string[] = [];
            if (args.framing === "auto") {
              for (const [i, asset] of videoAssets.entries()) {
                jctx.progress((0.3 * i) / Math.max(1, videoAssets.length), `Finding shots in ${asset.name}`);
                analysesRun.push((await runAnalysis(studio, copy.id, asset.id, "scenes", {}, { signal: jctx.signal })).id);
              }
            }
            const { pieces, skipped } = reframePieces(copy, await store.listAnalyses(copy.id, { kind: "scenes" }), { minShotSeconds: args.min_shot_seconds });

            const decisions: Decision[] = [];
            for (const [i, piece] of pieces.entries()) {
              jctx.progress(0.3 + (0.6 * i) / Math.max(1, pieces.length), `Framing shot ${i + 1} of ${pieces.length}`);
              const asset = copy.assets.find((a) => a.id === piece.assetId)!;
              const full = coverFraming({ width: piece.sourceWidth, height: piece.sourceHeight }, canvas, 0.5);
              let center = 0.5;
              let confidence: number | undefined;
              let centred = true;
              let motion: number | undefined;
              if (args.framing === "auto") {
                const span = Math.max(0, piece.sourceEnd - piece.sourceStart - 0.25);
                const times = piece.still ? [0] : [0.2, 0.5, 0.8].map((f) => piece.sourceStart + span * f);
                const sal = await columnSaliency(ffmpeg, asset.path, { width: piece.sourceWidth, height: piece.sourceHeight }, times, jctx.signal);
                const win = bestWindow(sal.weights, full.windowFraction, args.min_gain);
                center = win.center;
                centred = win.centred;
                confidence = Number(win.share.toFixed(3));
                motion = Number(sal.motionShare.toFixed(2));
              }
              const framing = coverFraming({ width: piece.sourceWidth, height: piece.sourceHeight }, canvas, center);
              const decision: Decision = { piece, asset, framing, confidence, centred, motion };
              const span = piece.sourceEnd - piece.sourceStart;
              if (args.framing === "auto" && args.motion === "follow" && !piece.still && span >= 1.5) {
                const count = Math.max(3, Math.min(120, Math.round(span / args.follow_interval) + 1));
                const times = Array.from({ length: count }, (_, k) => piece.sourceStart + 0.05 + ((span - 0.3) * k) / (count - 1));
                const centers: number[] = [];
                for (const at of times) {
                  const sal = await columnSaliency(ffmpeg, asset.path, { width: piece.sourceWidth, height: piece.sourceHeight }, [at], jctx.signal);
                  centers.push(bestWindow(sal.weights, full.windowFraction, args.min_gain).center);
                }
                // Smooth, then cap the pan speed so the crop moves like a camera operator, not a jitter.
                const smooth = smoothValues(centers, 1);
                const step = (span - 0.3) / (count - 1);
                for (let k = 1; k < smooth.length; k++) {
                  const limit = MAX_PAN_SPEED * step;
                  smooth[k] = Math.max(smooth[k - 1]! - limit, Math.min(smooth[k - 1]! + limit, smooth[k]!));
                }
                if (Math.max(...smooth) - Math.min(...smooth) >= 0.04) {
                  const perTick = (piece.end - piece.start) / (span * TICKS_PER_SECOND);
                  const points = smooth.map((c, k) => ({
                    at: Math.max(0, Math.min(piece.end - piece.start, Math.round((times[k]! - piece.sourceStart) * TICKS_PER_SECOND * perTick))),
                    value: coverFraming({ width: piece.sourceWidth, height: piece.sourceHeight }, canvas, c).offsetX
                  }));
                  decision.path = simplifyPoints(points, 4);
                  const mid = smooth[Math.floor(smooth.length / 2)]!;
                  decision.framing = coverFraming({ width: piece.sourceWidth, height: piece.sourceHeight }, canvas, mid);
                }
              }
              decisions.push(decision);
            }

            const out = await store.mutate(copy.id, `Reframe to ${args.aspect}`, (draft, tools) => {
              draft.settings.width = canvas.width;
              draft.settings.height = canvas.height;
              // Split from the last cut backwards so the original clip keeps the first shot.
              const byClip = new Map<string, typeof decisions>();
              for (const d of decisions) byClip.set(d.piece.clipId, [...(byClip.get(d.piece.clipId) ?? []), d]);
              const clipIds: string[] = [];
              for (const [clipId, list] of byClip) {
                const ordered = [...list].sort((a, b) => b.piece.start - a.piece.start);
                const ids: string[] = [];
                for (const d of ordered.slice(0, -1)) ids.unshift(splitClip(draft, tools.ctx, clipId, d.piece.start).right.id);
                ids.unshift(clipId);
                const ascending = [...list].sort((a, b) => a.piece.start - b.piece.start);
                ascending.forEach((d, k) => {
                  const clip = draft.tracks.flatMap((t) => t.clips).find((c) => c.id === ids[k]);
                  if (!clip) return;
                  clip.transform = { ...clip.transform, fit: "cover", scale: 1, offsetX: d.path?.[0]?.value ?? d.framing.offsetX, offsetY: 0 };
                  if (d.path && d.path.length >= 2) {
                    setKeyframes(draft, clip.id, "offset_x", d.path.map((p) => ({ at: Math.min(p.at, clip.duration), value: p.value, interpolation: "ease_in_out" as const })));
                  }
                  clipIds.push(clip.id);
                });
              }
              return clipIds;
            });

            jctx.progress(0.92, "Drawing the crop map");
            const sheetPath = await outputPath(studio, out.project, { kind: "frames", baseName: `${out.project.name}-crop-map`, extension: "jpg" });
            const shown = decisions.slice(0, MAX_SHOWN);
            const sheet = shown.length
              ? await cropMapSheet(
                  ffmpeg,
                  shown.map((d) => ({ file: d.asset.path, at: d.piece.still ? 0 : (d.piece.sourceStart + d.piece.sourceEnd) / 2, center: d.framing.center, windowFraction: d.framing.windowFraction })),
                  sheetPath,
                  { columns: 6, tileWidth: 320, signal: jctx.signal }
                )
              : undefined;

            const subtitles = out.project.tracks.filter((t) => t.kind === "subtitle" && t.cues.length > 0);
            return {
              project_id: out.project.id,
              source_project_id: source.id,
              revision: out.project.revision,
              canvas,
              framing: args.framing,
              shots: decisions.map((d, k) => ({
                clip_id: out.result[k],
                start: sec(d.piece.start),
                end: sec(d.piece.end),
                asset_id: d.piece.assetId,
                offset_x: d.framing.offsetX,
                kept_center: Number(d.framing.center.toFixed(3)),
                kept_share_of_width: Number(d.framing.windowFraction.toFixed(3)),
                ...(d.path && d.path.length >= 2 ? { follows: { keyframes: d.path.length, offset_x_range: [Math.min(...d.path.map((p) => p.value)), Math.max(...d.path.map((p) => p.value))] } } : {}),
                ...(d.confidence !== undefined ? { interest_inside: d.confidence, centred_by_rule: d.centred, motion_share: d.motion } : {})
              })),
              basis: args.framing === "auto" ? "Detail and motion per column are measured; picking the window with most of them is a heuristic." : "Plain centre crop.",
              ...(skipped.length ? { left_as_is: skipped.map((s) => ({ clip_id: s.clipId, track_id: s.trackId, reason: s.reason })) } : {}),
              ...(subtitles.length ? { captions: `Caption tracks (${subtitles.map((t) => t.name).join(", ")}) keep their style: run apply_caption_style with a vertical preset, then run_quality_check for the safe area.` } : {}),
              ...(analysesRun.length ? { analyses_run: analysesRun } : {}),
              ...(sheet ? { crop_map: { path: sheet.output, shots_shown: sheet.tiles, note: "Yellow outline = what stays visible. Look at it before trusting the framing." } } : {}),
              next_step: "Look at the crop map, then render_frame on the new project at a few shots. Fix a shot with update_clip {clip_id, transform: {offset_x}} (positive moves the picture right, showing more of its left side)."
            };
          },
          { projectId: source.id, params: { aspect: args.aspect, framing: args.framing, motion: args.motion } }
        );
        const record = await waitForJob(jobs, job.id, args.wait_seconds, ctx.mcpReq.signal);
        const sheet = (record.result as { crop_map?: { path: string } } | undefined)?.crop_map?.path;
        return { data: jobView(record), ...(sheet ? { images: [{ path: sheet }] } : {}) };
      })
  );
};
