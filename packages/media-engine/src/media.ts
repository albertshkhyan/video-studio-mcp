import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { StudioError } from "@video-studio/core";
import { type Asset, type Ticks, ticksToFfmpegTime, ticksToSeconds } from "@video-studio/project-schema";
import { type Ffmpeg, alphaDecoder } from "./ffmpeg.js";

const t = ticksToFfmpegTime;

/** One frame of source media as JPEG/PNG, scaled to `height`. Seeks; never decodes the whole file. */
export async function extractFrame(ffmpeg: Ffmpeg, asset: Asset, at: Ticks, output: string, height: number, signal?: AbortSignal): Promise<string> {
  if (!asset.media.hasVideo) throw new StudioError("unsupported", `"${asset.name}" has no picture.`);
  const seek = asset.kind === "image" ? 0 : Math.min(at, Math.max(0, asset.media.durationTicks - 1));
  const args = ["-y", "-loglevel", "error", ...(asset.kind === "image" ? ["-protocol_whitelist", "file,pipe", "-i", `file:${asset.path}`] : ffmpeg.inputArgs(asset.path, { seek: t(seek), ...(alphaDecoder(asset) ? { decoder: alphaDecoder(asset)! } : {}) }))];
  args.push("-map", "0:v:0", "-frames:v", "1", "-vf", `scale=-2:'min(${height},ih)'`);
  if (/\.jpe?g$/i.test(output)) args.push("-q:v", "3");
  args.push("-update", "1", ffmpeg.outputArg(output));
  await ffmpeg.run(args, { timeoutMs: ffmpeg.config.limits.frameTimeoutMs, ...(signal ? { signal } : {}) });
  return output;
}

/** Evenly spaced sample times inside the media (avoids the very first/last frame). */
export function sampleTimes(duration: Ticks, count: number): Ticks[] {
  if (count <= 0) return [];
  const step = duration / (count + 1);
  return Array.from({ length: count }, (_, i) => Math.round(step * (i + 1)));
}

