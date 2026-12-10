import { StudioError } from "@video-studio/core";
import type { Ffmpeg } from "./ffmpeg.js";

/** Statistics of one frame, measured on a 256x144 RGB thumbnail (values 0..1). */
export interface FrameColorStats {
  mean: [number, number, number];
  sd: [number, number, number];
  /** 0.5th and 99.5th percentile per channel. */
  low: [number, number, number];
  high: [number, number, number];
  luma: { mean: number; p01: number; p99: number };
  /** Share of pixels with luma below 0.02 / above 0.98. */
  crushedBlacks: number;
  clippedHighlights: number;
  saturation: number;
  /** Mean Cb / Cr (BT.709, -0.5..0.5): the overall colour lean. */
  cb: number;
  cr: number;
}

const W = 256;
const H = 144;

/** Decode one frame of a file (video at `atSeconds`, or an image) as RGB24 at 256x144. */
export async function frameRgb(ffmpeg: Ffmpeg, path: string, atSeconds: number | undefined, signal?: AbortSignal): Promise<Uint8Array> {
  const chunks: Buffer[] = [];
  const args = ["-loglevel", "error", ...ffmpeg.inputArgs(path, atSeconds && atSeconds > 0 ? { seek: atSeconds.toFixed(6) } : {})];
  args.push("-map", "0:v:0", "-frames:v", "1", "-vf", `scale=${W}:${H}:flags=area,format=rgb24`, "-f", "rawvideo", "pipe:1");
  await ffmpeg.run(args, { timeoutMs: ffmpeg.config.limits.frameTimeoutMs, ...(signal ? { signal } : {}), onStdoutData: (c) => chunks.push(c) });
  const data = Buffer.concat(chunks);
  if (data.length < W * H * 3) throw new StudioError("process_failed", "No frame could be decoded at that time.", "Check the time is inside the media.");
  return new Uint8Array(data.buffer, data.byteOffset, W * H * 3);
}

export function colorStats(rgb: Uint8Array): FrameColorStats {
  const n = rgb.length / 3;
  const hist = [new Uint32Array(256), new Uint32Array(256), new Uint32Array(256)];
  const lumaHist = new Uint32Array(256);
  const sum = [0, 0, 0];
  const sq = [0, 0, 0];
  let lumaSum = 0;
  let crushed = 0;
  let clipped = 0;
  let sat = 0;
  let cb = 0;
  let cr = 0;
  for (let i = 0; i < rgb.length; i += 3) {
    const r = rgb[i]! / 255;
    const g = rgb[i + 1]! / 255;
    const b = rgb[i + 2]! / 255;
    hist[0]![rgb[i]!]!++;
    hist[1]![rgb[i + 1]!]!++;
    hist[2]![rgb[i + 2]!]!++;
    sum[0]! += r;
    sum[1]! += g;
    sum[2]! += b;
    sq[0]! += r * r;
    sq[1]! += g * g;
    sq[2]! += b * b;
    const y = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    lumaHist[Math.min(255, Math.round(y * 255))]!++;
    lumaSum += y;
    if (y < 0.02) crushed++;
    if (y > 0.98) clipped++;
    const max = Math.max(r, g, b);
    const min = Math.min(r, g, b);
    sat += max > 0 ? (max - min) / max : 0;
    cb += (b - y) / 1.8556;
    cr += (r - y) / 1.5748;
  }
  const percentile = (h: Uint32Array, p: number) => {
    const target = p * n;
    let acc = 0;
    for (let v = 0; v < 256; v++) {
      acc += h[v]!;
      if (acc >= target) return v / 255;
    }
    return 1;
  };
  const tri = (f: (c: number) => number) => [f(0), f(1), f(2)] as [number, number, number];
  const mean = tri((c) => sum[c]! / n);
  return {
    mean,
    sd: tri((c) => Math.sqrt(Math.max(0, sq[c]! / n - mean[c]! ** 2))),
    low: tri((c) => percentile(hist[c]!, 0.005)),
    high: tri((c) => percentile(hist[c]!, 0.995)),
    luma: { mean: lumaSum / n, p01: percentile(lumaHist, 0.01), p99: percentile(lumaHist, 0.99) },
    crushedBlacks: crushed / n,
    clippedHighlights: clipped / n,
    saturation: sat / n,
    cb: cb / n,
    cr: cr / n
  };
}

