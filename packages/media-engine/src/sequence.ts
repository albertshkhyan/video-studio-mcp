import path from "node:path";
import { stat } from "node:fs/promises";
import { StudioError } from "@video-studio/core";
import type { Rational } from "@video-studio/project-schema";
import type { Ffmpeg } from "./ffmpeg.js";

/** Still-image formats accepted as sequence frames. */
export const SEQUENCE_EXTENSIONS = ["png", "jpg", "jpeg", "tif", "tiff", "exr", "dpx", "webp", "bmp", "tga"] as const;
export const MAX_SEQUENCE_FRAMES = 100_000;

export interface ImageSequence {
  folder: string;
  /** Text before and after the frame number, e.g. "shot_" and ".png". */
  prefix: string;
  suffix: string;
  /** Digits in a zero-padded number; 0 when numbers are not padded. */
  padding: number;
  firstFrame: number;
  frames: number;
  totalBytes: number;
  /** Human-readable pattern, e.g. /renders/shot_%04d.png. */
  pattern: string;
  /** Set when a later frame exists past a missing one. */
  gapAfter?: number;
}

/** Split "shot_0012.png" into prefix, number and suffix (the last run of digits). */
export function parseFrameName(file: string): { prefix: string; digits: string; suffix: string } | undefined {
  const ext = path.extname(file);
  if (!SEQUENCE_EXTENSIONS.includes(ext.slice(1).toLowerCase() as (typeof SEQUENCE_EXTENSIONS)[number])) return undefined;
  const stem = file.slice(0, file.length - ext.length);
  const m = /^(.*?)(\d+)$/.exec(stem);
  if (!m) return undefined;
  return { prefix: m[1]!, digits: m[2]!, suffix: ext };
}

export function frameFileName(seq: Pick<ImageSequence, "prefix" | "suffix" | "padding">, n: number): string {
  return `${seq.prefix}${seq.padding ? String(n).padStart(seq.padding, "0") : String(n)}${seq.suffix}`;
}

/**
 * Find the numbered frames that follow `firstFile`. `check` resolves each
 * frame through the caller's path rules (allowed folders, no symlinks out)
 * and returns its real path; frames stop at the first missing number.
 */
export async function findSequence(firstFile: string, check: (file: string) => Promise<string>, limit = MAX_SEQUENCE_FRAMES): Promise<ImageSequence> {
  const folder = path.dirname(firstFile);
  const parsed = parseFrameName(path.basename(firstFile));
  if (!parsed) {
    throw new StudioError("invalid_input", `"${path.basename(firstFile)}" does not look like a numbered frame.`, `Give the first frame of a sequence such as shot_0001.png (formats: ${SEQUENCE_EXTENSIONS.join(", ")}).`);
  }
  const padding = parsed.digits.length > 1 && parsed.digits.startsWith("0") ? parsed.digits.length : 0;
  const base = { prefix: parsed.prefix, suffix: parsed.suffix, padding };
  const firstFrame = Number(parsed.digits);
  let frames = 0;
  let totalBytes = 0;
  for (let n = firstFrame; frames < limit; n++) {
    const file = path.join(folder, frameFileName(base, n));
    const info = await stat(file).catch(() => undefined);
    if (!info?.isFile()) break;
    const real = await check(file);
    if (path.dirname(real) !== folder) throw new StudioError("forbidden_path", `Frame ${path.basename(file)} is a link to another folder.`, "Copy the frames into one folder.");
    totalBytes += info.size;
    frames++;
  }
  if (frames === 0) throw new StudioError("not_found", `No frame found at ${firstFile}.`);
  if (frames >= limit) throw new StudioError("invalid_input", `The sequence has more than ${limit} frames.`, "Split it into shorter sequences.");
  let gapAfter: number | undefined;
  for (let skip = 2; skip <= 10; skip++) {
    const later = path.join(folder, frameFileName(base, firstFrame + frames - 1 + skip));
    if (await stat(later).then((s) => s.isFile(), () => false)) {
      gapAfter = firstFrame + frames - 1;
      break;
    }
  }
  const token = padding ? `%0${padding}d` : "%d";
  return {
    folder,
    ...base,
    firstFrame,
    frames,
    totalBytes,
    pattern: path.join(folder, `${parsed.prefix}${token}${parsed.suffix}`),
    ...(gapAfter !== undefined ? { gapAfter } : {})
  };
}

/** The image2 pattern with every literal "%" escaped, so only the frame token is expanded. */
export function image2Pattern(seq: ImageSequence): string {
  const esc = (s: string) => s.replaceAll("%", "%%");
  return path.join(esc(seq.folder), `${esc(seq.prefix)}${seq.padding ? `%0${seq.padding}d` : "%d"}${esc(seq.suffix)}`);
}

/**
 * Transcode the frames to a lossless FFV1 Matroska file (alpha kept), so the
 * rest of the studio can treat the sequence as one video file.
 */
export async function encodeSequence(
  ffmpeg: Ffmpeg,
  seq: ImageSequence,
  output: string,
  frameRate: Rational,
  options: { signal?: AbortSignal; onProgress?: (fraction: number) => void } = {}
): Promise<void> {
  const args = [
    "-y",
    "-loglevel",
    "error",
    "-nostats",
    "-progress",
    "pipe:1",
    "-protocol_whitelist",
    "file,pipe",
    "-f",
    "image2",
    "-pattern_type",
    "sequence",
    "-start_number",
    String(seq.firstFrame),
    "-framerate",
    `${frameRate.num}/${frameRate.den}`,
    "-i",
    `file:${image2Pattern(seq)}`,
    "-frames:v",
    String(seq.frames),
    "-map",
    "0:v:0",
    "-c:v",
    "ffv1",
    "-level",
    "3",
    "-g",
    "1",
    "-slices",
    "4",
    "-slicecrc",
    "1",
    ffmpeg.outputArg(output)
  ];
  await ffmpeg.run(args, {
    timeoutMs: ffmpeg.config.limits.renderTimeoutMs,
    ...(options.signal ? { signal: options.signal } : {}),
    onStdoutLine: (line) => {
      const m = /^frame=(\d+)/.exec(line);
      if (m && options.onProgress) options.onProgress(Math.min(0.99, Number(m[1]) / seq.frames));
    }
  });
}
