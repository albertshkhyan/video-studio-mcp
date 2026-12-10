import { describe, expect, it } from "vitest";
import { keyframeExpression } from "./compile.js";
import { type GrayFrame, trackFrames } from "./tracking.js";

/** Textured background with a distinctive patch at (px, py). */
function scene(width: number, height: number, px: number, py: number): GrayFrame {
  const data = new Uint8Array(width * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      data[y * width + x] = 90 + ((x * 7 + y * 13) % 17);
      const u = x - px;
      const v = y - py;
      if (u >= 0 && u < 24 && v >= 0 && v < 18) data[y * width + x] = ((u >> 2) + (v >> 2)) % 2 ? 230 : 20;
    }
  }
  return { width, height, data };
}

describe("tracking", () => {
  it("follows a moving patch to within a pixel", () => {
    const frames = Array.from({ length: 30 }, (_, i) => scene(200, 120, 20 + 4 * i, 40 + Math.round(10 * Math.sin(i / 5))));
    const out = trackFrames(frames, { x: 20, y: 40, width: 24, height: 18 }, { minConfidence: 0.5 });
    expect(out.lostAt).toBeUndefined();
    expect(out.boxes).toHaveLength(30);
    for (const [i, b] of out.boxes.entries()) {
      expect(Math.abs(b.box.x - (20 + 4 * i))).toBeLessThan(1);
      expect(Math.abs(b.box.y - (40 + Math.round(10 * Math.sin(i / 5))))).toBeLessThan(1);
    }
  });

  it("stops instead of guessing when the patch disappears", () => {
    const frames = [scene(200, 120, 20, 40), scene(200, 120, 24, 40), scene(200, 120, -100, -100)];
    const out = trackFrames(frames, { x: 20, y: 40, width: 24, height: 18 }, { minConfidence: 0.6 });
    expect(out.lostAt).toBe(2);
    expect(out.boxes).toHaveLength(2);
  });

  it("refuses a flat region", () => {
    const flat: GrayFrame = { width: 50, height: 50, data: new Uint8Array(2500).fill(100) };
    expect(() => trackFrames([flat, flat], { x: 5, y: 5, width: 20, height: 20 }, { minConfidence: 0.5 })).toThrow(/flat/);
  });
});

describe("keyframe expressions", () => {
  it("writes eased segments over a chosen time variable", () => {
    const S = 705_600_000;
    const expr = keyframeExpression(
      [
        { property: "offset_x", at: 0, value: -100, interpolation: "ease_in_out" },
        { property: "offset_x", at: 2 * S, value: 100, interpolation: "linear" }
      ],
      1,
      "(t-1.5)"
    )!;
    expect(expr).toContain("pow(((");
    expect(expr).toContain("(t-1.5)");
    // Evaluate it with JavaScript to check the numbers.
    const js = (tl: number) =>
      Function("t", `const pow=Math.pow; const lt=(a,b)=>a<b?1:0; const iff=(c,a,b)=>c?a:b; return ${expr.replaceAll("if(", "iff(")};`)(tl + 1.5) as number;
    expect(js(-1)).toBeCloseTo(-100);
    expect(js(1)).toBeCloseTo(0);
    expect(js(0.5)).toBeCloseTo(-100 + 200 * 0.15625);
    expect(js(3)).toBeCloseTo(100);
  });
});