export interface ColorIssue {
  kind: string;
  severity: "warning" | "info";
  message: string;
  suggestion: string;
}

/** Rules over measured statistics. Thresholds are conventions, so the issues are heuristic. */
export function colorIssues(s: FrameColorStats): ColorIssue[] {
  const out: ColorIssue[] = [];
  const pct = (x: number) => `${(x * 100).toFixed(1)}%`;
  if (s.crushedBlacks > 0.05) out.push({ kind: "crushed_blacks", severity: "warning", message: `${pct(s.crushedBlacks)} of the picture is at or near pure black.`, suggestion: "Raise lift (lift_gamma_gain) or use a curve that lifts the toe." });
  if (s.clippedHighlights > 0.02) out.push({ kind: "clipped_highlights", severity: "warning", message: `${pct(s.clippedHighlights)} of the picture is at or near pure white.`, suggestion: "Lower gain or exposure; detail lost in the source cannot be recovered." });
  if (s.luma.p99 - s.luma.p01 < 0.55) out.push({ kind: "low_contrast", severity: "info", message: `Tonal range is narrow (luma ${s.luma.p01.toFixed(2)}–${s.luma.p99.toFixed(2)}): the image looks flat.`, suggestion: "apply_color_correction mode auto, or an S-curve (curves preset medium_contrast)." });
  if (s.luma.mean < 0.22) out.push({ kind: "underexposed", severity: "warning", message: `Average brightness is low (${s.luma.mean.toFixed(2)}).`, suggestion: "exposure +0.5 to +1 stop, or raise gamma." });
  if (s.luma.mean > 0.72) out.push({ kind: "overexposed", severity: "warning", message: `Average brightness is high (${s.luma.mean.toFixed(2)}).`, suggestion: "exposure -0.5 stop, or lower gain." });
  const lean = Math.hypot(s.cb, s.cr);
  if (lean > 0.035) {
    const dir = Math.abs(s.cr) >= Math.abs(s.cb) ? (s.cr > 0 ? "red/magenta (warm)" : "green/cyan") : s.cb > 0 ? "blue (cool)" : "yellow (warm)";
    out.push({ kind: "color_cast", severity: "info", message: `The picture leans ${dir} (Cb ${s.cb.toFixed(3)}, Cr ${s.cr.toFixed(3)}). This may be intended (a look, or the scene's light).`, suggestion: "apply_color_correction mode auto neutralises it; color_temperature or color_balance adjust it by hand." });
  }
  if (s.saturation < 0.08) out.push({ kind: "low_saturation", severity: "info", message: `Colours are very muted (saturation ${s.saturation.toFixed(2)}).`, suggestion: "color_adjust saturation 1.1–1.3, if the look is not intended." });
  return out;
}

/** Average several frames' statistics. */
export function averageStats(list: readonly FrameColorStats[]): FrameColorStats {
  if (list.length === 0) throw new Error("no frames");
  const avg = (f: (s: FrameColorStats) => number) => list.reduce((a, s) => a + f(s), 0) / list.length;
  const tri = (f: (s: FrameColorStats, c: number) => number) => [avg((s) => f(s, 0)), avg((s) => f(s, 1)), avg((s) => f(s, 2))] as [number, number, number];
  return {
    mean: tri((s, c) => s.mean[c]!),
    sd: tri((s, c) => s.sd[c]!),
    low: tri((s, c) => s.low[c]!),
    high: tri((s, c) => s.high[c]!),
    luma: { mean: avg((s) => s.luma.mean), p01: avg((s) => s.luma.p01), p99: avg((s) => s.luma.p99) },
    crushedBlacks: avg((s) => s.crushedBlacks),
    clippedHighlights: avg((s) => s.clippedHighlights),
    saturation: avg((s) => s.saturation),
    cb: avg((s) => s.cb),
    cr: avg((s) => s.cr)
  };
}

