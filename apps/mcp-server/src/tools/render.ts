import path from "node:path";
import { writeFile } from "node:fs/promises";
import * as z from "zod/v4";
import { StudioError } from "@video-studio/core";
import {
  CONTAINER_RULES,
  EXPORT_PRESETS,
  type ExportSettings,
  type RenderResult,
  buildAsset,
  checkSettings,
  contactSheet,
  getPreset,
  renderFrame,
  renderPreviewIncremental,
  renderProject,
  validateExport
} from "@video-studio/media-engine";
import { captionStyleFor, toAss, toSrt, toVtt } from "@video-studio/subtitle-engine";
import { toOtio } from "@video-studio/exporters";
import { type VideoProject, parseRational } from "@video-studio/project-schema";
import { projectDuration } from "@video-studio/timeline";
import type { Studio } from "../studio.js";
import { Seconds, WaitSeconds, jobView, respond, sec, ticks, waitForJob } from "../util.js";
import { ProjectId } from "./project.js";
import { EDIT, READ_ONLY, type ToolModule, outputPath, preflightAssets, usableProxies } from "./shared.js";

/** Fast, small settings for previews; the hardware encoder is used when present. */
export const PREVIEW_SETTINGS: ExportSettings = { container: "mp4", videoCodec: "h264", audioCodec: "aac", quality: 28, audioBitrateKbps: 128, hardware: "auto" };

export function renderSummary(result: RenderResult): Record<string, unknown> {
  const failed = result.validation.checks.filter((c) => c.status !== "pass");
  return {
    output: result.output,
    size_bytes: result.sizeBytes,
    duration_seconds: Math.round(result.durationSeconds * 1000) / 1000,
    elapsed_seconds: Math.round(result.elapsedMs / 100) / 10,
    encoder: result.encoder,
    validation: {
      ok: result.validation.ok,
      scope: "Technical ffprobe checks only; visual quality was not judged. Inspect frames with render_frame for that.",
      checks_passed: result.validation.checks.length - failed.length,
      problems: failed,
      summary: result.validation.summary
    },
    ...(result.warnings.length ? { warnings: result.warnings } : {})
  };
}

/** Submit a render job for an already-loaded (immutable) project. */
export function submitRender(
  studio: Studio,
  project: VideoProject,
  request: {
    output: string;
    settings: ExportSettings;
    range?: { start: number; end: number };
    previewHeight?: number;
    /** Preview only: stand-ins for the originals. */
    proxies?: ReadonlyMap<string, { path: string; width: number; height: number }>;
    label: string;
  }
) {
  return studio.jobs.submit(
    "render",
    request.label,
    async (ctx) => {
      const result = await renderProject(studio.ffmpeg, {
        project,
        output: request.output,
        settings: request.settings,
        ...(request.range ? { range: request.range } : {}),
        ...(request.previewHeight ? { previewHeight: request.previewHeight } : {}),
        ...(request.previewHeight && request.proxies?.size ? { proxies: request.proxies } : {}),
        signal: ctx.signal,
        onProgress: (fraction, message) => ctx.progress(fraction, message)
      });
      return renderSummary(result);
    },
    { projectId: project.id, params: { revision: project.revision, output: request.output } }
  );
}

/**
 * Preview render: chunked and cached (only changed chunks are rendered again)
 * when the render cache is on, otherwise one pass. Same picture either way.
 */
export async function renderPreview(
  studio: Studio,
  request: {
    project: VideoProject;
    output: string;
    height: number;
    range?: { start: number; end: number };
    proxies: ReadonlyMap<string, { path: string; width: number; height: number }>;
    signal: AbortSignal;
    onProgress: (fraction: number, message: string) => void;
  }
): Promise<RenderResult & { chunks?: { total: number; reused: number; seconds: number } }> {
  const settings = studio.config.hardwareAcceleration === "off" ? { ...PREVIEW_SETTINGS, hardware: "off" as const } : PREVIEW_SETTINGS;
  const common = {
    project: request.project,
    output: request.output,
    settings,
    previewHeight: request.height,
    ...(request.range ? { range: request.range } : {}),
    ...(request.proxies.size ? { proxies: request.proxies } : {}),
    signal: request.signal,
    onProgress: request.onProgress
  };
  if (studio.renderCache) return renderPreviewIncremental(studio.ffmpeg, { ...common, cache: studio.renderCache, chunkSeconds: studio.config.preview.chunkSeconds });
  return renderProject(studio.ffmpeg, common);
}

