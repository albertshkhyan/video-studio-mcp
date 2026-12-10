import { describe, expect, it } from "vitest";
import { type Asset, type VideoProject, TICKS_PER_SECOND, VideoProjectSchema } from "@video-studio/project-schema";
import {
  type EditContext,
  addClip,
  addKeyframe,
  addTransition,
  canvasToSource,
  clipRectAt,
  createTrack,
  easeFraction,
  edit,
  fittedSize,
  keyframeValueAt,
  requireClip,
  simplifyPoints,
  sliceKeyframes,
  sourceToCanvas,
  speedRamp,
  splitClip
} from "./index.js";

const S = TICKS_PER_SECOND;

function counterContext(): EditContext {
  let n = 0;
  return { newId: (prefix) => `${prefix}_${String(++n).padStart(8, "0")}`, now: () => "2026-01-01T00:00:00.000Z" };
}

function video(id: string, seconds: number, width: number, height: number, kind: Asset["kind"] = "video"): Asset {
  return {
    id,
    kind,
    name: id,
    path: `/media/${id}.mp4`,
    fingerprint: { algorithm: "sha256-sampled-v1", value: "a".repeat(64) },
    sizeBytes: 1000,
    mtimeMs: 0,
    status: "online",
    importedAt: "2026-01-01T00:00:00.000Z",
    media: {
      formatName: "mov,mp4",
      durationTicks: seconds * S,
      sizeBytes: 1000,
      streams: [{ index: 0, type: "video", codec: "h264", width, height, variableFrameRate: false, hasAlpha: false, isAttachedPicture: false }],
      hasVideo: true,
      hasAudio: kind !== "image",
      isStillImage: kind === "image",
      tags: {}
    }
  };
}

function project(): VideoProject {
  return VideoProjectSchema.parse({
    schemaVersion: 1,
    id: "proj_00000000",
    name: "Motion",
    revision: 0,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    settings: { width: 1280, height: 720, frameRate: { num: 30, den: 1 } },
    assets: [video("asset_wide0000", 20, 1920, 1080), video("asset_tall0000", 20, 1080, 1920), video("asset_still000", 0, 400, 300, "image")]
  });
}

function oneClip(assetId = "asset_wide0000", seconds = 6) {
  const ctx = counterContext();
  const { project: p, result } = edit(
    project(),
    (draft, tools) => {
      const track = createTrack(draft, ctx, { kind: "video" });
      return { trackId: track.id, clipId: addClip(draft, tools, { trackId: track.id, assetId, start: 0, duration: seconds * S }).id };
    },
    ctx
  );
  return { project: p, ...result, ctx };
}

describe("easing and keyframes", () => {
  it("shapes progress per interpolation", () => {
    expect(easeFraction("linear", 0.25)).toBeCloseTo(0.25);
    expect(easeFraction("ease_in", 0.5)).toBeCloseTo(0.25);
    expect(easeFraction("ease_out", 0.5)).toBeCloseTo(0.75);
    expect(easeFraction("ease_in_out", 0.25)).toBeCloseTo(0.15625);
    expect(easeFraction("ease_in_out", 0.5)).toBeCloseTo(0.5);
  });

  it("interpolates with the segment's easing and holds outside", () => {
    const kf = [
      { property: "scale" as const, at: 0, value: 1, interpolation: "ease_in_out" as const },
      { property: "scale" as const, at: 4 * S, value: 2, interpolation: "linear" as const }
    ];
    expect(keyframeValueAt(kf, S)).toBeCloseTo(1.15625);
    expect(keyframeValueAt(kf, 2 * S)).toBeCloseTo(1.5);
    expect(keyframeValueAt(kf, 9 * S)).toBe(2);
  });

  it("keeps an eased curve's shape when a split cuts through it", () => {
    const kf = [
      { property: "offset_x" as const, at: 0, value: 0, interpolation: "ease_in_out" as const },
      { property: "offset_x" as const, at: 4 * S, value: 400, interpolation: "linear" as const }
    ];
    const left = sliceKeyframes(kf, 0, 1.3 * S);
    const right = sliceKeyframes(kf, 1.3 * S, 4 * S);
    for (const t of [0.4, 0.9, 1.2]) expect(keyframeValueAt(left, t * S)!).toBeCloseTo(keyframeValueAt(kf, t * S)!, 0);
    for (const t of [1.5, 2.2, 3.7]) expect(keyframeValueAt(right, (t - 1.3) * S)!).toBeCloseTo(keyframeValueAt(kf, t * S)!, 0);
  });

  it("validates keyframe ranges per property", () => {
    const { project: p, clipId, ctx } = oneClip();
    expect(() => edit(p, (d) => addKeyframe(d, clipId, { property: "opacity", at: 0, value: 1.5, interpolation: "linear" }), ctx)).toThrow(/between 0 and 1/);
    const ok = edit(p, (d) => addKeyframe(d, clipId, { property: "offset_x", at: S, value: -300, interpolation: "ease_out" }), ctx);
    expect(requireClip(ok.project, clipId).clip.keyframes).toHaveLength(1);
  });

  it("simplifies a straight run to its ends", () => {
    const pts = Array.from({ length: 50 }, (_, i) => ({ at: i, value: 3 * i }));
    expect(simplifyPoints(pts, 0.5)).toHaveLength(2);
    const bent = [...pts, { at: 50, value: 0 }];
    expect(simplifyPoints(bent, 0.5).length).toBe(3);
  });
});

