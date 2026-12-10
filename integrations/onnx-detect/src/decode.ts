/**
 * Pure pre- and post-processing for the two supported detector families.
 * No runtime, no I/O: everything here is unit tested with synthetic tensors.
 *
 * YOLOX (Megvii, Apache-2.0): official ONNX exports, input "images"
 * [1,3,S,S] BGR 0..255 letterboxed top-left with grey 114, output [1,N,5+C]
 * per anchor (tx, ty, tw, th, obj, cls...) with sigmoid already applied to
 * obj and cls; boxes are decoded on the grid of strides 8, 16, 32.
 *
 * YuNet (OpenCV Zoo, MIT): input "input" [1,3,H,W] BGR 0..255 padded with
 * black at the bottom and right; outputs cls_/obj_/bbox_/kps_ for strides
 * 8, 16, 32; score = sqrt(cls * obj).
 */

export interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface Detection {
  label: string;
  classId: number;
  score: number;
  /** In source pixels. */
  box: Box;
  /** Face landmarks in source pixels: right eye, left eye, nose tip, right and left mouth corner. */
  landmarks?: Array<[number, number]>;
}

export const STRIDES = [8, 16, 32] as const;

/** The 80 COCO categories, in the order YOLOX models are trained on. */
export const COCO_CLASSES = [
  "person", "bicycle", "car", "motorcycle", "airplane", "bus", "train", "truck", "boat", "traffic light",
  "fire hydrant", "stop sign", "parking meter", "bench", "bird", "cat", "dog", "horse", "sheep", "cow",
  "elephant", "bear", "zebra", "giraffe", "backpack", "umbrella", "handbag", "tie", "suitcase", "frisbee",
  "skis", "snowboard", "sports ball", "kite", "baseball bat", "baseball glove", "skateboard", "surfboard", "tennis racket", "bottle",
  "wine glass", "cup", "fork", "knife", "spoon", "bowl", "banana", "apple", "sandwich", "orange",
  "broccoli", "carrot", "hot dog", "pizza", "donut", "cake", "chair", "couch", "potted plant", "bed",
  "dining table", "toilet", "tv", "laptop", "mouse", "remote", "keyboard", "cell phone", "microwave", "oven",
  "toaster", "sink", "refrigerator", "book", "clock", "vase", "scissors", "teddy bear", "hair drier", "toothbrush"
] as const;

/** Letterbox geometry: the source scaled to fit inside the input, kept at the top left. */
export function letterbox(srcWidth: number, srcHeight: number, inWidth: number, inHeight: number): { ratio: number; width: number; height: number } {
  const ratio = Math.min(inWidth / srcWidth, inHeight / srcHeight);
  return { ratio, width: Math.max(1, Math.floor(srcWidth * ratio)), height: Math.max(1, Math.floor(srcHeight * ratio)) };
}

/** HWC BGR bytes to a CHW float32 tensor (values stay 0..255, as both model families expect). */
export function bgrToChw(bgr: Uint8Array, width: number, height: number): Float32Array {
  const plane = width * height;
  if (bgr.length < plane * 3) throw new Error(`Expected ${plane * 3} bytes of BGR, got ${bgr.length}.`);
  const out = new Float32Array(plane * 3);
  for (let i = 0; i < plane; i++) {
    out[i] = bgr[i * 3]!;
    out[plane + i] = bgr[i * 3 + 1]!;
    out[2 * plane + i] = bgr[i * 3 + 2]!;
  }
  return out;
}

export function iou(a: Box, b: Box): number {
  const x1 = Math.max(a.x, b.x);
  const y1 = Math.max(a.y, b.y);
  const x2 = Math.min(a.x + a.width, b.x + b.width);
  const y2 = Math.min(a.y + a.height, b.y + b.height);
  const inter = Math.max(0, x2 - x1) * Math.max(0, y2 - y1);
  const union = a.width * a.height + b.width * b.height - inter;
  return union > 0 ? inter / union : 0;
}

