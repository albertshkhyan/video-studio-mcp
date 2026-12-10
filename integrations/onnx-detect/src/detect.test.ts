import { describe, expect, it } from "vitest";
import { anchorCount, bgrToChw, decodeYolox, decodeYunet, iou, labelRanges, letterbox, nms } from "./decode.js";

const opts = (ratio: number, source = { width: 1000, height: 1000 }) => ({ source, ratio, minScore: 0.3, iouThreshold: 0.45, maxDetections: 50 });

describe("letterbox and tensors", () => {
  it("fits the source inside the input, top left", () => {
    expect(letterbox(1920, 1080, 640, 640)).toEqual({ ratio: 1 / 3, width: 640, height: 360 });
    expect(letterbox(1080, 1920, 640, 640)).toEqual({ ratio: 1 / 3, width: 360, height: 640 });
    expect(letterbox(768, 576, 416, 416).width).toBe(416);
  });

  it("turns HWC BGR bytes into CHW planes without rescaling", () => {
    const bgr = new Uint8Array([1, 2, 3, 4, 5, 6]); // two pixels
    expect([...bgrToChw(bgr, 2, 1)]).toEqual([1, 4, 2, 5, 3, 6]);
  });
});

describe("YOLOX decoding", () => {
  // 64x64 input: 8x8 + 4x4 + 2x2 = 84 anchors; 3 classes, so 8 values per row.
  const input = { width: 64, height: 64 };
  const rows = anchorCount(64, 64);
  const row = (stride: number, gx: number, gy: number) => {
    const before = stride === 8 ? 0 : stride === 16 ? 64 : 80;
    return before + gy * (64 / stride) + gx;
  };
  const tensor = () => new Float32Array(rows * 8);
  const put = (t: Float32Array, r: number, values: number[]) => t.set(values, r * 8);

  it("decodes grid, stride and size, scores obj x cls and maps back to source pixels", () => {
    expect(rows).toBe(84);
    const t = tensor();
    put(t, row(16, 1, 2), [0.5, 0.5, Math.log(2), 0, 0.9, 0.1, 0.2, 0.8]);
    const [d, ...rest] = decodeYolox(t, rows, input, opts(0.5), ["a", "b", "c"]);
    expect(rest).toEqual([]);
    expect(d!.label).toBe("c");
    expect(d!.score).toBeCloseTo(0.72, 3);
    // centre (24, 40), size 32x16 in input pixels -> (8, 32, 32, 16) -> / 0.5
    expect(d!.box).toEqual({ x: 16, y: 64, width: 64, height: 32 });
  });

  it("drops low scores and suppresses overlapping boxes across classes", () => {
    const t = tensor();
    put(t, row(16, 1, 2), [0.5, 0.5, Math.log(2), 0, 0.9, 0, 0, 0.8]);
    put(t, row(16, 1, 2) + 1, [-0.4, 0.5, Math.log(2), 0, 0.9, 0, 0.7, 0]); // same object, other class, slightly shifted
    put(t, row(8, 0, 0), [0.5, 0.5, 0, 0, 0.2, 0.9, 0, 0]); // obj too low
    const found = decodeYolox(t, rows, input, opts(1), ["a", "b", "c"]);
    expect(found.map((d) => d.label)).toEqual(["c"]);
  });

  it("clips boxes to the source frame and refuses a mismatched tensor", () => {
    const t = tensor();
    put(t, row(32, 0, 0), [0, 0, Math.log(4), Math.log(4), 1, 1, 0, 0]); // 128x128 around (0,0)
    const [d] = decodeYolox(t, rows, input, opts(1, { width: 50, height: 40 }), ["a", "b", "c"]);
    expect(d!.box).toEqual({ x: 0, y: 0, width: 50, height: 40 });
    expect(() => decodeYolox(new Float32Array(83 * 8), 83, input, opts(1))).toThrow(/anchors/);
  });
});

describe("YuNet decoding", () => {
  it("decodes a face with sqrt(cls x obj), the grid and five landmarks", () => {
    const input = { width: 32, height: 32 };
    const out: Record<string, Float32Array> = {};
    for (const s of [8, 16, 32]) {
      const n = (32 / s) * (32 / s);
      out[`cls_${s}`] = new Float32Array(n);
      out[`obj_${s}`] = new Float32Array(n);
      out[`bbox_${s}`] = new Float32Array(n * 4);
      out[`kps_${s}`] = new Float32Array(n * 10);
    }
    const idx = 1 * 4 + 2; // stride 8, row 1, column 2
    out.cls_8![idx] = 0.81;
    out.obj_8![idx] = 1.2; // clamped to 1
    out.bbox_8!.set([0.5, 0.5, Math.log(2), Math.log(2)], idx * 4);
    const [face, ...rest] = decodeYunet(out, input, { ...opts(1), minScore: 0.6, iouThreshold: 0.3 });
    expect(rest).toEqual([]);
    expect(face!.score).toBeCloseTo(0.9, 3);
    expect(face!.box).toEqual({ x: 12, y: 4, width: 16, height: 16 });
    expect(face!.landmarks).toHaveLength(5);
    expect(face!.landmarks![0]).toEqual([16, 8]);
    expect(() => decodeYunet({ ...out, kps_32: new Float32Array(3) }, input, opts(1))).toThrow(/stride 32/);
  });
});

describe("suppression and ranges", () => {
  const det = (label: string, score: number, x: number) => ({ label, classId: label === "a" ? 0 : 1, score, box: { x, y: 0, width: 10, height: 10 } });

  it("measures overlap and keeps the best box per cluster", () => {
    expect(iou({ x: 0, y: 0, width: 10, height: 10 }, { x: 5, y: 0, width: 10, height: 10 })).toBeCloseTo(50 / 150, 6);
    expect(nms([det("a", 0.5, 1), det("a", 0.9, 0), det("a", 0.8, 30)], 0.45).map((d) => d.score)).toEqual([0.9, 0.8]);
    expect(nms([det("a", 0.9, 0), det("b", 0.8, 1)], 0.45).length).toBe(2);
    expect(nms([det("a", 0.9, 0), det("b", 0.8, 1)], 0.45, { classAware: false }).length).toBe(1);
  });

  it("joins samples into visible ranges per label", () => {
    const samples = [
      { time: 0, detections: [det("a", 0.6, 0)] },
      { time: 1, detections: [det("a", 0.7, 0), det("a", 0.5, 30)] },
      { time: 2, detections: [] },
      { time: 3, detections: [] },
      { time: 4, detections: [det("a", 0.9, 0), det("b", 0.4, 30)] }
    ];
    expect(labelRanges(samples, 1)).toEqual([
      { label: "a", start: 0, end: 2, maxCount: 2, maxScore: 0.7 },
      { label: "a", start: 4, end: 5, maxCount: 1, maxScore: 0.9 },
      { label: "b", start: 4, end: 5, maxCount: 1, maxScore: 0.4 }
    ]);
  });
});
