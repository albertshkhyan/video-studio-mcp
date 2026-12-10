import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { StudioError } from "@video-studio/core";
import type { Ffmpeg } from "./ffmpeg.js";

/** Width of the greyscale frames saliency is measured on. */
export const SALIENCY_WIDTH = 160;

export interface ColumnSaliency {
  /** Weight per column (SALIENCY_WIDTH entries), summing to 1 when anything was found. */
  weights: Float64Array;
  /** Frames that could be decoded. */
  samples: number;
  /** Share of the weight that came from motion between frames 0.2 s apart. */
  motionShare: number;
}

function normalise(v: Float64Array): Float64Array {
  let total = 0;
  for (const x of v) total += x;
  if (total > 0) for (let i = 0; i < v.length; i++) v[i]! /= total;
  return v;
}

/**
 * Where the picture's interest lies, column by column: detail (gradient
 * energy) and, more strongly, motion between two frames 0.2 s apart, summed
 * over the sampled times. A measured signal; reading it as "the subject" is a
 * heuristic.
 */
export async function columnSaliency(
  ffmpeg: Ffmpeg,
  file: string,
  sourceSize: { width: number; height: number },
  times: readonly number[],
  signal?: AbortSignal
): Promise<ColumnSaliency> {
  const W = SALIENCY_WIDTH;
  const H = Math.max(2, Math.round((W * sourceSize.height) / sourceSize.width / 2) * 2);
  const weights = new Float64Array(W);
  let samples = 0;
  let motionTotal = 0;
  let detailTotal = 0;
  for (const at of times) {
    const chunks: Buffer[] = [];
    const args = ["-loglevel", "error", ...ffmpeg.inputArgs(file, at > 0 ? { seek: at.toFixed(6) } : {})];
    args.push("-map", "0:v:0", "-frames:v", "2", "-vf", `fps=5,scale=${W}:${H}:flags=area,format=gray`, "-f", "rawvideo", "pipe:1");
    await ffmpeg.run(args, { timeoutMs: ffmpeg.config.limits.frameTimeoutMs, ...(signal ? { signal } : {}), onStdoutData: (c) => chunks.push(c) });
    const data = Buffer.concat(chunks);
    if (data.length < W * H) continue;
    samples++;
    const a = data.subarray(0, W * H);
    const b = data.length >= 2 * W * H ? data.subarray(W * H, 2 * W * H) : undefined;
    const detail = new Float64Array(W);
    const motion = new Float64Array(W);
    for (let y = 0; y < H - 1; y++) {
      for (let x = 0; x < W - 1; x++) {
        const i = y * W + x;
        detail[x]! += Math.abs(a[i + 1]! - a[i]!) + Math.abs(a[i + W]! - a[i]!);
        // Ignore sensor noise and compression shimmer.
        if (b) {
          const d = Math.abs(b[i]! - a[i]!);
          if (d > 12) motion[x]! += d;
        }
      }
    }
    const m = motion.reduce((s, v) => s + v, 0);
    detailTotal += 1;
    // Motion counts when it is more than a few scattered pixels.
    const moving = m > W * H * 0.5;
    if (moving) motionTotal += 1;
    normalise(detail);
    normalise(motion);
    for (let x = 0; x < W; x++) weights[x]! += moving ? 0.35 * detail[x]! + 0.65 * motion[x]! : detail[x]!;
  }
  if (samples === 0) throw new StudioError("process_failed", "No frame could be decoded for framing.", "Check the clip's source range is inside the media.");
  return { weights: normalise(weights), samples, motionShare: detailTotal ? motionTotal / detailTotal : 0 };
}

export interface CropWindow {
  /** Centre of the chosen window, as a fraction of the source width. */
  center: number;
  /** Share of the saliency inside the chosen window. */
  share: number;
  /** Share inside a centred window of the same width. */
  centredShare: number;
  /** True when the centre was kept because moving off it gained too little. */
  centred: boolean;
}

/**
 * The horizontal window (a fraction of the width) holding the most saliency,
 * with a slight preference for the centre. Moving off-centre must gain at
 * least `minGain` of the total weight; otherwise the centre is kept.
 */