/** Per-channel linear map out = a × in + b, expressed as lift_gamma_gain parameters. */
export function linearToLiftGammaGain(map: Array<{ a: number; b: number }>, gamma = 1): Record<string, number> {
  const out: Record<string, number> = { lift: 0, gamma: Number(gamma.toFixed(4)), gain: 1 };
  (["r", "g", "b"] as const).forEach((c, i) => {
    const { a, b } = map[i]!;
    const gain = Math.max(0.05, Math.min(4, a + b));
    const lift = Math.max(-1, Math.min(1, b / gain));
    out[`lift_${c}`] = Number(lift.toFixed(4));
    out[`gamma_${c}`] = 1;
    out[`gain_${c}`] = Number(gain.toFixed(4));
  });
  return out;
}

/**
 * Automatic correction: stretch each channel's 0.5–99.5 % range to full scale
 * (sets black and white points, which also neutralises casts in them), then
 * nudge mid-tones toward a normal brightness. strength blends with no change.
 */
export function autoCorrection(s: FrameColorStats, strength: number): { params: Record<string, number>; explanation: string[] } {
  const explanation: string[] = [];
  const map = [0, 1, 2].map((c) => {
    const lo = Math.min(s.low[c]!, 0.4);
    const hi = Math.max(s.high[c]!, lo + 0.25);
    // At most 4x gain, so near-empty channels are not blown up into noise.
    const a = 1 / (hi - lo);
    const b = -lo * a;
    return { a: 1 + (a - 1) * strength, b: b * strength };
  });
  explanation.push(`Black/white points per channel: R ${s.low[0].toFixed(3)}–${s.high[0].toFixed(3)}, G ${s.low[1].toFixed(3)}–${s.high[1].toFixed(3)}, B ${s.low[2].toFixed(3)}–${s.high[2].toFixed(3)} stretched to 0–1.`);
  if ([0, 1, 2].every((c) => s.high[c]! - s.low[c]! > 0.9) && s.luma.p99 - s.luma.p01 < 0.55) {
    explanation.push(
      "Every channel already spans almost the full range (strongly saturated colours), so stretching channels cannot add contrast. For more punch use curves (e.g. preset medium_contrast); it may clip saturated colours."
    );
  }
  // Mean luma after the linear map.
  const mapped = 0.2126 * (map[0]!.a * s.mean[0] + map[0]!.b) + 0.7152 * (map[1]!.a * s.mean[1] + map[1]!.b) + 0.0722 * (map[2]!.a * s.mean[2] + map[2]!.b);
  let gamma = 1;
  if (mapped > 0.02 && (mapped < 0.32 || mapped > 0.62)) {
    gamma = Math.max(0.7, Math.min(1.6, Math.log(Math.max(0.01, Math.min(0.99, mapped))) / Math.log(0.45)));
    gamma = 1 + (gamma - 1) * strength;
    explanation.push(`Mid-tones: mean brightness ${mapped.toFixed(2)} → about 0.45 (gamma ${gamma.toFixed(2)}).`);
  }
  return { params: linearToLiftGammaGain(map, gamma), explanation };
}

/** Statistical grade match: give the target the reference's per-channel mean and contrast (Reinhard-style, in RGB). */
export function matchCorrection(reference: FrameColorStats, target: FrameColorStats, strength: number): Record<string, number> {
  const map = [0, 1, 2].map((c) => {
    const a = Math.max(0.5, Math.min(2, reference.sd[c]! / Math.max(0.01, target.sd[c]!)));
    const b = reference.mean[c]! - a * target.mean[c]!;
    return { a: 1 + (a - 1) * strength, b: b * strength };
  });
  return linearToLiftGammaGain(map);
}

/** Apply a lift_gamma_gain parameter set to statistics' means (to predict the result). */
export function predictMeans(s: FrameColorStats, p: Record<string, number>): [number, number, number] {
  return (["r", "g", "b"] as const).map((c, i) => {
    const lift = (p.lift ?? 0) + (p[`lift_${c}`] ?? 0);
    const gamma = (p.gamma ?? 1) * (p[`gamma_${c}`] ?? 1);
    const gain = (p.gain ?? 1) * (p[`gain_${c}`] ?? 1);
    return Math.max(0, Math.min(1, Math.max(0, gain * (s.mean[i]! * (1 - lift) + lift)) ** (1 / gamma)));
  }) as [number, number, number];
}

