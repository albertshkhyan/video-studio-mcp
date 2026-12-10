import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { StudioError } from "@video-studio/core";
import type { Ffmpeg } from "./ffmpeg.js";
import { assembleTiles } from "./framing.js";

/**
 * Region tracking by template matching: the region's pixels (greyscale, at a
 * reduced size) are searched for in each next frame around the last position,
 * scored by normalised cross-correlation, refined to sub-pixel precision and
 * the template slowly updated while the match is strong. Deterministic and
 * local. It follows a patch of texture, not an object: it does not handle
 * large scale changes, rotation or occlusion, and it stops when the match
 * gets weak instead of guessing.
 */

export interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface TrackSample {
  /** Source time, seconds. */
  time: number;
  /** Box in source pixels. */
  box: Box;
  /** Peak normalised cross-correlation, 0..1. */
  confidence: number;
}

export interface TrackResult {
  samples: TrackSample[];
  /** Source time where the match got too weak to go on, per direction. */
  lostForward?: number;
  lostBackward?: number;
  analysisWidth: number;
}

export interface GrayFrame {
  width: number;
  height: number;
  data: Uint8Array;
}

/** Template side the matcher works at (analysis pixels). */
const TEMPLATE_TARGET = 40;
const MAX_FRAMES = 3000;

interface Template {
  w: number;
  h: number;
  pixels: Float64Array;
}

function cut(frame: GrayFrame, x0: number, y0: number, w: number, h: number): Template {
  const pixels = new Float64Array(w * h);
  for (let y = 0; y < h; y++) {
    const sy = Math.min(frame.height - 1, Math.max(0, y0 + y));
    for (let x = 0; x < w; x++) {
      const sx = Math.min(frame.width - 1, Math.max(0, x0 + x));
      pixels[y * w + x] = frame.data[sy * frame.width + sx]!;
    }
  }
  return { w, h, pixels };
}

function stats(t: Template): { mean: number; norm: number; centred: Float64Array } {
  let sum = 0;
  for (const v of t.pixels) sum += v;
  const mean = sum / t.pixels.length;
  const centred = new Float64Array(t.pixels.length);
  let sq = 0;
  for (let i = 0; i < t.pixels.length; i++) {
    centred[i] = t.pixels[i]! - mean;
    sq += centred[i]! * centred[i]!;
  }
  return { mean, norm: Math.sqrt(sq), centred };
}

/** NCC of the template at top-left (x0, y0) of the frame; -1 when outside or flat. */
function ncc(frame: GrayFrame, tpl: { w: number; h: number; centred: Float64Array; norm: number }, x0: number, y0: number): number {
  if (x0 < 0 || y0 < 0 || x0 + tpl.w > frame.width || y0 + tpl.h > frame.height || tpl.norm === 0) return -1;
  let sum = 0;
  let sumSq = 0;
  let cross = 0;
  const n = tpl.w * tpl.h;
  for (let y = 0; y < tpl.h; y++) {
    const row = (y0 + y) * frame.width + x0;
    const trow = y * tpl.w;
    for (let x = 0; x < tpl.w; x++) {
      const v = frame.data[row + x]!;
      sum += v;
      sumSq += v * v;
      cross += v * tpl.centred[trow + x]!;
    }
  }
  const variance = sumSq - (sum * sum) / n;
  if (variance <= 1e-6) return -1;
  return cross / (Math.sqrt(variance) * tpl.norm);
}

/** Sub-pixel offset of a peak from three samples (parabola through them). */
function parabola(a: number, b: number, c: number): number {
  const d = a - 2 * b + c;
  if (d >= 0 || !Number.isFinite(d)) return 0;
  return Math.max(-0.5, Math.min(0.5, (0.5 * (a - c)) / d));
}

export interface MatcherOptions {
  /** Stop when the best match falls below this. */
  minConfidence: number;
  /** Search radius in analysis pixels per frame. */
  radius?: number;
}

/**
 * Follow `box` (analysis pixels, in frames[0]) through the frames. Returns
 * one box per frame until the match fails; `lostAt` is the first failing index.
 */
