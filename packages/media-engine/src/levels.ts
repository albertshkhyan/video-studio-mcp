import { type Ticks, TICKS_PER_SECOND } from "@video-studio/project-schema";
import type { Ffmpeg } from "./ffmpeg.js";

/** EBU R128 loudness of one stretch of a file's first audio stream. */
export interface RangeLoudness {
  /** Integrated loudness in LUFS; null when the range is silent (gated out). */
  integratedLufs: number | null;
  /** True peak in dBTP; null when silent. */
  truePeakDbtp: number | null;
  loudnessRangeLu: number | null;
  seconds: number;
}

/** Shortest range worth measuring: EBU R128 integrates 400 ms blocks. */
export const MIN_LOUDNESS_SECONDS = 1;

const t = (ticks: Ticks) => (ticks / TICKS_PER_SECOND).toFixed(6);

/** Parse the summary that FFmpeg's ebur128 filter prints at the end. */
export function parseEbur128Summary(lines: readonly string[]): Omit<RangeLoudness, "seconds"> {
  const text = lines.slice(-40).join("\n");
  const pick = (re: RegExp): number | null => {
    const m = re.exec(text);
    if (!m || m[1] === "-inf") return null;
    const n = Number(m[1]);
    return Number.isFinite(n) ? n : null;
  };
  const integrated = pick(/I:\s*(-?[\d.]+|-inf)\s*LUFS/);
  return {
    // ebur128 reports -70 LUFS (the absolute gate) for silence.
    integratedLufs: integrated !== null && integrated <= -70 ? null : integrated,
    loudnessRangeLu: pick(/LRA:\s*(-?[\d.]+)\s*LU\b/),
    truePeakDbtp: pick(/Peak:\s*(-?[\d.]+|-inf)\s*dBFS/)
  };
}

/** Measure integrated loudness and true peak of [start, start + duration) of a file. */
export async function measureRangeLoudness(
  ffmpeg: Ffmpeg,
  file: string,
  range: { start: Ticks; duration: Ticks },
  ctx: { signal?: AbortSignal } = {}
): Promise<RangeLoudness> {
  const lines: string[] = [];
  const args = ["-loglevel", "info", "-nostats"];
  if (ffmpeg.config.limits.ffmpegThreads > 0) args.push("-threads", String(ffmpeg.config.limits.ffmpegThreads));
  args.push(...ffmpeg.inputArgs(file, { seek: t(range.start), duration: t(range.duration) }));
  args.push("-map", "0:a:0", "-vn", "-af", "ebur128=peak=true:framelog=quiet", "-f", "null", "-");
  await ffmpeg.run(args, {
    timeoutMs: ffmpeg.config.limits.analysisTimeoutMs,
    ...(ctx.signal ? { signal: ctx.signal } : {}),
    onStderrLine: (line) => {
      lines.push(line);
      if (lines.length > 200) lines.shift();
    }
  });
  return { ...parseEbur128Summary(lines), seconds: range.duration / TICKS_PER_SECOND };
}

export const dbToGain = (db: number): number => Math.pow(10, db / 20);
export const gainToDb = (gain: number): number => (gain > 0 ? 20 * Math.log10(gain) : -Infinity);

/**
 * Loudness of several stretches played one after another, from their
 * individual integrated loudness: an energy average weighted by duration.
 * It ignores the relative gate across stretches, so it is an estimate (close
 * when the stretches are each reasonably steady).
 */
export function combineLoudness(parts: ReadonlyArray<{ lufs: number; seconds: number }>): number | null {
  let energy = 0;
  let seconds = 0;
  for (const p of parts) {
    if (!(p.seconds > 0) || !Number.isFinite(p.lufs)) continue;
    energy += p.seconds * Math.pow(10, p.lufs / 10);
    seconds += p.seconds;
  }
  return seconds > 0 ? 10 * Math.log10(energy / seconds) : null;
}

export interface GainDecision {
  /** Gain to apply, in dB (negative lowers). */
  gainDb: number;
  /** What set the gain: the loudness target, the true-peak ceiling, or the maximum boost. */
  limitedBy: "target" | "true_peak" | "max_gain";
  /** Loudness after the gain. */
  resultLufs: number;
  resultPeakDbtp: number | null;
}

/**
 * The gain that brings `measuredLufs` to `targetLufs` without pushing the true
 * peak above `ceilingDbtp` or boosting by more than `maxGainDb`. A limiter
 * could go louder; this only scales, so it never adds distortion.
 */
export function loudnessGain(options: { measuredLufs: number; truePeakDbtp: number | null; targetLufs: number; ceilingDbtp: number; maxGainDb: number }): GainDecision {
  let gainDb = options.targetLufs - options.measuredLufs;
  let limitedBy: GainDecision["limitedBy"] = "target";
  if (gainDb > options.maxGainDb) {
    gainDb = options.maxGainDb;
    limitedBy = "max_gain";
  }
  if (options.truePeakDbtp !== null && options.truePeakDbtp + gainDb > options.ceilingDbtp) {
    gainDb = options.ceilingDbtp - options.truePeakDbtp;
    limitedBy = "true_peak";
  }
  gainDb = Math.round(gainDb * 100) / 100;
  return {
    gainDb,
    limitedBy,
    resultLufs: Math.round((options.measuredLufs + gainDb) * 10) / 10,
    resultPeakDbtp: options.truePeakDbtp === null ? null : Math.round((options.truePeakDbtp + gainDb) * 10) / 10
  };
}
