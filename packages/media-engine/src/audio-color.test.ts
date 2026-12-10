import { describe, expect, it } from "vitest";
import { normalizeCurve } from "@video-studio/project-schema";
import { OnsetDetector, beatsFromOnsets } from "./audio-analysis.js";
import { autoCorrection, colorIssues, colorStats, linearToLiftGammaGain, matchCorrection, predictMeans } from "./color.js";
import { liftGammaGainFilter } from "./compile.js";

/** Deterministic pseudo-random noise. */
function rng(seed: number) {
  let s = seed;
  return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32) * 2 - 1;
}

/** A drum-like pattern: decaying noise bursts on every beat, accents on 1, quieter off-beat hats. */
function clickTrack(bpm: number, seconds: number, sr: number, offset = 0.25): Float32Array {
  const out = new Float32Array(Math.round(seconds * sr));
  const noise = rng(7);
  const beat = 60 / bpm;
  for (let i = 0; i < out.length; i++) out[i] = noise() * 0.01;
  for (let k = 0; offset + k * beat < seconds; k++) {
    for (const [at, amp, len] of [
      [offset + k * beat, k % 4 === 0 ? 0.9 : 0.6, 0.08],
      [offset + (k + 0.5) * beat, 0.15, 0.03]
    ] as const) {
      const s0 = Math.round(at * sr);
      for (let j = 0; j < len * sr && s0 + j < out.length; j++) out[s0 + j]! += noise() * amp * Math.exp(-j / (0.015 * sr));
    }
  }
  return out;
}

describe("beat tracking", () => {
  for (const bpm of [75, 92, 100, 120, 128, 140, 160, 174]) {
    it(`finds ${bpm} BPM and its beats`, () => {
      const sr = 22050;
      const detector = new OnsetDetector(sr);
      const audio = clickTrack(bpm, 30, sr);
      for (let i = 0; i < audio.length; i += 4096) detector.push(audio.subarray(i, i + 4096));
      const result = beatsFromOnsets(detector)!;
      expect(result.bpm).toBeGreaterThan(bpm * 0.98);
      expect(result.bpm).toBeLessThan(bpm * 1.02);
      const period = 60 / bpm;
      const errors = result.beats.map((b) => {
        const phase = (b.time - 0.25) / period;
        return Math.abs(phase - Math.round(phase)) * period;
      });
      // Every beat within 35 ms of a true beat (one analysis hop is 23 ms).
      expect(Math.max(...errors)).toBeLessThan(0.035);
      expect(result.beats.length).toBeGreaterThan(30 / period - 4);
    });
  }

  it("reports no pulse for steady noise", () => {
    const sr = 22050;
    const detector = new OnsetDetector(sr);
    const noise = rng(3);
    const audio = Float32Array.from({ length: sr * 10 }, () => noise() * 0.3);
    detector.push(audio);
    const result = beatsFromOnsets(detector);
    expect(result === undefined || result.confidence < 0.5).toBe(true);
  });
});

function image(fill: (x: number, y: number) => [number, number, number]): Uint8Array {
  const out = new Uint8Array(256 * 144 * 3);
  for (let y = 0; y < 144; y++)
    for (let x = 0; x < 256; x++) {
      const [r, g, b] = fill(x, y);
      out.set([r, g, b], (y * 256 + x) * 3);
    }
  return out;
}

