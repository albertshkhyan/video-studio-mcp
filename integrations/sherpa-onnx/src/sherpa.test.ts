import { TICKS_PER_SECOND } from "@video-studio/project-schema";
import { describe, expect, it } from "vitest";
import { diarizationAvailable, parseDiarization } from "./index.js";

const S = TICKS_PER_SECOND;

describe("parseDiarization", () => {
  it("reads turns, offsets them into source time and ignores other output", () => {
    const stdout = [
      'OfflineSpeakerDiarizationConfig(segmentation=..., model="/x/0.0 -- 1.0 speaker_00")',
      "Started",
      "0.031 -- 6.427 speaker_01 confidence=0.807",
      "7.253 -- 13.953 speaker_00 confidence=0.903",
      "14.729 -- 18.188 speaker_01",
      "9.0 -- 8.0 speaker_02",
      "1 -- 2 speaker_00; rm -rf /",
      "20 -- 99 speaker_03 confidence=7"
    ].join("\n");
    const turns = parseDiarization(stdout, 10 * S, 30 * S);
    expect(turns.map((t) => [t.start / S, t.speaker, t.confidence])).toEqual([
      [10.031, "speaker_01", 0.807],
      [17.253, "speaker_00", 0.903],
      [24.729, "speaker_01", 0.5],
      [30, "speaker_03", 1]
    ]);
    // Clamped to the analysed range.
    expect(turns[3]!.end).toBe(40 * S);
  });

  it("is off until both models are configured", () => {
    const base = { path: "x", threads: 1, timeoutMs: 10_000 };
    expect(diarizationAvailable(base).ok).toBe(false);
    expect(diarizationAvailable({ ...base, segmentationModel: { path: "/s.onnx", license: "MIT" } }).ok).toBe(false);
    expect(diarizationAvailable({ ...base, segmentationModel: { path: "/s.onnx", license: "MIT" }, embeddingModel: { path: "/e.onnx", license: "Apache-2.0" } }).ok).toBe(true);
  });
});
