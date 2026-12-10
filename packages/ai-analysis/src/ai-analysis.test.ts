import { describe, expect, it } from "vitest";
import { assignSpeakers, labelStretches, mergeTextSamples, plausibleText, readTranslation, sanitizeDescription, searchContent, speakerAt, speakerSummary, translationBatches } from "./index.js";

describe("on-screen text", () => {
  it("merges repeated readings and drops symbol noise", () => {
    const segs = mergeTextSamples(
      [
        { at: 0, text: "Log in", confidence: 90 },
        { at: 1, text: "Log in to Acme", confidence: 85 },
        { at: 2, text: "~ |' ,", confidence: 80 },
        { at: 3, text: "Dashboard", confidence: 40 },
        { at: 4, text: "Dashboard", confidence: 88 }
      ],
      { interval: 1, minConfidence: 60, end: 5 }
    );
    expect(segs).toEqual([
      { start: 0, end: 2, text: "Log in to Acme", confidence: 0.875 },
      { start: 4, end: 5, text: "Dashboard", confidence: 0.88 }
    ]);
    expect(plausibleText("a\n|| ~~\nOK go")).toBe("OK go");
  });
});

describe("model answers", () => {
  it("checks descriptions", () => {
    expect(sanitizeDescription({ description: " A man at a desk.\u0007 ", objects: ["Desk", "desk", "laptop"], shot_type: "medium" })).toEqual({ description: "A man at a desk.", objects: ["desk", "laptop"], shotType: "medium" });
    expect(sanitizeDescription({ objects: [] })).toBeUndefined();
    expect(sanitizeDescription("nope")).toBeUndefined();
  });
  it("batches cues and maps translations back by index", () => {
    const cues = Array.from({ length: 30 }, (_, i) => ({ id: `c${i}`, text: `line ${i}` }));
    expect(translationBatches(cues, 1500, 25).map((b) => b.length)).toEqual([25, 5]);
    const batch = [{ id: "a", text: "Hello" }, { id: "b", text: "Two\nlines" }, { id: "c", text: "Bye" }];
    expect(readTranslation(batch, { lines: [{ n: 1, text: "Zwei\nZeilen\nzu\nviel" }, { n: 0, text: "Hallo" }, { n: 7, text: "x" }] })).toEqual(["Hallo", "Zwei\nZeilen\nzu", undefined]);
    expect(readTranslation(batch, "garbage")).toEqual([undefined, undefined, undefined]);
  });
});

describe("searchContent", () => {
  it("ranks phrase matches first and matches plurals and items", () => {
    const docs = [
      { source: "on_screen_text" as const, assetId: "a", start: 5, end: 7, text: "Login screen", refId: "x" },
      { source: "transcript" as const, assetId: "a", start: 1, end: 3, text: "Now the screens change.", refId: "t" },
      { source: "description" as const, assetId: "a", start: 9, end: 12, text: "A woman types.", items: ["laptop", "login form"], refId: "d" },
      { source: "transcript" as const, assetId: "a", start: 20, end: 21, text: "Unrelated.", refId: "t" }
    ];
    const hits = searchContent(docs, "login screen", { limit: 10 });
    expect(hits.map((h) => h.start)).toEqual([5, 1, 9]);
    expect(hits[0]!.score).toBe(1);
    expect(hits[1]!.matched).toEqual(["screen"]);
    expect(searchContent(docs, "  ", { limit: 5 })).toEqual([]);
  });
});

describe("labelStretches", () => {
  it("joins detections of one label that follow each other, and finds them by name", () => {
    const d = (start: number, label: string, confidence = 0.5) => ({ start, end: start + 1, label, confidence });
    const stretches = labelStretches([d(0, "person"), d(1, "person", 0.9), d(5, "person"), d(1, "laptop"), d(2, "laptop")], 1.5);
    expect(stretches).toEqual([
      { label: "person", start: 0, end: 2, detections: 2, confidence: 0.9 },
      { label: "laptop", start: 1, end: 3, detections: 2, confidence: 0.5 },
      { label: "person", start: 5, end: 6, detections: 1, confidence: 0.5 }
    ]);
    const docs = stretches.map((s) => ({ source: "objects" as const, assetId: "a", start: s.start, end: s.end, text: s.label, refId: "x" }));
    expect(searchContent(docs, "laptops", { limit: 5 }).map((h) => h.start)).toEqual([1]);
  });
});

