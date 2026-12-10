import { StudioError } from "@video-studio/core";
import { type AnalysisSegment, type Asset, type Ticks, secondsToTicks, ticksToFfmpegTime, ticksToSeconds } from "@video-studio/project-schema";
import type { AnalysisOutput } from "./analysis.js";
import type { Ffmpeg } from "./ffmpeg.js";

interface RunCtx {
  signal?: AbortSignal;
  onProgress?: (fraction: number) => void;
}

// ---------------------------------------------------------------------------
// PCM streaming

/**
 * Decode audio to 32-bit float PCM and hand it over in chunks (interleaved),
 * without holding the whole file in memory. Optional extra filter outputs
 * (e.g. ebur128) run on the same decode and report on stderr.
 */
async function streamPcm(
  ffmpeg: Ffmpeg,
  path: string,
  opts: { sampleRate?: number; channels: 1 | 2; start?: Ticks; duration?: Ticks; side?: string; onStderrLine?: (line: string) => void; totalSeconds?: number },
  onSamples: (samples: Float32Array) => void,
  ctx: RunCtx
): Promise<void> {
  const layout = opts.channels === 1 ? "mono" : "stereo";
  const resample = opts.sampleRate ? `aresample=${opts.sampleRate},` : "";
  const side = opts.side ? `,asplit=2[q][m];[m]${opts.side}[o]` : "[q]";
  const args = ["-loglevel", "info", "-nostats"];
  if (ffmpeg.config.limits.ffmpegThreads > 0) args.push("-threads", String(ffmpeg.config.limits.ffmpegThreads));
  args.push(
    ...ffmpeg.inputArgs(path, {
      ...(opts.start ? { seek: ticksToFfmpegTime(opts.start) } : {}),
      ...(opts.duration ? { duration: ticksToFfmpegTime(opts.duration) } : {})
    })
  );
  args.push("-filter_complex", `[0:a:0]${resample}aformat=sample_fmts=flt:channel_layouts=${layout}${side}`, "-map", "[q]", "-f", "f32le", "-c:a", "pcm_f32le", "pipe:1");
  if (opts.side) args.push("-map", "[o]", "-f", "null", "-");
  let rest = Buffer.alloc(0);
  let received = 0;
  const bytesPerSecond = (opts.sampleRate ?? 48000) * opts.channels * 4;
  await ffmpeg.run(args, {
    timeoutMs: ffmpeg.config.limits.analysisTimeoutMs,
    ...(ctx.signal ? { signal: ctx.signal } : {}),
    ...(opts.onStderrLine ? { onStderrLine: opts.onStderrLine } : {}),
    onStdoutData: (chunk) => {
      received += chunk.length;
      const data = rest.length ? Buffer.concat([rest, chunk]) : chunk;
      const usable = data.length - (data.length % 4);
      rest = Buffer.from(data.subarray(usable));
      if (usable === 0) return;
      // Copy into an aligned buffer: chunk offsets are not 4-byte aligned in general.
      const aligned = new Float32Array(usable / 4);
      new Uint8Array(aligned.buffer).set(data.subarray(0, usable));
      onSamples(aligned);
      if (ctx.onProgress && opts.totalSeconds) ctx.onProgress(Math.min(0.99, received / bytesPerSecond / opts.totalSeconds));
    }
  });
}

// ---------------------------------------------------------------------------
// FFT and onset strength

function fftTables(n: number) {
  const levels = Math.log2(n);
  if (!Number.isInteger(levels)) throw new Error("FFT size must be a power of two");
  const rev = new Uint32Array(n);
  for (let i = 0; i < n; i++) {
    let r = 0;
    for (let b = 0; b < levels; b++) r |= ((i >> b) & 1) << (levels - 1 - b);
    rev[i] = r;
  }
  const cos = new Float64Array(n / 2);
  const sin = new Float64Array(n / 2);
  for (let i = 0; i < n / 2; i++) {
    cos[i] = Math.cos((2 * Math.PI * i) / n);
    sin[i] = Math.sin((2 * Math.PI * i) / n);
  }
  return { rev, cos, sin };
}

