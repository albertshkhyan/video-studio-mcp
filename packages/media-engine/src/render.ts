import { randomBytes } from "node:crypto";
import { rename, rm, stat } from "node:fs/promises";
import path from "node:path";
import { StudioError } from "@video-studio/core";
import { type Ticks, type VideoProject, TICKS_PER_SECOND, snapToFrame } from "@video-studio/project-schema";
import { projectDuration } from "@video-studio/timeline";
import { prepareBurnIn } from "./captions.js";
import { type CompileRange, compileProject } from "./compile.js";
import type { Ffmpeg, FfmpegCapabilities } from "./ffmpeg.js";
import { type AudioCodec, CONTAINER_RULES, type ExportSettings, type VideoCodec } from "./presets.js";
import { type ValidationReport, validateExport } from "./validate.js";

export interface RenderRequest {
  project: VideoProject;
  output: string;
  settings: ExportSettings;
  range?: CompileRange;
  /** Preview renders are scaled to this height and use fast encoder settings. */
  previewHeight?: number;
  signal?: AbortSignal;
  onProgress?: (fraction: number, message: string) => void;
}

export interface RenderResult {
  output: string;
  encoder: { video?: string; audio?: string; hardware: boolean; fellBackToCpu: boolean };
  durationSeconds: number;
  elapsedMs: number;
  sizeBytes: number;
  validation: ValidationReport;
  warnings: string[];
}

interface EncoderChoice {
  args: string[];
  name: string;
  hardware: boolean;
}

function videoEncoder(codec: VideoCodec, settings: ExportSettings, caps: FfmpegCapabilities, preview: boolean, allowHardware: boolean, size: { w: number; h: number; fps: number }): EncoderChoice {
  const vt = (name: string) => allowHardware && settings.hardware === "auto" && caps.encoders.has(name);
  const has = (name: string) => caps.encoders.has(name);
  // Bitrate heuristic for encoders without a constant-quality mode in FFmpeg (VideoToolbox).
  const pixelsPerSecond = size.w * size.h * size.fps;
  const autoKbps = Math.round(Math.min(120_000, Math.max(1500, (pixelsPerSecond * 0.12 * Math.pow(1.06, 20 - settings.quality)) / 1000)));
  const kbps = settings.videoBitrateKbps ?? autoKbps;
  const cap = settings.videoBitrateKbps ? ["-maxrate", `${settings.videoBitrateKbps}k`, "-bufsize", `${settings.videoBitrateKbps * 2}k`] : [];
  switch (codec) {
    case "h264":
      if (vt("h264_videotoolbox")) return { name: "h264_videotoolbox", hardware: true, args: ["-c:v", "h264_videotoolbox", "-b:v", `${kbps}k`, "-profile:v", "high", "-allow_sw", "1"] };
      if (!has("libx264")) throw new StudioError("dependency_missing", "No H.264 encoder (libx264 or VideoToolbox) in this FFmpeg build.");
      return { name: "libx264", hardware: false, args: ["-c:v", "libx264", "-preset", preview ? "veryfast" : "medium", "-crf", String(settings.quality), "-profile:v", "high", ...cap] };
    case "hevc":
      if (vt("hevc_videotoolbox")) return { name: "hevc_videotoolbox", hardware: true, args: ["-c:v", "hevc_videotoolbox", "-b:v", `${kbps}k`, "-tag:v", "hvc1", "-allow_sw", "1"] };
      if (!has("libx265")) throw new StudioError("dependency_missing", "No HEVC encoder (libx265 or VideoToolbox) in this FFmpeg build.", "Use h264 instead.");
      return { name: "libx265", hardware: false, args: ["-c:v", "libx265", "-preset", preview ? "veryfast" : "medium", "-crf", String(settings.quality), "-tag:v", "hvc1", ...cap] };
    case "prores":
      if (vt("prores_videotoolbox")) return { name: "prores_videotoolbox", hardware: true, args: ["-c:v", "prores_videotoolbox", "-profile:v", "hq"] };
      if (!has("prores_ks")) throw new StudioError("dependency_missing", "No ProRes encoder in this FFmpeg build.");
      return { name: "prores_ks", hardware: false, args: ["-c:v", "prores_ks", "-profile:v", "3", "-vendor", "apl0"] };
    case "vp9":
      if (!has("libvpx-vp9")) throw new StudioError("dependency_missing", "libvpx-vp9 is not in this FFmpeg build.");
      return { name: "libvpx-vp9", hardware: false, args: ["-c:v", "libvpx-vp9", "-crf", String(settings.quality), "-b:v", settings.videoBitrateKbps ? `${settings.videoBitrateKbps}k` : "0", "-row-mt", "1", "-deadline", preview ? "realtime" : "good", "-cpu-used", preview ? "8" : "2"] };
    case "av1":
      if (!has("libsvtav1")) throw new StudioError("dependency_missing", "libsvtav1 is not in this FFmpeg build.");
      return { name: "libsvtav1", hardware: false, args: ["-c:v", "libsvtav1", "-crf", String(settings.quality), "-preset", preview ? "10" : "6"] };
  }
}