describe("speakers", () => {
  const turns = [
    { start: 0, end: 10, speaker: "speaker_00", confidence: 0.9 },
    { start: 12, end: 20, speaker: "speaker_01", confidence: 0.8 },
    { start: 19, end: 30, speaker: "speaker_00", confidence: 0.7 }
  ];
  const w = (text: string, start: number, end: number) => ({ text, start, end, confidence: 1 });

  it("picks the speaker covering most of a span, or the nearest within reach", () => {
    expect(speakerAt(turns, 2, 4, 1)).toBe("speaker_00");
    expect(speakerAt(turns, 17, 20.5, 1)).toBe("speaker_01");
    expect(speakerAt(turns, 18, 21, 1)).toBe("speaker_00"); // a tie goes to the first label
    expect(speakerAt(turns, 10.5, 11, 1)).toBe("speaker_00");
    expect(speakerAt(turns, 40, 41, 1)).toBeUndefined();
  });

  it("labels words, fills gaps and splits segments at a change of speaker", () => {
    let n = 0;
    const segments = [
      { id: "seg_a", start: 0, end: 16, text: "hello there yes indeed", confidence: 0.9, words: [w("hello", 1, 2), w("there", 9, 10.8), w("yes", 13, 14), w("indeed", 15, 16)] },
      { id: "seg_b", start: 50, end: 52, text: "lost", confidence: 0.5, words: [] }
    ];
    const out = assignSpeakers(segments, turns, { reach: 0.5, newId: () => `seg_new${++n}` });
    expect(out.splits).toBe(1);
    expect(out.inferredWords).toBe(0);
    expect(out.segments.map((s) => [s.id, s.speaker, s.text])).toEqual([
      ["seg_a", "speaker_00", "hello there"],
      ["seg_new1", "speaker_01", "yes indeed"],
      ["seg_b", undefined, "lost"]
    ]);
    expect(out.segments[0]!.end).toBe(10.8);
    expect(out.segments[1]!.words.every((x) => x.speaker === "speaker_01")).toBe(true);
    // Running again with other labels replaces the old ones.
    const again = assignSpeakers(out.segments, [{ start: 0, end: 100, speaker: "Anna", confidence: 1 }], { reach: 0, newId: () => "x" });
    expect(again.segments.filter((s) => s.words.length).every((s) => s.speaker === "Anna")).toBe(true);
  });

  it("summarises speaking time per speaker", () => {
    expect(speakerSummary(turns).map((s) => [s.speaker, s.total, s.turns])).toEqual([
      ["speaker_00", 21, 2],
      ["speaker_01", 8, 1]
    ]);
  });
});

describe("video outline", () => {
  it("builds chapters from cuts and pauses with speech, text and shots", async () => {
    const { buildOutline } = await import("./summary.js");
    const outline = buildOutline(
      {
        durationSeconds: 120,
        cuts: [10, 25, 61, 90],
        pauses: [{ start: 44, end: 47 }],
        segments: [
          { start: 1, end: 9, text: "Welcome to the pricing dashboard tour.", speaker: "Anna" },
          { start: 26, end: 40, text: "The pricing dashboard shows every plan.", speaker: "Anna" },
          { start: 62, end: 80, text: "Ben explains the export settings and pricing.", speaker: "Ben" }
        ],
        onScreenText: [{ start: 26, end: 30, text: "Pricing" }],
        problems: [{ start: 100, end: 101, kind: "black_frames" }]
      },
      { chapterMinSeconds: 20, maxChapters: 10 }
    );
    expect(outline.chapters.map((c) => [c.start, c.end])).toEqual([
      [0, 25],
      [25, 45.5],
      [45.5, 90],
      [90, 120]
    ]);
    expect(outline.chapters[0]!.shots).toBe(2);
    expect(outline.chapters[1]!.on_screen_text).toEqual(["Pricing"]);
    expect(outline.chapters[2]!.speakers).toEqual(["Ben"]);
    expect(outline.shots).toEqual({ count: 5, average_seconds: 24 });
    expect(outline.speech!.seconds).toBe(40);
    expect(outline.speech!.speakers[0]).toEqual({ speaker: "Anna", seconds: 22 });
    expect(outline.keywords.slice(0, 2)).toEqual(["pricing", "dashboard"]);
    expect(outline.problems).toEqual([{ kind: "black_frames", count: 1, seconds: 1 }]);
    expect(outline.silence_share).toBe(0.03);
  });

  it("caps the number of chapters and reports what is unknown as null", async () => {
    const { buildOutline } = await import("./summary.js");
    const cuts = Array.from({ length: 59 }, (_, i) => (i + 1) * 10);
    const outline = buildOutline({ durationSeconds: 600, cuts }, { chapterMinSeconds: 10, maxChapters: 8 });
    expect(outline.chapters.length).toBeLessThanOrEqual(8);
    expect(outline.chapters.at(-1)!.end).toBe(600);
    expect(outline.speech).toBeNull();
    const bare = buildOutline({ durationSeconds: 30 }, { chapterMinSeconds: 10, maxChapters: 8 });
    expect(bare.shots).toBeNull();
    expect(bare.chapters).toEqual([{ start: 0, end: 30, shots: null, speech: null, speakers: [], on_screen_text: [], description: null }]);
  });

  it("reads a model summary and drops unusable parts", async () => {
    const { readSummary } = await import("./summary.js");
    expect(readSummary({ summary: "A tour of the pricing page.", topics: ["pricing", 3], chapter_titles: ["Intro"] }, 2)).toEqual({
      summary: "A tour of the pricing page.",
      topics: ["pricing"],
      chapterTitles: ["Intro", null]
    });
    expect(readSummary({ summary: "" }, 1)).toBeUndefined();
    expect(readSummary("text", 1)).toBeUndefined();
  });
});
