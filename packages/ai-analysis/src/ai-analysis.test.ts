import { describe, expect, it } from "vitest";
import { mergeTextSamples, plausibleText, readTranslation, sanitizeDescription, searchContent, translationBatches } from "./index.js";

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
