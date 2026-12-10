import { describe, expect, it } from "vitest";
import { type Asset, type VideoProject, TICKS_PER_SECOND, VideoProjectSchema } from "@video-studio/project-schema";
import {
  addClip,
  addKeyframe,
  addTransition,
  applyEffect,
  clipEnd,
  createTrack,
  edit,
  emptyHistory,
  moveClip,
  projectDuration,
  recordEdit,
  redo,
  rippleDelete,
  rollEdit,
  setClipSpeed,
  slideClip,
  slipClip,
  splitClip,
  synchronizeNarration,
  trimClip,
  undo,
  updateEffect,
  type EditContext
} from "./index.js";

const S = TICKS_PER_SECOND;

function counterContext(): EditContext {
  let n = 0;
  return { newId: (prefix) => `${prefix}_${String(++n).padStart(8, "0")}`, now: () => "2026-01-01T00:00:00.000Z" };
}

function asset(id: string, seconds: number, kind: Asset["kind"] = "video"): Asset {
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
      streams: [],
      hasVideo: kind !== "audio",
      hasAudio: kind !== "image",
      isStillImage: kind === "image",
      tags: {}
    }
  };
}

function baseProject(): VideoProject {
  return VideoProjectSchema.parse({
    schemaVersion: 1,
    id: "proj_00000000",
    name: "Test",
    revision: 0,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    settings: { width: 1920, height: 1080, frameRate: { num: 25, den: 1 } },
    assets: [asset("asset_aaaaaaaa", 20), asset("asset_bbbbbbbb", 10), asset("asset_imgimgim", 0, "image")]
  });
}

/** Project with one video track holding A[0,4s) from source 2s and B[4s,8s). */
function twoClips() {
  const ctx = counterContext();
  const { project, result } = edit(
    baseProject(),
    (p, tools) => {
      const track = createTrack(p, ctx, { kind: "video" });
      const a = addClip(p, tools, { trackId: track.id, assetId: "asset_aaaaaaaa", start: 0, sourceIn: 2 * S, duration: 4 * S });
      const b = addClip(p, tools, { trackId: track.id, assetId: "asset_bbbbbbbb", start: 4 * S, duration: 4 * S });
      return { trackId: track.id, a: a.id, b: b.id };
    },
    ctx
  );
  return { project, ids: result, ctx };
}

