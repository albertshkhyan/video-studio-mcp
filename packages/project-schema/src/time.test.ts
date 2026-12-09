import { describe, expect, it } from "vitest";
import {
  TICKS_PER_SECOND,
  formatTimecode,
  framesToTicks,
  parseRational,
  rationalFromNumber,
  scaleTicks,
  snapToFrame,
  ticksToFfmpegTime,
  ticksToFrames
} from "./time.js";

const NTSC = { num: 30000, den: 1001 };

describe("time", () => {
  it("represents common frame durations as exact integers", () => {
    for (const rate of [24, 25, 30, 50, 60, 120]) {
      expect(Number.isInteger(TICKS_PER_SECOND / rate)).toBe(true);
    }
    expect(framesToTicks(1, NTSC)).toBe(23_543_520); // 705600000*1001/30000, exact
    expect(framesToTicks(30000, NTSC)).toBe(705_600_000 * 1001);
  });

  it("round-trips frames through ticks without drift over long timelines", () => {
    const frames = 30 * 60 * 60 * 10; // 10 hours at 29.97
    expect(ticksToFrames(framesToTicks(frames, NTSC), NTSC)).toBe(frames);
  });

  it("snaps to frame boundaries", () => {
    const rate = { num: 25, den: 1 };
    const oneFrame = TICKS_PER_SECOND / 25;
    expect(snapToFrame(oneFrame * 3 + 10, rate)).toBe(oneFrame * 3);
    expect(snapToFrame(oneFrame * 3 + oneFrame / 2 + 1, rate)).toBe(oneFrame * 4);
    expect(snapToFrame(oneFrame * 3 + 1, rate, "ceil")).toBe(oneFrame * 4);
  });

  it("scales by rationals exactly", () => {
    expect(scaleTicks(TICKS_PER_SECOND, { num: 2, den: 1 })).toBe(2 * TICKS_PER_SECOND);
    expect(scaleTicks(TICKS_PER_SECOND * 3, { num: 1, den: 3 })).toBe(TICKS_PER_SECOND);
  });

  it("formats FFmpeg times with microsecond precision", () => {
    expect(ticksToFfmpegTime(0)).toBe("0.000000");
    expect(ticksToFfmpegTime(TICKS_PER_SECOND / 30)).toBe("0.033333");
    expect(ticksToFfmpegTime(TICKS_PER_SECOND * 61 + TICKS_PER_SECOND / 2)).toBe("61.500000");
  });

  it("parses rationals and NTSC decimals", () => {
    expect(parseRational("30000/1001")).toEqual(NTSC);
    expect(parseRational("25")).toEqual({ num: 25, den: 1 });
    expect(rationalFromNumber(29.97)).toEqual(NTSC);
    expect(parseRational("0/0")).toBeUndefined();
  });

  it("formats timecode", () => {
    expect(formatTimecode(TICKS_PER_SECOND * 3661 + framesToTicks(5, { num: 25, den: 1 }), { num: 25, den: 1 })).toBe("01:01:01:05");
    expect(formatTimecode(TICKS_PER_SECOND * 1.5)).toBe("00:00:01.500");
  });
});