export function bestWindow(weights: ArrayLike<number>, windowFraction: number, minGain = 0.05): CropWindow {
  const n = weights.length;
  const w = Math.max(1, Math.min(n, Math.round(windowFraction * n)));
  const prefix = new Float64Array(n + 1);
  for (let i = 0; i < n; i++) prefix[i + 1] = prefix[i]! + weights[i]!;
  const total = prefix[n]! || 1;
  const sum = (from: number) => (prefix[from + w]! - prefix[from]!) / total;
  const centredFrom = Math.round((n - w) / 2);
  const centredShare = sum(centredFrom);
  let bestFrom = centredFrom;
  let best = -Infinity;
  for (let from = 0; from + w <= n; from++) {
    // A light pull to the centre breaks ties and avoids drifting on flat pictures.
    const pull = 1 - 0.1 * Math.abs(from - centredFrom) / Math.max(1, n - w);
    const score = sum(from) * pull;
    if (score > best) {
      best = score;
      bestFrom = from;
    }
  }
  const share = sum(bestFrom);
  if (share - centredShare < minGain) return { center: 0.5, share: centredShare, centredShare, centred: true };
  // Centre the window on what it holds (a subject sitting at the window's edge looks cramped),
  // as long as that keeps nearly all of it.
  let mass = 0;
  let moment = 0;
  for (let i = bestFrom; i < bestFrom + w; i++) {
    mass += weights[i]!;
    moment += weights[i]! * (i + 0.5);
  }
  if (mass > 0) {
    const from = Math.max(0, Math.min(n - w, Math.round(moment / mass - w / 2)));
    if (sum(from) >= share - 0.02) return { center: (from + w / 2) / n, share: sum(from), centredShare, centred: false };
  }
  return { center: (bestFrom + w / 2) / n, share, centredShare, centred: false };
}

/**
 * A sheet of source frames with the kept window outlined, one tile per shot,
 * so the framing decisions can be checked by eye.
 */
export async function cropMapSheet(
  ffmpeg: Ffmpeg,
  items: ReadonlyArray<{ file: string; at: number; center: number; windowFraction: number }>,
  output: string,
  options: { columns: number; tileWidth: number; signal?: AbortSignal }
): Promise<{ output: string; tiles: number }> {
  if (items.length === 0) throw new StudioError("invalid_input", "No shots to show.");
  const dir = await mkdtemp(path.join(tmpdir(), "vs-cropmap-"));
  try {
    const tileW = options.tileWidth;
    let i = 0;
    for (const item of items) {
      const left = Math.max(0, Math.min(1 - item.windowFraction, item.center - item.windowFraction / 2));
      const box = `drawbox=x=iw*${left.toFixed(4)}:y=0:w=iw*${item.windowFraction.toFixed(4)}:h=ih:color=yellow@0.9:t=4`;
      const dim = `drawbox=x=0:y=0:w=iw*${left.toFixed(4)}:h=ih:color=black@0.45:t=fill,drawbox=x=iw*${(left + item.windowFraction).toFixed(4)}:y=0:w=iw:h=ih:color=black@0.45:t=fill`;
      const args = ["-loglevel", "error", "-y", ...ffmpeg.inputArgs(item.file, item.at > 0 ? { seek: item.at.toFixed(6) } : {})];
      args.push("-map", "0:v:0", "-frames:v", "1", "-vf", `scale=${tileW}:-2,setsar=1,${dim},${box}`, ffmpeg.outputArg(path.join(dir, `tile${String(++i).padStart(3, "0")}.png`)));
      await ffmpeg.run(args, { timeoutMs: ffmpeg.config.limits.frameTimeoutMs, ...(options.signal ? { signal: options.signal } : {}) });
    }
    await assembleTiles(ffmpeg, dir, items.length, output, options);
    return { output, tiles: items.length };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** Tile tile001.png… in `dir` into one sheet. */
export async function assembleTiles(
  ffmpeg: Ffmpeg,
  dir: string,
  count: number,
  output: string,
  options: { columns: number; tileWidth: number; signal?: AbortSignal }
): Promise<void> {
  const columns = Math.min(options.columns, count);
  const rows = Math.ceil(count / columns);
  const args = ["-loglevel", "error", "-y", "-protocol_whitelist", "file", "-framerate", "1", "-start_number", "1", "-i", `file:${path.join(dir, "tile%03d.png")}`];
  args.push("-vf", `scale=${options.tileWidth}:-2,tile=${columns}x${rows}:padding=4:margin=4:color=0x202020`, "-frames:v", "1", "-q:v", "3", ffmpeg.outputArg(output));
  await ffmpeg.run(args, { timeoutMs: ffmpeg.config.limits.frameTimeoutMs, ...(options.signal ? { signal: options.signal } : {}) });
}