function fftInPlace(re: Float64Array, im: Float64Array, t: ReturnType<typeof fftTables>): void {
  const n = re.length;
  for (let i = 0; i < n; i++) {
    const j = t.rev[i]!;
    if (j > i) {
      [re[i], re[j]] = [re[j]!, re[i]!];
      [im[i], im[j]] = [im[j]!, im[i]!];
    }
  }
  for (let size = 2; size <= n; size <<= 1) {
    const half = size >> 1;
    const step = n / size;
    for (let start = 0; start < n; start += size) {
      for (let k = 0; k < half; k++) {
        const c = t.cos[k * step]!;
        const s = -t.sin[k * step]!;
        const a = start + k;
        const b = a + half;
        const tr = re[b]! * c - im[b]! * s;
        const ti = re[b]! * s + im[b]! * c;
        re[b] = re[a]! - tr;
        im[b] = im[a]! - ti;
        re[a] = re[a]! + tr;
        im[a] = im[a]! + ti;
      }
    }
  }
}

/** Spectral-flux onset strength, computed on a stream of mono samples. */
export class OnsetDetector {
  readonly frame = 1024;
  readonly hop = 512;
  readonly envelope: number[] = [];
  private readonly ring = new Float32Array(this.frame);
  private readonly window = new Float64Array(this.frame);
  private readonly tables = fftTables(this.frame);
  private readonly re = new Float64Array(this.frame);
  private readonly im = new Float64Array(this.frame);
  /** Spectrum of the previous frame; silence before the first, so a sound at t = 0 is an onset. */
  private prev: Float64Array;
  /** Starts half a frame in: the ring is pre-filled with silence so frame k is centred on sample k × hop. */
  private written = this.frame / 2;
  private sinceHop = 0;
  private readonly lo: number;
  private readonly hi: number;

  constructor(readonly sampleRate: number) {
    for (let i = 0; i < this.frame; i++) this.window[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / this.frame);
    const bin = sampleRate / this.frame;
    this.lo = Math.max(1, Math.floor(30 / bin));
    this.hi = Math.min(this.frame / 2, Math.ceil(8000 / bin));
    this.prev = new Float64Array(this.hi - this.lo);
  }

  /** Seconds per envelope frame. */
  get frameSeconds(): number {
    return this.hop / this.sampleRate;
  }

  /** Time of envelope frame k (frame centre). */
  timeOf(k: number): number {
    return (k * this.hop) / this.sampleRate;
  }

  push(samples: Float32Array): void {
    for (let i = 0; i < samples.length; i++) {
      this.ring[this.written % this.frame] = samples[i]!;
      this.written++;
      this.sinceHop++;
      if (this.written === this.frame || (this.written > this.frame && this.sinceHop >= this.hop)) {
        this.sinceHop = 0;
        this.analyse();
      }
    }
  }

  private analyse(): void {
    const start = this.written % this.frame; // oldest sample in the ring
    for (let i = 0; i < this.frame; i++) {
      this.re[i] = this.ring[(start + i) % this.frame]! * this.window[i]!;
      this.im[i] = 0;
    }
    fftInPlace(this.re, this.im, this.tables);
    const mag = new Float64Array(this.hi - this.lo);
    for (let k = this.lo; k < this.hi; k++) mag[k - this.lo] = Math.log1p(10 * Math.hypot(this.re[k]!, this.im[k]!));
    let flux = 0;
    for (let k = 0; k < mag.length; k++) flux += Math.max(0, mag[k]! - this.prev[k]!);
    this.prev = mag;
    this.envelope.push(flux / mag.length);
  }
}

/** Remove the slow trend, rectify and scale to unit standard deviation. */
export function normalizeEnvelope(env: readonly number[], frameSeconds: number): Float64Array {
  const n = env.length;
  const out = new Float64Array(n);
  const half = Math.max(1, Math.round(0.25 / frameSeconds));
  let sum = 0;
  let count = 0;
  let lo = 0;
  let hi = -1;
  for (let i = 0; i < n; i++) {
    while (hi < Math.min(n - 1, i + half)) sum += env[++hi]!, count++;
    while (lo < i - half) sum -= env[lo++]!, count--;
    out[i] = Math.max(0, env[i]! - sum / count);
  }
  const mean = out.reduce((a, b) => a + b, 0) / Math.max(1, n);
  const sd = Math.sqrt(out.reduce((a, b) => a + (b - mean) ** 2, 0) / Math.max(1, n - 1));
  if (sd > 0) for (let i = 0; i < n; i++) out[i] = out[i]! / sd;
  return out;
}