/** Greedy non-maximum suppression, per class unless classAware is false. */
export function nms(detections: readonly Detection[], iouThreshold: number, options: { classAware?: boolean; limit?: number } = {}): Detection[] {
  const sorted = [...detections].sort((a, b) => b.score - a.score);
  const kept: Detection[] = [];
  for (const d of sorted) {
    if (options.limit !== undefined && kept.length >= options.limit) break;
    if (kept.some((k) => (options.classAware === false || k.classId === d.classId) && iou(k.box, d.box) > iouThreshold)) continue;
    kept.push(d);
  }
  return kept;
}

/** Map a box from letterboxed input pixels to source pixels, clipped to the frame; undefined if nothing is left. */
function toSource(x1: number, y1: number, x2: number, y2: number, ratio: number, src: { width: number; height: number }): Box | undefined {
  const l = Math.max(0, x1 / ratio);
  const t = Math.max(0, y1 / ratio);
  const r = Math.min(src.width, x2 / ratio);
  const b = Math.min(src.height, y2 / ratio);
  if (r - l < 2 || b - t < 2) return undefined;
  return { x: round(l), y: round(t), width: round(r - l), height: round(b - t) };
}

const round = (n: number) => Math.round(n * 10) / 10;

export interface DecodeOptions {
  /** Source frame size, for mapping boxes back. */
  source: { width: number; height: number };
  /** Letterbox scale from source to input pixels. */
  ratio: number;
  minScore: number;
  iouThreshold: number;
  maxDetections: number;
}

/** Number of anchors a stride-8/16/32 head has for this input size. */
export function anchorCount(inWidth: number, inHeight: number): number {
  return STRIDES.reduce((n, s) => n + Math.floor(inWidth / s) * Math.floor(inHeight / s), 0);
}

/**
 * Decode a YOLOX output tensor [1, N, 5 + C] (rows of tx, ty, tw, th, obj,
 * cls_0..cls_C-1). `labels` names the classes (COCO by default).
 */
export function decodeYolox(output: Float32Array, rows: number, input: { width: number; height: number }, options: DecodeOptions, labels: readonly string[] = COCO_CLASSES): Detection[] {
  const cols = output.length / rows;
  if (!Number.isInteger(cols) || cols < 6) throw new Error(`A YOLOX output needs at least 6 values per row; got ${output.length} values for ${rows} rows.`);
  if (rows !== anchorCount(input.width, input.height)) throw new Error(`A ${input.width}x${input.height} YOLOX model should have ${anchorCount(input.width, input.height)} anchors, not ${rows}.`);
  const classes = cols - 5;
  const found: Detection[] = [];
  let row = 0;
  for (const stride of STRIDES) {
    const gw = Math.floor(input.width / stride);
    const gh = Math.floor(input.height / stride);
    for (let gy = 0; gy < gh; gy++) {
      for (let gx = 0; gx < gw; gx++, row++) {
        const o = row * cols;
        const obj = output[o + 4]!;
        if (obj < options.minScore) continue; // score = obj * cls can only be lower
        let best = 0;
        let bestScore = -1;
        for (let c = 0; c < classes; c++) {
          const s = output[o + 5 + c]!;
          if (s > bestScore) {
            bestScore = s;
            best = c;
          }
        }
        const score = obj * bestScore;
        if (score < options.minScore) continue;
        const cx = (output[o]! + gx) * stride;
        const cy = (output[o + 1]! + gy) * stride;
        const w = Math.exp(output[o + 2]!) * stride;
        const h = Math.exp(output[o + 3]!) * stride;
        const box = toSource(cx - w / 2, cy - h / 2, cx + w / 2, cy + h / 2, options.ratio, options.source);
        if (!box) continue;
        found.push({ label: labels[best] ?? `class_${best}`, classId: best, score: Math.round(score * 1000) / 1000, box });
      }
    }
  }
  // Class-agnostic, as in the YOLOX reference demo: one box per object even when two classes fit (truck / car).
  return nms(found, options.iouThreshold, { limit: options.maxDetections, classAware: false });
}

export const YUNET_OUTPUTS = STRIDES.flatMap((s) => [`cls_${s}`, `obj_${s}`, `bbox_${s}`, `kps_${s}`]);

