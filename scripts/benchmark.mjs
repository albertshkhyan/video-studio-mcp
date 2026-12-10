#!/usr/bin/env node
/**
 * Rendering and analysis benchmark on real media files.
 *
 *   npm run bench                         # fixtures plus a generated 1080p clip
 *   npm run bench -- --media a.mp4,b.mov  # your own footage (read only)
 *   npm run bench -- --seconds 120 --out results.json
 *
 * It builds a timeline (clips with dissolves, a logo overlay, a colour effect
 * and music), then times: probing, analyses, frame renders (cold and cached),
 * previews (one pass, chunked cold, chunked after one edit, chunked warm) and
 * full 1080p exports with the hardware encoder and on the CPU. Every render is
 * validated with ffprobe; a failed validation fails the benchmark.
 * Nothing outside a temporary folder is written, and source media is only read.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ProjectStore, loadConfig } from "@video-studio/core";
import {
  Ffmpeg,
  RenderCache,
  buildAsset,
  detectScenes,
  detectSilence,
  getPreset,
  measureLoudness,
  renderFrame,
  renderPreviewIncremental,
  renderProject
} from "@video-studio/media-engine";
import { TICKS_PER_SECOND } from "@video-studio/project-schema";
import { addClip, addTransition, applyEffect, createTrack, projectDuration, randomId } from "@video-studio/timeline";

const S = TICKS_PER_SECOND;
const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const fixtures = path.join(root, "fixtures", "generated");
const arg = (name) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : undefined;
};
const seconds = Number(arg("seconds") ?? 60);
const outFile = arg("out");
const keep = process.argv.includes("--keep");
const userMedia = arg("media")?.split(",").map((p) => path.resolve(p));

if (!existsSync(path.join(fixtures, "talk.mp4"))) {
  if (spawnSync("node", [path.join(root, "scripts", "generate-fixtures.mjs")], { stdio: "inherit" }).status !== 0) process.exit(1);
}
const work = realpathSync(mkdtempSync(path.join(os.tmpdir(), "vs-bench-")));
const ffmpegBin = process.env.VIDEO_STUDIO_FFMPEG ?? "ffmpeg";

// A 1080p, 30 fps clip with stereo audio, so the export numbers mean something.
const big = path.join(work, "bench-1080p.mp4");
if (!userMedia) {
  const r = spawnSync(ffmpegBin, ["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "testsrc2=size=1920x1080:rate=30:duration=20", "-f", "lavfi", "-i", "sine=frequency=330:sample_rate=48000:duration=20", "-ac", "2", "-c:v", "libx264", "-preset", "veryfast", "-crf", "20", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", big], { stdio: "inherit" });
  if (r.status !== 0) process.exit(1);
}
const roots = [fixtures, work, ...(userMedia ? userMedia.map((p) => path.dirname(p)) : [])];
const config = loadConfig({ env: { VIDEO_STUDIO_ROOTS: roots.join(path.delimiter), VIDEO_STUDIO_DATA_DIR: path.join(work, "data"), ...(process.env.VIDEO_STUDIO_FFMPEG ? { VIDEO_STUDIO_FFMPEG: process.env.VIDEO_STUDIO_FFMPEG } : {}) }, cwd: root });
const ffmpeg = new Ffmpeg(config);
const store = new ProjectStore(path.join(work, "data", "projects"), 50);
const caps = await ffmpeg.capabilities();
const results = [];

async function time(name, work, info = {}) {
  const started = performance.now();
  const value = await work();
  const ms = performance.now() - started;
  const extra = typeof info === "function" ? info(value, ms) : info;
  results.push({ name, ms: Math.round(ms), ...extra });
  process.stderr.write(`  ${name.padEnd(46)} ${(ms / 1000).toFixed(2).padStart(7)} s${extra.realtime ? `  ${extra.realtime}x realtime` : ""}${extra.note ? `  (${extra.note})` : ""}\n`);
  return value;
}
const realtime = (mediaSeconds, ms) => Math.round((mediaSeconds / (ms / 1000)) * 10) / 10;
const check = (r, label) => {
  if (!r.validation.ok) throw new Error(`${label} failed validation: ${JSON.stringify(r.validation.checks.filter((c) => c.status !== "pass"))}`);
  return r;
};

try {
  console.error(`Benchmark: ${os.cpus()[0]?.model ?? "cpu"} x${os.cpus().length}, ${Math.round(os.totalmem() / 2 ** 30)} GB, ${os.platform()} ${os.arch()}, FFmpeg ${caps.ffmpegVersion}, hardware encoders: ${caps.hardwareEncoders.join(", ") || "none"}`);
  const now = new Date().toISOString();
  const files = userMedia ?? [big, path.join(fixtures, "talk.mp4"), path.join(fixtures, "broll.mp4"), path.join(fixtures, "cast.mp4")];
  const assets = [];
  for (const f of files) assets.push(await time(`probe + fingerprint ${path.basename(f)}`, () => buildAsset(ffmpeg, f, { id: randomId("asset"), now, maxBytes: 1e13 })));
  const logo = await buildAsset(ffmpeg, path.join(fixtures, "logo.png"), { id: randomId("asset"), now, maxBytes: 1e12 });
  const music = await buildAsset(ffmpeg, path.join(fixtures, "music.wav"), { id: randomId("asset"), now, maxBytes: 1e12 });
  const video = assets.filter((a) => a.media.hasVideo && a.kind === "video");
  if (video.length === 0) throw new Error("No video among the media.");

  const first = video[0];
  const firstSeconds = first.media.durationTicks / S;
  await time(`silence detection (${firstSeconds.toFixed(0)} s)`, () => (first.media.hasAudio ? detectSilence(ffmpeg, first, { noiseDb: -35, minDurationSeconds: 0.5 }) : null), (_, ms) => ({ realtime: realtime(firstSeconds, ms) }));
  await time(`scene detection (${firstSeconds.toFixed(0)} s)`, () => detectScenes(ffmpeg, first, { threshold: 10 }), (_, ms) => ({ realtime: realtime(firstSeconds, ms) }));
  if (first.media.hasAudio) await time(`loudness EBU R128 (${firstSeconds.toFixed(0)} s)`, () => measureLoudness(ffmpeg, first), (_, ms) => ({ realtime: realtime(firstSeconds, ms) }));

  // Timeline: cycle the clips (4 s each, dissolves), logo overlay, colour effect, music bed.
  const project = await store.create({ name: "Benchmark", settings: { width: 1920, height: 1080, frameRate: { num: 30, den: 1 } } });
  const built = await store.mutate(project.id, "build", (p, tools) => {
    p.assets.push(...assets, logo, music);
    const v1 = createTrack(p, tools.ctx, { kind: "video" });
    const v2 = createTrack(p, tools.ctx, { kind: "video", name: "Overlay" });
    const a1 = createTrack(p, tools.ctx, { kind: "audio", name: "Music" });
    let t = 0;
    let i = 0;
    while (t < seconds * S) {
      const asset = video[i % video.length];
      // Leave 0.5 s of unused source after each clip: dissolves need it.
      const len = Math.min(4 * S, asset.media.durationTicks - S / 2, seconds * S - t);
      if (len < S) break;
      const clip = addClip(p, tools, { trackId: v1.id, assetId: asset.id, start: t, sourceIn: 0, duration: len });
      if (i > 0 && i % 3 === 0) addTransition(p, clip.id, "cross_dissolve", S / 2);
      if (i % 4 === 1) applyEffect(p, tools.ctx, clip.id, "color_adjust", { saturation: 1.3, contrast: 1.1 });
      t += len;
      i++;
    }
    addClip(p, tools, { trackId: v2.id, assetId: logo.id, start: 0, duration: Math.min(t, 10 * S), transform: { scale: 0.2, offsetX: 760, offsetY: -420 } });
    for (let m = 0; m < t; m += music.media.durationTicks) addClip(p, tools, { trackId: a1.id, assetId: music.id, start: m, duration: Math.min(music.media.durationTicks, t - m), volume: 0.3 });
  });
  const tl = built.project;
  const tlSeconds = projectDuration(tl) / S;
  console.error(`  timeline: ${tlSeconds.toFixed(1)} s, ${tl.tracks[0].clips.length} clips, 1920x1080 at 30 fps`);

  const cache = new RenderCache(path.join(work, "cache"), 4 * 2 ** 30);
  const times = [0.5, tlSeconds * 0.25, tlSeconds * 0.5, tlSeconds * 0.75, tlSeconds - 1].map((x) => Math.round(x * S));
  await time("5 frames at 540p, cold", async () => { for (const [i, at] of times.entries()) await renderFrame(ffmpeg, tl, at, path.join(work, `fc${i}.jpg`), 540, undefined, undefined, cache); });
  await time("5 frames at 540p, cached", async () => { for (const [i, at] of times.entries()) await renderFrame(ffmpeg, tl, at, path.join(work, `fw${i}.jpg`), 540, undefined, undefined, cache); });

  const previewSettings = { container: "mp4", videoCodec: "h264", audioCodec: "aac", quality: 28, audioBitrateKbps: 128, hardware: "auto" };
  await time("preview 360p, one pass", async () => check(await renderProject(ffmpeg, { project: tl, output: path.join(work, "pv-once.mp4"), settings: previewSettings, previewHeight: 360 }), "preview"), (r) => ({ realtime: realtime(tlSeconds, r.elapsedMs) }));
  await time("preview 360p, chunked, cold", async () => check(await renderPreviewIncremental(ffmpeg, { project: tl, output: path.join(work, "pv-cold.mp4"), settings: previewSettings, previewHeight: 360, cache, chunkSeconds: 10 }), "preview"), (r) => ({ realtime: realtime(tlSeconds, r.elapsedMs), note: `${r.chunks.total} chunks` }));
  const edited = (await store.mutate(project.id, "edit", (p, tools) => applyEffect(p, tools.ctx, p.tracks[0].clips.at(-2).id, "color_adjust", { saturation: 0 }))).project;
  await time("preview 360p, chunked, after one edit", async () => check(await renderPreviewIncremental(ffmpeg, { project: edited, output: path.join(work, "pv-edit.mp4"), settings: previewSettings, previewHeight: 360, cache, chunkSeconds: 10 }), "preview"), (r) => ({ realtime: realtime(tlSeconds, r.elapsedMs), note: `${r.chunks.total - r.chunks.reused} of ${r.chunks.total} chunks rendered` }));
  await time("preview 360p, chunked, unchanged", async () => check(await renderPreviewIncremental(ffmpeg, { project: edited, output: path.join(work, "pv-warm.mp4"), settings: previewSettings, previewHeight: 360, cache, chunkSeconds: 10 }), "preview"), (r) => ({ realtime: realtime(tlSeconds, r.elapsedMs), note: `${r.chunks.reused} of ${r.chunks.total} chunks reused` }));

  const preset = getPreset("youtube_1080p").settings;
  if (caps.hardwareEncoders.length) {
    await time("export 1080p H.264, hardware encoder", async () => check(await renderProject(ffmpeg, { project: edited, output: path.join(work, "ex-hw.mp4"), settings: { ...preset, hardware: "auto" } }), "export"), (r) => ({ realtime: realtime(tlSeconds, r.elapsedMs), note: r.encoder.video }));
  }
  await time("export 1080p H.264, CPU (libx264 medium)", async () => check(await renderProject(ffmpeg, { project: edited, output: path.join(work, "ex-cpu.mp4"), settings: { ...preset, hardware: "off" } }), "export"), (r) => ({ realtime: realtime(tlSeconds, r.elapsedMs), note: r.encoder.video }));

  const report = {
    date: now,
    machine: { cpu: os.cpus()[0]?.model, cores: os.cpus().length, memory_gb: Math.round(os.totalmem() / 2 ** 30), platform: `${os.platform()} ${os.arch()}` },
    ffmpeg: caps.ffmpegVersion,
    timeline_seconds: Math.round(tlSeconds * 10) / 10,
    media: userMedia ? "user media" : "fixtures + generated 1080p clip",
    results
  };
  if (outFile) writeFileSync(outFile, JSON.stringify(report, null, 2));
  console.error(`\nBenchmark finished.${outFile ? ` Results: ${outFile}` : ""}`);
} finally {
  if (!keep) rmSync(work, { recursive: true, force: true });
  else console.error(`Work dir: ${work}`);
}
