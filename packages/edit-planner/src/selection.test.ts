import { describe, expect, it } from "vitest";
import { type AnalysisResult, type Asset, type Transcript, type VideoProject, TICKS_PER_SECOND } from "@video-studio/project-schema";
import { addClip, addMarker, createTrack, edit, projectDuration } from "@video-studio/timeline";
import { applyPlanOperations, commonTokens, planHighlights, planIsCurrent, planJumpCuts, planRemoveRepeatedTakes, speechUnits, suggestBroll } from "./index.js";

const S = TICKS_PER_SECOND;
let n = 0;
const ctx = { newId: (p: string) => `${p}_${String(++n).padStart(8, "0")}`, now: () => "2026-01-01T00:00:00.000Z" };

function asset(id: string, seconds: number, name = `${id}.mp4`): Asset {
  return {
    id,
    kind: "video",
    name,
    path: `/media/${name}`,
    fingerprint: { algorithm: "sha256-sampled-v1", value: "a".repeat(64) },
    sizeBytes: 1,
    mtimeMs: 1,
    status: "online",
    importedAt: "2026-01-01T00:00:00.000Z",
    media: {
      formatName: "mp4",
      durationTicks: seconds * S,
      sizeBytes: 1,
      streams: [{ index: 0, type: "video", codec: "h264", width: 1280, height: 720, frameRate: { num: 30, den: 1 }, variableFrameRate: false, hasAlpha: false, isAttachedPicture: false }],
      hasVideo: true,
      hasAudio: true,
      isStillImage: false,
      tags: {}
    }
  };
}

function project(seconds = 20): VideoProject {
  const base: VideoProject = {
    schemaVersion: 1,
    id: "proj_testtest",
    name: "t",
    revision: 0,
    createdAt: "",
    updatedAt: "",
    settings: { width: 1280, height: 720, frameRate: { num: 30, den: 1 }, sampleRate: 48000, channels: 2, backgroundColor: "#000000", colorSpace: "bt709" },
    assets: [asset("asset_talk0001", seconds), asset("asset_coffee01", 5, "coffee-pour closeup.mov"), asset("asset_office01", 5, "office wide.mp4")],
    tracks: [],
    markers: []
  };
  return edit(
    base,
    (p, tools) => {
      const v = createTrack(p, tools.ctx, { kind: "video" });
      addClip(p, tools, { trackId: v.id, assetId: "asset_talk0001", start: 0, duration: seconds * S });
    },
    ctx
  ).project;
}

const w = (text: string, a: number, b: number, confidence = 0.9) => ({ text, start: Math.round(a * S), end: Math.round(b * S), confidence });
function transcriptOf(segments: Transcript["segments"], seconds = 20): Transcript {
  return {
    schemaVersion: 1,
    id: "transcript_00000001",
    projectId: "proj_testtest",
    assetId: "asset_talk0001",
    provenance: "ai_interpretation",
    language: "en",
    engine: { name: "whisper.cpp", model: "test" },
    createdAt: "",
    parameters: {},
    range: { start: 0, end: seconds * S },
    segments
  };
}
function analysis(kind: AnalysisResult["kind"], segments: Array<[number, number, number?]>, id = `analysis_${kind.replace(/_/g, "")}`): AnalysisResult {
  return {
    id,
    projectId: "proj_testtest",
    assetId: "asset_talk0001",
    kind,
    provenance: "measured",
    createdAt: "2026-01-01T00:00:00.000Z",
    parameters: { noiseDb: -35 },
    tool: { name: "test", version: "1" },
    segments: segments.map(([a, b, v]) => ({ start: Math.round(a * S), end: Math.round(b * S), confidence: 1, ...(v !== undefined ? { value: v } : {}) })),
    summary: {}
  };
}

describe("speechUnits and commonTokens", () => {
  it("splits on sentence ends and long pauses and drops fillers from tokens", () => {
    const t = transcriptOf([
      { id: "seg_00000001", start: 0, end: 4 * S, text: "", confidence: 0.9, words: [w("Um", 0, 0.2), w("hello", 0.3, 0.6), w("there.", 0.6, 1), w("Next", 1.2, 1.5), w("bit", 2.5, 2.8)] }
    ]);
    const units = speechUnits(t);
    expect(units.map((u) => u.tokens)).toEqual([["hello", "there"], ["next"], ["bit"]]);
    expect(units[0]!.start).toBe(0);
  });
  it("counts the longest common subsequence", () => {
    expect(commonTokens(["so", "today", "we", "look"], ["so", "today", "we", "will", "look", "at"])).toBe(4);
    expect(commonTokens([], ["a"])).toBe(0);
  });
});