const chunkView = (c: { total: number; reused: number; seconds: number } | undefined) => (c ? { chunks: { ...c, rendered: c.total - c.reused } } : {});

const UseProxies = z.boolean().default(true).describe("Read proxies (see generate_proxy) instead of the originals where they exist and are tall enough");

const SettingsOverride = z
  .strictObject({
    container: z.enum(["mp4", "mov", "mkv", "webm", "wav", "mp3", "gif", "png"]).optional().describe("png = a folder of numbered PNG frames"),
    video_codec: z.enum(["h264", "hevc", "prores", "vp9", "av1", "gif", "png"]).optional(),
    audio_codec: z.enum(["aac", "opus", "pcm_s16le", "mp3", "none"]).optional().describe('"none" writes no audio stream'),
    alpha: z.boolean().optional().describe("Keep transparency (prores in mov/mkv = ProRes 4444, vp9 in webm/mkv, png): the uncovered canvas is transparent"),
    frame_rate: z.number().optional().describe("GIF only: 10, 12.5, 20, 25 or 50 fps"),
    colors: z.number().int().min(2).max(256).optional().describe("GIF only: palette size"),
    width: z.number().int().min(16).max(8192).optional().describe("Output width (even); the picture is scaled to fit and padded"),
    height: z.number().int().min(16).max(8192).optional().describe("Output height (even)"),
    quality: z.number().int().min(0).max(51).optional().describe("Constant quality, lower is better (x264/x265 CRF scale, 18 ≈ visually lossless)"),
    video_bitrate_kbps: z.number().int().min(100).max(500_000).optional().describe("Bitrate cap in kbit/s"),
    audio_bitrate_kbps: z.number().int().min(32).max(512).optional(),
    loudness: z
      .union([z.literal("off"), z.strictObject({ integrated_lufs: z.number().min(-40).max(-5), true_peak_db: z.number().min(-9).max(0), lra: z.number().min(1).max(30).default(11) })])
      .optional()
      .describe('Loudness normalisation target, or "off" to keep levels'),
    hardware: z.enum(["auto", "off"]).optional().describe('"auto" uses VideoToolbox/hardware when present with CPU fallback')
  })
  .describe("Overrides on top of the preset");