export interface TempoEstimate {
  bpm: number;
  /** Envelope frames per beat. */
  period: number;
  /** 0..1: how clearly one periodicity dominates. */
  confidence: number;
  candidates: number[];
}

/** Tempo from the autocorrelation of the onset envelope, with a broad prior around 120 BPM. */
export function estimateTempo(env: Float64Array, frameSeconds: number, minBpm = 50, maxBpm = 220): TempoEstimate | undefined {
  const fps = 1 / frameSeconds;
  const minLag = Math.max(1, Math.floor((60 / maxBpm) * fps));
  const maxLag = Math.ceil((60 / minBpm) * fps);
  if (env.length < maxLag * 4) return undefined;
  // Smooth first: a beat period is rarely a whole number of frames, and an
  // unsmoothed pulse train would favour multiples that happen to be.
  const smooth = new Float64Array(env.length);
  for (let t = 0; t < env.length; t++) {
    let acc = 0;
    let w = 0;
    for (let k = -2; k <= 2; k++) {
      const v = env[t + k];
      if (v === undefined) continue;
      const weight = Math.exp(-0.5 * (k / 1.2) ** 2);
      acc += v * weight;
      w += weight;
    }
    smooth[t] = acc / w;
  }
  const scores = new Float64Array(maxLag + 2);
  for (let lag = minLag; lag <= maxLag + 1; lag++) {
    let acc = 0;
    for (let t = 0; t + lag < smooth.length; t++) acc += smooth[t]! * smooth[t + lag]!;
    const ac = acc / (smooth.length - lag);
    const bpm = (60 * fps) / lag;
    scores[lag] = ac * Math.exp(-0.5 * Math.log2(bpm / 120) ** 2);
  }
  let best = minLag;
  for (let lag = minLag; lag <= maxLag; lag++) if (scores[lag]! > scores[best]!) best = lag;
  if (scores[best]! <= 0) return undefined;
  // Parabolic interpolation for a fractional period.
  const a = scores[best - 1] ?? scores[best]!;
  const b = scores[best]!;
  const c = scores[best + 1] ?? scores[best]!;
  const denom = a - 2 * b + c;
  const shift = best > minLag && denom !== 0 ? Math.max(-0.5, Math.min(0.5, (0.5 * (a - c)) / denom)) : 0;
  const period = best + shift;
  const range = Array.from(scores.slice(minLag, maxLag + 1));
  const mean = range.reduce((x, y) => x + y, 0) / range.length;
  const peaks = range
    .map((v, i) => ({ v, lag: i + minLag }))
    .filter((p, i) => i > 0 && i < range.length - 1 && p.v >= range[i - 1]! && p.v >= range[i + 1]!)
    .sort((x, y) => y.v - x.v)
    .slice(0, 3)
    .map((p) => Math.round(((60 * fps) / p.lag) * 10) / 10);
  return { bpm: (60 * fps) / period, period, confidence: Math.max(0, Math.min(1, (b - mean) / b)), candidates: peaks };
}

