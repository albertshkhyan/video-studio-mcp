import { describe, expect, it } from "vitest";
import { TICKS_PER_SECOND } from "@video-studio/project-schema";
import { parseWhisperOutput } from "./index.js";

const S = TICKS_PER_SECOND;
const tok = (text: string, from: number, to: number, p = 0.9) => ({ text, timestamps: {}, offsets: { from, to }, id: 1, p, t_dtw: -1 });

describe("parseWhisperOutput", () => {
  // Shape produced by `whisper-cli -ojf` (whisper.cpp 1.8).
  const raw = {
    result: { language: "en" },
    transcription: [
      {
        offsets: { from: 0, to: 3000 },
        text: " Hello everyone, um, today.",
        tokens: [tok("[_BEG_]", 0, 0), tok(" Hello", 50, 420), tok(" every", 420, 700, 0.8), tok("one", 700, 950, 1), tok(",", 1230, 1250, 0.3), tok(" um", 1250, 1400, 0.7), tok(",", 1400, 1500), tok(" today", 1600, 2000), tok(".", 2000, 2050), tok("[_TT_150]", 3000, 3000)]
      }
    ]
  };

  it("merges sub-word tokens, attaches punctuation and drops special tokens", () => {
    const { language, segments } = parseWhisperOutput(raw, 10 * S);
    expect(language).toBe("en");
    expect(segments).toHaveLength(1);
    const words = segments[0]!.words;
    expect(words.map((w) => w.text)).toEqual(["Hello", "everyone,", "um,", "today."]);
    expect(words[1]!.start).toBe(10 * S + 0.42 * S);
    expect(words[1]!.end).toBe(10 * S + 0.95 * S); // punctuation does not stretch the word
    expect(words[1]!.confidence).toBeCloseTo(0.9, 5); // mean of 0.8 and 1, punctuation ignored
    expect(segments[0]!.start).toBe(10 * S + 0.05 * S); // the first word, not the decoding window
    expect(segments[0]!.text).toBe("Hello everyone, um, today.");
  });

  it("splits decoding windows into sentences and at long pauses", () => {
    const window = {
      transcription: [
        {
          offsets: { from: 0, to: 9000 },
          text: " One two. Three e.g. four? Five six seven",
          tokens: [tok(" One", 0, 300), tok(" two", 300, 600), tok(".", 600, 650), tok(" Three", 800, 1100), tok(" e.g.", 1100, 1400), tok(" four", 1400, 1700), tok("?", 1700, 1720), tok(" Five", 2000, 2300), tok(" six", 2300, 2600), tok(" seven", 4000, 4300)]
        }
      ]
    };
    const { segments } = parseWhisperOutput(window, 0);
    expect(segments.map((s) => s.text)).toEqual(["One two.", "Three e.g. four?", "Five six", "seven"]);
    expect(segments[1]!.start).toBe(0.8 * S);
    expect(segments[1]!.end).toBe(1.7 * S);
  });
});
