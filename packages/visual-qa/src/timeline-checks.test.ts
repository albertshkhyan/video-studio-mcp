import { describe, expect, it } from "vitest";
import { type Asset, type VideoProject, CaptionStyleSchema, TICKS_PER_SECOND } from "@video-studio/project-schema";
import { addClip, addTransition, createTrack, edit, setSubtitleCues } from "@video-studio/timeline";
import { buildReport, checkTimeline, estimateLineWidth, reportToMarkdown, wrapCaption } from "./index.js";

const S = TICKS_PER_SECOND;
let n = 0;
const ctx = { newId: (p: string) => `${p}_${String(++n).padStart(8, "0")}`, now: () => "2026-01-01T00:00:00.000Z" };

function asset(id: string, opts: { w?: number; h?: number; fps?: number; vfr?: boolean; audio?: boolean; video?: boolean; seconds?: number } = {}): Asset {
  const video = opts.video ?? true;
  return {
    id,
    kind: video ? "video" : "audio",
    name: id,
    path: `/media/${id}`,
    fingerprint: { algorithm: "sha256-sampled-v1", value: "a".repeat(64) },
    sizeBytes: 1,
    mtimeMs: 1,
    status: "online",
    importedAt: "",
    media: {
      formatName: "mp4",
      durationTicks: (opts.seconds ?? 60) * S,
      sizeBytes: 1,
      streams: [
        ...(video ? [{ index: 0, type: "video" as const, codec: "h264", width: opts.w ?? 1920, height: opts.h ?? 1080, frameRate: { num: opts.fps ?? 30, den: 1 }, variableFrameRate: opts.vfr ?? false, hasAlpha: false, isAttachedPicture: false }] : []),
        ...(opts.audio !== false ? [{ index: 1, type: "audio" as const, codec: "aac", sampleRate: 48000, channels: 2, variableFrameRate: false, hasAlpha: false, isAttachedPicture: false }] : [])
      ],
      hasVideo: video,
      hasAudio: opts.audio !== false,
      isStillImage: false,
      tags: {}
    }
  };
}

function base(): VideoProject {
  return {
    schemaVersion: 1,
    id: "proj_qatest01",
    name: "QA",
    revision: 0,
    createdAt: "",
    updatedAt: "",
    settings: { width: 1920, height: 1080, frameRate: { num: 30, den: 1 }, sampleRate: 48000, channels: 2, backgroundColor: "#000000", colorSpace: "bt709" },
    assets: [asset("asset_main0001"), asset("asset_small001", { w: 640, h: 480, fps: 25 }), asset("asset_phone001", { vfr: true }), asset("asset_music001", { video: false })],
    tracks: [],
    markers: []
  };
}

const kinds = (p: VideoProject) => checkTimeline(p).issues.map((i) => i.check);