/** Dynamic-programming beat tracker (Ellis 2007): beats that sit on onsets and keep a steady period. */
export function trackBeats(env: Float64Array, period: number, tightness = 100): number[] {
  const n = env.length;
  const score = new Float64Array(n);
  const back = new Int32Array(n).fill(-1);
  const lo = Math.round(2 * period);
  const hi = Math.max(1, Math.round(period / 2));
  for (let t = 0; t < n; t++) {
    let best = -Infinity;
    let arg = -1;
    for (let tau = Math.max(0, t - lo); tau <= t - hi; tau++) {
      const v = score[tau]! - tightness * Math.log((t - tau) / period) ** 2;
      if (v > best) {
        best = v;
        arg = tau;
      }
    }
    score[t] = env[t]! + (arg >= 0 && best > 0 ? best : 0);
    back[t] = arg >= 0 && best > 0 ? arg : -1;
  }
  let end = Math.max(0, n - Math.round(period));
  for (let t = end; t < n; t++) if (score[t]! > score[end]!) end = t;
  const beats: number[] = [];
  for (let t = end; t >= 0; t = back[t]!) beats.push(t);
  beats.reverse();
  // Drop weak leading/trailing beats (intro/outro silence).
  const strengths = beats.map((b) => env[b]!).sort((x, y) => x - y);
  const floor = 0.1 * (strengths[Math.floor(strengths.length / 2)] ?? 0);
  while (beats.length > 2 && env[beats[0]!]! < floor) beats.shift();
  while (beats.length > 2 && env[beats[beats.length - 1]!]! < floor) beats.pop();
  return beats;
}

export interface BeatResult {
  bpm: number;
  confidence: number;
  candidates: number[];
  /** Beat times in seconds from the analysed start, with relative strength 0..1. */
  beats: Array<{ time: number; strength: number }>;
}

/** Full beat analysis of a mono sample buffer (used by tests and by detectBeats). */
export function beatsFromOnsets(detector: OnsetDetector, minBpm?: number, maxBpm?: number): BeatResult | undefined {
  const env = normalizeEnvelope(detector.envelope, detector.frameSeconds);
  const tempo = estimateTempo(env, detector.frameSeconds, minBpm, maxBpm);
  if (!tempo) return undefined;
  const frames = trackBeats(env, tempo.period);
  const strengths = frames.map((f) => env[f]!);
  const top = [...strengths].sort((a, b) => a - b)[Math.floor(strengths.length * 0.95)] || 1;
  return {
    bpm: tempo.bpm,
    confidence: tempo.confidence,
    candidates: tempo.candidates,
    beats: frames.map((f, i) => ({ time: detector.timeOf(f), strength: Math.max(0, Math.min(1, strengths[i]! / top)) }))
  };
}

/** Beats and tempo of an asset's audio. A deterministic signal measurement; the tempo is an estimate with a confidence. */
export async function detectBeats(ffmpeg: Ffmpeg, asset: Asset, params: { minBpm: number; maxBpm: number }, ctx: RunCtx = {}): Promise<AnalysisOutput> {
  if (!asset.media.hasAudio) throw new StudioError("unsupported", `"${asset.name}" has no audio stream.`);
  if (asset.media.durationTicks > secondsToTicks(4 * 3600)) throw new StudioError("unsupported", "Beat detection is limited to 4 hours of audio.");
  const sampleRate = 22050;
  const detector = new OnsetDetector(sampleRate);
  await streamPcm(ffmpeg, asset.path, { sampleRate, channels: 1, totalSeconds: ticksToSeconds(asset.media.durationTicks) }, (s) => detector.push(s), ctx);
  const result = beatsFromOnsets(detector, params.minBpm, params.maxBpm);
  const segments: AnalysisSegment[] = (result?.beats ?? []).map((b) => {
    const at = Math.min(asset.media.durationTicks, secondsToTicks(b.time));
    return { start: at, end: at, confidence: Number(b.strength.toFixed(3)), label: "beat" };
  });
  const intervals = (result?.beats ?? []).slice(1).map((b, i) => b.time - result!.beats[i]!.time);
  const meanInterval = intervals.reduce((a, b) => a + b, 0) / Math.max(1, intervals.length);
  const sd = Math.sqrt(intervals.reduce((a, b) => a + (b - meanInterval) ** 2, 0) / Math.max(1, intervals.length));
  return {
    kind: "beats",
    parameters: { minBpm: params.minBpm, maxBpm: params.maxBpm, sampleRate, method: "spectral flux + autocorrelation tempo + dynamic-programming beat tracking" },
    segments,
    summary: {
      bpm: result ? Math.round(result.bpm * 10) / 10 : null,
      tempoConfidence: result ? Math.round(result.confidence * 100) / 100 : null,
      tempoCandidates: result?.candidates.join(", ") ?? null,
      beatCount: segments.length,
      beatRegularity: intervals.length ? Math.round((1 - Math.min(1, sd / meanInterval)) * 100) / 100 : null,
      note: result
        ? "Beat times are measured from the signal; the tempo may be half or double the felt tempo (see tempoCandidates)."
        : "No steady pulse was found (speech, silence or free-time music)."
    },
    tool: { name: "video-studio beat tracker 1 (ffmpeg decode)", version: (await ffmpeg.capabilities()).ffmpegVersion }
  };
}

