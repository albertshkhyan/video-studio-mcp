import { describe, expect, it } from "vitest";
import { type AnalysisResult, type Asset, type VideoProject, TICKS_PER_SECOND } from "@video-studio/project-schema";
import { addClip, clipEnd, createTrack, edit, projectDuration } from "@video-studio/timeline";
import { applyPlanOperations, planSnapToBeats, timelineBeats } from "./index.js";

const S = TICKS_PER_SECOND;
let n = 0;
const ctx = { newId: (p: string) => `${p}_${String(++n).padStart(8, "0")}`, now: () => "2026-01-01T00:00:00.000Z" };

function asset(id: string, seconds: number, video: boolean): Asset {
  return {
    id,
    kind: video ? "video" : "audio",
    name: id,
    path: `/media/${id}`,
    fingerprint: { algorithm: "sha256-sampled-v1", value: "a".repeat(64) },
    sizeBytes: 1,
    mtimeMs: 1,
    status: "online",
    importedAt: "2026-01-01T00:00:00.000Z",
    media: {
      formatName: "mp4",
      durationTicks: seconds * S,
      sizeBytes: 1,
      streams: video ? [{ index: 0, type: "video", codec: "h264", width: 1280, height: 720, frameRate: { num: 30, den: 1 }, variableFrameRate: false, hasAlpha: false, isAttachedPicture: false }] : [],
      hasVideo: video,
      hasAudio: true,
      isStillImage: false,
      tags: {}
    }
  };
}

/** Three back-to-back shots (cuts at 3 s and 6 s, with spare source media) over music starting at timeline 0. */
function project(options: { musicSourceIn?: number } = {}): VideoProject {
  const base: VideoProject = {
    schemaVersion: 1,
    id: "proj_beattest",
    name: "beats",
    revision: 0,
    createdAt: "",
    updatedAt: "",
    settings: { width: 1280, height: 720, frameRate: { num: 30, den: 1 }, sampleRate: 48000, channels: 2, backgroundColor: "#000000", colorSpace: "bt709" },
    assets: [asset("asset_shots001", 60, true), asset("asset_music001", 60, false)],
    tracks: [],
    markers: []
  };
  return edit(
    base,
    (p, tools) => {
      const v = createTrack(p, tools.ctx, { kind: "video", name: "V1" });
      const a = createTrack(p, tools.ctx, { kind: "audio", name: "Music" });
      addClip(p, tools, { trackId: v.id, assetId: "asset_shots001", start: 0, sourceIn: 5 * S, duration: 3 * S });
      addClip(p, tools, { trackId: v.id, assetId: "asset_shots001", start: 3 * S, sourceIn: 20 * S, duration: 3 * S });
      addClip(p, tools, { trackId: v.id, assetId: "asset_shots001", start: 6 * S, sourceIn: 40 * S, duration: 4 * S });
      addClip(p, tools, { trackId: a.id, assetId: "asset_music001", start: 0, sourceIn: (options.musicSourceIn ?? 0) * S, duration: 10 * S });
    },
    ctx
  ).project;
}

/** Beats every 0.5 s starting at `first` seconds (source time of the music). */
function beats(first: number, strengths: (i: number) => number = () => 1): AnalysisResult {
  const segments = Array.from({ length: 40 }, (_, i) => {
    const t = Math.round((first + i * 0.5) * S);
    return { start: t, end: t, confidence: strengths(i), label: "beat" };
  });
  return {
    id: "analysis_beats001",
    projectId: "proj_beattest",
    assetId: "asset_music001",
    kind: "beats",
    provenance: "measured",
    createdAt: "",
    parameters: {},
    tool: { name: "test", version: "1" },
    segments,
    summary: { bpm: 120 }
  };
}

const cuts = (p: VideoProject) => {
  const v = p.tracks.find((t) => t.kind === "video")!;
  return v.clips.slice(0, -1).map((c) => clipEnd(c) / S);
};

