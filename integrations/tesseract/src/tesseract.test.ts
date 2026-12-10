import { describe, expect, it } from "vitest";
import { parseTsv } from "./index.js";

const TSV = [
  "level\tpage_num\tblock_num\tpar_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext",
  "1\t1\t0\t0\t0\t0\t0\t0\t640\t360\t-1\t",
  "5\t1\t1\t1\t1\t1\t10\t20\t50\t18\t96.5\tLog",
  "5\t1\t1\t1\t1\t2\t65\t20\t30\t18\t91.5\tin",
  "5\t1\t2\t1\t1\t1\t300\t200\t40\t15\t12\t~",
  "5\t1\t3\t1\t1\t1\t100\t300\t80\t20\t88\tSettings"
].join("\n");

describe("parseTsv", () => {
  it("groups words into lines with boxes and mean confidence", () => {
    const r = parseTsv(TSV, 30);
    expect(r.lines.map((l) => l.text)).toEqual(["Log in", "Settings"]);
    expect(r.lines[0]!.confidence).toBe(94);
    expect(r.lines[0]!.box).toEqual({ left: 10, top: 20, width: 85, height: 18 });
    expect(r.text).toBe("Log in\nSettings");
    expect(parseTsv("", 0)).toEqual({ lines: [], text: "", confidence: 0 });
  });
});
