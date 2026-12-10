import { describe, expect, it } from "vitest";
import { type Asset, type VideoProject, TICKS_PER_SECOND, VideoProjectSchema } from "@video-studio/project-schema";
import { OtioError, buildTimeline, parseOtio, toOtio } from "./otio.js";

const S = TICKS_PER_SECOND;
const FRAME = S / 25;

function asset(id: string, seconds: number, kind: Asset["kind"] = "video"): Asset {
  return {
    id,
    kind,
    name: `${id}.mp4`,
    path: `/media/${id}.mp4`,
    fingerprint: { algorithm: "sha256-sampled-v1", value: Buffer.from(id).toString("hex").padEnd(64, "0").slice(0, 64) },
    sizeBytes: 1000,
    mtimeMs: 0,
    status: "online",
    importedAt: "2026-01-01T00:00:00.000Z",
    media: {
      formatName: "mov,mp4",
      durationTicks: seconds * S,
      sizeBytes: 1000,
      streams: kind === "audio" ? [] : [{ index: 0, type: "video", codec: "h264", width: 1280, height: 720, frameRate: { num: 25, den: 1 }, variableFrameRate: false, isAttachedPicture: false, hasAlpha: false }],
      hasVideo: kind !== "audio",
      hasAudio: kind !== "image",
      isStillImage: kind === "image",
      tags: {}
    }
  } as Asset;
}

function project(): VideoProject {
  return VideoProjectSchema.parse({
    schemaVersion: 1,
    id: "proj_00000000",
    name: "Round trip",
    revision: 3,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    settings: { width: 1280, height: 720, frameRate: { num: 25, den: 1 } },
    assets: [asset("asset_aaaaaaaa", 20), asset("asset_bbbbbbbb", 10), asset("asset_musicmus", 30, "audio")],
    tracks: [
      {
        id: "track_vvvvvvvv",
        kind: "video",
        name: "V1",
        clips: [
          { id: "clip_00000001", assetId: "asset_aaaaaaaa", start: 0, duration: 4 * S, sourceIn: 2 * S, transform: { scale: 1.5, offsetX: 40 }, keyframes: [{ property: "opacity", at: S, value: 0.5 }] },
          { id: "clip_00000002", assetId: "asset_bbbbbbbb", start: 4 * S, duration: 3 * S, sourceIn: S, speed: { num: 2, den: 1 }, transitionIn: { type: "wipe_left", durationTicks: S } },
          { id: "clip_00000003", assetId: "asset_aaaaaaaa", start: 9 * S, duration: 2 * S, sourceIn: 10 * S, audioEnabled: false, transitionIn: undefined }
        ]
      },
      { id: "track_aaaaaaaa", kind: "audio", name: "Music", volume: 0.5, clips: [{ id: "clip_00000004", assetId: "asset_musicmus", start: S, duration: 10 * S, sourceIn: 0 }] },
      { id: "track_ssssssss", kind: "subtitle", name: "Captions", cues: [{ id: "cue_00000001", start: 0, end: 2 * S, text: "Hello" }] }
    ],
    markers: [{ id: "marker_00000001", at: 5 * S, label: "Beat", color: "green", note: "drop" }]
  });
}

function rebuild(doc: unknown, assets: Asset[]) {
  const parsed = parseOtio(JSON.parse(JSON.stringify(doc)));
  let n = 0;
  const built = buildTimeline(parsed, {
    assetFor: (m) => assets.find((a) => `file://${a.path}` === m.url) ?? "not found",
    newId: (prefix) => `${prefix}_${String(++n).padStart(8, "0")}`,
    frameTicks: FRAME
  });
  return { ...built, warnings: [...parsed.warnings, ...built.warnings] };
}

describe("OpenTimelineIO export", () => {
  it("writes standard OTIO for other editors", () => {
    const doc = toOtio(project()) as any;
    expect(doc.OTIO_SCHEMA).toBe("Timeline.1");
    const [v1, companion, music] = doc.tracks.children;
    expect(doc.tracks.children).toHaveLength(3);
    expect([v1.kind, companion.kind, music.kind]).toEqual(["Video", "Audio", "Audio"]);
    expect(v1.children.map((c: any) => c.OTIO_SCHEMA)).toEqual(["Clip.1", "Transition.1", "Clip.1", "Gap.1", "Clip.1"]);
    const [a, t, b, gap] = v1.children;
    expect(a.source_range.start_time).toMatchObject({ rate: 25, value: 50 });
    expect(a.source_range.duration.value).toBe(100);
    expect(a.media_reference.target_url).toBe("file:///media/asset_aaaaaaaa.mp4");
    expect(t).toMatchObject({ transition_type: "Custom_Transition", in_offset: { value: 0 }, out_offset: { value: 25 } });
    expect(b.effects[0]).toMatchObject({ OTIO_SCHEMA: "LinearTimeWarp.1", time_scalar: 2 });
    expect(gap.source_range.duration.value).toBe(50);
    // The companion audio track holds only clips with sound, with a plain crossfade.
    expect(companion.children.map((c: any) => c.OTIO_SCHEMA)).toEqual(["Clip.1", "Transition.1", "Clip.1"]);
    expect(companion.children[1].transition_type).toBe("SMPTE_Dissolve");
    expect(doc.tracks.markers[0]).toMatchObject({ OTIO_SCHEMA: "Marker.2", name: "Beat", color: "GREEN", comment: "drop" });
  });

  it("round-trips through import without losing the edit", () => {
    const p = project();
    const built = rebuild(toOtio(p), p.assets);
    expect(built.warnings).toEqual([]);
    expect(built.settings).toEqual(p.settings);
    expect(built.tracks.map((t) => t.name)).toEqual(p.tracks.map((t) => t.name));
    const [v, a, s] = built.tracks;
    const pick = (c: any) => ({ start: c.start, duration: c.duration, sourceIn: c.sourceIn, speed: c.speed, transform: c.transform, keyframes: c.keyframes, audioEnabled: c.audioEnabled, transitionIn: c.transitionIn, assetId: c.assetId });
    expect(v!.clips.map(pick)).toEqual(p.tracks[0]!.clips.map(pick));
    expect(a!.volume).toBe(0.5);
    expect(a!.clips[0]!.start).toBe(S);
    expect(s!.cues[0]!.text).toBe("Hello");
    expect(built.markers).toMatchObject([{ at: 5 * S, label: "Beat", color: "green", note: "drop" }]);
  });

  it("keeps dips centred on the cut", () => {
    const p = project();
    p.tracks[0]!.clips[1]!.transitionIn = { type: "dip_to_black", durationTicks: S };
    const doc = toOtio(p) as any;
    expect(doc.tracks.children[0].children[1]).toMatchObject({ in_offset: { value: 12.5 }, out_offset: { value: 12.5 } });
    expect(rebuild(doc, p.assets).tracks[0]!.clips[1]!.transitionIn).toEqual({ type: "dip_to_black", durationTicks: S });
  });
});