/** A grid of evenly spaced frames, one seek per tile. */
export async function contactSheet(
  ffmpeg: Ffmpeg,
  asset: Asset,
  output: string,
  options: { columns: number; rows: number; tileHeight: number },
  signal?: AbortSignal
): Promise<{ output: string; times: number[] }> {
  const count = options.columns * options.rows;
  const times = asset.kind === "image" ? [0] : sampleTimes(asset.media.durationTicks, count);
  const dir = await mkdtemp(path.join(tmpdir(), "vs-sheet-"));
  try {
    for (const [i, at] of times.entries()) {
      await extractFrame(ffmpeg, asset, at, path.join(dir, `${String(i).padStart(4, "0")}.png`), options.tileHeight, signal);
    }
    const produced = (await readdir(dir)).filter((f) => f.endsWith(".png")).length;
    if (produced === 0) throw new StudioError("process_failed", "No frames could be extracted for the contact sheet.");
    const args = [
      "-y",
      "-loglevel",
      "error",
      "-protocol_whitelist",
      "file,pipe",
      "-framerate",
      "1",
      "-start_number",
      "0",
      "-i",
      `file:${path.join(dir, "%04d.png")}`,
      "-vf",
      `tile=${options.columns}x${options.rows}:padding=4:margin=4:color=0x111111`,
      "-frames:v",
      "1",
      ...(/\.jpe?g$/i.test(output) ? ["-q:v", "3"] : []),
      "-update",
      "1",
      ffmpeg.outputArg(output)
    ];
    await ffmpeg.run(args, { timeoutMs: ffmpeg.config.limits.frameTimeoutMs, ...(signal ? { signal } : {}) });
    return { output, times: times.map((x) => Number(ticksToSeconds(x).toFixed(3))) };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** Waveform image of the first audio stream. */
export async function waveform(ffmpeg: Ffmpeg, asset: Asset, output: string, size: { width: number; height: number }, signal?: AbortSignal): Promise<string> {
  if (!asset.media.hasAudio) throw new StudioError("unsupported", `"${asset.name}" has no audio.`);
  const args = [
    "-y",
    "-loglevel",
    "error",
    ...ffmpeg.inputArgs(asset.path),
    "-filter_complex",
    `[0:a:0]aformat=channel_layouts=mono,showwavespic=s=${size.width}x${size.height}:colors=0x4fc3f7:scale=sqrt[w]`,
    "-map",
    "[w]",
    "-frames:v",
    "1",
    "-update",
    "1",
    ffmpeg.outputArg(output)
  ];
  await ffmpeg.run(args, { timeoutMs: ffmpeg.config.limits.analysisTimeoutMs, ...(signal ? { signal } : {}) });
  return output;
}

/** Extract a source's audio (optionally a range) to WAV/FLAC/M4A/MP3. */
export async function extractAudio(
  ffmpeg: Ffmpeg,
  asset: Asset,
  output: string,
  options: { start?: Ticks; end?: Ticks; sampleRate?: number; mono?: boolean },
  signal?: AbortSignal
): Promise<string> {
  if (!asset.media.hasAudio) throw new StudioError("unsupported", `"${asset.name}" has no audio.`);
  const start = options.start ?? 0;
  const endTicks = options.end ?? asset.media.durationTicks;
  if (endTicks <= start) throw new StudioError("invalid_input", "The audio range is empty.");
  const ext = path.extname(output).toLowerCase();
  const codec: Record<string, string[]> = {
    ".wav": ["-c:a", "pcm_s16le"],
    ".flac": ["-c:a", "flac"],
    ".m4a": ["-c:a", "aac", "-b:a", "256k"],
    ".mp3": ["-c:a", "libmp3lame", "-b:a", "320k"]
  };
  const codecArgs = codec[ext];
  if (!codecArgs) throw new StudioError("invalid_input", `Unsupported audio extension "${ext}".`, "Use .wav, .flac, .m4a or .mp3.");
  const args = ["-y", "-loglevel", "error", ...ffmpeg.inputArgs(asset.path, { seek: t(start), duration: t(endTicks - start) }), "-map", "0:a:0", "-vn", ...codecArgs];
  if (options.sampleRate) args.push("-ar", String(options.sampleRate));
  if (options.mono) args.push("-ac", "1");
  args.push(ffmpeg.outputArg(output));
  await ffmpeg.run(args, { timeoutMs: ffmpeg.config.limits.analysisTimeoutMs, ...(signal ? { signal } : {}) });
  return output;
}

/**
 * A preview stand-in: same timing (every frame kept, same rate and length),
 * smaller picture, short GOP for quick seeks. Never used for exports.
 */
export async function makeProxy(
  ffmpeg: Ffmpeg,
  asset: Asset,
  output: string,
  height: number,
  options: { signal?: AbortSignal; onProgress?: (fraction: number) => void } = {}
): Promise<{ width: number; height: number }> {
  const video = asset.media.streams.find((s) => s.type === "video" && !s.isAttachedPicture);
  if (!video?.width || !video.height || asset.kind !== "video") throw new StudioError("unsupported", `"${asset.name}" is not a moving picture; it needs no proxy.`);
  if (video.hasAlpha) throw new StudioError("unsupported", `"${asset.name}" has transparency, which an H.264 proxy would lose.`);
  const h = Math.min(video.height, Math.max(144, Math.round(height / 2) * 2));
  const quarter = Math.abs(Math.round((video.rotation ?? 0) / 90)) % 2 === 1;
  const [sw, sh] = quarter ? [video.height, video.width] : [video.width, video.height];
  const outH = quarter ? Math.max(2, Math.round((h * sh) / sw / 2) * 2) : h;
  const outW = Math.max(2, Math.round((outH * sw) / sh / 2) * 2);
  const seconds = ticksToSeconds(asset.media.durationTicks);
  const args = ["-y", "-loglevel", "error", "-nostats", "-progress", "pipe:1", ...ffmpeg.inputArgs(asset.path), "-map", "0:v:0"];
  if (asset.media.hasAudio) args.push("-map", "0:a:0", "-c:a", "aac", "-b:a", "128k");
  args.push("-vf", `scale=${outW}:${outH}:flags=bicubic,format=yuv420p`, "-fps_mode", "passthrough", "-c:v", "libx264", "-preset", "veryfast", "-crf", "26", "-g", "15", "-movflags", "+faststart");
  args.push(ffmpeg.outputArg(output));
  await ffmpeg.run(args, {
    timeoutMs: ffmpeg.config.limits.renderTimeoutMs,
    ...(options.signal ? { signal: options.signal } : {}),
    onStdoutLine: (line) => {
      const m = /^out_time_us=(\d+)/.exec(line);
      if (m && options.onProgress && seconds > 0) options.onProgress(Math.min(0.99, Number(m[1]) / 1e6 / seconds));
    }
  });
  return { width: outW, height: outH };
}