describe("timeline operations", () => {
  it("adds clips, bumps revision, and never mutates the input", () => {
    const base = baseProject();
    const { project, ids } = twoClips();
    expect(base.tracks).toHaveLength(0);
    expect(project.revision).toBe(1);
    expect(project.tracks[0]!.clips.map((c) => c.id)).toEqual([ids.a, ids.b]);
    expect(projectDuration(project)).toBe(8 * S);
    expect(() => VideoProjectSchema.parse(project)).not.toThrow();
  });

  it("refuses overlaps by default and supports insert and overwrite", () => {
    const { project, ids } = twoClips();
    expect(() =>
      edit(project, (p, t) => addClip(p, t, { trackId: ids.trackId, assetId: "asset_bbbbbbbb", start: 3 * S, duration: 2 * S }))
    ).toThrow(/overlaps/);

    const inserted = edit(project, (p, t) => addClip(p, t, { trackId: ids.trackId, assetId: "asset_bbbbbbbb", start: 2 * S, duration: 1 * S, mode: "insert" })).project;
    const clips = inserted.tracks[0]!.clips;
    expect(clips.map((c) => [c.start / S, c.duration / S])).toEqual([
      [0, 2],
      [2, 1],
      [3, 2],
      [5, 4]
    ]);
    expect(clips[2]!.sourceIn).toBe(4 * S); // right half of A continues where the left stopped

    const overwritten = edit(project, (p, t) => addClip(p, t, { trackId: ids.trackId, assetId: "asset_bbbbbbbb", start: 3 * S, duration: 2 * S, mode: "overwrite" })).project;
    expect(overwritten.tracks[0]!.clips.map((c) => [c.start / S, c.duration / S])).toEqual([
      [0, 3],
      [3, 2],
      [5, 3]
    ]);
    expect(overwritten.tracks[0]!.clips[2]!.sourceIn).toBe(1 * S);
  });

  it("rejects clips that read past the end of the source", () => {
    const { project, ids } = twoClips();
    expect(() => edit(project, (p, t) => addClip(p, t, { trackId: ids.trackId, assetId: "asset_bbbbbbbb", start: 20 * S, sourceIn: 8 * S, duration: 5 * S }))).toThrow(/source media/);
  });

  it("defaults clip length to the remaining source divided by speed", () => {
    const { project, ids } = twoClips();
    const out = edit(project, (p, t) => addClip(p, t, { trackId: ids.trackId, assetId: "asset_bbbbbbbb", start: 10 * S, sourceIn: 2 * S, speed: { num: 2, den: 1 } }));
    expect(out.result.duration).toBe(4 * S);
  });

  it("splits a clip with exact source continuity", () => {
    const { project, ids, ctx } = twoClips();
    const { result } = edit(project, (p) => splitClip(p, ctx, ids.a, 1 * S), ctx);
    expect(result.left.duration).toBe(1 * S);
    expect(result.right.start).toBe(1 * S);
    expect(result.right.sourceIn).toBe(3 * S);
    expect(result.right.duration).toBe(3 * S);
  });

  it("trims with and without ripple", () => {
    const { project, ids } = twoClips();
    const plain = edit(project, (p) => trimClip(p, ids.a, "end", 3 * S, false)).project;
    expect(plain.tracks[0]!.clips[1]!.start).toBe(4 * S);
    const rippled = edit(project, (p) => trimClip(p, ids.a, "end", 3 * S, true)).project;
    expect(rippled.tracks[0]!.clips[1]!.start).toBe(3 * S);

    const headRipple = edit(project, (p) => trimClip(p, ids.a, "start", 1 * S, true)).project;
    const [a, b] = headRipple.tracks[0]!.clips;
    expect(a!.start).toBe(0);
    expect(a!.sourceIn).toBe(3 * S);
    expect(a!.duration).toBe(3 * S);
    expect(b!.start).toBe(3 * S);

    expect(() => edit(project, (p) => trimClip(p, ids.a, "end", 5 * S, false))).toThrow(/overlaps/);
  });

  it("ripple-deletes a range across tracks and shifts markers", () => {
    const { project, ids, ctx } = twoClips();
    const withAudio = edit(project, (p, t) => {
      const audio = createTrack(p, ctx, { kind: "audio" });
      addClip(p, t, { trackId: audio.id, assetId: "asset_aaaaaaaa", start: 0, duration: 8 * S });
      p.markers.push({ id: "marker_00000001", at: 6 * S, label: "later" });
    }, ctx).project;
    const { project: out, result } = edit(withAudio, (p, t) => rippleDelete(p, t, { start: 3 * S, end: 5 * S }), ctx);
    expect(result.removedTicks).toBe(2 * S);
    expect(projectDuration(out)).toBe(6 * S);
    const video = out.tracks[0]!.clips;
    expect(video.map((c) => [c.start / S, clipEnd(c) / S])).toEqual([
      [0, 3],
      [3, 6]
    ]);
    expect(video[1]!.sourceIn).toBe(1 * S);
    expect(out.markers[0]!.at).toBe(4 * S);
    expect(out.tracks[1]!.clips.map((c) => [c.start / S, c.duration / S])).toEqual([
      [0, 3],
      [3, 3]
    ]);
    void ids;
  });

  it("roll, slip and slide keep the overall timeline intact", () => {
    const { project, ids } = twoClips();
    const rolled = edit(project, (p) => rollEdit(p, ids.a, 5 * S)).project.tracks[0]!.clips;
    expect(rolled.map((c) => [c.start / S, c.duration / S])).toEqual([
      [0, 5],
      [5, 3]
    ]);
    expect(rolled[1]!.sourceIn).toBe(1 * S);

    const slipped = edit(project, (p) => slipClip(p, ids.a, -1 * S)).project.tracks[0]!.clips[0]!;
    expect(slipped.sourceIn).toBe(1 * S);
    expect(slipped.start).toBe(0);
    expect(() => edit(project, (p) => slipClip(p, ids.a, -3 * S))).toThrow(/before the beginning/);

    const { project: three, ids: ids3 } = (() => {
      const t = twoClips();
      const p2 = edit(t.project, (p, tools) => addClip(p, tools, { trackId: t.ids.trackId, assetId: "asset_aaaaaaaa", start: 8 * S, duration: 4 * S }), t.ctx);
      return { project: p2.project, ids: { ...t.ids, c: p2.result.id } };
    })();
    const slid = edit(three, (p) => slideClip(p, ids3.b, 1 * S)).project.tracks[0]!.clips;
    expect(slid.map((c) => [c.start / S, c.duration / S])).toEqual([
      [0, 5],
      [5, 4],
      [9, 3]
    ]);
  });

  it("changes speed and moves clips", () => {
    const { project, ids, ctx } = twoClips();
    const fast = edit(project, (p) => setClipSpeed(p, ids.b, { num: 2, den: 1 }, true)).project.tracks[0]!.clips[1]!;
    expect(fast.duration).toBe(2 * S);
    expect(() => edit(project, (p) => setClipSpeed(p, ids.a, { num: 1, den: 2 }, false))).toThrow(/overlaps/);
    const moved = edit(project, (p) => moveClip(p, ctx, ids.b, { start: 10 * S }), ctx).project.tracks[0]!.clips[1]!;
    expect(moved.start).toBe(10 * S);
  });

  it("validates transitions, effects and keyframes", () => {
    const { project, ids } = twoClips();
    const dissolve = edit(project, (p) => addTransition(p, ids.b, "cross_dissolve", S / 5)).project;
    expect(dissolve.tracks[0]!.clips[1]!.transitionIn).toEqual({ type: "cross_dissolve", durationTicks: S / 5 });
    expect(() => edit(project, (p) => addTransition(p, ids.a, "cross_dissolve", S / 2))).toThrow(/previous clip/);

    // Moving B away leaves no adjacent clip, so the dissolve is dropped with a warning.
    const moved = edit(dissolve, (p, t) => moveClip(p, t.ctx, ids.b, { start: 6 * S }));
    expect(moved.project.tracks[0]!.clips[1]!.transitionIn).toBeUndefined();
    expect(moved.warnings.join(" ")).toMatch(/Removed the cross_dissolve/);

    const fx = edit(project, (p, t) => applyEffect(p, t.ctx, ids.a, "color_adjust", { saturation: 1.4 })).result;
    expect(fx.params).toEqual({ brightness: 0, contrast: 1, saturation: 1.4, gamma: 1 });
    expect(() => edit(project, (p, t) => applyEffect(p, t.ctx, ids.a, "glitch", {}))).toThrow(/planned/);
    expect(() => edit(project, (p, t) => applyEffect(p, t.ctx, ids.a, "blur", { radius: 3 }))).toThrow(/no parameter/);

    // update_effect merges parameters, re-validates them and can switch the effect off.
    const withFx = edit(project, (p, t) => applyEffect(p, t.ctx, ids.a, "color_adjust", { saturation: 1.4 }));
    const fxId = withFx.result.id;
    const updated = edit(withFx.project, (p) => updateEffect(p, ids.a, fxId, { params: { contrast: 1.2 }, enabled: false })).result;
    expect(updated.params).toEqual({ brightness: 0, contrast: 1.2, saturation: 1.4, gamma: 1 });
    expect(updated.enabled).toBe(false);
    expect(() => edit(withFx.project, (p) => updateEffect(p, ids.a, fxId, { params: { contrast: 9 } }))).toThrow(/contrast/);
    expect(() => edit(withFx.project, (p) => updateEffect(p, ids.a, fxId, { params: { radius: 2 } }))).toThrow(/no parameter/);
    expect(() => edit(withFx.project, (p) => updateEffect(p, ids.a, "fx_missing", { enabled: true }))).toThrow(/not found/);

    const kf = edit(project, (p) => addKeyframe(p, ids.a, { property: "volume", at: S, value: 0.5, interpolation: "linear" })).project;
    const split = edit(kf, (p, t) => splitClip(p, t.ctx, ids.a, 2 * S)).result;
    expect(split.right.keyframes[0]).toMatchObject({ at: 0, value: 0.5 });
  });

  it("undoes and redoes with increasing revisions", () => {
    const { project, ids } = twoClips();
    const at = "2026-01-02T00:00:00.000Z";
    let history = emptyHistory(10);
    const edited = edit(project, (p) => trimClip(p, ids.a, "end", 2 * S, true)).project;
    history = recordEdit(history, project, "trim", at);
    const undone = undo(history, edited, at)!;
    expect(undone.project.tracks[0]!.clips[0]!.duration).toBe(4 * S);
    expect(undone.project.revision).toBe(edited.revision + 1);
    const redone = redo(undone.state, undone.project, at)!;
    expect(redone.project.tracks[0]!.clips[0]!.duration).toBe(2 * S);
    expect(redone.project.revision).toBe(undone.project.revision + 1);
  });
});

