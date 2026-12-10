import { describe, expect, it } from "vitest";
import { type AnalysisResult, type Asset, type VideoProject, TICKS_PER_SECOND } from "@video-studio/project-schema";
import { addClip, createTrack, edit } from "@video-studio/timeline";
import { coverFraming, reframeCanvas, reframePieces } from "./index.js";

const S = TICKS_PER_SECOND;
let n = 0;
const ctx = { newId: (p: string) => `${p}_${String(++n).padStart(8, "0")}`, now: () => "2026-01-01T00:00:00.000Z" };

function asset(id: string, still = false): Asset {
  return {
    id,
    kind: still ? "image" : "video",
    name: `${id}.mp4`,
    path: `/media/${id}.mp4`,
    fingerprint: { algorithm: "sha256-sampled-v1", value: "a".repeat(64) },
    sizeBytes: 1,
    mtimeMs: 1,
    status: "online",
    importedAt: "2026-01-01T00:00:00.000Z",
    media: {
      formatName: "mp4",
      durationTicks: 10 * S,
      sizeBytes: 1,
      streams: [{ index: 0, type: "video", codec: "h264", width: 1920, height: 1080, frameRate: { num: 30, den: 1 }, variableFrameRate: false, hasAlpha: false, isAttachedPicture: false }],
      hasVideo: true,
      hasAudio: false,
      isStillImage: still,
      tags: {}
    }
  };
}

function project(): VideoProject {
  const base: VideoProject = {
    schemaVersion: 1,
    id: "proj_testtest",
    name: "t",
    revision: 0,
    createdAt: "",
    updatedAt: "",
    settings: { width: 1920, height: 1080, frameRate: { num: 30, den: 1 }, sampleRate: 48000, channels: 2, backgroundColor: "#000000", colorSpace: "bt709" },
    assets: [asset("asset_wide0001"), asset("asset_logo0001", true)],
    tracks: [],
    markers: []
  };
  return edit(
    base,
    (p, tools) => {
      const v1 = createTrack(p, tools.ctx, { kind: "video" });
      const v2 = createTrack(p, tools.ctx, { kind: "video" });
      addClip(p, tools, { trackId: v1.id, assetId: "asset_wide0001", start: 0, sourceIn: 1 * S, duration: 8 * S });
      const logo = addClip(p, tools, { trackId: v2.id, assetId: "asset_logo0001", start: 0, duration: 2 * S });
      logo.transform = { ...logo.transform, scale: 0.2, offsetX: 700 };
    },
    ctx
  ).project;
}

const scenes: AnalysisResult = {
  id: "analysis_scenes01",
  projectId: "proj_testtest",
  assetId: "asset_wide0001",
  kind: "scenes",
  provenance: "measured",
  createdAt: "2026-01-01T00:00:00.000Z",
  parameters: {},
  tool: { name: "test", version: "1" },
  // Source cuts at 4 s and 4.5 s (too close together) and 8.8 s (too near the clip end at 9 s).
  segments: [4, 4.5, 8.8].map((t) => ({ start: Math.round(t * S), end: Math.round(t * S), confidence: 1, label: "cut" })),
  summary: {}
};

describe("reframe", () => {
  it("picks a narrower canvas from the source height", () => {
    expect(reframeCanvas(project(), "9:16")).toEqual({ width: 1080, height: 1920 });
    expect(reframeCanvas(project(), "4:5")).toEqual({ width: 1080, height: 1350 });
    expect(reframeCanvas(project(), "1:1")).toEqual({ width: 1080, height: 1080 });
    const vertical = { ...project(), settings: { ...project().settings, width: 1080, height: 1920 } };
    expect(() => reframeCanvas(vertical, "9:16")).toThrow(/would not be narrower/);
  });
  it("splits full-frame clips at scene cuts and leaves overlays alone", () => {
    const { pieces, skipped } = reframePieces(project(), [scenes], { minShotSeconds: 1 });
    expect(pieces.map((p) => [p.start / S, p.end / S, p.sourceStart, p.sourceEnd])).toEqual([
      [0, 3, 1, 4],
      [3, 8, 4, 9]
    ]);
    expect(skipped).toHaveLength(1);
    expect(skipped[0]!.reason).toMatch(/Not a full-frame/);
  });
  it("centres a chosen column and never uncovers the canvas", () => {
    const canvas = { width: 1080, height: 1920 };
    const source = { width: 1920, height: 1080 };
    const mid = coverFraming(source, canvas, 0.5);
    expect(mid.offsetX).toBe(0);
    expect(mid.windowFraction).toBeCloseTo(0.3164, 3);
    const left = coverFraming(source, canvas, 0.25);
    // Rendered width 3413 px; moving the 25% column to the centre shifts the picture right by a quarter of it.
    expect(left.offsetX).toBe(853);
    expect(left.center).toBeCloseTo(0.25, 3);
    const edge = coverFraming(source, canvas, 0);
    expect(edge.offsetX).toBe(1167); // clamped: the left edge of the picture meets the left edge of the canvas
    expect(edge.center).toBeCloseTo(mid.windowFraction / 2, 3);
  });
});