function audioEncoder(codec: AudioCodec, kbps: number, caps: FfmpegCapabilities): { name: string; args: string[] } {
  switch (codec) {
    case "aac":
      return { name: "aac", args: ["-c:a", "aac", "-b:a", `${kbps}k`] };
    case "opus":
      if (!caps.encoders.has("libopus")) throw new StudioError("dependency_missing", "libopus is not in this FFmpeg build.");
      return { name: "libopus", args: ["-c:a", "libopus", "-b:a", `${kbps}k`] };
    case "mp3":
      if (!caps.encoders.has("libmp3lame")) throw new StudioError("dependency_missing", "libmp3lame is not in this FFmpeg build.");
      return { name: "libmp3lame", args: ["-c:a", "libmp3lame", "-b:a", `${kbps}k`] };
    case "pcm_s16le":
      return { name: "pcm_s16le", args: ["-c:a", "pcm_s16le"] };
  }
}

export function checkSettings(settings: ExportSettings): void {
  const rules = CONTAINER_RULES[settings.container];
  if (settings.videoCodec && !rules.video.includes(settings.videoCodec)) {
    throw new StudioError("unsupported", `${settings.container.toUpperCase()} cannot hold ${settings.videoCodec} video in this engine.`, `Use one of: ${rules.video.join(", ") || "(audio only)"}.`);
  }
  if (!settings.videoCodec && rules.video.length > 0) {
    throw new StudioError("invalid_input", `A ${settings.container} export needs a video codec.`, `Use one of: ${rules.video.join(", ")}.`);
  }
  if (!rules.audio.includes(settings.audioCodec)) {
    throw new StudioError("unsupported", `${settings.container.toUpperCase()} cannot hold ${settings.audioCodec} audio in this engine.`, `Use one of: ${rules.audio.join(", ")}.`);
  }
}

export async function renderProject(ffmpeg: Ffmpeg, request: RenderRequest): Promise<RenderResult> {
  const { project, settings } = request;
  checkSettings(settings);
  const caps = await ffmpeg.capabilities();
  const rules = CONTAINER_RULES[settings.container];
  const withVideo = rules.video.length > 0;
  const window = request.range ?? { start: 0, end: projectDuration(project) };
  const captions = withVideo ? await prepareBurnIn(ffmpeg, project, window) : { files: [], cleanup: async () => undefined };
  try {
    return await renderCompiled(ffmpeg, request, caps, withVideo, captions.files);
  } finally {
    await captions.cleanup();
  }
}

