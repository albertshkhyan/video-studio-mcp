import path from "node:path";
import { stat } from "node:fs/promises";
import type { McpServer } from "@modelcontextprotocol/server";
import { StudioError, ensureDir } from "@video-studio/core";
import {
  type AnalysisOutput,
  checkAssetStatus,
  detectBeats,
  detectBlackFrames,
  detectBlurryFrames,
  detectFrozenFrames,
  detectScenes,
  detectSilence,
  measureLoudness
} from "@video-studio/media-engine";
import type { AnalysisKind, AnalysisResult, Asset, VideoProject } from "@video-studio/project-schema";
import { randomId, requireAsset, sourceFrameSize } from "@video-studio/timeline";
import type { Studio } from "../studio.js";
import { protectedPaths, slug, stamp } from "../util.js";

/** What a tool module needs from a server: only registerTool, so the studio's registry can stand in for it. */
export type ToolHost = Pick<McpServer, "registerTool">;
export type ToolModule = (server: ToolHost, studio: Studio) => void;

export const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;
/** Changes the project (undoable) or writes new files; never deletes. */
export const EDIT = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false } as const;
export const DESTRUCTIVE = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false } as const;

/**
 * Re-check every asset's file. Status changes are saved (as an undoable edit)
 * only when something actually changed.
 */
export async function refreshAssetStatus(studio: Studio, projectId: string): Promise<{ project: VideoProject; changed: Array<{ asset_id: string; name: string; status: Asset["status"] }> }> {
  const project = await studio.store.load(projectId);
  const changed: Array<{ asset_id: string; name: string; status: Asset["status"] }> = [];
  const statuses = new Map<string, Asset["status"]>();
  for (const asset of project.assets) {
    const status = await checkAssetStatus(asset);
    statuses.set(asset.id, status);
    if (status !== asset.status) changed.push({ asset_id: asset.id, name: asset.name, status });
  }
  if (changed.length === 0) return { project, changed };
  const outcome = await studio.store.mutate(projectId, "Refresh asset status", (draft) => {
    for (const asset of draft.assets) asset.status = statuses.get(asset.id) ?? asset.status;
  });
  return { project: outcome.project, changed };
}

/** Fail early, with a relink hint, if an asset is not usable. */
export function requireOnline(asset: Asset): Asset {
  if (asset.status !== "online") {
    throw new StudioError("conflict", `Asset "${asset.name}" (${asset.id}) is ${asset.status}.`, "Relink it with relink_asset, then retry.");
  }
  return asset;
}

/** Check, on disk, every asset a render would read. */
export async function preflightAssets(studio: Studio, projectId: string): Promise<VideoProject> {
  const { project } = await refreshAssetStatus(studio, projectId);
  const used = new Set(project.tracks.flatMap((t) => t.clips.filter((c) => c.enabled).map((c) => c.assetId)));
  const bad = project.assets.filter((a) => used.has(a.id) && a.status !== "online");
  if (bad.length) {
    throw new StudioError(
      "conflict",
      `The timeline uses ${bad.length} asset(s) that are missing or changed: ${bad.map((a) => `${a.name} (${a.status})`).join(", ")}.`,
      "Relink them with relink_asset, or disable/remove their clips."
    );
  }
  return project;
}

// ---------------------------------------------------------------------------
// Analysis

export interface AnalysisParams {
  noise_db?: number;
  min_duration?: number;
  threshold?: number;
  pixel_threshold?: number;
  picture_threshold?: number;
  min_bpm?: number;
  max_bpm?: number;
  ratio?: number;
  floor?: number;
}

export const ANALYSIS_DEFAULTS = {
  silence: { noise_db: -35, min_duration: 0.5 },
  black_frames: { min_duration: 0.2, pixel_threshold: 0.1, picture_threshold: 0.98 },
  frozen_frames: { noise_db: -60, min_duration: 1 },
  scenes: { threshold: 10 },
  loudness: {},
  beats: { min_bpm: 50, max_bpm: 220 },
  blurry_frames: { ratio: 1.25, floor: 6, min_duration: 0.5 }
} as const;

