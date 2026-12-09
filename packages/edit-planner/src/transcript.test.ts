import { describe, expect, it } from "vitest";
import { type Asset, type Transcript, type VideoProject, TICKS_PER_SECOND } from "@video-studio/project-schema";
import { addClip, applyDucking, createTrack, edit, projectDuration, setSubtitleCues } from "@video-studio/timeline";
import { applyPlanOperations, planKeepSegments, planRemoveWords } from "./index.js";

const S = TICKS_PER_SECOND;
let n = 0;
const ctx = { newId: (p: string) => `${p}_${String(++n).padStart(8, "0")}`, now: () => "2026-01-01T00:00:00.000Z" };

function asset(id: string, seconds: number): Asset {
  return {
    id,
    kind: "video",
    name: `${id}.mp4`,
    path: `/media/${id}.mp4`,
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

function project(): VideoProject {
  const base: VideoProject = {
    schemaVersion: 1,
    id: "proj_testtest",
    name: "t",
    revision: 0,
    createdAt: "",
    updatedAt: "",
    settings: { width: 1280, height: 720, frameRate: { num: 30, den: 1 }, sampleRate: 48000, channels: 2, backgroundColor: "#000000", colorSpace: "bt709" },
    assets: [asset("asset_talk0001", 10), asset("asset_music001", 20)],
    tracks: [],
    markers: []
  };
  return edit(
    base,
    (p, tools) => {
      const v = createTrack(p, tools.ctx, { kind: "video" });
      const a = createTrack(p, tools.ctx, { kind: "audio", name: "Music" });
      addClip(p, tools, { trackId: v.id, assetId: "asset_talk0001", start: 0, duration: 10 * S });
      addClip(p, tools, { trackId: a.id, assetId: "asset_music001", start: 0, duration: 10 * S });
    },
    ctx
  ).project;
}

const cw = (text: string, a: number, b: number) => ({ text, start: Math.round(a * S), end: Math.round(b * S) });
const w = (text: string, a: number, b: number, confidence = 0.9) => ({ text, start: Math.round(a * S), end: Math.round(b * S), confidence });
const transcript: Transcript = {
  schemaVersion: 1,
  id: "transcript_00000001",
  projectId: "proj_testtest",
  assetId: "asset_talk0001",
  provenance: "ai_interpretation",
  language: "en",
  engine: { name: "whisper.cpp", model: "test" },
  createdAt: "",
  parameters: {},
  range: { start: 0, end: 10 * S },
  segments: [
    { id: "seg_00000001", start: 0, end: 3 * S, text: "Hello, um, world.", confidence: 0.9, words: [w("Hello,", 0, 0.5), w("um,", 1, 1.3), w("world.", 1.6, 2.2)] },
    { id: "seg_00000002", start: 4 * S, end: 6 * S, text: "You know, uh, really.", confidence: 0.9, words: [w("You", 4, 4.2), w("know,", 4.2, 4.5), w("Uh,", 4.8, 5.0, 0.3), w("really.", 5.2, 5.8)] },
    { id: "seg_00000003", start: 7 * S, end: 9 * S, text: "The end.", confidence: 0.9, words: [w("The", 7, 7.4), w("end.", 7.4, 8)] }
  ]
};

describe("planRemoveWords", () => {
  it("cuts default fillers up to the next word and keeps meaningful phrases", () => {
    const p = project();
    const plan = planRemoveWords(p, [transcript], { maxTrailingSeconds: 0.4, minConfidence: 0 }, ctx);
    expect(plan.operations).toHaveLength(2);
    const [um, uh] = plan.operations;
    expect(um!.start).toBe(1 * S);
    expect(um!.end).toBe(1.6 * S); // to the next word, within the trailing limit
    expect(uh!.start).toBe(4.8 * S);
    expect(um!.provenance).toBe("ai_interpretation");
    expect(um!.evidence[0]!.transcriptId).toBe(transcript.id);
    const applied = edit(p, (d, t) => applyPlanOperations(d, t, plan), ctx).project;
    expect(projectDuration(applied)).toBe(10 * S - plan.estimate.removedTicks);
  });
  it("keeps caption words and text in step when a filler inside a cue is cut", () => {
    const withCaptions = edit(
      project(),
      (d, tools) => {
        const s = createTrack(d, tools.ctx, { kind: "subtitle" });
        setSubtitleCues(d, tools, s.id, [{ start: 0, end: 3 * S, text: "Hello, um,\nworld.", words: [cw("Hello,", 0, 0.5), cw("um,", 1, 1.3), cw("world.", 1.6, 2.2)] }], "replace");
      },
      ctx
    ).project;
    const plan = planRemoveWords(withCaptions, [transcript], { maxTrailingSeconds: 0.4, minConfidence: 0.5 }, ctx);
    const after = edit(withCaptions, (d, t) => applyPlanOperations(d, t, plan), ctx).project;
    const cue = after.tracks.find((t) => t.kind === "subtitle")!.cues[0]!;
    expect(cue.text).toBe("Hello,\nworld.");
    expect(cue.words!.map((x) => [x.text, Math.round((x.start / S) * 1000) / 1000, Math.round((x.end / S) * 1000) / 1000])).toEqual([
      ["Hello,", 0, 0.5],
      ["world.", 1, 1.6]
    ]);
    expect(cue.end).toBe(Math.round(2.4 * S));
  });
  it("respects a confidence floor and custom phrases", () => {
    const plan = planRemoveWords(project(), [transcript], { maxTrailingSeconds: 0.4, minConfidence: 0.5 }, ctx);
    expect(plan.operations).toHaveLength(1);
    expect(plan.warnings.join(" ")).toMatch(/below 0.5/);
    const phrase = planRemoveWords(project(), [transcript], { words: ["you know"], maxTrailingSeconds: 0, minConfidence: 0 }, ctx);
    expect(phrase.operations).toHaveLength(1);
    expect(phrase.operations[0]!.start).toBe(4 * S);
  });
});

describe("planKeepSegments", () => {
  it("removes everything outside the kept segments", () => {
    const plan = planKeepSegments(project(), transcript, { transcriptId: transcript.id, segmentIds: ["seg_00000002"], paddingSeconds: 0 }, ctx);
    expect(plan.operations.map((o) => [o.start / S, o.end / S])).toEqual([
      [0, 4],
      [6, 10]
    ]);
    const applied = edit(project(), (d, t) => applyPlanOperations(d, t, plan), ctx).project;
    expect(projectDuration(applied)).toBe(2 * S);
  });
});

describe("applyDucking", () => {
  it("writes a dip with attack and release, merging close ranges", () => {
    const p = project();
    const music = p.tracks[1]!;
    const out = edit(
      p,
      (d, tools) =>
        applyDucking(d, tools, music.id, [
          { start: 2 * S, end: 3 * S },
          { start: 3.2 * S, end: 4 * S }
        ], { duckGain: 0.25, attack: 0.25 * S, release: 0.5 * S, replace: false }),
      ctx
    );
    expect(out.result.duckedRanges).toBe(1);
    const kf = out.project.tracks[1]!.clips[0]!.keyframes.map((k) => [k.at / S, k.value]);
    expect(kf).toEqual([
      [1.75, 1],
      [2, 0.25],
      [4, 0.25],
      [4.5, 1]
    ]);
  });
});