describe("colour maths", () => {
  const ramp = (x: number) => Math.round((x / 255) * 255);
  it("measures a flat, blue-tinted, underexposed frame", () => {
    const s = colorStats(image((x) => [10 + ramp(x) * 0.25, 10 + ramp(x) * 0.25, 30 + ramp(x) * 0.35]));
    expect(s.luma.mean).toBeLessThan(0.22);
    const kinds = colorIssues(s).map((i) => i.kind);
    expect(kinds).toContain("low_contrast");
    expect(kinds).toContain("underexposed");
    expect(kinds).toContain("color_cast");
  });

  it("auto correction stretches channels to full range and neutralises the cast", () => {
    const s = colorStats(image((x) => [20 + ramp(x) * 0.3, 20 + ramp(x) * 0.3, 40 + ramp(x) * 0.4]));
    const { params } = autoCorrection(s, 1);
    const after = predictMeans(s, params);
    expect(Math.abs(after[0] - after[2])).toBeLessThan(0.03);
    expect(after[1]).toBeGreaterThan(s.mean[1] + 0.1);
  });

  it("grade matching moves the target's channel means onto the reference's", () => {
    const ref = colorStats(image((x, y) => [100 + (x % 50), 80 + (y % 40), 60 + ((x + y) % 30)]));
    const tgt = colorStats(image((x, y) => [40 + (x % 100), 90 + (y % 20), 120 + ((x + y) % 60)]));
    const after = predictMeans(tgt, matchCorrection(ref, tgt, 1));
    for (let c = 0; c < 3; c++) expect(Math.abs(after[c]! - ref.mean[c]!)).toBeLessThan(0.01);
  });

  it("expresses a linear map as lift/gain that reproduces it", () => {
    const p = linearToLiftGammaGain([
      { a: 1.5, b: -0.1 },
      { a: 1, b: 0 },
      { a: 0.8, b: 0.1 }
    ]);
    const lift = p.lift_r!;
    const gain = p.gain_r!;
    expect(gain * (0.5 * (1 - lift) + lift)).toBeCloseTo(1.5 * 0.5 - 0.1, 4);
    expect(p.gain_g).toBe(1);
    expect(p.lift_g).toBe(0);
  });

  it("compiles lift/gamma/gain to lutrgb and skips identity", () => {
    const base = { lift: 0, gamma: 1, gain: 1, lift_r: 0, gamma_r: 1, gain_r: 1, lift_g: 0, gamma_g: 1, gain_g: 1, lift_b: 0, gamma_b: 1, gain_b: 1 };
    expect(liftGammaGainFilter(base)).toBeUndefined();
    const f = liftGammaGainFilter({ ...base, gain_r: 1.2, gamma: 1.25 })!;
    expect(f).toMatch(/^lutrgb=r='clip\(pow\(max\(0\\,1\.2\*/);
    expect(f).toContain("g='clip(pow(");
  });
});

describe("curves", () => {
  it("canonicalises valid curves and rejects bad ones", () => {
    expect(normalizeCurve("master", " 0/0  0.5/0.60 1/1 ")).toBe("0/0 0.5/0.6 1/1");
    expect(normalizeCurve("master", "")).toBe("");
    expect(() => normalizeCurve("master", "0/0 0.5/0.6':x=1 1/1")).toThrow(/malformed/);
    expect(() => normalizeCurve("master", "0/0 0.6/0.5 0.4/0.9")).toThrow(/increase/);
    expect(() => normalizeCurve("master", "0/0 1.5/1")).toThrow(/outside/);
  });
});

describe("bestWindow", () => {
  it("moves the window onto concentrated interest and stays centred on flat pictures", async () => {
    const { bestWindow } = await import("./framing.js");
    const weights = new Float64Array(100);
    for (let i = 10; i < 20; i++) weights[i] = 1;
    const w = bestWindow(weights, 0.3);
    expect(w.centred).toBe(false);
    expect(w.share).toBe(1);
    expect(w.center).toBeGreaterThan(0.12);
    expect(w.center).toBeLessThan(0.3);
    const flat = bestWindow(new Float64Array(100).fill(1), 0.3);
    expect(flat).toMatchObject({ center: 0.5, centred: true });
    // A small gain is not worth leaving the centre.
    const slight = new Float64Array(100).fill(1);
    slight[20] = 4;
    expect(bestWindow(slight, 0.3, 0.05).centred).toBe(true);
  });
});

describe("loudness levels", () => {
  it("parses the ebur128 summary and treats the absolute gate as silence", async () => {
    const { parseEbur128Summary } = await import("./levels.js");
    const summary = ["Integrated loudness:", "    I:         -23.4 LUFS", "    Threshold: -33.6 LUFS", "Loudness range:", "    LRA:         6.1 LU", "True peak:", "    Peak:        -3.2 dBFS"];
    expect(parseEbur128Summary(summary)).toEqual({ integratedLufs: -23.4, loudnessRangeLu: 6.1, truePeakDbtp: -3.2 });
    expect(parseEbur128Summary(["    I:         -70.0 LUFS", "    Peak:       -inf dBFS"])).toEqual({ integratedLufs: null, loudnessRangeLu: null, truePeakDbtp: null });
  });

  it("chooses a gain limited by target, true peak or maximum boost", async () => {
    const { loudnessGain } = await import("./levels.js");
    expect(loudnessGain({ measuredLufs: -24, truePeakDbtp: -10, targetLufs: -16, ceilingDbtp: -1, maxGainDb: 12 })).toMatchObject({ gainDb: 8, limitedBy: "target", resultLufs: -16 });
    expect(loudnessGain({ measuredLufs: -24, truePeakDbtp: -4, targetLufs: -16, ceilingDbtp: -1, maxGainDb: 12 })).toMatchObject({ gainDb: 3, limitedBy: "true_peak", resultLufs: -21 });
    expect(loudnessGain({ measuredLufs: -40, truePeakDbtp: -30, targetLufs: -16, ceilingDbtp: -1, maxGainDb: 12 })).toMatchObject({ gainDb: 12, limitedBy: "max_gain" });
    expect(loudnessGain({ measuredLufs: -10, truePeakDbtp: 0, targetLufs: -16, ceilingDbtp: -1, maxGainDb: 12 })).toMatchObject({ gainDb: -6, limitedBy: "target" });
  });

  it("combines loudness of stretches by energy and duration", async () => {
    const { combineLoudness } = await import("./levels.js");
    expect(combineLoudness([{ lufs: -20, seconds: 5 }, { lufs: -20, seconds: 1 }])).toBeCloseTo(-20, 6);
    // Equal durations 10 LU apart: 10*log10((1 + 0.1) / 2) above the louder one.
    expect(combineLoudness([{ lufs: -10, seconds: 2 }, { lufs: -20, seconds: 2 }])).toBeCloseTo(-10 + 10 * Math.log10(0.55), 6);
    expect(combineLoudness([])).toBeNull();
  });
});