export const renderTools: ToolModule = (server, studio) => {
  const { store, jobs, ffmpeg, guard, config } = studio;

  server.registerTool(
    "render_video",
    {
      title: "Render video",
      description: `Export the timeline (or a range) to a file with an export preset, in a background job. Every export is checked with ffprobe (codec, size, frame rate, duration, audio) and the report is part of the result.

Presets: ${EXPORT_PRESETS.map((p) => `${p.id} (${p.description})`).join("; ")}.
The output goes to output_path (inside the allowed folders; .ext must match the container; for png_sequence a new folder) or to the project's renders folder. Existing files are only replaced with overwrite: true; source media is never overwritten.
Transparent output (transparent_prores, transparent_webm, png_sequence, or settings.alpha): wherever no clip covers the canvas it stays transparent, for overlays in other editors. GIF: palette-optimised, looping, no audio; keep it to a few seconds.
Returns when done or after wait_seconds; then poll get_render_status.`,
      inputSchema: z.strictObject({
        project_id: ProjectId,
        preset: z.enum(EXPORT_PRESETS.map((p) => p.id) as [string, ...string[]]).default("youtube_1080p"),
        settings: SettingsOverride.optional(),
        output_path: z.string().max(4096).optional().describe("Absolute output path"),
        overwrite: z.boolean().default(false),
        start: Seconds("Range start").optional(),
        end: Seconds("Range end").optional(),
        wait_seconds: WaitSeconds
      }),
      annotations: EDIT
    },
    async (args, ctx) =>
      respond(async () => {
        const project = await preflightAssets(studio, args.project_id);
        const duration = projectDuration(project);
        if (duration === 0) throw new StudioError("invalid_input", "The timeline is empty.", "Add clips with add_clip first.");
        const preset = getPreset(args.preset)!;
        const o = args.settings ?? {};
        const settings: ExportSettings = { ...preset.settings };
        let alphaDropped = false;
        if (o.container) {
          settings.container = o.container;
          const rules = CONTAINER_RULES[o.container];
          if (!o.video_codec && settings.videoCodec && !rules.video.includes(settings.videoCodec)) {
            if (rules.video[0]) settings.videoCodec = rules.video[0];
            else delete settings.videoCodec;
          }
          if (!o.audio_codec && !rules.audio.includes(settings.audioCodec)) settings.audioCodec = rules.audio[0]!;
        }
        if (o.video_codec) settings.videoCodec = o.video_codec;
        if (o.audio_codec) settings.audioCodec = o.audio_codec;
        if (o.quality !== undefined) settings.quality = o.quality;
        if (o.video_bitrate_kbps !== undefined) settings.videoBitrateKbps = o.video_bitrate_kbps;
        if (o.audio_bitrate_kbps !== undefined) settings.audioBitrateKbps = o.audio_bitrate_kbps;
        if (o.hardware) settings.hardware = o.hardware;
        if (o.alpha !== undefined) settings.alpha = o.alpha;
        if (o.frame_rate !== undefined) settings.frameRate = o.frame_rate;
        if (o.colors !== undefined) settings.colors = o.colors;
        if (settings.container !== "gif") delete settings.frameRate;
        if (settings.alpha && (!settings.videoCodec || !CONTAINER_RULES[settings.container].alpha.includes(settings.videoCodec))) {
          if (o.alpha) {
            throw new StudioError(
              "unsupported",
              `${settings.container}${settings.videoCodec ? ` with ${settings.videoCodec}` : ""} cannot store transparency.`,
              "Use the transparent_prores (mov), transparent_webm or png_sequence preset."
            );
          }
          delete settings.alpha;
          alphaDropped = true;
        }
        if (config.hardwareAcceleration === "off") settings.hardware = "off";
        if (o.loudness === "off") delete settings.loudness;
        else if (o.loudness) settings.loudness = { integratedLufs: o.loudness.integrated_lufs, truePeakDb: o.loudness.true_peak_db, lra: o.loudness.lra };
        if ((o.width === undefined) !== (o.height === undefined)) throw new StudioError("invalid_input", "Give both width and height, or neither.");
        if (o.width !== undefined && o.height !== undefined) {
          if (o.width % 2 || o.height % 2) throw new StudioError("invalid_input", "Output width and height must be even.");
          settings.width = o.width;
          settings.height = o.height;
        }
        checkSettings(settings);

        let range: { start: number; end: number } | undefined;
        if (args.start !== undefined || args.end !== undefined) {
          range = { start: ticks(args.start ?? 0), end: args.end !== undefined ? ticks(args.end) : duration };
          if (range.end <= range.start) throw new StudioError("invalid_input", "end must be after start.");
          if (range.start >= duration) throw new StudioError("out_of_bounds", `start is past the end of the timeline (${sec(duration)} s).`);
        }

        const warnings: string[] = [];
        if (alphaDropped) warnings.push(`Preset ${preset.id} keeps transparency, but ${settings.container} cannot; this export is opaque.`);
        if (settings.container === "gif" && settings.width === undefined) {
          // GIFs follow the project's shape at a small width.
          settings.width = Math.min(project.settings.width, preset.canvas.aspect === "any" ? preset.canvas.width : 480);
          settings.height = Math.max(2, Math.round((settings.width * project.settings.height) / project.settings.width / 2) * 2);
        }
        if (settings.container === "gif") {
          const seconds = (range ? range.end - range.start : duration) / 705_600_000;
          if (seconds > 30) warnings.push(`A ${seconds.toFixed(0)} s GIF will be large; GIFs suit a few seconds. Consider render_video with web_vp9 or a start/end range.`);
        }
        const outW = settings.width ?? project.settings.width;
        const outH = settings.height ?? project.settings.height;
        if (preset.canvas.aspect !== "any" && Math.abs(outW / outH - preset.canvas.width / preset.canvas.height) > 0.01 && CONTAINER_RULES[settings.container].video.length > 0) {
          warnings.push(
            `Preset ${preset.id} is designed for a ${preset.canvas.aspect} canvas (${preset.canvas.width}x${preset.canvas.height}) but this output is ${outW}x${outH}. Reframe the project (create a project with that canvas) or pass settings.width/height; the picture is never stretched.`
          );
        }
        const ext = CONTAINER_RULES[settings.container].extension;
        const output = await outputPath(studio, project, { requested: args.output_path, overwrite: args.overwrite, kind: "renders", baseName: `${project.name}-r${project.revision}-${preset.id}`, extension: ext });
        const job = submitRender(studio, project, { output, settings, ...(range ? { range } : {}), label: `Render ${project.name} (${preset.id}) -> ${path.basename(output)}` });
        const record = await waitForJob(jobs, job.id, args.wait_seconds, ctx.mcpReq.signal);
        return { data: { ...jobView(record), output, preset: preset.id, revision: project.revision, ...(warnings.length ? { warnings } : {}) } };
      })
  );

  server.registerTool(
    "render_segment",
    {
      title: "Render preview segment",
      description: "Quick low-resolution preview MP4 of a timeline range (default 360p) to check an edit without a full export. Uses proxies made by generate_proxy when they are tall enough. Runs as a job like render_video.",
      inputSchema: z.strictObject({
        project_id: ProjectId,
        start: Seconds("Range start"),
        end: Seconds("Range end"),
        height: z.number().int().min(144).max(1080).default(360).describe("Preview height in pixels"),
        use_proxies: UseProxies,
        wait_seconds: WaitSeconds
      }),
      annotations: EDIT
    },
    async ({ project_id, start, end, height, use_proxies, wait_seconds }, ctx) =>
      respond(async () => {
        if (end <= start) throw new StudioError("invalid_input", "end must be after start.");
        if (end - start > 600) throw new StudioError("invalid_input", "Preview segments are limited to 10 minutes.", "Use render_video for longer ranges.");
        const project = await preflightAssets(studio, project_id);
        const output = await outputPath(studio, project, { kind: "renders", baseName: `${project.name}-preview-${start}-${end}`, extension: "mp4" });
        const { proxies, skipped } = use_proxies ? await usableProxies(project, height) : { proxies: new Map(), skipped: [] };
        const job = jobs.submit(
          "render",
          `Preview ${start}-${end}s of ${project.name}`,
          async (jctx) => {
            const result = await renderPreview(studio, { project, output, height, range: { start: ticks(start), end: ticks(end) }, proxies, signal: jctx.signal, onProgress: (f, m) => jctx.progress(f, m) });
            return { ...renderSummary(result), ...chunkView(result.chunks) };
          },
          { projectId: project.id, params: { revision: project.revision, output } }
        );
        const record = await waitForJob(jobs, job.id, wait_seconds, ctx.mcpReq.signal);
        return { data: { ...jobView(record), output, proxies_used: proxies.size, ...(skipped.length ? { proxy_notes: skipped } : {}) } };
      })
  );

  server.registerTool(
    "preview_project",
    {
      title: "Preview project",
      description: `Fast reduced-resolution preview of the whole timeline (MP4, default 360p, proxies where they exist) plus a storyboard: a contact sheet of frames taken evenly from the preview, so the agent can look at the whole edit at a glance. Runs as a job.
The storyboard is for looking at the edit, not a quality judgement; inspect the frames before saying anything about how it looks. Use render_segment for one range and render_video for the final export.`,
      inputSchema: z.strictObject({
        project_id: ProjectId,
        height: z.number().int().min(144).max(1080).default(360).describe("Preview height in pixels"),
        storyboard: z.boolean().default(true).describe("Also make a contact sheet of the preview"),
        storyboard_frames: z.number().int().min(4).max(36).default(12),
        include_image: z.boolean().default(true).describe("Return the storyboard image inline when the job finishes within wait_seconds"),
        use_proxies: UseProxies,
        wait_seconds: WaitSeconds
      }),
      annotations: EDIT
    },
    async (args, ctx) =>
      respond(async () => {
        const project = await preflightAssets(studio, args.project_id);
        const duration = projectDuration(project);
        if (duration === 0) throw new StudioError("invalid_input", "The timeline is empty.", "Add clips with add_clip first.");
        if (sec(duration) > 4 * 3600) throw new StudioError("invalid_input", "Previews are limited to 4 hours.", "Preview ranges with render_segment.");
        const output = await outputPath(studio, project, { kind: "renders", baseName: `${project.name}-preview-r${project.revision}`, extension: "mp4" });
        const sheetPath = args.storyboard ? await outputPath(studio, project, { kind: "frames", baseName: `${project.name}-storyboard-r${project.revision}`, extension: "jpg" }) : undefined;
        const { proxies, skipped } = args.use_proxies ? await usableProxies(project, args.height) : { proxies: new Map(), skipped: [] };
        const hasPicture = project.tracks.some((t) => t.kind === "video" && t.clips.length > 0);
        const job = jobs.submit(
          "render",
          `Preview of ${project.name}`,
          async (jctx) => {
            const result = await renderPreview(studio, { project, output, height: args.height, proxies, signal: jctx.signal, onProgress: (f, m) => jctx.progress(f * (sheetPath ? 0.85 : 1), m) });
            let storyboard: Record<string, unknown> | undefined;
            if (sheetPath && hasPicture && result.validation.ok) {
              jctx.progress(0.9, "Storyboard");
              const asset = await buildAsset(ffmpeg, output, { id: "asset_preview01", now: new Date().toISOString(), maxBytes: Number.MAX_SAFE_INTEGER });
              const columns = args.storyboard_frames <= 8 ? 4 : 6;
              const rows = Math.ceil(args.storyboard_frames / columns);
              const sheet = await contactSheet(ffmpeg, asset, sheetPath, { columns, rows, tileHeight: Math.min(180, args.height) }, jctx.signal);
              storyboard = { path: sheet.output, frames_at: sheet.times.map((t) => Math.round(t * 100) / 100), layout: `${columns} x ${rows}, left to right, top to bottom` };
            }
            return {
              ...renderSummary(result),
              ...chunkView(result.chunks),
              revision: project.revision,
              ...(storyboard ? { storyboard } : {}),
              ...(!hasPicture ? { storyboard_note: "The timeline has no video clips; no storyboard was made." } : {})
            };
          },
          { projectId: project.id, params: { revision: project.revision, output } }
        );
        const record = await waitForJob(jobs, job.id, args.wait_seconds, ctx.mcpReq.signal);
        const sheet = (record.result as { storyboard?: { path: string } } | undefined)?.storyboard?.path;
        return {
          data: { ...jobView(record), proxies_used: proxies.size, ...(skipped.length ? { proxy_notes: skipped } : {}) },
          ...(args.include_image && sheet ? { images: [{ path: sheet }] } : {})
        };
      })
  );

  server.registerTool(
    "render_frame",
    {
      title: "Render frame",
      description: "Render the edited timeline at one moment (all tracks, transforms, effects, transitions) to an image, returned inline by default. Use it to actually look at the edit; never assume how a frame looks. Uses tall-enough proxies unless use_proxies is false; pass false to judge fine detail or colour at full quality.",
      inputSchema: z.strictObject({
        project_id: ProjectId,
        at: Seconds("Timeline time"),
        height: z.number().int().min(64).max(4320).optional().describe("Image height; default is the configured preview height"),
        format: z.enum(["jpg", "png"]).default("jpg"),
        include_image: z.boolean().default(true),
        use_proxies: UseProxies
      }),
      annotations: EDIT
    },
    async ({ project_id, at, height, format, include_image, use_proxies }, ctx) =>
      respond(async () => {
        const project = await preflightAssets(studio, project_id);
        const t = ticks(at);
        const duration = projectDuration(project);
        if (t >= duration && duration > 0) throw new StudioError("out_of_bounds", `${at} s is past the end of the timeline (${sec(duration)} s).`);
        const file = await outputPath(studio, project, { kind: "frames", baseName: `${project.name}-${Math.round(at * 1000)}ms`, extension: format });
        const h = height ?? config.preview.maxHeight;
        const { proxies, skipped } = use_proxies ? await usableProxies(project, Math.min(h, project.settings.height)) : { proxies: new Map(), skipped: [] };
        const frame = await renderFrame(ffmpeg, project, t, file, h, ctx.mcpReq.signal, proxies, studio.renderCache);
        return {
          data: { project_id, at, revision: project.revision, path: frame.output, width: frame.width, height: frame.height, cached: frame.cached, proxies_used: proxies.size, ...(skipped.length ? { proxy_notes: skipped } : {}) },
          ...(include_image ? { images: [{ path: frame.output }] } : {})
        };
      })
  );

  server.registerTool(
    "get_render_status",
    {
      title: "Job status",
      description: "Status, progress and result of a background job (renders and analyses). Without job_id, lists recent jobs, optionally for one project.",
      inputSchema: z.strictObject({
        job_id: z.string().min(1).max(64).optional(),
        project_id: ProjectId.optional(),
        wait_seconds: z.number().min(0).max(55).default(0).describe("Wait up to this long for the job to finish")
      }),
      annotations: READ_ONLY
    },
    async ({ job_id, project_id, wait_seconds }, ctx) =>
      respond(async () => {
        if (job_id) return { data: jobView(await waitForJob(jobs, job_id, wait_seconds, ctx.mcpReq.signal)) };
        const list = jobs.list({ ...(project_id ? { projectId: project_id } : {}), limit: 20 });
        return { data: { count: list.length, jobs: list.map((j) => ({ job_id: j.id, kind: j.kind, label: j.label, status: j.status, progress: j.progress === null ? null : Math.round(j.progress * 1000) / 10, created_at: j.createdAt })) } };
      })
  );

  server.registerTool(
    "cancel_render",
    {
      title: "Cancel job",
      description: "Cancel a queued or running job (render or analysis). The partial output file is removed.",
      inputSchema: z.strictObject({ job_id: z.string().min(1).max(64) }),
      annotations: EDIT
    },
    async ({ job_id }) =>
      respond(async () => {
        jobs.cancel(job_id);
        const record = await waitForJob(jobs, job_id, 10);
        return { data: jobView(record) };
      })
  );

  server.registerTool(
    "validate_export",
    {
      title: "Validate export",
      description: "Check any media file with ffprobe against expectations (duration, resolution, frame rate, codec, audio). Deterministic technical checks only; it does not judge picture quality.",
      inputSchema: z.strictObject({
        path: z.string().min(1).max(4096).describe("Absolute path of the file"),
        duration: z.number().positive().optional().describe("Expected duration in seconds"),
        width: z.number().int().positive().optional(),
        height: z.number().int().positive().optional(),
        frame_rate: z.string().max(32).optional().describe('Expected frame rate, e.g. "30" or "30000/1001"'),
        video_codec: z.string().max(32).optional().describe("h264, hevc, prores, vp9 or av1"),
        audio_sample_rate: z.number().int().optional(),
        audio_channels: z.number().int().min(1).max(8).optional()
      }),
      annotations: READ_ONLY
    },
    async (args) =>
      respond(async () => {
        const real = await guard.readableFile(args.path, "File");
        const frameRate = args.frame_rate ? parseRational(args.frame_rate) : undefined;
        if (args.frame_rate && !frameRate) throw new StudioError("invalid_input", `Frame rate "${args.frame_rate}" is not valid.`);
        const report = await validateExport(ffmpeg, real, {
          ...(args.duration !== undefined ? { durationTicks: ticks(args.duration) } : {}),
          ...(args.width ? { width: args.width } : {}),
          ...(args.height ? { height: args.height } : {}),
          ...(frameRate ? { frameRate } : {}),
          ...(args.video_codec ? { videoCodec: args.video_codec } : {}),
          ...(args.audio_sample_rate && args.audio_channels ? { audio: { sampleRate: args.audio_sample_rate, channels: args.audio_channels } } : {})
        });
        return { data: { ...report, scope_note: "Technical checks only; visual quality was not judged." } };
      })
  );

  server.registerTool(
    "export_timeline",
    {
      title: "Export timeline",
      description:
        "Write the edit as data: json (the full canonical project); otio (OpenTimelineIO, for DaVinci Resolve, Kdenlive, Premiere via adapters, or import_timeline: tracks, clips, gaps, speed, transitions and markers, with everything else kept in metadata.video_studio); or srt, vtt or ass (cues of a subtitle track; ass keeps the caption style, word highlighting and karaoke).",
      inputSchema: z.strictObject({
        project_id: ProjectId,
        format: z.enum(["json", "otio", "srt", "vtt", "ass"]),
        track_id: z.string().max(64).optional().describe("Subtitle track for srt/vtt/ass (default: the first subtitle track)"),
        output_path: z.string().max(4096).optional().describe("Absolute output path; default is the project's exports folder"),
        overwrite: z.boolean().default(false)
      }),
      annotations: EDIT
    },
    async ({ project_id, format, track_id, output_path, overwrite }) =>
      respond(async () => {
        const project = await store.load(project_id);
        let body: string;
        let detail: Record<string, unknown> = {};
        if (format === "json") {
          body = JSON.stringify(project, null, 2);
        } else if (format === "otio") {
          body = JSON.stringify(toOtio(project), null, 2);
          const companion = project.tracks.filter((t) => t.kind === "video" && t.clips.some((c) => c.audioEnabled && project.assets.find((a) => a.id === c.assetId)?.media.hasAudio)).length;
          detail = {
            tracks: project.tracks.filter((t) => t.kind !== "subtitle").length,
            ...(companion ? { note: `Sound of clips on ${companion} video track(s) is also written as audio track(s), as other editors expect.` } : {}),
            not_in_otio: "Transforms, effects, keyframes, subtitle tracks and the exact transition types are kept in metadata.video_studio; other editors will show plain cuts and dissolves."
          };
        } else {
          const track = track_id ? project.tracks.find((t) => t.id === track_id) : project.tracks.find((t) => t.kind === "subtitle");
          if (!track || track.kind !== "subtitle") throw new StudioError("not_found", track_id ? `Track ${track_id} is not a subtitle track.` : "The project has no subtitle track.", "Create one with create_track and fill it with update_subtitles.");
          if (track.cues.length === 0) throw new StudioError("invalid_input", `Subtitle track "${track.name}" has no cues.`);
          body =
            format === "srt"
              ? toSrt(track.cues)
              : format === "vtt"
                ? toVtt(track.cues)
                : toAss(track.cues, track.captionStyle ?? captionStyleFor("youtube", project.settings), { ...project.settings, title: `${project.name} - ${track.name}` });
          detail = { track_id: track.id, cues: track.cues.length };
        }
        const file = await outputPath(studio, project, { requested: output_path, overwrite, kind: "exports", baseName: `${project.name}-r${project.revision}`, extension: format });
        await writeFile(file, body, "utf8");
        return { data: { project_id, format, path: file, bytes: Buffer.byteLength(body), revision: project.revision, ...detail } };
      })
  );
};