export const SCOPE_KINDS = ["histogram", "waveform", "parade", "vectorscope"] as const;
export type ScopeKind = (typeof SCOPE_KINDS)[number];

/**
 * Draw scopes for one image: the picture plus histogram, luma waveform, RGB
 * parade and vectorscope, tiled into one PNG (640x360 per panel).
 */
export async function renderScopes(ffmpeg: Ffmpeg, image: string, output: string, kinds: readonly ScopeKind[], signal?: AbortSignal): Promise<{ panels: string[] }> {
  const fit = "scale=640:360:force_original_aspect_ratio=decrease,pad=640:360:(ow-iw)/2:(oh-ih)/2:color=black,setsar=1,format=rgb24";
  // Scopes are graphs: stretched to fill their panel.
  const fill = "scale=640:360,setsar=1,format=rgb24";
  const scopes: Record<ScopeKind, string> = {
    histogram: `format=gbrp,histogram=display_mode=stack:levels_mode=linear,${fill}`,
    waveform: `format=yuv444p,waveform=filter=lowpass:components=1:display=overlay:intensity=0.2:graticule=green:flags=numbers,${fill}`,
    parade: `format=gbrp,waveform=filter=lowpass:components=7:display=parade:intensity=0.2:graticule=green:flags=numbers,${fill}`,
    vectorscope: `format=yuv444p,vectorscope=mode=color3:intensity=0.2:graticule=green:flags=name,${fit}`
  };
  const panels = ["picture", ...kinds];
  const n = panels.length;
  const graph: string[] = [`[0:v]scale=640:360:force_original_aspect_ratio=decrease,split=${n}${panels.map((_, i) => `[s${i}]`).join("")}`];
  panels.forEach((p, i) => graph.push(`[s${i}]${p === "picture" ? fit : scopes[p as ScopeKind]}[p${i}]`));
  const cols = n <= 2 ? n : n <= 4 ? 2 : 3;
  const rows = Math.ceil(n / cols);
  const labels = panels.map((_, i) => `[p${i}]`);
  for (let i = n; i < cols * rows; i++) {
    // A bounded source: endless generators cut by a trim can leave FFmpeg spinning.
    graph.push(`color=c=black:s=640x360:r=25:d=0.04,format=rgb24,trim=end_frame=1[p${i}]`);
    labels.push(`[p${i}]`);
  }
  const layout = labels.map((_, i) => `${(i % cols) * 640}_${Math.floor(i / cols) * 360}`).join("|");
  graph.push(labels.length === 1 ? `${labels[0]}null[out]` : `${labels.join("")}xstack=inputs=${labels.length}:layout=${layout}[out]`);
  await ffmpeg.run(["-loglevel", "error", "-y", ...ffmpeg.inputArgs(image), "-filter_complex", graph.join(";"), "-map", "[out]", "-frames:v", "1", "-update", "1", ffmpeg.outputArg(output)], {
    timeoutMs: ffmpeg.config.limits.frameTimeoutMs,
    ...(signal ? { signal } : {})
  });
  return { panels };
}

/** Put two same-time frames side by side (before left, after right). */
export async function sideBySide(ffmpeg: Ffmpeg, before: string, after: string, output: string, signal?: AbortSignal): Promise<void> {
  await ffmpeg.run(
    [
      "-loglevel",
      "error",
      "-y",
      ...ffmpeg.inputArgs(before),
      ...ffmpeg.inputArgs(after),
      "-filter_complex",
      "[0:v]scale=-2:720,setsar=1[b];[1:v]scale=-2:720,setsar=1[a];[b]pad=iw+8:ih:0:0:color=white[bp];[bp][a]hstack=inputs=2[out]",
      "-map",
      "[out]",
      "-frames:v",
      "1",
      "-update",
      "1",
      ffmpeg.outputArg(output)
    ],
    { timeoutMs: ffmpeg.config.limits.frameTimeoutMs, ...(signal ? { signal } : {}) }
  );
}
