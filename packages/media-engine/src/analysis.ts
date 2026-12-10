import {
  type AnalysisKind,
  type AnalysisSegment,
  type Asset,
  TICKS_PER_SECOND,
  secondsToTicks,
  ticksToSeconds
} from "@video-studio/project-schema";
import { StudioError } from "@video-studio/core";
import type { Ffmpeg } from "./ffmpeg.js";

export interface AnalysisOutput {
  kind: AnalysisKind;
  parameters: Record<string, number | string | boolean>;
  segments: AnalysisSegment[];
  summary: Record<string, number | string | boolean | null>;
  tool: { name: string; version: string };
}

interface RunCtx {
  signal?: AbortSignal;
  onProgress?: (fraction: number) => void;
}

const num = (s: string | undefined) => (s === undefined ? NaN : Number(s));

/** Run ffmpeg over a media file with an analysis filter, collecting stderr lines. */
async function runAnalysis(ffmpeg: Ffmpeg, asset: Asset, kind: "audio" | "video", filter: string, ctx: RunCtx, onLine: (line: string) => void): Promise<void> {
  const durationSeconds = ticksToSeconds(asset.media.durationTicks);
  const args = ["-loglevel", "info", "-nostats", "-progress", "pipe:1"];
  if (ffmpeg.config.limits.ffmpegThreads > 0) args.push("-threads", String(ffmpeg.config.limits.ffmpegThreads));
  args.push(...ffmpeg.inputArgs(asset.path));
  if (kind === "audio") args.push("-map", "0:a:0", "-vn", "-af", filter);
  else args.push("-map", "0:v:0", "-an", "-vf", filter);
  args.push("-f", "null", "-");
  await ffmpeg.run(args, {
    timeoutMs: ffmpeg.config.limits.analysisTimeoutMs,
    ...(ctx.signal ? { signal: ctx.signal } : {}),
    onStderrLine: onLine,
    onStdoutLine: (line) => {
      const m = /^out_time_us=(\d+)/.exec(line);
      if (m && ctx.onProgress && durationSeconds > 0) ctx.onProgress(Math.min(0.99, Number(m[1]) / 1e6 / durationSeconds));
    }
  });
}

function requireStream(asset: Asset, kind: "audio" | "video"): void {
  if (kind === "audio" && !asset.media.hasAudio) throw new StudioError("unsupported", `"${asset.name}" has no audio stream.`);
  if (kind === "video" && (!asset.media.hasVideo || asset.kind === "image")) throw new StudioError("unsupported", `"${asset.name}" has no moving video to analyze.`);
}

async function version(ffmpeg: Ffmpeg): Promise<string> {
  return (await ffmpeg.capabilities()).ffmpegVersion;
}

const end = (asset: Asset) => asset.media.durationTicks;
const clampSeg = (asset: Asset, s: number, e: number) => ({ start: Math.max(0, Math.min(s, end(asset))), end: Math.max(0, Math.min(e, end(asset))) });

/** Silence: FFmpeg silencedetect. Each segment is a measured run below the threshold. */
export async function detectSilence(ffmpeg: Ffmpeg, asset: Asset, params: { noiseDb: number; minDurationSeconds: number }, ctx: RunCtx = {}): Promise<AnalysisOutput> {
  requireStream(asset, "audio");
  const segments: AnalysisSegment[] = [];
  let open: number | undefined;
  await runAnalysis(ffmpeg, asset, "audio", `silencedetect=noise=${params.noiseDb}dB:d=${params.minDurationSeconds}`, ctx, (line) => {
    const s = /silence_start:\s*(-?[\d.]+)/.exec(line);
    if (s) open = secondsToTicks(Math.max(0, num(s[1])));
    const e = /silence_end:\s*([\d.]+)/.exec(line);
    if (e && open !== undefined) {
      segments.push({ ...clampSeg(asset, open, secondsToTicks(num(e[1]))), confidence: 1 });
      open = undefined;
    }
  });
  if (open !== undefined) segments.push({ ...clampSeg(asset, open, end(asset)), confidence: 1 });
  const silent = segments.reduce((acc, s) => acc + (s.end - s.start), 0);
  return {
    kind: "silence",
    parameters: { noiseDb: params.noiseDb, minDurationSeconds: params.minDurationSeconds },
    segments: segments.filter((s) => s.end > s.start),
    summary: {
      segmentCount: segments.length,
      silentSeconds: Number(ticksToSeconds(silent).toFixed(3)),
      silentFraction: asset.media.durationTicks ? Number((silent / asset.media.durationTicks).toFixed(4)) : null
    },
    tool: { name: "ffmpeg silencedetect", version: await version(ffmpeg) }
  };
}