// ---------------------------------------------------------------------------
// Audio quality report

export interface AudioQualityOptions {
  sampleRate: number;
  channels: number;
  start?: Ticks;
  duration?: Ticks;
  targetLufs: number;
  truePeakDb: number;
  silenceDb: number;
  minSilenceSeconds: number;
}

export interface AudioIssue {
  severity: "error" | "warning" | "info";
  kind: string;
  message: string;
  suggestion?: string;
  /** Times in seconds from the analysed start. */
  at?: Array<{ start: number; end: number }>;
}

export interface AudioQualityReport {
  durationSeconds: number;
  measured: {
    integratedLufs: number | null;
    loudnessRangeLu: number | null;
    truePeakDbtp: number | null;
    samplePeakDbfs: number[];
    rmsDbfs: number[];
    clippedSamples: number;
    clippingEvents: number;
    noiseFloorDbfs: number | null;
    /** False when the audio has no passages clearly quieter than its typical level, so the "floor" is the programme itself. */
    noiseFloorReliable: boolean;
    dcOffset: number[];
    silenceSeconds: number;
    shortTermLufs: { median: number | null; p10: number | null; p95: number | null };
  };
  issues: AudioIssue[];
}

const db = (x: number) => (x > 0 ? 20 * Math.log10(x) : -Infinity);
const round = (x: number, d = 1) => (Number.isFinite(x) ? Math.round(x * 10 ** d) / 10 ** d : x);
const pct = (sorted: readonly number[], p: number) => (sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))]! : null);

function runsOf(flags: readonly boolean[], step: number, minSeconds: number): Array<{ start: number; end: number }> {
  const out: Array<{ start: number; end: number }> = [];
  let open = -1;
  for (let i = 0; i <= flags.length; i++) {
    if (i < flags.length && flags[i]) {
      if (open < 0) open = i;
    } else if (open >= 0) {
      if ((i - open) * step >= minSeconds) out.push({ start: round(open * step, 2), end: round(i * step, 2) });
      open = -1;
    }
  }
  return out;
}

/**
 * Measure clipping, noise floor, DC offset, channel balance, silence and
 * loudness (EBU R128, including short-term consistency) of a media file's
 * audio, and turn the numbers into actionable issues.
 */
