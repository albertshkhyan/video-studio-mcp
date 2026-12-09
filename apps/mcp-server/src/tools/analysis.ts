import * as z from "zod/v4";
import { StudioError } from "@video-studio/core";
import type { AnalysisKind, AnalysisResult } from "@video-studio/project-schema";
import { requireAsset } from "@video-studio/timeline";
import { WaitSeconds, jobView, respond, waitForJob } from "../util.js";
import { analysisView } from "../views.js";
import { AssetId } from "./media.js";
import { ProjectId } from "./project.js";
import { ANALYSIS_DEFAULTS, type AnalysisParams, EDIT, READ_ONLY, type ToolModule, requireOnline, runAnalysis } from "./shared.js";

const ALL_KINDS = ["silence", "black_frames", "scenes", "frozen_frames", "loudness"] as const;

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
      description: `Run several measured analyses on one asset in a background job: silence, black_frames, scenes (shot cuts), frozen_frames, loudness (EBU R128).

Results are deterministic FFmpeg measurements with timestamps in source seconds and confidence; they are stored with the project (get_analysis) and used by create_edit_plan. Waits up to wait_seconds; if still running, poll get_render_status with the job_id.
Not available yet (planned, need optional local models): faces, objects, OCR, transcript, semantic search.`,
      inputSchema: z.strictObject({
        ...common,
        analyses: z.array(z.enum(ALL_KINDS)).min(1).default([...ALL_KINDS]).describe("Which analyses to run")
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