async function renderCompiled(ffmpeg: Ffmpeg, request: RenderRequest, caps: FfmpegCapabilities, withVideo: boolean, burnIn: string[]): Promise<RenderResult> {
  const { project, settings } = request;
  const rules = CONTAINER_RULES[settings.container];
  const compiled = compileProject(
    project,
    {
      video: withVideo,
      audio: true,
      ...(request.range ? { range: request.range } : {}),
      ...(request.previewHeight ? { maxHeight: request.previewHeight } : {}),
      ...(settings.width && settings.height ? { outputSize: { width: settings.width, height: settings.height } } : {}),
      ...(settings.loudness ? { loudness: settings.loudness } : {}),
      ...(burnIn.length ? { burnIn } : {})
    },
    ffmpeg
  );
  const fps = project.settings.frameRate;
  const outW = compiled.outputWidth;
  const outH = compiled.outputHeight;
  const preview = Boolean(request.previewHeight);
  const durationSeconds = compiled.duration / TICKS_PER_SECOND;

  const tmp = path.join(path.dirname(request.output), `.${path.basename(request.output)}.${randomBytes(4).toString("hex")}.partial.${rules.extension}`);
  const attempt = async (allowHardware: boolean) => {
    const args: string[] = ["-y", "-loglevel", "error", "-nostats", "-progress", "pipe:1"];
    if (ffmpeg.config.limits.ffmpegThreads > 0) args.push("-threads", String(ffmpeg.config.limits.ffmpegThreads));
    args.push(...compiled.inputArgs, "-filter_complex", compiled.filterComplex);
    let video: EncoderChoice | undefined;
    if (withVideo && compiled.videoLabel) {
      video = videoEncoder(settings.videoCodec!, settings, caps, preview, allowHardware, { w: outW, h: outH, fps: fps.num / fps.den });
      args.push("-map", `[${compiled.videoLabel}]`, ...video.args);
      const pixFmt = settings.videoCodec === "prores" ? "yuv422p10le" : "yuv420p";
      args.push("-pix_fmt", pixFmt, "-r", `${fps.num}/${fps.den}`);
      args.push("-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", "-color_range", "tv");
    }
    const audio = audioEncoder(settings.audioCodec, settings.audioBitrateKbps, caps);
    if (compiled.audioLabel) args.push("-map", `[${compiled.audioLabel}]`, ...audio.args, "-ar", String(project.settings.sampleRate));
    if (settings.container === "mp4" || settings.container === "mov") args.push("-movflags", "+faststart");
    args.push("-t", durationSeconds.toFixed(6), ffmpeg.outputArg(tmp));

    const started = Date.now();
    await ffmpeg.run(args, {
      timeoutMs: ffmpeg.config.limits.renderTimeoutMs,
      ...(request.signal ? { signal: request.signal } : {}),
      onStdoutLine: (line) => {
        const m = /^out_time_us=(\d+)/.exec(line);
        if (m && request.onProgress && durationSeconds > 0) {
          request.onProgress(Math.min(0.99, Number(m[1]) / 1e6 / durationSeconds), `Encoding with ${video?.name ?? audio.name}`);
        }
      }
    });
    return { video, audio, elapsedMs: Date.now() - started };
  };

  let fellBackToCpu = false;
  let outcome;
  try {
    outcome = await attempt(true);
  } catch (error) {
    await rm(tmp, { force: true });
    const usedHardware = settings.hardware === "auto" && withVideo && caps.hardwareEncoders.length > 0;
    if (error instanceof StudioError && error.code === "process_failed" && usedHardware) {
      fellBackToCpu = true;
      request.onProgress?.(0, "Hardware encoder failed; retrying on the CPU");
      try {
        outcome = await attempt(false);
      } catch (retryError) {
        await rm(tmp, { force: true });
        throw retryError;
      }
    } else {
      throw error;
    }
  }

  await rename(tmp, request.output);
  const sizeBytes = (await stat(request.output)).size;
  request.onProgress?.(0.995, "Validating export with ffprobe");
  const validation = await validateExport(ffmpeg, request.output, {
    durationTicks: compiled.duration as Ticks,
    ...(withVideo ? { width: outW, height: outH, frameRate: fps, videoCodec: settings.videoCodec! } : {}),
    audio: { sampleRate: project.settings.sampleRate, channels: project.settings.channels },
    container: settings.container
  });
  return {
    output: request.output,
    encoder: {
      ...(outcome.video ? { video: outcome.video.name } : {}),
      audio: outcome.audio.name,
      hardware: outcome.video?.hardware ?? false,
      fellBackToCpu
    },
    durationSeconds,
    elapsedMs: outcome.elapsedMs,
    sizeBytes,
    validation,
    warnings: compiled.warnings
  };
}

/** Render one timeline frame to a PNG/JPEG (no audio). */
export async function renderFrame(ffmpeg: Ffmpeg, project: VideoProject, at: Ticks, output: string, maxHeight?: number, signal?: AbortSignal): Promise<{ output: string; width: number; height: number }> {
  const frame = Math.round((TICKS_PER_SECOND * project.settings.frameRate.den) / project.settings.frameRate.num);
  // The frame showing at `at`: a window that starts between two frames can miss both.
  const start = snapToFrame(at, project.settings.frameRate, "floor");
  const range = { start, end: start + frame };
  const captions = await prepareBurnIn(ffmpeg, project, range);
  try {
    const compiled = compileProject(project, { video: true, audio: false, range, ...(maxHeight ? { maxHeight } : {}), ...(captions.files.length ? { burnIn: captions.files } : {}) }, ffmpeg);
    const args = ["-y", "-loglevel", "error", ...compiled.inputArgs, "-filter_complex", compiled.filterComplex, "-map", `[${compiled.videoLabel}]`, "-frames:v", "1"];
    if (output.endsWith(".jpg") || output.endsWith(".jpeg")) args.push("-q:v", "2");
    args.push("-update", "1", ffmpeg.outputArg(output));
    await ffmpeg.run(args, { timeoutMs: ffmpeg.config.limits.frameTimeoutMs, ...(signal ? { signal } : {}) });
    const written = await stat(output).catch(() => undefined);
    if (!written?.size) throw new StudioError("process_failed", `FFmpeg produced no frame at ${(at / TICKS_PER_SECOND).toFixed(3)} s.`, "Try a time a frame earlier or later, and report this with get_diagnostics.");
    return { output, width: compiled.outputWidth, height: compiled.outputHeight };
  } finally {
    await captions.cleanup();
  }
}