describe("planJumpCuts", () => {
  const t = transcriptOf([
    { id: "seg_00000001", start: 0, end: 6 * S, text: "", confidence: 0.9, words: [w("One", 1, 1.4), w("two", 1.5, 1.9), w("three.", 3, 3.5)] },
    { id: "seg_00000002", start: 6 * S, end: 20 * S, text: "", confidence: 0.9, words: [w("Four", 6, 6.5)] }
  ]);
  it("removes pauses between words, keeping a breath, and checks them against measured silence", () => {
    const silence = analysis("silence", [[1.9, 3], [3.5, 6], [6.5, 20]]);
    const plan = planJumpCuts(project(), [t], [silence], { minPauseSeconds: 0.4, keepPauseSeconds: 0.2 }, ctx);
    const ranges = plan.operations.map((o) => [Number((o.start / S).toFixed(2)), Number((o.end / S).toFixed(2))]);
    // Lead-in (0-1), two-three (1.9-3), three-four (3.5-6), tail (6.5-20); 0.1 s kept each side.
    expect(ranges).toEqual([
      [0.1, 0.9],
      [2, 2.9],
      [3.6, 5.9],
      [6.6, 19.9]
    ]);
    expect(plan.operations.every((o) => o.provenance === "ai_interpretation")).toBe(true);
    expect(plan.operations[1]!.reason).toMatch(/measured silent/);
    expect(plan.operations[0]!.confidence).toBeLessThan(plan.operations[1]!.confidence); // lead-in not covered by the silence analysis
    const after = edit(project(), (d, tools) => applyPlanOperations(d, tools, plan), ctx).project;
    expect(projectDuration(after)).toBe(20 * S - plan.estimate.removedTicks);
  });
  it("falls back to the silence analysis without word timings and refuses with neither", () => {
    const plan = planJumpCuts(project(), [], [analysis("silence", [[2, 3], [5, 5.3]])], { minPauseSeconds: 0.4, keepPauseSeconds: 0.1 }, ctx);
    expect(plan.operations).toHaveLength(1);
    expect(plan.operations[0]!.provenance).toBe("heuristic");
    expect(() => planJumpCuts(project(), [], [], { minPauseSeconds: 0.4, keepPauseSeconds: 0.1 }, ctx)).toThrow(/Nothing to measure/);
    expect(() => planJumpCuts(project(), [], [], { minPauseSeconds: 0.4, keepPauseSeconds: 0.5 }, ctx)).toThrow(/shorter/);
  });
});

describe("planRemoveRepeatedTakes", () => {
  const words = (text: string, from: number) => text.split(" ").map((x, i) => w(x, from + i * 0.3, from + i * 0.3 + 0.25));
  const t = transcriptOf([
    { id: "seg_00000001", start: 0, end: 2 * S, text: "", confidence: 0.9, words: words("So today we are going to.", 0) },
    { id: "seg_00000002", start: 2 * S, end: 3 * S, text: "", confidence: 0.9, words: words("Sorry, again.", 2) },
    { id: "seg_00000003", start: 3 * S, end: 7 * S, text: "", confidence: 0.9, words: words("So today we are going to talk about pricing.", 3) },
    { id: "seg_00000004", start: 7 * S, end: 10 * S, text: "", confidence: 0.9, words: words("Pricing has three tiers.", 7) },
    { id: "seg_00000005", start: 12 * S, end: 15 * S, text: "", confidence: 0.9, words: words("Each tier adds support.", 12) }
  ]);
  it("removes the false start and what was said before the retake, keeping the last take", () => {
    const plan = planRemoveRepeatedTakes(project(), [t], { similarity: 0.7, minWords: 3, lookahead: 3, maxGapSeconds: 15 }, ctx);
    expect(plan.operations).toHaveLength(1);
    const op = plan.operations[0]!;
    expect([op.start / S, op.end / S]).toEqual([0, 3]);
    expect(op.reason).toMatch(/Keeps the later take/);
    expect(op.reason).toMatch(/1 sentence\(s\) said in between/);
    expect(op.evidence.at(-1)!.text).toMatch(/^\[kept\] So today/);
    expect(op.provenance).toBe("ai_interpretation");
  });
  it("leaves different sentences alone", () => {
    const plan = planRemoveRepeatedTakes(project(), [t], { similarity: 0.95, minWords: 7, lookahead: 3, maxGapSeconds: 15 }, ctx);
    expect(plan.operations).toHaveLength(0);
    expect(plan.summary).toMatch(/No repeated takes/);
  });
});