describe("planSnapToBeats", () => {
  it("moves each cut to the nearest beat with roll edits and keeps the duration", () => {
    const p = project();
    const plan = planSnapToBeats(p, beats(0.1), { maxShiftSeconds: 0.25, everyNthBeat: 1, minStrength: 0 }, ctx);
    expect(plan.operations).toHaveLength(2);
    expect(plan.operations.every((o) => o.kind === "move_cut" && o.provenance === "heuristic")).toBe(true);
    expect(plan.estimate.removedTicks).toBe(0);

    const out = edit(p, (d, tools) => applyPlanOperations(d, tools, plan), ctx);
    expect(cuts(out.project)).toEqual([3.1, 6.1]);
    expect(projectDuration(out.project)).toBe(projectDuration(p));
    // Roll edits: the right clip's source in point moves with the cut, so the picture after the cut stays in sync.
    const v = out.project.tracks.find((t) => t.kind === "video")!;
    expect(v.clips[1]!.sourceIn).toBe(Math.round(20.1 * S));
  });

  it("maps beats through the music clip's source offset", () => {
    // Music starts 2 s into the file: a beat at source 5.1 s is at timeline 3.1 s.
    const p = project({ musicSourceIn: 2 });
    const points = timelineBeats(p, beats(0.1));
    expect(points.some((b) => Math.abs(b.at / S - 3.1) < 1e-6)).toBe(true);
    expect(points.every((b) => b.at >= 0 && b.at < 10 * S)).toBe(true);
  });

  it("leaves cuts that are already on a beat and respects the tolerance", () => {
    const p = project();
    const onBeat = planSnapToBeats(p, beats(0), { maxShiftSeconds: 0.25, everyNthBeat: 1, minStrength: 0 }, ctx);
    expect(onBeat.operations).toHaveLength(0);
    expect(onBeat.summary).toMatch(/2 already on a beat/);
    expect(onBeat.warnings.join(" ")).not.toMatch(/could not reach/);

    const far = planSnapToBeats(p, beats(0.2), { maxShiftSeconds: 0.1, everyNthBeat: 1, minStrength: 0 }, ctx);
    expect(far.operations).toHaveLength(0);
  });

  it("uses only every Nth beat and skips weak beats", () => {
    const p = project();
    // Every 4th beat from 0.1 s: 0.1, 2.1, 4.1, 6.1 -> only the 6 s cut is within 0.25 s.
    const bar = planSnapToBeats(p, beats(0.1), { maxShiftSeconds: 0.25, everyNthBeat: 4, minStrength: 0 }, ctx);
    expect(bar.operations.map((o) => o.to! / S)).toEqual([6.1]);
    // Beats near 3 s are weak: that cut stays.
    const weak = planSnapToBeats(p, beats(0.1, (i) => (i === 6 ? 0.1 : 0.9)), { maxShiftSeconds: 0.25, everyNthBeat: 1, minStrength: 0.5 }, ctx);
    expect(weak.operations.map((o) => o.to! / S)).toEqual([6.1]);
  });

  it("reports cuts it cannot reach for lack of source media", () => {
    const p = edit(project(), (d) => {
      // The second shot starts at the very beginning of its source: the cut cannot move earlier.
      d.tracks.find((t) => t.kind === "video")!.clips[1]!.sourceIn = 0;
    }).project;
    const plan = planSnapToBeats(p, beats(2.9), { maxShiftSeconds: 0.15, everyNthBeat: 1, minStrength: 0 }, ctx);
    expect(plan.operations.map((o) => o.to! / S)).toEqual([5.9]);
    expect(plan.warnings.join(" ")).toMatch(/1 cut\(s\) could not reach a beat/);
  });

  it("refuses analyses that are not beats", () => {
    expect(() => planSnapToBeats(project(), { ...beats(0), kind: "silence" }, { maxShiftSeconds: 0.25, everyNthBeat: 1, minStrength: 0 }, ctx)).toThrow(/not beats/);
  });
});
