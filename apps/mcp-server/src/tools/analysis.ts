import * as z from "zod/v4";
import { StudioError } from "@video-studio/core";
import type { AnalysisKind, AnalysisResult } from "@video-studio/project-schema";
import { timelineBeats } from "@video-studio/edit-planner";
import { addMarker, requireAsset } from "@video-studio/timeline";
import { WaitSeconds, jobView, respond, waitForJob } from "../util.js";
import { analysisView } from "../views.js";
import { AssetId } from "./media.js";
import { ProjectId } from "./project.js";
import { ANALYSIS_DEFAULTS, type AnalysisParams, EDIT, READ_ONLY, type ToolModule, requireOnline, runAnalysis } from "./shared.js";

const ALL_KINDS = ["silence", "black_frames", "scenes", "frozen_frames", "loudness", "beats", "blurry_frames"] as const;
/** What analyze_video runs when no list is given: beats only make sense for music. */
const DEFAULT_KINDS = ["silence", "black_frames", "scenes", "frozen_frames", "loudness"] as const;
const MAX_BEAT_MARKERS = 500;

export const analysisTools: ToolModule = (server, studio) => {
  const { store, jobs } = studio;

  /** Submit an analysis job for one asset and several kinds; wait briefly for it. */
  async function submit(projectId: string, assetId: string, kinds: readonly AnalysisKind[], params: Partial<Record<AnalysisKind, AnalysisParams>>, wait: number, signal: AbortSignal) {
    const project = await store.load(projectId);
    const asset = requireOnline(requireAsset(project, assetId));
    const job = jobs.submit(
      "analysis",
      `Analyse ${asset.name}: ${kinds.join(", ")}`,
      async (ctx) => {
        const results: AnalysisResult[] = [];
        for (const [i, kind] of kinds.entries()) {
          ctx.progress(i / kinds.length, `Running ${kind}`);
          results.push(
            await runAnalysis(studio, projectId, assetId, kind, params[kind] ?? {}, {
              signal: ctx.signal,
              onProgress: (f) => ctx.progress((i + f) / kinds.length, `Running ${kind}`)
            })
          );
        }
        return { analyses: results.map((r) => analysisView(r, 100)) };
      },
      { projectId, params: { assetId, kinds: [...kinds] } }
    );
    const record = await waitForJob(jobs, job.id, wait, signal);
    return { data: jobView(record) };
  }

  const common = {
    project_id: ProjectId,
    asset_id: AssetId,
    wait_seconds: WaitSeconds
  };

  server.registerTool(
    "analyze_video",
    {
      title: "Analyse video",
      description: `Run several measured analyses on one asset in a background job: silence, black_frames, scenes (shot cuts), frozen_frames, loudness (EBU R128), and on request beats (music tempo and beat times) and blurry_frames.

Results are deterministic FFmpeg measurements with timestamps in source seconds and confidence; they are stored with the project (get_analysis) and used by create_edit_plan. Waits up to wait_seconds; if still running, poll get_render_status with the job_id.
Not available yet (planned, need optional local models): faces, objects, OCR, transcript, semantic search.`,
      inputSchema: z.strictObject({
        ...common,
        analyses: z.array(z.enum(ALL_KINDS)).min(1).default([...DEFAULT_KINDS]).describe("Which analyses to run (default: all but beats)")
      }),
      annotations: EDIT
    },
    async ({ project_id, asset_id, analyses, wait_seconds }, ctx) => respond(() => submit(project_id, asset_id, [...new Set(analyses)], {}, wait_seconds, ctx.mcpReq.signal))
  );

  server.registerTool(
    "detect_silence",
    {
      title: "Detect silence",
      description: "Find silent stretches in an asset's audio (FFmpeg silencedetect). Lower noise_db means only near-total silence counts. Feeds remove_silence / create_edit_plan.",
      inputSchema: z.strictObject({
        ...common,
        noise_db: z.number().min(-90).max(-10).default(ANALYSIS_DEFAULTS.silence.noise_db).describe("Level below which audio counts as silent (dBFS)"),
        min_duration: z.number().min(0.05).max(60).default(ANALYSIS_DEFAULTS.silence.min_duration).describe("Shortest silence to report (seconds)")
      }),
      annotations: EDIT
    },
    async ({ project_id, asset_id, noise_db, min_duration, wait_seconds }, ctx) =>
      respond(() => submit(project_id, asset_id, ["silence"], { silence: { noise_db, min_duration } }, wait_seconds, ctx.mcpReq.signal))
  );

  server.registerTool(
    "detect_scenes",
    {
      title: "Detect scenes",
      description: "Find shot boundaries / scene changes in a video asset (FFmpeg scdet). Each cut has a time and a confidence derived from the change score. Lower threshold finds subtler cuts.",
      inputSchema: z.strictObject({
        ...common,
        threshold: z.number().min(1).max(100).default(ANALYSIS_DEFAULTS.scenes.threshold).describe("Scene-change score threshold (1–100)")
      }),
      annotations: EDIT
    },
    async ({ project_id, asset_id, threshold, wait_seconds }, ctx) => respond(() => submit(project_id, asset_id, ["scenes"], { scenes: { threshold } }, wait_seconds, ctx.mcpReq.signal))
  );

  server.registerTool(
    "detect_black_frames",
    {
      title: "Detect black frames",
      description: "Find stretches of black picture (FFmpeg blackdetect), e.g. gaps, fades or broken recordings.",
      inputSchema: z.strictObject({
        ...common,
        min_duration: z.number().min(0.01).max(60).default(ANALYSIS_DEFAULTS.black_frames.min_duration).describe("Shortest black stretch (seconds)"),
        pixel_threshold: z.number().min(0).max(1).default(ANALYSIS_DEFAULTS.black_frames.pixel_threshold).describe("Luma level a pixel must stay under to count as black (0–1)"),
        picture_threshold: z.number().min(0).max(1).default(ANALYSIS_DEFAULTS.black_frames.picture_threshold).describe("Share of pixels that must be black (0–1)")
      }),
      annotations: EDIT
    },
    async ({ project_id, asset_id, min_duration, pixel_threshold, picture_threshold, wait_seconds }, ctx) =>
      respond(() => submit(project_id, asset_id, ["black_frames"], { black_frames: { min_duration, pixel_threshold, picture_threshold } }, wait_seconds, ctx.mcpReq.signal))
  );

  server.registerTool(
    "detect_frozen_frames",
    {
      title: "Detect frozen frames",
      description: "Find stretches where the picture does not change (FFmpeg freezedetect): stuck recordings, long static screens in screen captures.",
      inputSchema: z.strictObject({
        ...common,
        noise_db: z.number().min(-90).max(-10).default(ANALYSIS_DEFAULTS.frozen_frames.noise_db).describe("Noise tolerance in dB; higher tolerates more change"),
        min_duration: z.number().min(0.1).max(600).default(ANALYSIS_DEFAULTS.frozen_frames.min_duration).describe("Shortest freeze to report (seconds)")
      }),
      annotations: EDIT
    },
    async ({ project_id, asset_id, noise_db, min_duration, wait_seconds }, ctx) =>
      respond(() => submit(project_id, asset_id, ["frozen_frames"], { frozen_frames: { noise_db, min_duration } }, wait_seconds, ctx.mcpReq.signal))
  );

  server.registerTool(
    "detect_beats",
    {
      title: "Detect beats",
      description: `Estimate the tempo (BPM) and beat times of a music asset: spectral-flux onsets, autocorrelation tempo estimate and a dynamic-programming beat tracker. Each beat has a strength (0–1); the summary gives the BPM, a tempo confidence and alternative tempos (half/double time are common ambiguities).

Results are measurements of the audio signal, but the beat grid is an estimate: check it on music with tempo changes or weak percussion. Use with synchronize_to_music to move cuts onto beats. add_markers puts timeline markers on every marker_every-th beat where the music is on the timeline.`,
      inputSchema: z.strictObject({
        ...common,
        min_bpm: z.number().min(30).max(300).default(ANALYSIS_DEFAULTS.beats.min_bpm).describe("Slowest tempo considered"),
        max_bpm: z.number().min(40).max(400).default(ANALYSIS_DEFAULTS.beats.max_bpm).describe("Fastest tempo considered"),
        add_markers: z.boolean().default(false).describe("Add timeline markers at beats (undoable)"),
        marker_every: z.number().int().min(1).max(64).default(4).describe("With add_markers: one marker per this many beats (4 = once per bar in 4/4)")
      }),
      annotations: EDIT
    },
    async ({ project_id, asset_id, min_bpm, max_bpm, add_markers, marker_every, wait_seconds }, ctx) =>
      respond(async () => {
        if (min_bpm >= max_bpm) throw new StudioError("invalid_input", "min_bpm must be below max_bpm.");
        if (max_bpm / min_bpm < 2) throw new StudioError("invalid_input", "The tempo range must span at least a factor of 2 (e.g. 60–120).", "Widen min_bpm / max_bpm.");
        const project = await store.load(project_id);
        const asset = requireOnline(requireAsset(project, asset_id));
        const job = jobs.submit(
          "analysis",
          `Detect beats in ${asset.name}`,
          async (jctx) => {
            const result = await runAnalysis(studio, project_id, asset_id, "beats", { min_bpm, max_bpm }, { signal: jctx.signal, onProgress: (f) => jctx.progress(f * 0.95, "Tracking beats") });
            const out: Record<string, unknown> = { analyses: [analysisView(result, 50)] };
            if (add_markers) {
              const current = await store.load(project_id);
              const points = timelineBeats(current, result, marker_every, 0);
              if (points.length === 0) {
                out.markers = { added: 0, note: "The asset is not on the timeline, so no beat falls on it. Add the music with add_clip and run again." };
              } else {
                const chosen = points.slice(0, MAX_BEAT_MARKERS);
                await store.mutate(project_id, `Add ${chosen.length} beat markers`, (draft, tools) => {
                  chosen.forEach((p, i) => addMarker(draft, tools.ctx, { at: p.at, label: `Beat ${i * marker_every + 1}`, color: "yellow", note: `Strength ${p.strength.toFixed(2)} (analysis ${result.id})` }));
                });
                out.markers = { added: chosen.length, ...(points.length > chosen.length ? { truncated: `Only the first ${MAX_BEAT_MARKERS} of ${points.length} were added.` } : {}) };
              }
            }
            return out;
          },
          { projectId: project_id, params: { assetId: asset_id, kinds: ["beats"] } }
        );
        const record = await waitForJob(jobs, job.id, wait_seconds, ctx.mcpReq.signal);
        return { data: jobView(record) };
      })
  );

  server.registerTool(
    "detect_blurry_frames",
    {
      title: "Detect blurry frames",
      description: `Find out-of-focus or smeared stretches of a video asset (FFmpeg blurdetect on a 360p, 5 fps decode; higher score = blurrier). A stretch is flagged when it is clearly blurrier than the asset's own sharp parts (ratio) and above an absolute floor.
Shallow depth of field, motion blur and plain backgrounds also raise the score: look at the flagged frames (extract_frames) before cutting them.`,
      inputSchema: z.strictObject({
        ...common,
        ratio: z.number().min(1.05).max(3).default(ANALYSIS_DEFAULTS.blurry_frames.ratio).describe("How much blurrier than the asset's sharp baseline counts as blurry"),
        floor: z.number().min(0).max(50).default(ANALYSIS_DEFAULTS.blurry_frames.floor).describe("Absolute score that must also be exceeded (about 5 is sharp at 360p)"),
        min_duration: z.number().min(0.2).max(60).default(ANALYSIS_DEFAULTS.blurry_frames.min_duration).describe("Shortest stretch to report (seconds)")
      }),
      annotations: EDIT
    },
    async ({ project_id, asset_id, ratio, floor, min_duration, wait_seconds }, ctx) =>
      respond(() => submit(project_id, asset_id, ["blurry_frames"], { blurry_frames: { ratio, floor, min_duration } }, wait_seconds, ctx.mcpReq.signal))
  );

  server.registerTool(
    "analyze_audio",
    {
      title: "Analyse audio",
      description: "Audio quality report for an asset: integrated loudness (LUFS), loudness range, true peak (with clipping risk) and silent stretches. Compare against delivery targets (e.g. -14 LUFS / -1 dBTP for social platforms).",
      inputSchema: z.strictObject({ ...common }),
      annotations: EDIT
    },
    async ({ project_id, asset_id, wait_seconds }, ctx) => respond(() => submit(project_id, asset_id, ["loudness", "silence"], {}, wait_seconds, ctx.mcpReq.signal))
  );

  server.registerTool(
    "get_analysis",
    {
      title: "Get analysis",
      description: "Read stored analysis results for a project: one by analysis_id, or the latest per asset/kind with filters.",
      inputSchema: z.strictObject({
        project_id: ProjectId,
        analysis_id: z.string().min(1).max(64).optional(),
        asset_id: AssetId.optional(),
        kind: z.enum(ALL_KINDS).optional(),
        segment_limit: z.number().int().min(0).max(2000).default(200).describe("Maximum segments listed per analysis")
      }),
      annotations: READ_ONLY
    },
    async ({ project_id, analysis_id, asset_id, kind, segment_limit }) =>
      respond(async () => {
        if (analysis_id) return { data: analysisView(await store.getAnalysis(project_id, analysis_id), segment_limit) };
        const list = await store.listAnalyses(project_id, { ...(asset_id ? { assetId: asset_id } : {}), ...(kind ? { kind } : {}) });
        if (list.length === 0) throw new StudioError("not_found", "No stored analyses match.", "Run analyze_video or a detect_* tool first.");
        return { data: { count: list.length, analyses: list.slice(0, 10).map((a) => analysisView(a, Math.min(segment_limit, 100))) } };
      })
  );
};