describe("geometry", () => {
  it("fits contain, cover and none like the renderer", () => {
    const { project: p, clipId } = oneClip("asset_tall0000");
    const clip = requireClip(p, clipId).clip;
    const asset = p.assets[1]!;
    const canvas = { width: 1280, height: 720 };
    expect(fittedSize(clip, asset, canvas)).toEqual({ width: 406, height: 720 });
    expect(fittedSize({ ...clip, transform: { ...clip.transform, fit: "cover" } }, asset, canvas)).toEqual({ width: 1280, height: 2276 });
    expect(fittedSize({ ...clip, transform: { ...clip.transform, fit: "none" } }, asset, canvas, 0.5)).toEqual({ width: 540, height: 960 });
  });

  it("maps source pixels to the canvas and back, through scale, offset and flips", () => {
    const { project: p, clipId } = oneClip();
    const clip = requireClip(p, clipId).clip;
    clip.transform = { ...clip.transform, scale: 0.5, offsetX: 100, offsetY: -50, flipHorizontal: true };
    const asset = p.assets[0]!;
    const canvas = { width: 1280, height: 720 };
    expect(clipRectAt(clip, asset, canvas, 0)).toEqual({ x: 420, y: 130, width: 640, height: 360 });
    const c = sourceToCanvas(clip, asset, canvas, 0, { x: 0, y: 0 });
    expect(c).toEqual({ x: 1060, y: 130 });
    const back = canvasToSource(clip, asset, canvas, 0, c);
    expect(back.x).toBeCloseTo(0);
    expect(back.y).toBeCloseTo(0);
  });
});

describe("speed ramps and transitions", () => {
  it("builds a stepped ramp whose pieces speed up and shorten the clip", () => {
    const { project: p, clipId, ctx } = oneClip();
    const out = edit(p, (d) => speedRamp(d, ctx, clipId, { at: 2 * S, length: 2 * S, toSpeed: 3, steps: 6, easing: "linear" }), ctx);
    const pieces = out.result;
    expect(pieces).toHaveLength(7);
    const speeds = pieces.map((c) => c.speed.num / c.speed.den);
    for (let i = 1; i < speeds.length; i++) expect(speeds[i]!).toBeGreaterThan(speeds[i - 1]!);
    expect(new Set(pieces.map((c) => c.groupId)).size).toBe(1);
    const track = out.project.tracks[0]!;
    const end = Math.max(...track.clips.map((c) => c.start + c.duration)) / S;
    // 2 s + 2 s of source at an average of 2x + 2 s of source at 3x.
    expect(end).toBeCloseTo(2 + 1 + 2 / 3, 1);
    // Pieces stay contiguous and in source order.
    const sorted = [...track.clips].sort((a, b) => a.start - b.start);
    for (let i = 1; i < sorted.length; i++) expect(sorted[i]!.start).toBe(sorted[i - 1]!.start + sorted[i - 1]!.duration);
  });

  it("needs a source handle for every overlapping transition, not for dips", () => {
    const ctx = counterContext();
    const { project: p, result } = edit(
      project(),
      (d, tools) => {
        const track = createTrack(d, ctx, { kind: "video" });
        addClip(d, tools, { trackId: track.id, assetId: "asset_wide0000", start: 0, sourceIn: 17 * S, duration: 3 * S });
        return addClip(d, tools, { trackId: track.id, assetId: "asset_wide0000", start: 3 * S, duration: 3 * S }).id;
      },
      ctx
    );
    expect(() => edit(p, (d) => addTransition(d, result, "wipe_left", S), ctx)).toThrow(/no unused source media/);
    expect(() => edit(p, (d) => addTransition(d, result, "dip_to_white", S), ctx)).not.toThrow();
  });

  it("splits keep keyframed motion continuous", () => {
    const { project: p, clipId, ctx } = oneClip();
    const keyed = edit(p, (d) => {
      addKeyframe(d, clipId, { property: "scale", at: 0, value: 1, interpolation: "ease_in" });
      addKeyframe(d, clipId, { property: "scale", at: 6 * S, value: 2, interpolation: "linear" });
    }, ctx).project;
    const split = edit(keyed, (d) => splitClip(d, ctx, clipId, 2 * S), ctx);
    const right = split.result.right;
    const original = requireClip(keyed, clipId).clip.keyframes;
    expect(keyframeValueAt(right.keyframes, 0)!).toBeCloseTo(keyframeValueAt(original, 2 * S)!, 2);
    expect(keyframeValueAt(right.keyframes, 2 * S)!).toBeCloseTo(keyframeValueAt(original, 4 * S)!, 2);
  });
});
