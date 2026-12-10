import * as z from "zod/v4";
import { StudioError } from "@video-studio/core";
import { boxSheet } from "@video-studio/media-engine";
import { COCO_CLASSES, type DetectKind, type DetectSample, type Detection, detectInFile, labelRanges, loadRuntime } from "@video-studio/onnx-detect";
import type { AnalysisResult } from "@video-studio/project-schema";
import { randomId, requireAsset, sourceFrameSize, sourceRangeToTimeline } from "@video-studio/timeline";
import { engineStatus } from "../engines.js";
import type { Studio } from "../studio.js";
import { Seconds, WaitSeconds, jobView, respond, sec, ticks, waitForJob } from "../util.js";
import { ProjectId } from "./project.js";
import { EDIT, type ToolModule, outputPath, requireOnline } from "./shared.js";

const AssetId = z.string().min(1).max(64).describe('Asset id, e.g. "asset_ab12cd34ef56"');
const LABELS = new Set<string>(COCO_CLASSES);

const NOTE =
  "Detections are a model's interpretation (provenance ai_interpretation): small, blurred, partly hidden or unusual objects are missed, and lookalikes are mislabelled. Faces are located, never identified. Boxes are in source pixels. Look at the detection sheet before cutting on them.";

const round2 = (n: number) => Math.round(n * 100) / 100;

/** Sample times: every `interval` from start to end, widened so there are at most maxSamples. */
export function sampleTimes(start: number, end: number, interval: number, maxSamples: number): { times: number[]; interval: number } {
  const span = Math.max(0, end - start);
  let step = interval;
  if (span / step + 1 > maxSamples) step = span / Math.max(1, maxSamples - 1);
  const times: number[] = [];
  for (let t = start; t < end - 1e-6 && times.length < maxSamples; t += step) times.push(Math.round(t * 1000) / 1000);
  if (times.length === 0) times.push(start);
  return { times, interval: step };
}

function toSegments(samples: readonly DetectSample[], kind: DetectKind, interval: number, endSeconds: number): AnalysisResult["segments"] {
  return samples.flatMap((s) =>
    s[kind].map((d) => ({
      start: ticks(s.time),
      end: ticks(Math.min(endSeconds, s.time + interval)),
      confidence: d.score,
      label: d.label,
      box: { x: d.box.x, y: d.box.y, width: d.box.width, height: d.box.height }
    }))
  );
}