describe("synchronize narration", () => {
  /** Audio track with three narration clips of 3s, 5s and 2s laid one after another. */
  function narration() {
    const ctx = counterContext();
    const p = baseProject();
    p.assets.push(asset("asset_n1n1n1n1", 3, "audio"), asset("asset_n2n2n2n2", 5, "audio"), asset("asset_n3n3n3n3", 2, "audio"));
    const { project, result } = edit(
      p,
      (d, tools) => {
        const track = createTrack(d, ctx, { kind: "audio", name: "Narration" });
        const ids = ["asset_n1n1n1n1", "asset_n2n2n2n2", "asset_n3n3n3n3"].reduce<string[]>((acc, id, i) => {
          const start = i === 0 ? 0 : clipEnd(d.tracks[0]!.clips.find((c) => c.id === acc[i - 1])!);
          return [...acc, addClip(d, tools, { trackId: track.id, assetId: id, start }).id];
        }, []);
        return { trackId: track.id, ids };
      },
      ctx
    );
    return { project, ...result, ctx };
  }
  const base = { offset: 0, minGap: S / 5, maxSpeedUp: 1, extraClips: "follow" as const };

  it("starts each clip at its anchor and reports clips that run late", () => {
    const n = narration();
    const out = edit(n.project, (d, tools) => synchronizeNarration(d, tools, n.trackId, { ...base, anchors: [10 * S, 2 * S, 6 * S] }), n.ctx);
    const [a, b, c] = out.result.entries;
    expect(a!.to).toBe(2 * S);
    expect(b!.to).toBe(6 * S); // 2s + 3s + gap ends before 6s
    // The 5s clip runs to 11s, so the third starts at 11.2s instead of 10s.
    expect(c!.anchor).toBe(10 * S);
    expect(c!.to).toBe(Math.round(11.2 * S));
    expect(c!.late).toBe(Math.round(11.2 * S) - 10 * S);
    expect(b!.overrun).toBe(1 * S);
    expect(out.warnings.join(" ")).toMatch(/after their anchor/);
    expect(n.project.tracks[0]!.clips[0]!.start).toBe(0); // input untouched
  });

  it("speeds up a long clip within the limit, keeping its source range", () => {
    const n = narration();
    const out = edit(n.project, (d, tools) => synchronizeNarration(d, tools, n.trackId, { ...base, maxSpeedUp: 1.3, anchors: [0, 4 * S, Math.round(8.2 * S)] }), n.ctx);
    const b = out.result.entries[1]!;
    expect(b.speedUp).toBeCloseTo(1.25, 2);
    const clip = out.project.tracks[0]!.clips.find((c) => c.id === b.clipId)!;
    expect(clipEnd(clip)).toBeLessThanOrEqual(8 * S);
    expect(out.result.entries[2]!.late).toBe(0);
  });

  it("places clips without an anchor after the previous one and lists unused anchors", () => {
    const n = narration();
    const one = edit(n.project, (d, tools) => synchronizeNarration(d, tools, n.trackId, { ...base, anchors: [1 * S] }), n.ctx);
    expect(one.result.entries.map((e) => e.to)).toEqual([1 * S, Math.round(4.2 * S), Math.round(9.4 * S)]);
    const many = edit(n.project, (d, tools) => synchronizeNarration(d, tools, n.trackId, { ...base, anchors: [0, 4 * S, 10 * S, 20 * S] }), n.ctx);
    expect(many.result.unusedAnchors).toEqual([20 * S]);
    expect(() => edit(n.project, (d, tools) => synchronizeNarration(d, tools, n.trackId, { ...base, anchors: [] }), n.ctx)).toThrow(/No anchors/);
  });
});
