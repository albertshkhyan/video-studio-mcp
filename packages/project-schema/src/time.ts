/**
 * Timeline time is stored as integer "ticks" (flicks: 1/705,600,000 s).
 *
 * One tick divides every common video frame rate exactly (23.976, 24, 25,
 * 29.97, 30, 48, 50, 59.94, 60, 90, 100, 120 fps) and every common audio
 * sample rate (8 kHz … 192 kHz), so frame and sample boundaries are exact
 * integers and editing never accumulates floating-point drift.
 *
 * A JavaScript number holds integers exactly up to 2^53, which is
 * ~147 days of timeline at this resolution.
 */
export const TICKS_PER_SECOND = 705_600_000;

export type Ticks = number;

export interface Rational {
  num: number;
  den: number;
}

export const ONE: Rational = Object.freeze({ num: 1, den: 1 });

export function isTicks(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0;
}

export function assertTicks(value: number, label = "time"): Ticks {
  if (!Number.isSafeInteger(value)) {
    throw new RangeError(`${label} must be an integer tick value, got ${value}`);
  }
  return value;
}

/** Multiply ticks by a rational exactly (BigInt), rounding half up. */
export function scaleTicks(ticks: Ticks, factor: Rational): Ticks {
  const n = BigInt(ticks) * BigInt(factor.num);
  const d = BigInt(factor.den);
  const q = n >= 0n ? (n * 2n + d) / (2n * d) : -((-n * 2n + d) / (2n * d));
  return Number(q);
}

export function invert(r: Rational): Rational {
  return { num: r.den, den: r.num };
}

export function reduceRational(r: Rational): Rational {
  const g = gcd(Math.abs(r.num), Math.abs(r.den));
  return { num: r.num / g, den: r.den / g };
}

function gcd(a: number, b: number): number {
  while (b) [a, b] = [b, a % b];
  return a || 1;
}

export function rationalToNumber(r: Rational): number {
  return r.num / r.den;
}

/** Parse "30000/1001", "30", or "29.97" into a reduced rational. */
export function parseRational(text: string): Rational | undefined {
  const trimmed = text.trim();
  const fraction = /^(\d+)\s*\/\s*(\d+)$/.exec(trimmed);
  if (fraction) {
    const num = Number(fraction[1]);
    const den = Number(fraction[2]);
    if (den === 0 || num === 0) return undefined;
    return reduceRational({ num, den });
  }
  if (/^\d+(\.\d+)?$/.test(trimmed)) return rationalFromNumber(Number(trimmed));
  return undefined;
}

const NTSC_RATES: Record<string, Rational> = {
  "23.976": { num: 24000, den: 1001 },
  "29.97": { num: 30000, den: 1001 },
  "47.952": { num: 48000, den: 1001 },
  "59.94": { num: 60000, den: 1001 },
  "119.88": { num: 120000, den: 1001 }
};

/** Convert a decimal frame rate to a rational, recognising NTSC rates. */
export function rationalFromNumber(value: number): Rational {
  for (const [label, rate] of Object.entries(NTSC_RATES)) {
    if (Math.abs(value - Number(label)) < 0.002) return rate;
  }
  if (Number.isInteger(value)) return { num: value, den: 1 };
  return reduceRational({ num: Math.round(value * 1000), den: 1000 });
}

export function secondsToTicks(seconds: number): Ticks {
  if (!Number.isFinite(seconds)) throw new RangeError(`seconds must be finite, got ${seconds}`);
  return Math.round(seconds * TICKS_PER_SECOND);
}

export function ticksToSeconds(ticks: Ticks): number {
  return ticks / TICKS_PER_SECOND;
}

/** Ticks per frame as a rational (exact even when not an integer). */
export function frameDuration(rate: Rational): Rational {
  return { num: TICKS_PER_SECOND * rate.den, den: rate.num };
}

export function framesToTicks(frames: number, rate: Rational): Ticks {
  return scaleTicks(frames, frameDuration(rate));
}

export function ticksToFrames(ticks: Ticks, rate: Rational, mode: "floor" | "round" | "ceil" = "round"): number {
  const n = BigInt(ticks) * BigInt(rate.num);
  const d = BigInt(TICKS_PER_SECOND) * BigInt(rate.den);
  const floor = n >= 0n ? n / d : -((-n + d - 1n) / d);
  const rem = n - floor * d;
  if (mode === "floor" || rem === 0n) return Number(floor);
  if (mode === "ceil") return Number(floor + 1n);
  return Number(rem * 2n >= d ? floor + 1n : floor);
}

/** Snap a tick value to the nearest frame boundary of `rate`. */
export function snapToFrame(ticks: Ticks, rate: Rational, mode: "floor" | "round" | "ceil" = "round"): Ticks {
  return framesToTicks(ticksToFrames(ticks, rate, mode), rate);
}

/**
 * Format ticks as seconds for FFmpeg arguments, with microsecond precision.
 * Integer arithmetic only, so 1/30 s renders as "0.033333" consistently.
 */
export function ticksToFfmpegTime(ticks: Ticks): string {
  const negative = ticks < 0;
  const abs = BigInt(Math.abs(ticks));
  const tps = BigInt(TICKS_PER_SECOND);
  let whole = abs / tps;
  let micros = ((abs % tps) * 1_000_000n * 2n + tps) / (2n * tps);
  if (micros >= 1_000_000n) {
    whole += 1n;
    micros -= 1_000_000n;
  }
  return `${negative ? "-" : ""}${whole}.${micros.toString().padStart(6, "0")}`;
}

/** Non-drop-frame timecode HH:MM:SS:FF (or HH:MM:SS.mmm without a rate). */
export function formatTimecode(ticks: Ticks, rate?: Rational): string {
  const pad = (n: number, width = 2) => String(n).padStart(width, "0");
  if (!rate) {
    const totalMs = Math.round(ticksToSeconds(ticks) * 1000);
    const ms = totalMs % 1000;
    const s = Math.floor(totalMs / 1000);
    return `${pad(Math.floor(s / 3600))}:${pad(Math.floor(s / 60) % 60)}:${pad(s % 60)}.${pad(ms, 3)}`;
  }
  const nominal = Math.round(rationalToNumber(rate));
  const frames = ticksToFrames(ticks, rate, "floor");
  const ff = frames % nominal;
  const totalSeconds = Math.floor(frames / nominal);
  return `${pad(Math.floor(totalSeconds / 3600))}:${pad(Math.floor(totalSeconds / 60) % 60)}:${pad(totalSeconds % 60)}:${pad(ff)}`;
}

/** A time value as returned to agents: exact ticks plus human forms. */
export interface TimeView {
  ticks: Ticks;
  seconds: number;
  timecode: string;
}

export function timeView(ticks: Ticks, rate?: Rational): TimeView {
  return { ticks, seconds: Math.round(ticksToSeconds(ticks) * 1e6) / 1e6, timecode: formatTimecode(ticks, rate) };
}
