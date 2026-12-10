import { type Asset, type Clip, KEYFRAME_RANGES, type Keyframe, type KeyframeProperty, type Ticks } from "@video-studio/project-schema";
import { keyframeValueAt } from "./queries.js";

/**
 * Geometry and animation of clips on the canvas. The renderer and the tools
 * share these functions, so what the agent is told about sizes and positions
 * is what the render draws.
 */

export type TransformProperty = Exclude<KeyframeProperty, "volume">;
export const TRANSFORM_PROPERTIES: readonly TransformProperty[] = ["scale", "offset_x", "offset_y", "opacity"];

export interface Size {
  width: number;
  height: number;
}

const even = (v: number) => Math.max(2, Math.round(v / 2) * 2);

/** Decoded frame size of a visual asset (FFmpeg applies rotation metadata on decode). */
export function sourceFrameSize(asset: Asset): Size | undefined {
  const v = asset.media.streams.find((s) => s.type === "video" && !s.isAttachedPicture) ?? asset.media.streams.find((s) => s.type === "video");
  if (!v?.width || !v.height) return undefined;
  const quarter = Math.abs(Math.round((v.rotation ?? 0) / 90)) % 2 === 1;
  return quarter ? { width: v.height, height: v.width } : { width: v.width, height: v.height };
}

/** Size of the clip's picture after crop and rotation, before it is fitted. */
export function croppedSize(clip: Clip, asset: Asset): Size | undefined {
  const src = sourceFrameSize(asset);
  if (!src) return undefined;
  const { left, top, right, bottom } = clip.transform.crop;
  const w = Math.max(2, src.width - left - right);
  const h = Math.max(2, src.height - top - bottom);
  return clip.transform.rotation === 90 || clip.transform.rotation === 270 ? { width: h, height: w } : { width: w, height: h };
}

/**
 * Size of the clip's picture on a canvas, in project pixels, at `scale`
 * (default: the transform's static scale). Even numbers, as the renderer uses.
 */
export function fittedSize(clip: Clip, asset: Asset, canvas: Size, scale = clip.transform.scale): Size {
  const src = croppedSize(clip, asset) ?? canvas;
  const box = { width: canvas.width * scale, height: canvas.height * scale };
  switch (clip.transform.fit) {
    case "contain": {
      const r = Math.min(box.width / src.width, box.height / src.height);
      return { width: even(src.width * r), height: even(src.height * r) };
    }
    case "cover": {
      const r = Math.max(box.width / src.width, box.height / src.height);
      return { width: even(src.width * r), height: even(src.height * r) };
    }
    case "stretch":
      return { width: even(box.width), height: even(box.height) };
    case "none":
      return { width: even(src.width * scale), height: even(src.height * scale) };
  }
}

function staticValue(clip: Clip, property: TransformProperty): number {
  switch (property) {
    case "scale":
      return clip.transform.scale;
    case "offset_x":
      return clip.transform.offsetX;
    case "offset_y":
      return clip.transform.offsetY;
    case "opacity":
      return clip.transform.opacity;
  }
}

export function propertyKeyframes(clip: Clip, property: KeyframeProperty): Keyframe[] {
  return clip.keyframes.filter((k) => k.property === property).sort((a, b) => a.at - b.at);
}

export function isAnimated(clip: Clip, property: KeyframeProperty): boolean {
  return clip.keyframes.some((k) => k.property === property);
}

/** Transform value at clip-relative time: keyframed when keyframes exist, otherwise the static transform. */
export function transformValueAt(clip: Clip, property: TransformProperty, at: Ticks): number {
  const own = propertyKeyframes(clip, property);
  return own.length ? keyframeValueAt(own, at)! : staticValue(clip, property);
}