/** Black frames: FFmpeg blackdetect on a downscaled decode. */
export async function detectBlackFrames(ffmpeg: Ffmpeg, asset: Asset, params: { minDurationSeconds: number; pixelThreshold: number; pictureThreshold: number }, ctx: RunCtx = {}): Promise<AnalysisOutput> {
  requireStream(asset, "video");
  const segments: AnalysisSegment[] = [];
  await runAnalysis(ffmpeg, asset, "video", `scale=-2:'min(360,ih)',blackdetect=d=${params.minDurationSeconds}:pix_th=${params.pixelThreshold}:pic_th=${params.pictureThreshold}`, ctx, (line) => {
    const m = /black_start:\s*([\d.]+)\s+black_end:\s*([\d.]+)/.exec(line);
    if (m) segments.push({ ...clampSeg(asset, secondsToTicks(num(m[1])), secondsToTicks(num(m[2]))), confidence: 1 });
  });
  return {
    kind: "black_frames",
    parameters: params,
    segments,
    summary: { segmentCount: segments.length, blackSeconds: Number(ticksToSeconds(segments.reduce((a, s) => a + s.end - s.start, 0)).toFixed(3)) },
    tool: { name: "ffmpeg blackdetect", version: await version(ffmpeg) }
  };
}

/** Frozen frames: FFmpeg freezedetect. */
export async function detectFrozenFrames(ffmpeg: Ffmpeg, asset: Asset, params: { noiseDb: number; minDurationSeconds: number }, ctx: RunCtx = {}): Promise<AnalysisOutput> {
  requireStream(asset, "video");
  const segments: AnalysisSegment[] = [];
  let open: number | undefined;
  await runAnalysis(ffmpeg, asset, "video", `scale=-2:'min(360,ih)',freezedetect=n=${params.noiseDb}dB:d=${params.minDurationSeconds}`, ctx, (line) => {
    const s = /freeze_start:\s*([\d.]+)/.exec(line);
    if (s) open = secondsToTicks(num(s[1]));
    const e = /freeze_end:\s*([\d.]+)/.exec(line);
    if (e && open !== undefined) {
      segments.push({ ...clampSeg(asset, open, secondsToTicks(num(e[1]))), confidence: 1 });
      open = undefined;
    }
  });
  if (open !== undefined) segments.push({ ...clampSeg(asset, open, end(asset)), confidence: 1 });
  return {
    kind: "frozen_frames",
    parameters: params,
    segments,
    summary: { segmentCount: segments.length },
    tool: { name: "ffmpeg freezedetect", version: await version(ffmpeg) }
  };
}

/**
 * Scene cuts: FFmpeg scdet scores frame-to-frame change (0-100). Each cut
 * becomes a zero-length segment at the cut; confidence grows with the score.
 */
export async function detectScenes(ffmpeg: Ffmpeg, asset: Asset, params: { threshold: number }, ctx: RunCtx = {}): Promise<AnalysisOutput> {
  requireStream(asset, "video");
  const cuts: AnalysisSegment[] = [];
  await runAnalysis(ffmpeg, asset, "video", `scale=-2:'min(240,ih)',scdet=threshold=${params.threshold}`, ctx, (line) => {
    const m = /lavfi\.scd\.score:\s*([\d.]+),\s*lavfi\.scd\.time:\s*([\d.]+)/.exec(line);
    if (m) {
      const score = num(m[1]);
      const at = secondsToTicks(num(m[2]));
      cuts.push({ start: at, end: at, confidence: Math.min(1, score / Math.max(params.threshold * 3, 1)), value: score, label: "cut" });
    }
  });
  const boundaries = [0, ...cuts.map((c) => c.start), end(asset)];
  const shots = boundaries.slice(0, -1).map((s, i) => ({ s, e: boundaries[i + 1]! })).filter((x) => x.e > x.s);
  return {
    kind: "scenes",
    parameters: params,
    segments: cuts,
    summary: {
      cutCount: cuts.length,
      shotCount: shots.length,
      averageShotSeconds: shots.length ? Number((ticksToSeconds(end(asset)) / shots.length).toFixed(3)) : null
    },
    tool: { name: "ffmpeg scdet", version: await version(ffmpeg) }
  };
}

/** Loudness: EBU R128 integrated loudness, range and true peak. */
export async function measureLoudness(ffmpeg: Ffmpeg, asset: Asset, ctx: RunCtx = {}): Promise<AnalysisOutput> {
  requireStream(asset, "audio");
  const lines: string[] = [];
  await runAnalysis(ffmpeg, asset, "audio", "ebur128=peak=true:framelog=quiet", ctx, (line) => lines.push(line));
  const text = lines.slice(-40).join("\n");
  const pick = (re: RegExp) => {
    const m = re.exec(text);
    return m ? Number(m[1]) : null;
  };
  const integrated = pick(/I:\s*(-?[\d.]+|-inf)\s*LUFS/);
  const lra = pick(/LRA:\s*(-?[\d.]+)\s*LU\b/);
  const truePeak = pick(/Peak:\s*(-?[\d.]+|-inf)\s*dBFS/);
  const findings: string[] = [];
  if (truePeak !== null && truePeak > -0.1) findings.push("possible clipping (true peak above -0.1 dBTP)");
  if (integrated !== null && integrated < -30) findings.push("very quiet overall");
  if (lra !== null && lra > 20) findings.push("very wide loudness range (inconsistent volume)");
  return {
    kind: "loudness",
    parameters: { standard: "EBU R128" },
    segments: [],
    summary: {
      integratedLufs: integrated,
      loudnessRangeLu: lra,
      truePeakDbtp: truePeak,
      findings: findings.join("; ") || "none"
    },
    tool: { name: "ffmpeg ebur128", version: await version(ffmpeg) }
  };
}