export const detectionTools: ToolModule = (server, studio: Studio) => {
  const { store, jobs, ffmpeg, config } = studio;

  server.registerTool(
    "detect_objects",
    {
      title: "Detect objects and faces",
      description: `Find objects (80 COCO categories: person, car, laptop, cell phone, dog, cup, ...) and faces in a video or image with optional local ONNX models: a YOLOX export (Apache-2.0) for objects, OpenCV Zoo YuNet (MIT) for faces. Frames are sampled every interval_seconds. Runs as a job and stores an "objects" and/or "faces" analysis (one segment per detection: label, confidence, box in source pixels), returns when and how long each label is visible, how many faces at most, and a detection sheet (boxes drawn: yellow objects, cyan faces) to check. search_video_content finds the labels afterwards.

Needs ONNX Runtime and at least one model (npm run setup:detection); list_capabilities section analysis says what is available. ${NOTE}
Example: {project_id, asset_id, find: ["faces"], interval_seconds: 0.5}. With labels: {project_id, asset_id, labels: ["laptop", "cell phone"]}.`,
      inputSchema: z.strictObject({
        project_id: ProjectId,
        asset_id: AssetId,
        find: z.array(z.enum(["objects", "faces"])).min(1).max(2).optional().describe("Default: every kind whose model is installed"),
        labels: z.array(z.string().min(1).max(32)).min(1).max(80).optional().describe('Only these object categories (COCO names, e.g. "person", "laptop")'),
        interval_seconds: z.number().min(0.1).max(60).default(1).describe("Time between sampled frames"),
        start: Seconds("Source range start").optional(),
        end: Seconds("Source range end").optional(),
        max_samples: z.number().int().min(1).max(2000).default(300).describe("The interval is widened to stay under this"),
        min_score: z.number().min(0.05).max(0.99).default(0.4).describe("Objects: lowest confidence kept"),
        min_face_score: z.number().min(0.05).max(0.99).default(0.6).describe("Faces: lowest confidence kept"),
        max_per_frame: z.number().int().min(1).max(100).default(30),
        include_image: z.boolean().default(true).describe("Attach the detection sheet"),
        wait_seconds: WaitSeconds
      }),
      annotations: EDIT
    },
    async (args, ctx) =>
      respond(async () => {
        const status = (await engineStatus(studio)).detection;
        if (!status.available) throw new StudioError("dependency_missing", `Detection is not available: ${status.reason}`, status.hint);
        const find: DetectKind[] = args.find ? [...new Set(args.find)] : status.kinds;
        const missing = find.filter((k) => !status.kinds.includes(k));
        if (missing.length) {
          throw new StudioError("dependency_missing", `No usable ${missing.join(" or ")} model is configured (available: ${status.kinds.join(", ") || "none"}).`, `Set engines.detection.${missing[0] === "objects" ? "objectModel" : "faceModel"}; npm run setup:detection can download one.`);
        }
        const unknownLabels = (args.labels ?? []).filter((l) => !LABELS.has(l));
        if (unknownLabels.length) throw new StudioError("invalid_input", `Unknown object categories: ${unknownLabels.join(", ")}.`, `The model knows the 80 COCO categories: ${COCO_CLASSES.join(", ")}.`);
        if (args.labels && !find.includes("objects")) throw new StudioError("invalid_input", "labels filter objects, but objects are not being detected.");

        const project = await store.load(args.project_id);
        const asset = requireOnline(requireAsset(project, args.asset_id));
        const src = sourceFrameSize(asset);
        if (!asset.media.hasVideo || !src) throw new StudioError("unsupported", `"${asset.name}" has no picture to look at.`);
        const still = asset.kind === "image" || asset.media.isStillImage;
        const duration = sec(asset.media.durationTicks);
        const start = still ? 0 : (args.start ?? 0);
        const end = still ? 0 : Math.min(args.end ?? duration, duration);
        if (!still && end <= start) throw new StudioError("invalid_input", "end must be after start, inside the asset.", `The asset is ${duration} s long.`);
        const plan = still ? { times: [0], interval: 0 } : sampleTimes(start, end, args.interval_seconds, args.max_samples);
        const sheetPath = await outputPath(studio, project, { kind: "frames", baseName: `${project.name}-detections`, extension: "jpg" });

        const job = jobs.submit(
          "analysis",
          `Detect ${find.join(" and ")} in ${asset.name}`,
          async (jctx) => {
            const runtime = loadRuntime(config.engines.detection.runtimeDir);
            const run = await detectInFile(ffmpeg, runtime, config.engines.detection, asset.path, {
              kinds: find,
              times: plan.times,
              source: src,
              stillImage: still,
              minScore: { objects: args.min_score, faces: args.min_face_score },
              ...(args.labels ? { labels: args.labels } : {}),
              maxPerFrame: args.max_per_frame,
              signal: jctx.signal,
              onProgress: (f, m) => jctx.progress(f * 0.9, m)
            });
            const coverEnd = still ? 0 : end;
            const span = still ? 0 : plan.interval;
            const result: Record<string, unknown> = {
              asset_id: asset.id,
              provenance: "ai_interpretation",
              samples: run.samples.length,
              ...(still ? {} : { interval_seconds: round2(plan.interval), range: { start: round2(start), end: round2(end) } }),
              models: run.models.map((m) => ({ kind: m.kind, file: m.file.split(/[\\/]/).pop(), input: m.input, license: m.license, ...(m.attribution ? { attribution: m.attribution } : {}) })),
              runtime: run.runtime
            };
            const timelineOf = (s: number, e: number) =>
              sourceRangeToTimeline(project, asset.id, ticks(s), Math.max(ticks(e), ticks(s) + 1))
                .slice(0, 3)
                .map((x) => ({ clip_id: x.clipId, start: sec(x.start), end: sec(x.end) }));
            for (const kind of find) {
              const model = run.models.find((m) => m.kind === kind)!;
              const perSample = run.samples.map((s) => ({ time: s.time, detections: s[kind] }));
              const ranges = still ? [] : labelRanges(perSample, plan.interval).map((r) => ({ ...r, end: Math.min(r.end, coverEnd) }));
              const counts = new Map<string, { frames: number; detections: number; best: number }>();
              for (const s of perSample) {
                const seen = new Set<string>();
                for (const d of s.detections) {
                  const c = counts.get(d.label) ?? { frames: 0, detections: 0, best: 0 };
                  c.detections++;
                  c.best = Math.max(c.best, d.score);
                  if (!seen.has(d.label)) c.frames++;
                  seen.add(d.label);
                  counts.set(d.label, c);
                }
              }
              const labels = [...counts.entries()].sort((a, b) => b[1].frames - a[1].frames).slice(0, 40);
              const segments = toSegments(run.samples, kind, span, coverEnd);
              const analysis: AnalysisResult = {
                id: randomId("analysis"),
                projectId: project.id,
                assetId: asset.id,
                kind,
                provenance: "ai_interpretation",
                createdAt: new Date().toISOString(),
                parameters: {
                  interval_seconds: round2(plan.interval),
                  range_start: ticks(start),
                  range_end: ticks(end),
                  min_score: kind === "objects" ? args.min_score : args.min_face_score,
                  ...(args.labels && kind === "objects" ? { labels: args.labels.join(",") } : {})
                },
                tool: { name: "onnxruntime-node", version: `${run.runtime}; ${model.family} ${model.input}`.slice(0, 200) },
                segments,
                summary: {
                  samples: run.samples.length,
                  frames_with_detections: perSample.filter((s) => s.detections.length > 0).length,
                  max_per_frame: Math.max(0, ...perSample.map((s) => s.detections.length)),
                  labels: labels.map(([l, c]) => `${l}:${c.frames}`).join(", ").slice(0, 1000),
                  model: `${model.file.split(/[\\/]/).pop()} (${model.license})`.slice(0, 300),
                  note: kind === "faces" ? "Face locations from a model; no identities." : "Object labels from a model (COCO categories)."
                }
              };
              await store.saveAnalysis(analysis);
              result[kind] = {
                analysis_id: analysis.id,
                detections: segments.length,
                frames_with_detections: analysis.summary.frames_with_detections,
                max_per_frame: analysis.summary.max_per_frame,
                labels: labels.map(([label, c]) => ({
                  label,
                  frames: c.frames,
                  seconds_visible: still ? undefined : round2(c.frames * plan.interval),
                  best_score: round2(c.best)
                })),
                ...(still
                  ? {}
                  : {
                      visible: ranges.slice(0, 40).map((r) => ({
                        label: r.label,
                        source_start: round2(r.start),
                        source_end: round2(r.end),
                        max_count: r.maxCount,
                        best_score: round2(r.maxScore),
                        timeline: timelineOf(r.start, r.end)
                      })),
                      ...(ranges.length > 40 ? { visible_truncated: `Showing 40 of ${ranges.length} ranges; get_analysis has every detection.` } : {})
                    })
              };
            }
            jctx.progress(0.92, "Drawing the detection sheet");
            const busiest = [...run.samples]
              .map((s) => ({ s, n: s.objects.length + s.faces.length }))
              .filter((x) => x.n > 0)
              .sort((a, b) => b.n - a.n || a.s.time - b.s.time)
              .slice(0, 9)
              .map((x) => x.s)
              .sort((a, b) => a.time - b.time);
            const shown = busiest.length ? busiest : run.samples.filter((_, i, all) => i % Math.max(1, Math.ceil(all.length / 6)) === 0).slice(0, 6);
            const colored = (list: readonly Detection[], color: string) => list.map((d) => ({ box: d.box, color }));
            const sheet = await boxSheet(
              ffmpeg,
              shown.map((s) => ({ file: asset.path, at: s.time, sourceWidth: src.width, sourceHeight: src.height, stillImage: still, boxes: [...colored(s.objects, "yellow@0.9"), ...colored(s.faces, "cyan@0.9")] })),
              sheetPath,
              { columns: 3, tileWidth: 400, signal: jctx.signal }
            );
            result.detection_sheet = {
              path: sheet.output,
              frames_at: shown.map((s) => round2(s.time)),
              note: busiest.length ? "Frames with the most detections, in time order. Yellow: objects, cyan: faces." : "Nothing was detected; evenly spaced sample frames are shown so you can see what the model looked at."
            };
            result.note = NOTE;
            return result;
          },
          { projectId: project.id, params: { assetId: asset.id } }
        );
        const record = await waitForJob(jobs, job.id, args.wait_seconds, ctx.mcpReq.signal);
        const sheet = (record.result as { detection_sheet?: { path: string } } | undefined)?.detection_sheet?.path;
        return { data: jobView(record), ...(args.include_image && sheet ? { images: [{ path: sheet }] } : {}) };
      })
  );
};
