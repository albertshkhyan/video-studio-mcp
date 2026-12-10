/**
 * Incremental previews: the timeline is cut into fixed chunks on an absolute
 * grid (chunk k covers [k*C, (k+1)*C)), each chunk is rendered on its own and
 * kept in the render cache under a key of its compiled graph, and the chunks
 * are joined without re-encoding the picture. After an edit only the chunks
 * whose graph changed are rendered again. Audio is kept as PCM in the chunks
 * and encoded once over the joined result, so there are no gaps or clicks at
 * chunk boundaries. Final exports never use this: they render in one pass.
 */
import { mkdtemp, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { StudioError } from "@video-studio/core";
import { type Ticks, type VideoProject, TICKS_PER_SECOND, framesToTicks } from "@video-studio/project-schema";
import { projectDuration } from "@video-studio/timeline";
import { type RenderCache, renderKey } from "./cache.js";
import { prepareBurnIn } from "./captions.js";
import { compileProject } from "./compile.js";
import type { Ffmpeg } from "./ffmpeg.js";
import type { ExportSettings } from "./presets.js";
import { type RenderResult, renderProject } from "./render.js";
import { validateExport } from "./validate.js";

export interface IncrementalPreviewRequest {
  project: VideoProject;
  output: string;
  /** Preview settings: H.264 picture; audio is AAC in the joined file. */
  settings: ExportSettings;
  previewHeight: number;
  range?: { start: Ticks; end: Ticks };
  proxies?: ReadonlyMap<string, { path: string; width: number; height: number }>;
  cache: RenderCache;
  /** Chunk length in seconds (rounded to whole frames). */
  chunkSeconds?: number;
  signal?: AbortSignal;
  onProgress?: (fraction: number, message: string) => void;
}

export interface IncrementalPreviewResult extends RenderResult {
  chunks: { total: number; reused: number; seconds: number };
}

/** Chunk windows of [start, end) on an absolute grid of `chunk` ticks. */
export function chunkWindows(start: Ticks, end: Ticks, chunk: Ticks): Array<{ start: Ticks; end: Ticks }> {
  if (!(chunk > 0) || end <= start) return [];
  const out: Array<{ start: Ticks; end: Ticks }> = [];
  for (let k = Math.floor(start / chunk); k * chunk < end; k++) {
    out.push({ start: Math.max(start, k * chunk), end: Math.min(end, (k + 1) * chunk) });
  }
  return out;
}

export async function renderPreviewIncremental(ffmpeg: Ffmpeg, request: IncrementalPreviewRequest): Promise<IncrementalPreviewResult> {
  const { project, settings, cache } = request;
  if (settings.container !== "mp4" || settings.videoCodec !== "h264") throw new StudioError("invalid_input", "Incremental previews are H.264 MP4.");
  const started = Date.now();
  const caps = await ffmpeg.capabilities();
  const rate = project.settings.frameRate;
  const frames = Math.max(1, Math.round((request.chunkSeconds ?? 10) * (rate.num / rate.den)));
  const chunk = framesToTicks(frames, rate);
  const whole = request.range ?? { start: 0, end: projectDuration(project) };
  const windows = chunkWindows(whole.start, whole.end, chunk);
  if (windows.length === 0) throw new StudioError("invalid_input", "Nothing to preview: the range is empty.");
  const withAudio = settings.audioCodec !== "none";
  const chunkSettings: ExportSettings = { ...settings, container: "mkv", audioCodec: withAudio ? "pcm_s16le" : "none" };
  delete chunkSettings.loudness;

  const files: string[] = [];
  let reused = 0;
  let encoder: RenderResult["encoder"] | undefined;
  let size: { width: number; height: number } | undefined;
  const warnings = new Set<string>();
  for (const [i, w] of windows.entries()) {
    request.signal?.throwIfAborted();
    const captions = await prepareBurnIn(ffmpeg, project, w);
    let key: string;
    try {
      const compiled = compileProject(
        project,
        { video: true, audio: withAudio, range: w, maxHeight: request.previewHeight, ...(request.proxies?.size ? { proxies: request.proxies } : {}), ...(captions.files.length ? { burnIn: captions.files } : {}) },
        ffmpeg
      );
      size ??= { width: compiled.outputWidth, height: compiled.outputHeight };
      compiled.warnings.forEach((x) => warnings.add(x));
      key = await renderKey({
        kind: "preview-chunk",
        project,
        inputArgs: compiled.inputArgs,
        filterComplex: compiled.filterComplex,
        burnIn: captions.files,
        outputArgs: { settings: chunkSettings, height: request.previewHeight, window: [w.start - Math.floor(w.start / chunk) * chunk, w.end - w.start], rate, sampleRate: project.settings.sampleRate },
        ffmpegVersion: caps.ffmpegVersion
      });
    } finally {
      await captions.cleanup();
    }
    const hit = await cache.get(key, "mkv");
    if (hit) {
      reused++;
      files.push(hit);
      request.onProgress?.((i + 1) / windows.length * 0.9, `Chunk ${i + 1} of ${windows.length} (cached)`);
      continue;
    }
    const scratch = await cache.scratch("mkv");
    try {
      const done = await renderProject(ffmpeg, {
        project,
        output: scratch,
        settings: chunkSettings,
        range: w,
        previewHeight: request.previewHeight,
        ...(request.proxies?.size ? { proxies: request.proxies } : {}),
        ...(request.signal ? { signal: request.signal } : {}),
        onProgress: (f) => request.onProgress?.(((i + f) / windows.length) * 0.9, `Rendering chunk ${i + 1} of ${windows.length}`)
      });
      if (!done.validation.ok) throw new StudioError("process_failed", `Preview chunk ${i + 1} failed validation.`, "Render the range with render_video to see the problem.");
      encoder ??= done.encoder;
      files.push(await cache.put(key, "mkv", scratch, { move: true }));
    } finally {
      await rm(scratch, { force: true });
    }
  }

  // Join: picture copied, audio encoded once over the continuous PCM.
  request.onProgress?.(0.92, "Joining chunks");
  const dir = await mkdtemp(path.join(tmpdir(), "vs-preview-"));
  const tmp = path.join(path.dirname(request.output), `.${path.basename(request.output)}.${randomBytes(4).toString("hex")}.partial.mp4`);
  const seconds = (whole.end - whole.start) / TICKS_PER_SECOND;
  try {
    const list = path.join(dir, "chunks.txt");
    await writeFile(list, files.map((f) => `file '${f.replace(/'/g, "'\\''")}'`).join("\n") + "\n", "utf8");
    const args = ["-y", "-loglevel", "error", "-protocol_whitelist", "file,pipe", "-f", "concat", "-safe", "0", "-i", `file:${list}`, "-map", "0:v:0?"];
    args.push("-c:v", "copy");
    if (withAudio) args.push("-map", "0:a:0?", "-c:a", "aac", "-b:a", `${settings.audioBitrateKbps}k`, "-ar", String(project.settings.sampleRate));
    args.push("-movflags", "+faststart", "-t", seconds.toFixed(6), ffmpeg.outputArg(tmp));
    await ffmpeg.run(args, { timeoutMs: ffmpeg.config.limits.renderTimeoutMs, ...(request.signal ? { signal: request.signal } : {}) });
    await rename(tmp, request.output);
  } finally {
    await rm(dir, { recursive: true, force: true });
    await rm(tmp, { force: true });
  }
  request.onProgress?.(0.98, "Validating with ffprobe");
  const validation = await validateExport(ffmpeg, request.output, {
    durationTicks: (whole.end - whole.start) as Ticks,
    width: size!.width,
    height: size!.height,
    frameRate: rate,
    videoCodec: "h264",
    alpha: false,
    audio: withAudio ? { sampleRate: project.settings.sampleRate, channels: project.settings.channels } : false,
    container: "mp4"
  });
  return {
    output: request.output,
    encoder: { ...(encoder?.video ? { video: encoder.video } : { video: "cached" }), audio: withAudio ? "aac" : "none", hardware: encoder?.hardware ?? false, fellBackToCpu: encoder?.fellBackToCpu ?? false },
    durationSeconds: seconds,
    elapsedMs: Date.now() - started,
    sizeBytes: (await stat(request.output)).size,
    validation,
    warnings: [...warnings],
    chunks: { total: windows.length, reused, seconds: Math.round((frames * rate.den * 1000) / rate.num) / 1000 }
  };
}