/** Canvas rectangle (top-left, size) of the clip's picture at clip-relative time. */
export function clipRectAt(clip: Clip, asset: Asset, canvas: Size, at: Ticks): { x: number; y: number; width: number; height: number } {
  const scaleAnimated = isAnimated(clip, "scale");
  const base = fittedSize(clip, asset, canvas, scaleAnimated ? 1 : clip.transform.scale);
  const s = scaleAnimated ? transformValueAt(clip, "scale", at) : 1;
  const width = Math.max(2, 2 * Math.trunc((base.width * s) / 2));
  const height = Math.max(2, 2 * Math.trunc((base.height * s) / 2));
  const x = Math.floor((canvas.width - width) / 2 + transformValueAt(clip, "offset_x", at));
  const y = Math.floor((canvas.height - height) / 2 + transformValueAt(clip, "offset_y", at));
  return { x, y, width, height };
}

export function clampKeyframeValue(property: KeyframeProperty, value: number): number {
  const r = KEYFRAME_RANGES[property];
  return Math.min(r.max, Math.max(r.min, value));
}

/**
 * Drop points a straight line between their neighbours already describes
 * within `tolerance` (Ramer-Douglas-Peucker). Keeps the first and last point.
 */
export function simplifyPoints<T extends { at: number; value: number }>(points: readonly T[], tolerance: number): T[] {
  if (points.length <= 2) return [...points];
  const keep = new Uint8Array(points.length);
  keep[0] = 1;
  keep[points.length - 1] = 1;
  const stack: Array<[number, number]> = [[0, points.length - 1]];
  while (stack.length) {
    const [a, b] = stack.pop()!;
    const pa = points[a]!;
    const pb = points[b]!;
    let worst = -1;
    let worstErr = tolerance;
    for (let i = a + 1; i < b; i++) {
      const p = points[i]!;
      const f = pb.at === pa.at ? 0 : (p.at - pa.at) / (pb.at - pa.at);
      const err = Math.abs(p.value - (pa.value + (pb.value - pa.value) * f));
      if (err > worstErr) {
        worstErr = err;
        worst = i;
      }
    }
    if (worst >= 0) {
      keep[worst] = 1;
      stack.push([a, worst], [worst, b]);
    }
  }
  return points.filter((_, i) => keep[i]);
}

/** Centred moving average over `radius` samples on each side. */
export function smoothValues(values: readonly number[], radius: number): number[] {
  if (radius <= 0) return [...values];
  return values.map((_, i) => {
    let sum = 0;
    let n = 0;
    for (let j = Math.max(0, i - radius); j <= Math.min(values.length - 1, i + radius); j++) {
      sum += values[j]!;
      n++;
    }
    return sum / n;
  });
}

/** Where a decoded-source pixel lands on the canvas at clip-relative time (no quarter-turn rotation). */
export function sourceToCanvas(clip: Clip, asset: Asset, canvas: Size, at: Ticks, point: { x: number; y: number }): { x: number; y: number } {
  const crop = clip.transform.crop;
  const size = croppedSize(clip, asset) ?? canvas;
  let u = (point.x - crop.left) / size.width;
  let v = (point.y - crop.top) / size.height;
  if (clip.transform.flipHorizontal) u = 1 - u;
  if (clip.transform.flipVertical) v = 1 - v;
  const rect = clipRectAt(clip, asset, canvas, at);
  return { x: rect.x + u * rect.width, y: rect.y + v * rect.height };
}

/** Inverse of sourceToCanvas. */
export function canvasToSource(clip: Clip, asset: Asset, canvas: Size, at: Ticks, point: { x: number; y: number }): { x: number; y: number } {
  const crop = clip.transform.crop;
  const size = croppedSize(clip, asset) ?? canvas;
  const rect = clipRectAt(clip, asset, canvas, at);
  let u = (point.x - rect.x) / rect.width;
  let v = (point.y - rect.y) / rect.height;
  if (clip.transform.flipHorizontal) u = 1 - u;
  if (clip.transform.flipVertical) v = 1 - v;
  return { x: crop.left + u * size.width, y: crop.top + v * size.height };
}