describe("checkTimeline", () => {
  it("passes a clean edit", () => {
    const p = edit(base(), (d, tools) => {
      const v = createTrack(d, tools.ctx, { kind: "video" });
      addClip(d, tools, { trackId: v.id, assetId: "asset_main0001", start: 0, duration: 4 * S });
      addClip(d, tools, { trackId: v.id, assetId: "asset_main0001", start: 4 * S, sourceIn: 10 * S, duration: 4 * S });
    }, ctx).project;
    const r = checkTimeline(p);
    expect(r.issues).toEqual([]);
    expect(r.checksRun).toContain("picture_gaps");
    expect(r.checksSkipped.map((c) => c.check)).toContain("subtitles");
  });

  it("finds gaps, flash frames, upscaling, letterboxing, frame-rate and VFR problems", () => {
    const p = edit(base(), (d, tools) => {
      const v = createTrack(d, tools.ctx, { kind: "video" });
      addClip(d, tools, { trackId: v.id, assetId: "asset_main0001", start: 0, duration: 2 * S });
      addClip(d, tools, { trackId: v.id, assetId: "asset_main0001", start: 2 * S, sourceIn: 5 * S, duration: Math.round(S / 15) }); // 2 frames
      addClip(d, tools, { trackId: v.id, assetId: "asset_small001", start: 3 * S, duration: 2 * S }); // gap 2.067-3
      addClip(d, tools, { trackId: v.id, assetId: "asset_phone001", start: 5 * S, duration: 2 * S });
    }, ctx).project;
    const r = checkTimeline(p);
    const gap = r.issues.find((i) => i.check === "picture_gaps")!;
    expect(gap.at!.start).toBeCloseTo(2.067, 2);
    expect(gap.at!.end).toBe(3);
    expect(r.issues.find((i) => i.check === "short_clips")?.severity).toBe("warning");
    expect(r.issues.find((i) => i.check === "upscaling")?.message).toMatch(/2\.3x/);
    expect(r.issues.find((i) => i.check === "framing")?.message).toMatch(/pillarbox/);
    const fr = r.issues.filter((i) => i.check === "frame_rate").map((i) => i.message).join(" ");
    expect(fr).toMatch(/25\.000 fps on a 30\.000 fps/);
    expect(fr).toMatch(/variable frame rate/);
  });

  it("finds doubled audio and audio out of sync with its picture", () => {
    const p = edit(base(), (d, tools) => {
      const v = createTrack(d, tools.ctx, { kind: "video" });
      const a = createTrack(d, tools.ctx, { kind: "audio" });
      addClip(d, tools, { trackId: v.id, assetId: "asset_main0001", start: 0, duration: 4 * S, audioEnabled: false });
      // Same recording, 100 ms later on the timeline than its picture.
      addClip(d, tools, { trackId: a.id, assetId: "asset_main0001", start: Math.round(0.1 * S), duration: 3 * S });
      addClip(d, tools, { trackId: v.id, assetId: "asset_main0001", start: 4 * S, sourceIn: 20 * S, duration: 4 * S });
      addClip(d, tools, { trackId: a.id, assetId: "asset_main0001", start: 4 * S, sourceIn: 20 * S, duration: 4 * S });
    }, ctx).project;
    const sync = checkTimeline(p).issues.filter((i) => i.check === "av_sync");
    expect(sync.map((i) => i.message).join(" ")).toMatch(/100 ms late/);
    expect(sync.map((i) => i.message).join(" ")).toMatch(/plays twice/);
  });

  it("flags over-long transitions", () => {
    const p = edit(base(), (d, tools) => {
      const v = createTrack(d, tools.ctx, { kind: "video" });
      addClip(d, tools, { trackId: v.id, assetId: "asset_main0001", start: 0, duration: 2 * S });
      const b = addClip(d, tools, { trackId: v.id, assetId: "asset_main0001", start: 2 * S, sourceIn: 10 * S, duration: 1 * S });
      addTransition(d, b.id, "cross_dissolve", Math.round(0.8 * S));
    }, ctx).project;
    expect(kinds(p)).toContain("transitions");
  });

  it("checks subtitle timing, reading speed, overflow and vertical safe areas", () => {
    const vertical = { ...base(), settings: { ...base().settings, width: 1080, height: 1920 } };
    const p = edit(vertical, (d, tools) => {
      const v = createTrack(d, tools.ctx, { kind: "video" });
      addClip(d, tools, { trackId: v.id, assetId: "asset_main0001", start: 0, duration: 10 * S, transform: { fit: "cover" } });
      const t = createTrack(d, tools.ctx, { kind: "subtitle" });
      t.captionStyle = CaptionStyleSchema.parse({ fontSize: 90, maxCharsPerLine: 24, maxLines: 2, marginV: 60 });
      setSubtitleCues(d, tools, t.id, [
        { start: 0, end: 2 * S, text: "Short and fine" },
        { start: Math.round(1.5 * S), end: 3 * S, text: "Overlaps the first cue" },
        { start: 4 * S, end: Math.round(4.8 * S), text: "This sentence is far too long to read in under a second" },
        { start: 9 * S, end: 11 * S, text: "Past the end" }
      ], "replace");
    }, ctx).project;
    const r = checkTimeline(p);
    const msgs = r.issues.map((i) => `${i.check}: ${i.message}`).join("\n");
    expect(msgs).toMatch(/subtitle_timing: Cues .* overlap by 0\.5 s/);
    expect(msgs).toMatch(/subtitle_timing: .*runs past the end of the picture and sound \(10 s\)/);
    expect(msgs).toMatch(/subtitle_reading_speed: .*characters per second/);
    expect(msgs).toMatch(/subtitle_overflow: .*needs 3 lines/);
    expect(msgs).toMatch(/subtitle_safe_area: Bottom captions on a vertical video/);
    expect(r.issues.filter((i) => i.check === "subtitle_safe_area" && /vertical/.test(i.message))).toHaveLength(1);
  });

  it("estimates caption layout", () => {
    expect(wrapCaption("one two three four five", 9)).toEqual(["one two", "three", "four five"]);
    expect(wrapCaption("line one\nline two", 40)).toEqual(["line one", "line two"]);
    expect(estimateLineWidth("MMMM", 100, { uppercase: true, bold: false })).toBeGreaterThan(estimateLineWidth("iiii", 100, { uppercase: true, bold: false }));
  });

  it("builds a report with a verdict and readable markdown", () => {
    const p = edit(base(), (d, tools) => {
      const v = createTrack(d, tools.ctx, { kind: "video" });
      addClip(d, tools, { trackId: v.id, assetId: "asset_main0001", start: S, duration: 2 * S });
    }, ctx).project;
    p.assets[0]!.status = "missing";
    const report = buildReport({ projectId: p.id, projectName: "QA *test*", revision: p.revision, result: checkTimeline(p), now: "2026-01-01" });
    expect(report.verdict).toBe("fail");
    expect(report.issues[0]!.severity).toBe("error");
    expect(report.visualReview.performedByServer).toBe(false);
    const md = reportToMarkdown(report);
    expect(md).toMatch(/# Quality report: QA test/);
    expect(md).toMatch(/\*\*media_status\*\*/);
    expect(md).toMatch(/\[0:00\.00–0:01\.00\]/);
    expect(md).toMatch(/nothing about the look of the video was checked/);
  });
});
