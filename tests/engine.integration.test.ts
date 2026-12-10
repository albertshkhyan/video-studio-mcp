/**
 * End-to-end engine test against real FFmpeg and generated fixtures.
 * Skipped automatically when ffmpeg is not installed.
 */
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { existsSync, mkdtempSync, realpathSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { ProjectStore, loadConfig } from "@video-studio/core";
import { applyPlanOperations, planRemoveSilence } from "@video-studio/edit-planner";
import {
  Ffmpeg,
  analyzeAudioQuality,
  buildAsset,
  colorStats,
  compileProject,
  contactSheet,
  detectBeats,
  frameRgb,
  detectBlackFrames,
  detectScenes,
  detectSilence,
  getPreset,
  RenderCache,
  renderPreviewIncremental,
  loudnessGain,
  measureLoudness,
  measureRangeLoudness,
  dbToGain,
  renderFrame,
  renderProject,
  waveform
} from "@video-studio/media-engine";
import { type AnalysisResult, EFFECT_CATALOG, TICKS_PER_SECOND } from "@video-studio/project-schema";
import { addClip, addTransition, applyEffect, createTrack, projectDuration, randomId } from "@video-studio/timeline";

const S = TICKS_PER_SECOND;
const hasFfmpeg = spawnSync("ffmpeg", ["-version"]).status === 0;
const root = path.resolve(import.meta.dirname, "..");
const fixtures = path.join(root, "fixtures", "generated");

describe.skipIf(!hasFfmpeg)("media engine (real FFmpeg)", () => {
  let ffmpeg: Ffmpeg;
  let store: ProjectStore;
  let work: string;

  beforeAll(() => {
    if (!["talk.mp4", "beat.wav", "clipped.wav", "cast.mp4"].every((f) => existsSync(path.join(fixtures, f)))) {
      expect(spawnSync("node", [path.join(root, "scripts", "generate-fixtures.mjs")]).status).toBe(0);
    }
    work = realpathSync(mkdtempSync(path.join(tmpdir(), "vs-int-")));
    const config = loadConfig({ env: { VIDEO_STUDIO_ROOTS: `${fixtures}${path.delimiter}${work}`, VIDEO_STUDIO_DATA_DIR: path.join(work, "data") }, cwd: root });
    ffmpeg = new Ffmpeg(config);
    store = new ProjectStore(path.join(config.dataDir, "projects"), 50);
  });

  it("detects capabilities", async () => {
    const caps = await ffmpeg.capabilities();
    expect(caps.filters.has("silencedetect")).toBe(true);
    expect(caps.encoders.size).toBeGreaterThan(5);
  });

  it("probes, analyzes, edits, renders and validates", async () => {
    const now = new Date().toISOString();
    const talk = await buildAsset(ffmpeg, path.join(fixtures, "talk.mp4"), { id: randomId("asset"), now, maxBytes: 1e12 });
    const broll = await buildAsset(ffmpeg, path.join(fixtures, "broll.mp4"), { id: randomId("asset"), now, maxBytes: 1e12 });
    const logo = await buildAsset(ffmpeg, path.join(fixtures, "logo.png"), { id: randomId("asset"), now, maxBytes: 1e12 });
    const music = await buildAsset(ffmpeg, path.join(fixtures, "music.wav"), { id: randomId("asset"), now, maxBytes: 1e12 });
    expect(talk.kind).toBe("video");
    expect(talk.media.durationTicks / S).toBeCloseTo(8, 1);
    expect(logo.kind).toBe("image");
    expect(music.kind).toBe("audio");
    expect(broll.media.streams.find((s) => s.type === "video")?.frameRate).toEqual({ num: 25, den: 1 });

    // Measured analysis
    const silence = await detectSilence(ffmpeg, talk, { noiseDb: -35, minDurationSeconds: 0.5 });
    expect(silence.segments.map((s) => [Math.round((s.start / S) * 10) / 10, Math.round((s.end / S) * 10) / 10])).toEqual([
      [2, 4],
      [6, 7.5]
    ]);
    const black = await detectBlackFrames(ffmpeg, talk, { minDurationSeconds: 0.2, pixelThreshold: 0.1, pictureThreshold: 0.98 });
    expect(black.segments).toHaveLength(1);
    expect(black.segments[0]!.start / S).toBeCloseTo(3, 1);
    const scenes = await detectScenes(ffmpeg, broll, { threshold: 10 });
    expect(scenes.segments.some((c) => Math.abs(c.start / S - 3) < 0.1)).toBe(true);
    const loud = await measureLoudness(ffmpeg, talk);
    expect(typeof loud.summary.integratedLufs).toBe("number");

    // Build a project through the store
    const project = await store.create({ name: "Integration", settings: { width: 1280, height: 720, frameRate: { num: 30, den: 1 } } });
    const built = await store.mutate(project.id, "build", (p, tools) => {
      p.assets.push(talk, broll, logo, music);
      const v1 = createTrack(p, tools.ctx, { kind: "video" });
      const v2 = createTrack(p, tools.ctx, { kind: "video" });
      const a1 = createTrack(p, tools.ctx, { kind: "audio", name: "Music" });
      addClip(p, tools, { trackId: v1.id, assetId: talk.id, start: 0, duration: 5 * S });
      const second = addClip(p, tools, { trackId: v1.id, assetId: talk.id, start: 5 * S, sourceIn: 5 * S, duration: 3 * S });
      addTransition(p, second.id, "cross_dissolve", S / 2);
      const pip = addClip(p, tools, { trackId: v2.id, assetId: broll.id, start: 1 * S, duration: 3 * S, transform: { scale: 0.35, offsetX: 380, offsetY: -200 }, audioEnabled: false });
      applyEffect(p, tools.ctx, pip.id, "fade_in", { duration: 0.3 });
      applyEffect(p, tools.ctx, pip.id, "color_adjust", { saturation: 1.5 });
      const card = addClip(p, tools, { trackId: v2.id, assetId: logo.id, start: 5 * S, duration: 2 * S, transform: { scale: 0.3, offsetY: 250 } });
      applyEffect(p, tools.ctx, card.id, "fade_out", { duration: 0.5 });
      addClip(p, tools, { trackId: a1.id, assetId: music.id, start: 0, duration: 8 * S, volume: 0.2 });
    });
    expect(built.warnings).toEqual([]);
    expect(projectDuration(built.project)).toBe(8 * S);

    // Every generated source and pad in the graph has a length. Endless ones cut by a
    // later trim intermittently left FFmpeg 9 spinning at 100% CPU after the end.
    const silent = { ...built.project, tracks: built.project.tracks.filter((tr) => tr.kind !== "audio").map((tr) => ({ ...tr, muted: true })) };
    for (const project of [built.project, silent]) {
      const graph = compileProject(project, { video: true, audio: true }, ffmpeg).filterComplex;
      const unbounded = graph
        .split(/[;,\n]/)
        .map((f) => f.replace(/^(\[[^\]]*\])+/, "").trim())
        .filter((f) => /^(apad|anullsrc|aevalsrc|sine|color|testsrc\d?|nullsrc)\b/.test(f) && !/(^|:|=)(d|duration|whole_dur|pad_dur|whole_len|pad_len)=/.test(f.replace(/^\w+=?/, ":")));
      expect(unbounded, graph).toEqual([]);
    }

    // Full render with validation
    const out = path.join(work, "cut.mp4");
    const preset = getPreset("youtube_1080p")!;
    const result = await renderProject(ffmpeg, { project: built.project, output: out, settings: { ...preset.settings, loudness: undefined } as typeof preset.settings });
    expect(result.validation.ok, JSON.stringify(result.validation.checks)).toBe(true);
    expect(result.durationSeconds).toBeCloseTo(8, 2);
    expect(statSync(out).size).toBeGreaterThan(10_000);

    // A segment render (preview) uses a window of the timeline
    const seg = path.join(work, "seg.mp4");
    const segResult = await renderProject(ffmpeg, { project: built.project, output: seg, settings: preset.settings, range: { start: 4 * S, end: 6 * S }, previewHeight: 360 });
    expect(segResult.validation.ok, JSON.stringify(segResult.validation.checks)).toBe(true);
    expect(segResult.validation.summary.video?.height).toBe(360);

    // Still frame
    const frame = await renderFrame(ffmpeg, built.project, 2 * S, path.join(work, "frame.png"));
    expect(statSync(frame.output).size).toBeGreaterThan(1000);

    // Remove-silence plan, applied as one undoable edit
    const analysis: AnalysisResult = { id: randomId("analysis"), projectId: project.id, assetId: talk.id, provenance: "measured", createdAt: now, ...silence };
    await store.saveAnalysis(analysis);
    const plan = planRemoveSilence(built.project, await store.listAnalyses(project.id), { minRemoveSeconds: 0.4, paddingSeconds: 0.15 });
    expect(plan.operations).toHaveLength(2);
    expect(plan.warnings.join(" ")).toMatch(/Music/);
    const applied = await store.mutate(project.id, "apply plan", (draft, tools) => applyPlanOperations(draft, tools, plan));
    expect(projectDuration(applied.project) / S).toBeCloseTo(8 - plan.estimate.removedTicks / S, 3);
    const tight = await renderProject(ffmpeg, { project: applied.project, output: path.join(work, "tight.mp4"), settings: preset.settings });
    expect(tight.validation.ok, JSON.stringify(tight.validation.checks)).toBe(true);

    const undone = await store.undo(project.id);
    expect(projectDuration(undone!.project)).toBe(8 * S);

    // Asset helpers
    const sheet = await contactSheet(ffmpeg, talk, path.join(work, "sheet.jpg"), { columns: 3, rows: 2, tileHeight: 120 });
    expect(sheet.times).toHaveLength(6);
    expect(statSync(await waveform(ffmpeg, talk, path.join(work, "wave.png"), { width: 800, height: 120 })).size).toBeGreaterThan(500);
  });
  it("detects beats and measures audio quality", async () => {
    const now = new Date().toISOString();
    const beat = await buildAsset(ffmpeg, path.join(fixtures, "beat.wav"), { id: randomId("asset"), now, maxBytes: 1e12 });
    const out = await detectBeats(ffmpeg, beat, { minBpm: 50, maxBpm: 220 });
    expect(out.summary.bpm as number).toBeCloseTo(128, 0);
    // Beats every 60/128 s from 0, each within 35 ms.
    const period = 60 / 128;
    for (const seg of out.segments) {
      const t = seg.start / S;
      expect(Math.abs(t - Math.round(t / period) * period)).toBeLessThan(0.035);
    }
    expect(out.segments.length).toBeGreaterThan(22);

    const qa = await analyzeAudioQuality(ffmpeg, path.join(fixtures, "clipped.wav"), { sampleRate: 48000, channels: 1, targetLufs: -14, truePeakDb: -1, silenceDb: -50, minSilenceSeconds: 1 });
    expect(qa.durationSeconds).toBeCloseTo(6, 1);
    expect(qa.measured.clippedSamples).toBeGreaterThan(1000);
    expect(qa.measured.noiseFloorDbfs!).toBeLessThan(-38);
    expect(qa.measured.noiseFloorDbfs!).toBeGreaterThan(-52);
    const silence = qa.issues.find((i) => i.kind === "silence");
    expect(silence?.at?.[0]?.start).toBeCloseTo(4.5, 1);
    expect(qa.issues.find((i) => i.kind === "clipping")?.severity).toBe("error");
  });

  it("renders every available colour and audio effect", async () => {
    const caps = await ffmpeg.capabilities();
    const now = new Date().toISOString();
    const cast = await buildAsset(ffmpeg, path.join(fixtures, "cast.mp4"), { id: randomId("asset"), now, maxBytes: 1e12 });
    const talk = await buildAsset(ffmpeg, path.join(fixtures, "talk.mp4"), { id: randomId("asset"), now, maxBytes: 1e12 });
    const params: Record<string, Record<string, number | string>> = {
      exposure: { exposure: 0.5 },
      curves: { preset: "medium_contrast", red: "0/0 0.5/0.55 1/1" },
      color_balance: { highlights_blue: -0.2 },
      lift_gamma_gain: { lift: 0.05, gamma_b: 0.9, gain_r: 1.1 },
      equalizer: { low_gain: -4, mid_gain: 3, high_gain: 2 },
      low_pass: { frequency: 6000 },
      limiter: { ceiling: -2 },
      voice_enhance: { strength: 0.6 },
      channels: { mode: "swap" },
      pitch_shift: { semitones: -3 }
    };
    const usable = Object.keys(params).filter((id) => EFFECT_CATALOG.find((e) => e.id === id)!.requirements.ffmpegFilters.every((f) => caps.filters.has(f)));
    const project = await store.create({ name: "Effects", settings: { width: 640, height: 360, frameRate: { num: 30, den: 1 } } });
    const built = await store.mutate(project.id, "build", (p, tools) => {
      p.assets.push(cast, talk);
      const v = createTrack(p, tools.ctx, { kind: "video" });
      const a = createTrack(p, tools.ctx, { kind: "audio" });
      const picture = addClip(p, tools, { trackId: v.id, assetId: cast.id, start: 0, duration: 2 * S, audioEnabled: false });
      const sound = addClip(p, tools, { trackId: a.id, assetId: talk.id, start: 0, duration: 2 * S });
      for (const id of usable) {
        const category = EFFECT_CATALOG.find((e) => e.id === id)!.category;
        applyEffect(p, tools.ctx, category === "video" ? picture.id : sound.id, id, params[id]!);
      }
    });
    const result = await renderProject(ffmpeg, { project: built.project, output: path.join(work, "effects.mp4"), settings: { ...getPreset("youtube_1080p")!.settings, loudness: undefined } as never });
    expect(result.validation.ok, JSON.stringify(result.validation.checks)).toBe(true);
    // The grade changed the picture measurably (lift + exposure brighten the flat source).
    const plain = colorStats(await frameRgb(ffmpeg, path.join(fixtures, "cast.mp4"), 1));
    const graded = colorStats(await frameRgb(ffmpeg, result.output, 1));
    expect(graded.luma.mean).toBeGreaterThan(plain.luma.mean + 0.05);
    expect(usable.length).toBeGreaterThanOrEqual(8);
  });

  it("measures a range's loudness and a gain that reaches the target", async () => {
    const now = new Date().toISOString();
    const music = await buildAsset(ffmpeg, path.join(fixtures, "music.wav"), { id: randomId("asset"), now, maxBytes: 1e12 });
    const whole = await measureLoudness(ffmpeg, music);
    const range = await measureRangeLoudness(ffmpeg, music.path, { start: 0, duration: music.media.durationTicks });
    expect(range.integratedLufs).not.toBeNull();
    expect(Math.abs(range.integratedLufs! - Number(whole.summary.integratedLufs))).toBeLessThan(0.2);
    const part = await measureRangeLoudness(ffmpeg, music.path, { start: 2 * S, duration: 3 * S });
    expect(part.seconds).toBeCloseTo(3, 3);
    expect(part.integratedLufs).not.toBeNull();

    // Apply the gain as clip volume, render, and measure the result.
    const decision = loudnessGain({ measuredLufs: part.integratedLufs!, truePeakDbtp: part.truePeakDbtp, targetLufs: -20, ceilingDbtp: -1, maxGainDb: 18 });
    const project = await store.create({ name: "Levels", settings: { width: 640, height: 360, frameRate: { num: 25, den: 1 } } });
    const built = await store.mutate(project.id, "levels", (p, tools) => {
      p.assets.push(music);
      const a1 = createTrack(p, tools.ctx, { kind: "audio" });
      addClip(p, tools, { trackId: a1.id, assetId: music.id, start: 0, sourceIn: 2 * S, duration: 3 * S, volume: dbToGain(decision.gainDb) });
    });
    const wav = path.join(work, "levels.wav");
    const preset = getPreset("audio_wav")!;
    const out = await renderProject(ffmpeg, { project: built.project, output: wav, settings: { ...preset.settings, loudness: undefined } as typeof preset.settings });
    expect(out.validation.ok, JSON.stringify(out.validation.checks)).toBe(true);
    const after = await measureRangeLoudness(ffmpeg, wav, { start: 0, duration: 3 * S });
    expect(Math.abs(after.integratedLufs! - decision.resultLufs)).toBeLessThan(0.7);
  });

  it("renders previews in cached chunks and reuses only unchanged ones", async () => {
    const now = new Date().toISOString();
    const talk = await buildAsset(ffmpeg, path.join(fixtures, "talk.mp4"), { id: randomId("asset"), now, maxBytes: 1e12 });
    const broll = await buildAsset(ffmpeg, path.join(fixtures, "broll.mp4"), { id: randomId("asset"), now, maxBytes: 1e12 });
    const project = await store.create({ name: "Chunks", settings: { width: 640, height: 360, frameRate: { num: 25, den: 1 } } });
    const built = await store.mutate(project.id, "build", (p, tools) => {
      p.assets.push(talk, broll);
      const v1 = createTrack(p, tools.ctx, { kind: "video" });
      addClip(p, tools, { trackId: v1.id, assetId: talk.id, start: 0, duration: 6 * S });
      addClip(p, tools, { trackId: v1.id, assetId: broll.id, start: 6 * S, duration: 2 * S });
    });
    const cache = new RenderCache(path.join(work, "cache"), 1e9);
    const preset = getPreset("youtube_1080p")!;
    const settings = { ...preset.settings, quality: 28, hardware: "off" as const, audioBitrateKbps: 128 };
    delete (settings as { loudness?: unknown }).loudness;
    const first = await renderPreviewIncremental(ffmpeg, { project: built.project, output: path.join(work, "p1.mp4"), settings, previewHeight: 180, cache, chunkSeconds: 2 });
    expect(first.validation.ok, JSON.stringify(first.validation.checks)).toBe(true);
    expect(first.chunks).toMatchObject({ total: 4, reused: 0 });
    expect(first.durationSeconds).toBeCloseTo(8, 3);
    expect(first.validation.summary.video?.height).toBe(180);
    const again = await renderPreviewIncremental(ffmpeg, { project: built.project, output: path.join(work, "p2.mp4"), settings, previewHeight: 180, cache, chunkSeconds: 2 });
    expect(again.chunks.reused).toBe(4);
    expect(again.validation.ok).toBe(true);
    // Change only the last clip: only the last chunk is rendered again.
    const edited = await store.mutate(project.id, "fade", (p, tools) => {
      applyEffect(p, tools.ctx, p.tracks[0]!.clips[1]!.id, "color_adjust", { saturation: 0 });
    });
    const third = await renderPreviewIncremental(ffmpeg, { project: edited.project, output: path.join(work, "p3.mp4"), settings, previewHeight: 180, cache, chunkSeconds: 2 });
    expect(third.chunks.reused).toBe(3);
    expect(third.validation.ok, JSON.stringify(third.validation.checks)).toBe(true);
    // A range on the same grid reuses the chunks it covers.
    const part = await renderPreviewIncremental(ffmpeg, { project: edited.project, output: path.join(work, "p4.mp4"), settings, previewHeight: 180, cache, chunkSeconds: 2, range: { start: 2 * S, end: 6 * S } });
    expect(part.chunks).toMatchObject({ total: 2, reused: 2 });
    expect(part.durationSeconds).toBeCloseTo(4, 3);

    // Frames: a second identical request is served from the cache, byte for byte.
    const f1 = await renderFrame(ffmpeg, edited.project, 7 * S, path.join(work, "f1.png"), 180, undefined, undefined, cache);
    const f2 = await renderFrame(ffmpeg, edited.project, 7 * S, path.join(work, "f2.png"), 180, undefined, undefined, cache);
    expect([f1.cached, f2.cached]).toEqual([false, true]);
    expect(readFileSync(f2.output).equals(readFileSync(f1.output))).toBe(true);
    expect((await cache.usage()).entries).toBeGreaterThanOrEqual(6);
  });
});