export function trackFrames(frames: readonly GrayFrame[], box: Box, options: MatcherOptions): { boxes: Array<{ box: Box; confidence: number }>; lostAt?: number } {
  const first = frames[0];
  if (!first) return { boxes: [] };
  const w = Math.max(4, Math.round(box.width));
  const h = Math.max(4, Math.round(box.height));
  let x = box.x;
  let y = box.y;
  let template = cut(first, Math.round(x), Math.round(y), w, h);
  let st = stats(template);
  if (st.norm < 1e-3 * w * h) throw new StudioError("invalid_input", "The region is a flat colour: there is nothing to follow.", "Pick a region with visible texture or edges.");
  const radius = options.radius ?? Math.max(8, Math.round(0.6 * Math.max(w, h)));
  const boxes: Array<{ box: Box; confidence: number }> = [{ box: { x, y, width: w, height: h }, confidence: 1 }];
  for (let i = 1; i < frames.length; i++) {
    const frame = frames[i]!;
    const cx = Math.round(x);
    const cy = Math.round(y);
    const tpl = { w, h, centred: st.centred, norm: st.norm };
    let best = -2;
    let bx = cx;
    let by = cy;
    for (let dy = -radius; dy <= radius; dy++) {
      for (let dx = -radius; dx <= radius; dx++) {
        const score = ncc(frame, tpl, cx + dx, cy + dy);
        if (score > best) {
          best = score;
          bx = cx + dx;
          by = cy + dy;
        }
      }
    }
    if (best < options.minConfidence) return { boxes, lostAt: i };
    const sx = parabola(ncc(frame, tpl, bx - 1, by), best, ncc(frame, tpl, bx + 1, by));
    const sy = parabola(ncc(frame, tpl, bx, by - 1), best, ncc(frame, tpl, bx, by + 1));
    x = bx + sx;
    y = by + sy;
    boxes.push({ box: { x, y, width: w, height: h }, confidence: Math.min(1, best) });
    // Adapt slowly to gradual changes in appearance while the match is strong.
    if (best > 0.8) {
      const patch = cut(frame, bx, by, w, h);
      const blended = new Float64Array(template.pixels.length);
      for (let k = 0; k < blended.length; k++) blended[k] = 0.85 * template.pixels[k]! + 0.15 * patch.pixels[k]!;
      template = { w, h, pixels: blended };
      st = stats(template);
    }
  }
  return { boxes };
}

/** Decode a source range to small greyscale frames at `fps`. */
export async function decodeGray(
  ffmpeg: Ffmpeg,
  file: string,
  range: { start: number; end: number },
  size: { width: number; height: number },
  fps: number,
  signal?: AbortSignal
): Promise<Array<GrayFrame & { time: number }>> {
  const bytes = size.width * size.height;
  const expected = Math.ceil((range.end - range.start) * fps) + 1;
  if (expected > MAX_FRAMES) throw new StudioError("invalid_input", `Tracking ${expected} frames is more than the ${MAX_FRAMES} allowed in one pass.`, "Lower fps or track a shorter clip.");
  const frames: Array<GrayFrame & { time: number }> = [];
  let pending: Buffer = Buffer.alloc(0);
  const args = ["-loglevel", "error", ...ffmpeg.inputArgs(file, { ...(range.start > 0 ? { seek: range.start.toFixed(6) } : {}), duration: Math.max(0.01, range.end - range.start).toFixed(6) })];
  args.push("-map", "0:v:0", "-vf", `fps=${fps},scale=${size.width}:${size.height}:flags=area,format=gray`, "-f", "rawvideo", "pipe:1");
  await ffmpeg.run(args, {
    timeoutMs: ffmpeg.config.limits.analysisTimeoutMs,
    ...(signal ? { signal } : {}),
    onStdoutData: (chunk) => {
      pending = pending.length ? Buffer.concat([pending, chunk]) : chunk;
      while (pending.length >= bytes) {
        frames.push({ width: size.width, height: size.height, data: new Uint8Array(pending.subarray(0, bytes)), time: range.start + frames.length / fps });
        pending = pending.subarray(bytes);
      }
    }
  });
  return frames;
}

/**
 * Track a region of a source (box in source pixels at source time `at`)
 * forward to `end` and backward to `start`.
 */