describe("planHighlights", () => {
  it("keeps the best-scoring moments in order and cuts the rest down to the target", () => {
    // Shots every 5 s; 5-10 s is silent, 15-20 s is black.
    const analyses = [analysis("silence", [[5, 10]]), analysis("scenes", [[5, 5, 30], [10, 10, 30], [15, 15, 30], [12, 12, 20]]), analysis("black_frames", [[15, 20]])];
    const { plan, moments } = planHighlights(project(), [], analyses, { targetSeconds: 10, maxMomentSeconds: 5, paddingSeconds: 0 }, ctx);
    expect(moments.map((m) => [m.start / S, m.end / S, m.source])).toEqual([
      [0, 5, "scene"],
      [5, 10, "scene"],
      [10, 12, "scene"],
      [12, 15, "scene"],
      [15, 20, "scene"]
    ]);
    const chosen = moments.filter((m) => m.selected).map((m) => m.start / S);
    expect(chosen).toEqual([0, 10, 12]);
    expect(plan.operations.map((o) => [o.start / S, o.end / S])).toEqual([
      [5, 10],
      [15, 20]
    ]);
    expect(plan.estimate.resultingDurationTicks).toBe(10 * S);
    expect(plan.operations[0]!.provenance).toBe("heuristic");
  });
  it("prefers transcript sentences with keywords", () => {
    const t = transcriptOf([
      { id: "seg_00000001", start: 0, end: 3 * S, text: "", confidence: 0.9, words: [w("Welcome", 0, 1), w("everyone.", 1, 2)] },
      { id: "seg_00000002", start: 4 * S, end: 7 * S, text: "", confidence: 0.9, words: [w("The", 4, 4.5), w("new", 4.5, 5), w("dashboard.", 5, 6)] },
      { id: "seg_00000003", start: 8 * S, end: 11 * S, text: "", confidence: 0.9, words: [w("Thanks", 8, 9), w("again.", 9, 10)] }
    ]);
    const { plan, moments } = planHighlights(project(), [t], [], { targetSeconds: 2.5, keywords: ["dashboard"], maxMomentSeconds: 10, paddingSeconds: 0.1 }, ctx);
    expect(moments.filter((m) => m.selected).map((m) => m.text)).toEqual(["The new dashboard."]);
    expect(plan.operations.map((o) => [Number((o.start / S).toFixed(2)), Number((o.end / S).toFixed(2))])).toEqual([
      [0, 3.9],
      [6.1, 20]
    ]);
    expect(plan.operations[0]!.provenance).toBe("ai_interpretation");
    expect(plan.warnings.join(" ")).toMatch(/without speech are never kept/);
  });
});

describe("suggestBroll", () => {
  it("suggests cut-aways in long shots and ranks assets by words said nearby", () => {
    const t = transcriptOf([{ id: "seg_00000001", start: 9 * S, end: 12 * S, text: "", confidence: 0.9, words: [w("Pour", 9, 9.5), w("the", 9.5, 9.7), w("coffee.", 9.7, 10.5)] }]);
    const out = suggestBroll(project(), [t], [analysis("scenes", [[4, 4, 30]])], { minShotSeconds: 8, coverSeconds: 3, maxSuggestions: 5 });
    // Shot 4-20 s (16 s) gets two suggestions; 0-4 s is too short.
    expect(out).toHaveLength(2);
    expect(out[0]!.shotStart).toBe(4 * S);
    expect(out[0]!.start).toBe(9 * S); // starts with the sentence near the first centre (8 s)
    expect(out[0]!.candidates[0]).toMatchObject({ assetId: "asset_coffee01", matchedTerms: ["coffee", "pour"] });
    expect(out[1]!.candidates[0]!.matchedTerms).toEqual([]);
  });
});

describe("planIsCurrent", () => {
  it("accepts the same content at a later revision and refuses changed content", () => {
    const p = project();
    const { plan } = planHighlights(p, [], [], { targetSeconds: 5, maxMomentSeconds: 5, paddingSeconds: 0 }, ctx);
    expect(plan.basedOnFingerprint).toMatch(/^fnv1a-[0-9a-f]{16}$/);
    expect(planIsCurrent(plan, p)).toBe(true);
    expect(planIsCurrent(plan, { ...structuredClone(p), revision: p.revision + 2 })).toBe(true); // e.g. after apply + undo
    const changed = edit(p, (d, tools) => addMarker(d, tools.ctx, { at: S, label: "x" }), ctx).project;
    expect(planIsCurrent(plan, changed)).toBe(false);
  });
});
