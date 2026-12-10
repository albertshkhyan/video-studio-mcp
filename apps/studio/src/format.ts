/** Display helpers. They only format numbers; timing decisions stay on the server. */

export function parseRate(rate: string | undefined): number {
  if (!rate) return 30;
  const [a, b] = rate.split("/").map(Number);
  const value = b ? (a ?? 30) / b : (a ?? 30);
  return Number.isFinite(value) && value > 0 ? value : 30;
}

/** HH:MM:SS:FF at the given frame rate. */
export function timecode(seconds: number, fps: number): string {
  const safe = Math.max(0, seconds);
  const whole = Math.round(fps);
  const totalFrames = Math.round(safe * fps);
  const frames = totalFrames % whole;
  const totalSeconds = Math.floor(totalFrames / whole);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(Math.floor(totalSeconds / 3600))}:${pad(Math.floor(totalSeconds / 60) % 60)}:${pad(totalSeconds % 60)}:${pad(frames)}`;
}

export function shortTime(seconds: number): string {
  const s = Math.max(0, seconds);
  const m = Math.floor(s / 60);
  const rest = s - m * 60;
  return m > 0 ? `${m}:${rest.toFixed(1).padStart(4, "0")}` : `${rest.toFixed(2)}s`;
}

export function bytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 ** 2) return `${(n / 1024).toFixed(0)} KB`;
  if (n < 1024 ** 3) return `${(n / 1024 ** 2).toFixed(1)} MB`;
  return `${(n / 1024 ** 3).toFixed(2)} GB`;
}

/** Ruler tick spacing (seconds) that keeps labels about 80 px apart. */
export function tickStep(pxPerSecond: number): number {
  const steps = [1 / 30, 0.1, 0.25, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600];
  return steps.find((s) => s * pxPerSecond >= 80) ?? 600;
}

/**
 * Snap a time to the nearest candidate within `tolerance` seconds (clip edges, the
 * playhead, markers). A drawing aid only: the server still snaps to frames and checks overlaps.
 */
export function snapTime(value: number, candidates: readonly number[], tolerance: number): number {
  let best = value;
  let distance = tolerance;
  for (const c of candidates) {
    const d = Math.abs(c - value);
    if (d <= distance) {
      best = c;
      distance = d;
    }
  }
  return best;
}

export function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}