export async function trackRegion(
  ffmpeg: Ffmpeg,
  file: string,
  sourceSize: { width: number; height: number },
  options: { at: number; start: number; end: number; box: Box; fps: number; minConfidence: number; signal?: AbortSignal; onProgress?: (fraction: number) => void }
): Promise<TrackResult> {
  const { box } = options;
  if (box.width < 4 || box.height < 4) throw new StudioError("invalid_input", "The region is too small to track (under 4 source pixels).");
  // Work at a size where the region is about TEMPLATE_TARGET pixels across (never upscaled, at most 960 wide).
  const k = Math.min(1, 960 / sourceSize.width, TEMPLATE_TARGET / Math.max(box.width, box.height * 0.75));
  const aw = Math.max(32, Math.round((sourceSize.width * k) / 2) * 2);
  const ah = Math.max(32, Math.round((sourceSize.height * k) / 2) * 2);
  const sx = aw / sourceSize.width;
  const sy = ah / sourceSize.height;
  const toAnalysis = (b: Box): Box => ({ x: b.x * sx, y: b.y * sy, width: b.width * sx, height: b.height * sy });
  const toSource = (b: Box): Box => ({ x: b.x / sx, y: b.y / sy, width: b.width / sx, height: b.height / sy });
  const samples: TrackSample[] = [];
  const result: TrackResult = { samples, analysisWidth: aw };

  if (options.end - options.at > 1 / options.fps) {
    const frames = await decodeGray(ffmpeg, file, { start: options.at, end: options.end }, { width: aw, height: ah }, options.fps, options.signal);
    options.onProgress?.(0.45);
    const fwd = trackFrames(frames, toAnalysis(box), { minConfidence: options.minConfidence });
    fwd.boxes.forEach((b, i) => samples.push({ time: frames[i]!.time, box: toSource(b.box), confidence: b.confidence }));
    if (fwd.lostAt !== undefined) result.lostForward = frames[fwd.lostAt]!.time;
  } else {
    samples.push({ time: options.at, box, confidence: 1 });
  }
  if (options.at - options.start > 1 / options.fps) {
    const frames = await decodeGray(ffmpeg, file, { start: options.start, end: options.at + 0.5 / options.fps }, { width: aw, height: ah }, options.fps, options.signal);
    options.onProgress?.(0.9);
    // The last decoded frame is the one at `at`; walk back from it.
    const reversed = [...frames].reverse();
    const back = trackFrames(reversed, toAnalysis(box), { minConfidence: options.minConfidence });
    back.boxes.slice(1).forEach((b, i) => samples.unshift({ time: reversed[i + 1]!.time, box: toSource(b.box), confidence: b.confidence }));
    if (back.lostAt !== undefined) result.lostBackward = reversed[back.lostAt]!.time;
  }
  samples.sort((a, b) => a.time - b.time);
  return result;
}

/** A sheet of source frames with a box drawn on each, to check tracking by eye. */
export async function boxSheet(
  ffmpeg: Ffmpeg,
  items: ReadonlyArray<{ file: string; at: number; box?: Box; boxes?: ReadonlyArray<{ box: Box; color?: string }>; sourceWidth: number; sourceHeight?: number; stillImage?: boolean }>,
  output: string,
  options: { columns: number; tileWidth: number; signal?: AbortSignal }
): Promise<{ output: string; tiles: number }> {
  if (items.length === 0) throw new StudioError("invalid_input", "Nothing to show.");
  const dir = await mkdtemp(path.join(tmpdir(), "vs-boxes-"));
  try {
    // Tiles must share one size for FFmpeg's tile filter: the tallest picture sets it, others are padded.
    const W = options.tileWidth;
    const heights = items.filter((it) => it.sourceHeight).map((it) => 2 * Math.round((W * it.sourceHeight!) / it.sourceWidth / 2));
    const H = heights.length === items.length ? Math.max(...heights) : undefined;
    let i = 0;
    for (const item of items) {
      const f = options.tileWidth / item.sourceWidth;
      const boxes = [...(item.box ? [{ box: item.box }] : []), ...(item.boxes ?? [])].slice(0, 64);
      const draw = boxes
        .map(({ box: b, color }) => `drawbox=x=${Math.round(b.x * f)}:y=${Math.round(b.y * f)}:w=${Math.max(2, Math.round(b.width * f))}:h=${Math.max(2, Math.round(b.height * f))}:color=${/^[a-z]+(@[0-9.]+)?$/.test(color ?? "") ? color : "yellow@0.9"}:t=3`)
        .join(",");
      const args = ["-loglevel", "error", "-y", ...ffmpeg.inputArgs(item.file, !item.stillImage && item.at > 0 ? { seek: item.at.toFixed(6) } : {})];
      args.push("-map", "0:v:0", "-frames:v", "1", "-vf", `scale=${W}:-2,setsar=1${draw ? `,${draw}` : ""}${H ? `,pad=${W}:${H}:0:(oh-ih)/2:color=0x202020` : ""}`, ffmpeg.outputArg(path.join(dir, `tile${String(++i).padStart(3, "0")}.png`)));
      await ffmpeg.run(args, { timeoutMs: ffmpeg.config.limits.frameTimeoutMs, ...(options.signal ? { signal: options.signal } : {}) });
    }
    await assembleTiles(ffmpeg, dir, items.length, output, options);
    return { output, tiles: items.length };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
