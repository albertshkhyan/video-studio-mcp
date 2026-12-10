import { describe, expect, it } from "vitest";
import { type CueWord, type SubtitleCue, TICKS_PER_SECOND } from "@video-studio/project-schema";
import { assName, assText, captionStyleFor, toAss, windowCues, wordsToCues, wrapWords } from "./index.js";

const S = TICKS_PER_SECOND;
const words = (spec: Array<[string, number, number]>): CueWord[] => spec.map(([text, a, b]) => ({ text, start: Math.round(a * S), end: Math.round(b * S) }));

describe("wrapWords", () => {
  it("balances two lines", () => {
    expect(wrapWords("the quick brown fox jumps over".split(" "), 20, 2)).toEqual(["the quick brown", "fox jumps over"]);
  });
  it("refuses text that needs more lines than allowed", () => {
    expect(wrapWords("one two three four five six seven eight".split(" "), 10, 2)).toBeUndefined();
  });
});

describe("wordsToCues", () => {
  const style = { maxCharsPerLine: 20, maxLines: 2, maxCueSeconds: 5 };
  it("breaks at sentence ends, pauses and capacity", () => {
    const cues = wordsToCues(
      words([
        ["Hello", 0, 0.4],
        ["everyone.", 0.4, 0.9],
        ["Today", 1.0, 1.3],
        ["we", 1.3, 1.4],
        ["edit", 1.4, 1.7],
        ["a", 1.7, 1.8],
        ["video", 1.8, 2.2],
        ["after", 3.5, 3.8],
        ["a", 3.8, 3.9],
        ["pause", 3.9, 4.3]
      ]),
      style
    );
    expect(cues.map((c) => c.text)).toEqual(["Hello everyone.", "Today we\nedit a video", "after a pause"]);
    expect(cues[0]!.words).toHaveLength(2);
    for (let i = 1; i < cues.length; i++) expect(cues[i]!.start).toBeGreaterThanOrEqual(cues[i - 1]!.end);
  });
  it("extends very short captions to a readable minimum without overlapping", () => {
    const cues = wordsToCues(words([["Hi.", 0, 0.2], ["Next", 0.5, 0.8]]), style, { minCueSeconds: 0.8 });
    expect(cues[0]!.end).toBeLessThanOrEqual(cues[1]!.start);
    expect(cues[0]!.end).toBeGreaterThan(0.2 * S);
  });
});

describe("ASS", () => {
  const style = captionStyleFor("shorts", { width: 1080, height: 1920 });
  it("neutralises override tags in untrusted text", () => {
    expect(assText("{\\pos(0,0)}evil\\N line")).toBe("(/pos(0,0))evil/N line");
  });
  it("scales presets to the project", () => {
    expect(captionStyleFor("youtube", { width: 1280, height: 720 }).fontSize).toBe(Math.round(52 * (720 / 1080)));
    expect(style.uppercase).toBe(true);
  });
  it("writes one event per spoken word in word-highlight mode", () => {
    const cue: SubtitleCue = { id: "cue_aaaaaaaa", start: 0, end: 2 * S, text: "big\nwords", words: words([["big", 0.2, 0.8], ["words", 0.9, 1.6]]) };
    const ass = toAss([cue], style, { width: 1080, height: 1920 });
    expect(ass).toContain("PlayResX: 1080");
    const events = ass.split("\n").filter((l) => l.startsWith("Dialogue:"));
    expect(events).toHaveLength(3); // lead-in before the first word + one per word
    expect(events[1]).toContain("{\\c&H00D4FF&}BIG{\\r}\\NWORDS");
  });
  it("writes karaoke timing", () => {
    const k = captionStyleFor("tiktok", { width: 1080, height: 1920 });
    const cue: SubtitleCue = { id: "cue_bbbbbbbb", start: 0, end: 2 * S, text: "sing along", words: words([["sing", 0.5, 1], ["along", 1, 1.8]]) };
    const line = toAss([cue], k, { width: 1080, height: 1920 }).split("\n").find((l) => l.startsWith("Dialogue:"))!;
    // The last word stays lit until the cue ends.
    expect(line).toContain("{\\k50}{\\kf50}sing {\\kf100}along");
  });
  it("windows cues to a render range", () => {
    const cue: SubtitleCue = { id: "cue_cccccccc", start: 1 * S, end: 4 * S, text: "x" };
    expect(windowCues([cue], 2 * S, 3 * S)).toEqual([{ ...cue, start: 0, end: 1 * S }]);
  });
});

describe("speakers in captions", () => {
  const style = { maxCharsPerLine: 30, maxLines: 2, maxCueSeconds: 6 };
  it("starts a new cue when the speaker changes and labels it", () => {
    const w = words([["so", 0, 0.2], ["what", 0.2, 0.4], ["now", 0.4, 0.6], ["we", 0.65, 0.8], ["wait", 0.8, 1]]).map((x, i) => ({ ...x, speaker: i < 3 ? "Anna" : "Ben" }));
    const cues = wordsToCues(w, style);
    expect(cues.map((c) => [c.text, c.speaker])).toEqual([["so what now", "Anna"], ["we wait", "Ben"]]);
  });
  it("keeps the ASS Name field to one safe field", () => {
    expect(assName("Dr. Smith, {\\b1}PhD\nX")).toBe("Dr. Smith   b1 PhD X".replace(/\s+/g, " "));
    const ass = toAss([{ id: "cue_1", start: 0, end: S, text: "hi", speaker: "Anna, the host" }], captionStyleFor("youtube", { width: 1280, height: 720 }), { width: 1280, height: 720 });
    expect(ass).toMatch(/Dialogue: 0,[^,]+,[^,]+,Default,Anna the host,0,0,0,,/);
  });
});