export function segmentsToSeconds(
  segments: readonly AnalysisSegment[]
): Array<{ start: number; end: number; confidence: number; value?: number; label?: string; text?: string; items?: string[]; box?: { x: number; y: number; width: number; height: number } }> {
  return segments.map((s) => ({
    start: Number((s.start / TICKS_PER_SECOND).toFixed(3)),
    end: Number((s.end / TICKS_PER_SECOND).toFixed(3)),
    confidence: Number(s.confidence.toFixed(3)),
    ...(s.value !== undefined ? { value: Number(s.value.toFixed(3)) } : {}),
    ...(s.label !== undefined && s.label !== "cut" && s.label !== "beat" && !(s.text ?? "").startsWith(s.label) ? { label: s.label } : {}),
    ...(s.text !== undefined ? { text: s.text } : {}),
    ...(s.items?.length ? { items: [...s.items] } : {}),
    ...(s.box ? { box: { x: Math.round(s.box.x), y: Math.round(s.box.y), width: Math.round(s.box.width), height: Math.round(s.box.height) } } : {})
  }));
}

/**
 * Blurry stretches: FFmpeg blurdetect (higher = blurrier) on a 360p, 5 fps
 * decode. A stretch counts as blurry when its smoothed score is above both an
 * absolute floor and `ratio` times the asset's own sharp baseline (the 20th
 * percentile of all samples), for at least `minDurationSeconds`.
 */
export async function detectBlurryFrames(
  ffmpeg: Ffmpeg,
  asset: Asset,
  params: { ratio: number; floor: number; minDurationSeconds: number },
  ctx: RunCtx = {}
): Promise<AnalysisOutput> {
  requireStream(asset, "video");
  const rate = 5;
  const samples: Array<{ t: number; blur: number }> = [];
  let pending: number | undefined;
  await runAnalysis(ffmpeg, asset, "video", `fps=${rate},scale=-2:'min(360,ih)',blurdetect=block_width=32:block_height=32,metadata=mode=print`, ctx, (line) => {
    const t = /pts_time:\s*([\d.]+)/.exec(line);
    if (t) pending = num(t[1]);
    const b = /lavfi\.blur=([\d.]+)/.exec(line);
    if (b && pending !== undefined) {
      samples.push({ t: pending, blur: num(b[1]) });
      pending = undefined;
    }
  });
  if (samples.length === 0) throw new StudioError("process_failed", `blurdetect returned no scores for "${asset.name}".`);
  // Median of 5 neighbours, so single noisy frames do not count.
  const smooth = samples.map((_, i) => {
    const win = samples.slice(Math.max(0, i - 2), i + 3).map((s) => s.blur).sort((a, b) => a - b);
    return win[Math.floor(win.length / 2)]!;
  });
  const sorted = [...smooth].sort((a, b) => a - b);
  const baseline = sorted[Math.floor(sorted.length * 0.2)]!;
  const threshold = Math.max(params.floor, baseline * params.ratio);
  const segments: AnalysisSegment[] = [];
  let open = -1;
  for (let i = 0; i <= smooth.length; i++) {
    const blurry = i < smooth.length && smooth[i]! > threshold;
    if (blurry && open < 0) open = i;
    if (!blurry && open >= 0) {
      const startS = samples[open]!.t;
      const endS = i < samples.length ? samples[i]!.t : samples[i - 1]!.t + 1 / rate;
      if (endS - startS >= params.minDurationSeconds) {
        const mean = smooth.slice(open, i).reduce((a, b) => a + b, 0) / (i - open);
        segments.push({
          ...clampSeg(asset, secondsToTicks(startS), secondsToTicks(endS)),
          confidence: Number(Math.min(1, 0.5 + ((mean - threshold) / threshold) * 2).toFixed(3)),
          value: Number(mean.toFixed(3)),
          label: "blurry"
        });
      }
      open = -1;
    }
  }
  return {
    kind: "blurry_frames",
    parameters: params,
    segments,
    summary: {
      segmentCount: segments.length,
      blurrySeconds: Number(ticksToSeconds(segments.reduce((a, s) => a + s.end - s.start, 0)).toFixed(3)),
      baselineScore: Number(baseline.toFixed(3)),
      threshold: Number(threshold.toFixed(3)),
      medianScore: Number(sorted[Math.floor(sorted.length / 2)]!.toFixed(3)),
      samples: samples.length,
      note: "blurdetect scores edges (higher = blurrier). Stretches are judged against this asset's own sharp parts, so footage that is soft throughout is only caught by the absolute floor. Shallow depth of field, motion blur and plain backgrounds also raise the score."
    },
    tool: { name: "ffmpeg blurdetect", version: await version(ffmpeg) }
  };
}