/** Decode YuNet outputs (cls_8 ... kps_32) into faces with landmarks. */
export function decodeYunet(outputs: Readonly<Record<string, Float32Array>>, input: { width: number; height: number }, options: DecodeOptions): Detection[] {
  const found: Detection[] = [];
  const clamp01 = (v: number) => Math.min(1, Math.max(0, v));
  for (const stride of STRIDES) {
    const cls = outputs[`cls_${stride}`];
    const obj = outputs[`obj_${stride}`];
    const bbox = outputs[`bbox_${stride}`];
    const kps = outputs[`kps_${stride}`];
    if (!cls || !obj || !bbox || !kps) throw new Error(`YuNet output for stride ${stride} is missing.`);
    const cols = Math.floor(input.width / stride);
    const rowsN = Math.floor(input.height / stride);
    if (cls.length !== cols * rowsN || bbox.length !== cols * rowsN * 4 || kps.length !== cols * rowsN * 10) {
      throw new Error(`YuNet output for stride ${stride} does not match a ${input.width}x${input.height} input.`);
    }
    for (let r = 0; r < rowsN; r++) {
      for (let c = 0; c < cols; c++) {
        const idx = r * cols + c;
        const score = Math.sqrt(clamp01(cls[idx]!) * clamp01(obj[idx]!));
        if (score < options.minScore) continue;
        const cx = (c + bbox[idx * 4]!) * stride;
        const cy = (r + bbox[idx * 4 + 1]!) * stride;
        const w = Math.exp(bbox[idx * 4 + 2]!) * stride;
        const h = Math.exp(bbox[idx * 4 + 3]!) * stride;
        const box = toSource(cx - w / 2, cy - h / 2, cx + w / 2, cy + h / 2, options.ratio, options.source);
        if (!box) continue;
        const landmarks: Array<[number, number]> = [];
        for (let n = 0; n < 5; n++) {
          landmarks.push([round(((kps[idx * 10 + 2 * n]! + c) * stride) / options.ratio), round(((kps[idx * 10 + 2 * n + 1]! + r) * stride) / options.ratio)]);
        }
        found.push({ label: "face", classId: 0, score: Math.round(score * 1000) / 1000, box, landmarks });
      }
    }
  }
  return nms(found, options.iouThreshold, { limit: options.maxDetections });
}

export interface LabelRange {
  label: string;
  start: number;
  end: number;
  /** Most of this label seen in one sample within the range. */
  maxCount: number;
  maxScore: number;
}

/**
 * Join samples in which a label was detected into time ranges (seconds).
 * Samples closer than `gap` seconds belong to one range; each sample covers
 * `interval` seconds from its time.
 */
export function labelRanges(samples: ReadonlyArray<{ time: number; detections: readonly Detection[] }>, interval: number, gap = interval * 1.5): LabelRange[] {
  const open = new Map<string, LabelRange & { last: number }>();
  const done: LabelRange[] = [];
  for (const s of [...samples].sort((a, b) => a.time - b.time)) {
    const counts = new Map<string, { n: number; score: number }>();
    for (const d of s.detections) {
      const c = counts.get(d.label) ?? { n: 0, score: 0 };
      counts.set(d.label, { n: c.n + 1, score: Math.max(c.score, d.score) });
    }
    for (const [label, c] of counts) {
      const r = open.get(label);
      if (r && s.time - r.last <= gap) {
        r.end = s.time + interval;
        r.last = s.time;
        r.maxCount = Math.max(r.maxCount, c.n);
        r.maxScore = Math.max(r.maxScore, c.score);
      } else {
        if (r) done.push(strip(r));
        open.set(label, { label, start: s.time, end: s.time + interval, last: s.time, maxCount: c.n, maxScore: c.score });
      }
    }
  }
  for (const r of open.values()) done.push(strip(r));
  return done.sort((a, b) => a.start - b.start || a.label.localeCompare(b.label));
}

function strip(r: LabelRange & { last: number }): LabelRange {
  return { label: r.label, start: r.start, end: r.end, maxCount: r.maxCount, maxScore: r.maxScore };
}