describe("OpenTimelineIO import from other editors", () => {
  const rt = (value: number, rate = 24) => ({ OTIO_SCHEMA: "RationalTime.1", rate, value });
  const range = (start: number, duration: number, rate = 24) => ({ OTIO_SCHEMA: "TimeRange.1", start_time: rt(start, rate), duration: rt(duration, rate) });
  const ref = (url: string, start = 0) => ({ OTIO_SCHEMA: "ExternalReference.1", target_url: url, available_range: range(start, 24 * 60) });
  const clip = (name: string, url: string, start: number, duration: number, extra: Record<string, unknown> = {}) => ({ OTIO_SCHEMA: "Clip.2", name, source_range: range(start, duration), media_references: { DEFAULT_MEDIA: ref(url) }, active_media_reference_key: "DEFAULT_MEDIA", ...extra });
  const timeline = (children: unknown[]) => ({ OTIO_SCHEMA: "Timeline.1", name: "From Resolve", tracks: { OTIO_SCHEMA: "Stack.1", children: [{ OTIO_SCHEMA: "Track.1", name: "Video 1", kind: "Video", children }] } });
  const A = "file:///media/asset_aaaaaaaa.mp4";
  const B = "file:///media/asset_bbbbbbbb.mp4";
  const assets = [asset("asset_aaaaaaaa", 60), asset("asset_bbbbbbbb", 60)];

  it("rolls a centred dissolve so it starts at the cut", () => {
    const built = rebuild(timeline([clip("a", A, 48, 48), { OTIO_SCHEMA: "Transition.1", transition_type: "SMPTE_Dissolve", in_offset: rt(12), out_offset: rt(12) }, clip("b", B, 48, 48)]), assets);
    const [a, b] = built.tracks[0]!.clips;
    expect(built.warnings).toEqual([]);
    expect(a!.duration).toBe(1.5 * S);
    expect(b!.start).toBe(1.5 * S);
    expect(b!.sourceIn).toBe(1.5 * S);
    expect(b!.duration).toBe(2.5 * S);
    expect(b!.transitionIn).toEqual({ type: "cross_dissolve", durationTicks: S });
    // Picture only on video tracks from other editors.
    expect(a!.audioEnabled).toBe(false);
  });

  it("reports what it cannot bring over instead of approximating", () => {
    const built = rebuild(
      timeline([
        clip("a", A, 0, 24),
        { OTIO_SCHEMA: "Transition.1", transition_type: "Custom_Transition", name: "Page Curl", in_offset: rt(0), out_offset: rt(12) },
        clip("b", B, 24, 24, { effects: [{ OTIO_SCHEMA: "LinearTimeWarp.1", time_scalar: -1 }] }),
        { OTIO_SCHEMA: "Stack.1", name: "compound", children: [clip("c", A, 0, 36)] },
        { OTIO_SCHEMA: "Clip.1", name: "lost", source_range: range(0, 24), media_reference: { OTIO_SCHEMA: "MissingReference.1" } },
        clip("fast", B, 0, 24, { effects: [{ OTIO_SCHEMA: "LinearTimeWarp.1", time_scalar: 2 }, { OTIO_SCHEMA: "Effect.1", effect_name: "Blur" }] }),
        clip("elsewhere", "https://example.com/x.mp4", 0, 24)
      ]),
      assets
    );
    const clips = built.tracks[0]!.clips;
    expect(clips.map((c) => c.name)).toEqual(["a", "fast"]);
    expect(clips[1]!.start).toBe(4.5 * S);
    expect(clips[1]!.speed).toEqual({ num: 2, den: 1 });
    expect(built.dropped).toBe(3);
    const text = built.warnings.join("\n");
    expect(text).toMatch(/Page Curl/);
    expect(text).toMatch(/reverse playback/);
    expect(text).toMatch(/nested stack/);
    expect(text).toMatch(/MissingReference/);
    expect(text).toMatch(/Blur/);
  });

  it("rejects documents that are not timelines", () => {
    expect(() => parseOtio({ OTIO_SCHEMA: "Clip.1" })).toThrow(OtioError);
    expect(() => parseOtio("nope")).toThrow(OtioError);
  });
});