/** Run one measured analysis on a project asset and store the result. */
export async function runAnalysis(
  studio: Studio,
  projectId: string,
  assetId: string,
  kind: AnalysisKind,
  params: AnalysisParams,
  ctx: { signal?: AbortSignal; onProgress?: (fraction: number) => void } = {}
): Promise<AnalysisResult> {
  const project = await studio.store.load(projectId);
  const asset = requireOnline(requireAsset(project, assetId));
  const { ffmpeg } = studio;
  let output: AnalysisOutput;
  switch (kind) {
    case "silence":
      if (!asset.media.hasAudio) throw new StudioError("unsupported", `"${asset.name}" has no audio to analyse.`);
      output = await detectSilence(ffmpeg, asset, { noiseDb: params.noise_db ?? ANALYSIS_DEFAULTS.silence.noise_db, minDurationSeconds: params.min_duration ?? ANALYSIS_DEFAULTS.silence.min_duration }, ctx);
      break;
    case "black_frames":
      if (!asset.media.hasVideo) throw new StudioError("unsupported", `"${asset.name}" has no video to analyse.`);
      output = await detectBlackFrames(
        ffmpeg,
        asset,
        {
          minDurationSeconds: params.min_duration ?? ANALYSIS_DEFAULTS.black_frames.min_duration,
          pixelThreshold: params.pixel_threshold ?? ANALYSIS_DEFAULTS.black_frames.pixel_threshold,
          pictureThreshold: params.picture_threshold ?? ANALYSIS_DEFAULTS.black_frames.picture_threshold
        },
        ctx
      );
      break;
    case "frozen_frames":
      if (!asset.media.hasVideo) throw new StudioError("unsupported", `"${asset.name}" has no video to analyse.`);
      output = await detectFrozenFrames(ffmpeg, asset, { noiseDb: params.noise_db ?? ANALYSIS_DEFAULTS.frozen_frames.noise_db, minDurationSeconds: params.min_duration ?? ANALYSIS_DEFAULTS.frozen_frames.min_duration }, ctx);
      break;
    case "scenes":
      if (!asset.media.hasVideo) throw new StudioError("unsupported", `"${asset.name}" has no video to analyse.`);
      output = await detectScenes(ffmpeg, asset, { threshold: params.threshold ?? ANALYSIS_DEFAULTS.scenes.threshold }, ctx);
      break;
    case "beats":
      if (!asset.media.hasAudio) throw new StudioError("unsupported", `"${asset.name}" has no audio to analyse.`);
      output = await detectBeats(ffmpeg, asset, { minBpm: params.min_bpm ?? ANALYSIS_DEFAULTS.beats.min_bpm, maxBpm: params.max_bpm ?? ANALYSIS_DEFAULTS.beats.max_bpm }, ctx);
      break;
    case "blurry_frames":
      if (!asset.media.hasVideo) throw new StudioError("unsupported", `"${asset.name}" has no video to analyse.`);
      output = await detectBlurryFrames(
        ffmpeg,
        asset,
        {
          ratio: params.ratio ?? ANALYSIS_DEFAULTS.blurry_frames.ratio,
          floor: params.floor ?? ANALYSIS_DEFAULTS.blurry_frames.floor,
          minDurationSeconds: params.min_duration ?? ANALYSIS_DEFAULTS.blurry_frames.min_duration
        },
        ctx
      );
      break;
    case "loudness":
      if (!asset.media.hasAudio) throw new StudioError("unsupported", `"${asset.name}" has no audio to analyse.`);
      output = await measureLoudness(ffmpeg, asset, ctx);
      break;
    case "on_screen_text":
    case "scene_descriptions":
      throw new StudioError("invalid_input", `${kind} comes from an optional AI engine, not a measurement.`, kind === "on_screen_text" ? "Use detect_text." : "Use describe_scenes.");
    case "motion_track":
      throw new StudioError("invalid_input", "motion_track needs a region to follow.", "Use track_motion.");
    case "speakers":
      throw new StudioError("invalid_input", "Speakers come from an optional AI engine, not a measurement.", "Use detect_speakers.");
    case "objects":
    case "faces":
      throw new StudioError("invalid_input", `${kind === "objects" ? "Objects" : "Faces"} come from an optional detection model, not a measurement.`, "Use detect_objects.");
  }
  const result: AnalysisResult = {
    id: randomId("analysis"),
    projectId,
    assetId,
    provenance: "measured",
    createdAt: new Date().toISOString(),
    ...output
  };
  await studio.store.saveAnalysis(result);
  return result;
}

// ---------------------------------------------------------------------------
// Output files

type ArtifactKind = Parameters<Studio["store"]["artifactDir"]>[1];

/**
 * Where a generated file goes: the caller's path (checked against the
 * allowed roots, never over source media) or a fresh file in the project's
 * artifact folder.
 */
export async function outputPath(
  studio: Studio,
  project: VideoProject,
  options: { requested?: string | undefined; overwrite?: boolean; kind: ArtifactKind; baseName: string; extension: string }
): Promise<string> {
  if (options.requested) {
    if (options.extension === "") {
      // A folder (PNG sequence): never written into an existing path.
      const target = await studio.guard.writableFile(options.requested, { overwrite: false, protectedPaths: protectedPaths(project), createParent: true, label: "Output folder" });
      return target;
    }
    const target = await studio.guard.writableFile(options.requested, { overwrite: options.overwrite ?? false, protectedPaths: protectedPaths(project), createParent: true });
    const ext = path.extname(target).slice(1).toLowerCase();
    if (ext !== options.extension) {
      throw new StudioError("invalid_input", `Output must end in .${options.extension} for this format, got "${path.basename(target)}".`);
    }
    return target;
  }
  const dir = await ensureDir(studio.store.artifactDir(project.id, options.kind));
  return path.join(dir, `${slug(options.baseName)}-${stamp()}-${randomId("f", 6).slice(2)}${options.extension ? `.${options.extension}` : ""}`);
}

/**
 * Proxies to use for a preview of the given height: only those whose file is
 * still there and which are about as tall as the preview (a clip that fills
 * the canvas needs roughly previewHeight rows). Exports never call this.
 */
export async function usableProxies(project: VideoProject, previewHeight: number): Promise<{ proxies: Map<string, { path: string; width: number; height: number }>; skipped: string[] }> {
  const proxies = new Map<string, { path: string; width: number; height: number }>();
  const skipped: string[] = [];
  const used = new Set(project.tracks.flatMap((t) => t.clips.filter((c) => c.enabled).map((c) => c.assetId)));
  for (const a of project.assets) {
    if (!a.proxy || !used.has(a.id)) continue;
    const shown = sourceFrameSize(a);
    const needed = Math.min(shown?.height ?? previewHeight, previewHeight);
    const ok = await stat(a.proxy.path).then((s) => s.isFile() && s.size > 0, () => false);
    if (!ok) skipped.push(`${a.name}: proxy file is missing; the original was used`);
    else if (a.proxy.height < needed * 0.9) skipped.push(`${a.name}: proxy is ${a.proxy.height}p, too small for a ${previewHeight}p preview; the original was used`);
    else proxies.set(a.id, { path: a.proxy.path, width: a.proxy.width, height: a.proxy.height });
  }
  return { proxies, skipped };
}