export async function analyzeAudioQuality(ffmpeg: Ffmpeg, path: string, opts: AudioQualityOptions, ctx: RunCtx = {}): Promise<AudioQualityReport> {
  const channels: 1 | 2 = opts.channels >= 2 ? 2 : 1;
  const sr = opts.sampleRate;
  const win = Math.max(1, Math.round(sr * 0.05)); // 50 ms RMS windows
  const peak = new Float64Array(channels);
  const sumSq = new Float64Array(channels);
  const sum = new Float64Array(channels);
  let frames = 0;
  let clipped = 0;
  const clipRun = new Int32Array(channels);
  const clipEvents: number[] = []; // seconds
  const windows: number[] = []; // mean-square per window (all channels)
  let winAcc = 0;
  let winCount = 0;
  const shortTerm: number[] = [];
  const stderr: string[] = [];

  await streamPcm(
    ffmpeg,
    path,
    {
      channels,
      ...(opts.start ? { start: opts.start } : {}),
      ...(opts.duration ? { duration: opts.duration } : {}),
      side: "ebur128=peak=true:framelog=info",
      totalSeconds: opts.duration ? ticksToSeconds(opts.duration) : undefined,
      onStderrLine: (line) => {
        const m = /\bS:\s*(-?[\d.]+)/.exec(line);
        if (m && / t: /.test(line)) shortTerm.push(Number(m[1]));
        else stderr.push(line);
        if (stderr.length > 200) stderr.shift();
      }
    },
    (s) => {
      for (let i = 0; i < s.length; i += channels) {
        for (let c = 0; c < channels; c++) {
          const v = s[i + c]!;
          const a = Math.abs(v);
          if (a > peak[c]!) peak[c] = a;
          sumSq[c] = sumSq[c]! + v * v;
          sum[c] = sum[c]! + v;
          winAcc += v * v;
          if (a >= 0.9999) {
            clipped++;
            clipRun[c] = clipRun[c]! + 1;
            if (clipRun[c] === 3) clipEvents.push(frames / sr);
          } else clipRun[c] = 0;
        }
        frames++;
        if (++winCount === win) {
          windows.push(winAcc / (win * channels));
          winAcc = 0;
          winCount = 0;
        }
      }
    },
    ctx
  );
  if (frames === 0) throw new StudioError("unsupported", "No audio could be decoded from this file.");
  const durationSeconds = frames / sr;
  const tail = stderr.slice(-40).join("\n");
  const pick = (re: RegExp) => {
    const m = re.exec(tail);
    return m && m[1] !== "-inf" ? Number(m[1]) : null;
  };
  const integrated = pick(/I:\s*(-?[\d.]+|-inf)\s*LUFS/);
  const lra = pick(/LRA:\s*(-?[\d.]+)\s*LU\b/);
  const truePeak = pick(/Peak:\s*(-?[\d.]+|-inf)\s*dBFS/);

  const windowDb = windows.map((ms) => 10 * Math.log10(Math.max(ms, 1e-12)));
  const audible = windowDb.filter((d) => d > -90).sort((a, b) => a - b);
  // Background noise is what remains in pauses: runs of at least 0.3 s that are 15 dB or more below the
  // typical level (digital silence excluded). Single quiet windows at the edges of sounds do not count,
  // and continuous music or a tone has no pauses, so then the floor is not reliable.
  const typical = pct(audible, 0.5);
  const pauseValues: number[] = [];
  if (typical !== null) {
    const minRun = Math.ceil(0.3 / (win / sr));
    let run: number[] = [];
    for (const d of [...windowDb, Infinity]) {
      if (d > -90 && d < typical - 15) run.push(d);
      else {
        if (run.length >= minRun) pauseValues.push(...run.slice(1, -1));
        run = [];
      }
    }
  }
  const noiseFloorReliable = pauseValues.length > 0;
  const noiseFloor = noiseFloorReliable ? pct([...pauseValues].sort((a, b) => a - b), 0.5) : pct(audible, 0.1);
  const step = win / sr;
  const silences = runsOf(
    windowDb.map((d) => d < opts.silenceDb),
    step,
    opts.minSilenceSeconds
  );
  const silenceSeconds = silences.reduce((a, s) => a + (s.end - s.start), 0);

  // Clipping events closer than 0.1 s are one event.
  const events: number[] = [];
  for (const t of clipEvents) if (!events.length || t - events[events.length - 1]! > 0.1) events.push(t);

  const active = shortTerm.filter((v) => v > -70);
  const sortedST = [...active].sort((a, b) => a - b);
  const median = pct(sortedST, 0.5);
  const rms = Array.from(sumSq, (v) => db(Math.sqrt(v / frames)));
  const dc = Array.from(sum, (v) => v / frames);

  const issues: AudioIssue[] = [];
  const fmtT = (s: number) => `${round(s, 2)} s`;
  if (events.length > 0) {
    issues.push({
      severity: events.length > 5 ? "error" : "warning",
      kind: "clipping",
      message: `${events.length} clipping event(s) (${clipped} samples at full scale), first at ${fmtT(events[0]!)}.`,
      suggestion: "Lower the clip's volume or add a limiter; clipping in the source itself cannot be fully repaired.",
      at: events.slice(0, 50).map((t) => ({ start: round(t, 3), end: round(t, 3) }))
    });
  }
  if (truePeak !== null && truePeak > opts.truePeakDb) {
    issues.push({ severity: "warning", kind: "true_peak", message: `True peak ${truePeak} dBTP is above the ${opts.truePeakDb} dBTP target.`, suggestion: "Add a limiter (ceiling about 0.5 dB below the target) or use loudness normalisation on export." });
  }
  if (integrated !== null && Math.abs(integrated - opts.targetLufs) > 2) {
    issues.push({
      severity: Math.abs(integrated - opts.targetLufs) > 6 ? "warning" : "info",
      kind: "loudness",
      message: `Integrated loudness ${integrated} LUFS; the target is ${opts.targetLufs} LUFS (${integrated < opts.targetLufs ? "too quiet" : "too loud"} by ${round(Math.abs(integrated - opts.targetLufs))} LU).`,
      suggestion: "Export with loudness normalisation (render_video settings.loudness), or change clip/track volume."
    });
  }
  if (noiseFloor !== null && noiseFloorReliable && noiseFloor > -50) {
    issues.push({
      severity: noiseFloor > -40 ? "warning" : "info",
      kind: "noise",
      message: `Noise floor about ${round(noiseFloor)} dBFS (level in the pauses): audible hiss, hum or room noise.`,
      suggestion: "Try audio_denoise or voice_enhance, and a high_pass for hum and rumble."
    });
  }
  dc.forEach((v, c) => {
    if (Math.abs(v) > 0.01) issues.push({ severity: "info", kind: "dc_offset", message: `Channel ${c + 1} has a DC offset of ${round(v, 3)}.`, suggestion: "A high_pass at 20–80 Hz removes it." });
  });
  if (channels === 2 && Number.isFinite(rms[0]!) && Number.isFinite(rms[1]!)) {
    const diff = rms[0]! - rms[1]!;
    if (Math.max(rms[0]!, rms[1]!) > -60 && Math.min(rms[0]!, rms[1]!) < -80) {
      issues.push({ severity: "warning", kind: "one_sided", message: `Only the ${diff > 0 ? "left" : "right"} channel carries sound.`, suggestion: `Apply the channels effect with mode ${diff > 0 ? "left_only" : "right_only"}.` });
    } else if (Math.abs(diff) > 6) {
      issues.push({ severity: "info", kind: "channel_balance", message: `The ${diff > 0 ? "left" : "right"} channel is ${round(Math.abs(diff))} dB louder.`, suggestion: "Use channels mono_mix, or the louder channel alone." });
    }
  }
  if (silences.length) {
    issues.push({
      severity: "info",
      kind: "silence",
      message: `${silences.length} silence(s) of at least ${opts.minSilenceSeconds} s below ${opts.silenceDb} dBFS, ${round(silenceSeconds)} s in total.`,
      suggestion: "remove_silence proposes cuts for pauses.",
      at: silences.slice(0, 50)
    });
  }
  if (median !== null && lra !== null && lra > 15) {
    issues.push({ severity: "warning", kind: "inconsistent_level", message: `Loudness range ${lra} LU: the level varies a lot.`, suggestion: "Add a compressor or voice_enhance to dialogue, and balance clip volumes." });
  }
  if (median !== null) {
    const st = shortTerm.map((v) => v > -70 && Math.abs(v - median) > 8);
    const passages = runsOf(st, 0.1, 3);
    if (passages.length) {
      issues.push({
        severity: "info",
        kind: "level_jumps",
        message: `${passages.length} passage(s) of 3 s or more are over 8 LU from the median short-term loudness (${round(median)} LUFS).`,
        suggestion: "Adjust those clips' volume (update_clip volume or add_keyframe).",
        at: passages.slice(0, 30)
      });
    }
  }
  return {
    durationSeconds: round(durationSeconds, 3),
    measured: {
      integratedLufs: integrated,
      loudnessRangeLu: lra,
      truePeakDbtp: truePeak,
      samplePeakDbfs: Array.from(peak, (p) => round(db(p), 2)),
      rmsDbfs: rms.map((v) => round(v, 1)),
      clippedSamples: clipped,
      clippingEvents: events.length,
      noiseFloorDbfs: noiseFloor === null ? null : round(noiseFloor),
      noiseFloorReliable,
      dcOffset: dc.map((v) => round(v, 4)),
      silenceSeconds: round(silenceSeconds),
      shortTermLufs: { median: median === null ? null : round(median), p10: pct(sortedST, 0.1), p95: pct(sortedST, 0.95) }
    },
    issues
  };
}
