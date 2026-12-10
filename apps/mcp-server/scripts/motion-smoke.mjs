/**
 * End-to-end check of 0.5 motion: transitions, transform keyframes, masks,
 * camera shake, Ken Burns, speed ramps, motion tracking and following
 * reframes. Frames are rendered and measured (colour and position of known
 * test patterns), not just produced.
 *
 *   npm run build && npm run fixtures && npm run smoke:motion [-- --keep]
 */
import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport, getDefaultEnvironment } from "@modelcontextprotocol/client/stdio";

const root = path.resolve(import.meta.dirname, "../../..");
const fixtures = path.join(root, "fixtures", "generated");
for (const f of ["moving.mp4", "soft.mp4", "wide.mp4"]) {
  if (!existsSync(path.join(fixtures, f))) {
    console.error(`Fixture ${f} missing: run \`npm run fixtures\` first.`);
    process.exit(1);
  }
}
const work = realpathSync(mkdtempSync(path.join(tmpdir(), "vs-motion-smoke-")));
const keep = process.argv.includes("--keep");
let localConfig = {};
try {
  localConfig = JSON.parse(readFileSync(path.join(root, "video-studio.config.json"), "utf8"));
} catch {
  // optional
}
const ffmpegBin = process.env.VIDEO_STUDIO_FFMPEG ?? localConfig.ffmpegPath ?? "ffmpeg";
// A plain red square to follow and animate.
execFileSync(ffmpegBin, ["-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "color=c=red:s=200x200:d=1", "-frames:v", "1", path.join(work, "red.png")]);

const client = new Client({ name: "video-studio-motion-smoke", version: "1.0.0" });
await client.connect(
  new StdioClientTransport({
    command: process.execPath,
    args: [path.join(root, "apps/mcp-server/dist/index.js")],
    env: {
      ...getDefaultEnvironment(),
      ...(process.env.VIDEO_STUDIO_FFMPEG ? { VIDEO_STUDIO_FFMPEG: process.env.VIDEO_STUDIO_FFMPEG } : {}),
      VIDEO_STUDIO_ROOTS: [fixtures, work].join(path.delimiter),
      VIDEO_STUDIO_DATA_DIR: path.join(work, "data"),
      VIDEO_STUDIO_LOG_LEVEL: "warn"
    },
    stderr: "inherit"
  })
);

let step = 0;
async function call(name, args = {}, { expectError = false, match } = {}) {
  step++;
  const started = Date.now();
  const res = await client.callTool({ name, arguments: args });
  const text = res.content.filter((c) => c.type === "text").map((c) => c.text).join("\n");
  if (expectError) {
    assert.equal(res.isError, true, `${name} should have failed but returned: ${text.slice(0, 400)}`);
    if (match) assert.match(text, match, `${name} failed for the wrong reason: ${text.slice(0, 400)}`);
  } else {
    assert.ok(!res.isError, `${name} failed: ${text.slice(0, 1500)}`);
  }
  console.error(`${String(step).padStart(2)}. ${name}${expectError ? " (expected error)" : ""} ${Date.now() - started}ms`);
  return { data: res.structuredContent, text, content: res.content };
}
const job = async (name, args) => {
  const r = await call(name, { ...args, wait_seconds: 55 });
  assert.equal(r.data.status, "succeeded", `${name}: ${r.text.slice(0, 3000)}`);
  return { result: r.data.result, content: r.content };
};

/** A frame as a GW x GH grid of {y, u, v} cell means. */
const GW = 64;
const GH = 36;
function grid(file) {
  const raw = execFileSync(ffmpegBin, ["-hide_banner", "-loglevel", "error", "-i", file, "-vf", `scale=${GW}:${GH}:flags=area,format=yuv444p`, "-f", "rawvideo", "pipe:1"]);
  const at = (x, y) => ({ y: raw[y * GW + x], u: raw[GW * GH + y * GW + x], v: raw[2 * GW * GH + y * GW + x] });
  return { at };
}
/** Mean chroma distance from grey over a region given in fractions of the frame. */
function chroma(g, x0, y0, x1, y1) {
  let sum = 0;
  let n = 0;
  for (let y = Math.floor(y0 * GH); y < Math.ceil(y1 * GH); y++) {
    for (let x = Math.floor(x0 * GW); x < Math.ceil(x1 * GW); x++) {
      const p = g.at(x, y);
      sum += Math.abs(p.u - 128) + Math.abs(p.v - 128);
      n++;
    }
  }
  return sum / n;
}
function meanLuma(g, x0, y0, x1, y1) {
  let sum = 0;
  let n = 0;
  for (let y = Math.floor(y0 * GH); y < Math.ceil(y1 * GH); y++) {
    for (let x = Math.floor(x0 * GW); x < Math.ceil(x1 * GW); x++) {
      sum += g.at(x, y).y;
      n++;
    }
  }
  return sum / n;
}
/** Centroid (fractions) and strength of strongly red cells. */
function redSpot(g) {
  let sx = 0;
  let sy = 0;
  let n = 0;
  let strength = 0;
  for (let y = 0; y < GH; y++) {
    for (let x = 0; x < GW; x++) {
      const p = g.at(x, y);
      const r = p.v - 128 - Math.abs(p.u - 128) * 0.3;
      strength = Math.max(strength, p.v - 128);
      if (r > 40) {
        sx += x + 0.5;
        sy += y + 0.5;
        n++;
      }
    }
  }
  return n ? { x: sx / n / GW, y: sy / n / GH, cells: n, strength } : { cells: 0, strength };
}
const frame = async (project_id, at, height = 360) => grid((await call("render_frame", { project_id, at, height, format: "png", include_image: false })).data.path);

try {
  const P = (await call("create_project", { name: "Motion smoke", width: 1280, height: 720, frame_rate: 30 })).data.project_id;
  const imp = await call("import_media", { project_id: P, paths: [path.join(fixtures, "moving.mp4"), path.join(fixtures, "soft.mp4"), path.join(work, "red.png")] });
  const A = Object.fromEntries(imp.data.imported.map((a) => [a.name.split(".")[0], a.asset_id]));
  const V1 = (await call("create_track", { project_id: P, kind: "video", name: "V1" })).data.track.track_id;
  const clip = async (track, asset, start, source_in, duration, extra = {}) => (await call("add_clip", { project_id: P, track_id: track, asset_id: asset, start, source_in, duration, ...extra })).data.clip.clip_id;

  // --- Transitions: grey moving.mp4 (with a 3 s handle) into colourful soft.mp4 at 3 s.
  await clip(V1, A.moving, 0, 0, 3);
  const B = await clip(V1, A.soft, 3, 0, 3);
  const topBand = (g) => ({ left: chroma(g, 0.02, 0.02, 0.45, 0.3), right: chroma(g, 0.55, 0.02, 0.98, 0.3) });
  const transition = async (type, at) => {
    await call("add_transition", { project_id: P, clip_id: B, type, duration: 1 });
    return frame(P, at);
  };
  let g = await transition("wipe_right", 3.5);
  let band = topBand(g);
  assert.ok(band.left > 20 && band.right < 8, `wipe_right half way: new clip on the left only ${JSON.stringify(band)}`);
  g = await transition("slide_left", 3.25);
  band = topBand(g);
  assert.ok(band.right > 20 && band.left < 8, `slide_left a quarter in: new clip entering from the right ${JSON.stringify(band)}`);
  g = await transition("push_left", 3.5);
  band = topBand(g);
  assert.ok(band.right > 20 && band.left < 8, `push_left half way ${JSON.stringify(band)}`);
  g = await transition("push_right", 3.5);
  band = topBand(g);
  assert.ok(band.left > 20 && band.right < 8, `push_right half way ${JSON.stringify(band)}`);
  g = await transition("dip_to_white", 3.0);
  assert.ok(meanLuma(g, 0, 0, 1, 1) > 225, `dip_to_white at the cut is white: ${meanLuma(g, 0, 0, 1, 1)}`);
  g = await transition("circle_open", 3.85);
  assert.ok(chroma(g, 0.4, 0.4, 0.6, 0.6) > 20, "circle_open near its end shows the new clip in the centre");
  for (const type of ["zoom", "radial", "circle_close", "wipe_up", "slide_down"]) await transition(type, 3.5);
  await call("add_transition", { project_id: P, clip_id: B, type: "cross_dissolve", duration: 1 });
  await job("render_segment", { project_id: P, start: 2.5, end: 4.5 });

  // --- Keyframed transform on a red square: moves right, grows, fades in.
  const V2 = (await call("create_track", { project_id: P, kind: "video", name: "V2" })).data.track.track_id;
  const R = await clip(V2, A.red, 0, 0, 6, { transform: { fit: "none" } });
  await call("add_keyframe", { project_id: P, clip_id: R, property: "offset_x", at: 0, value: -400, interpolation: "ease_in_out" });
  await call("add_keyframe", { project_id: P, clip_id: R, property: "offset_x", at: 5, value: 400 });
  await call("add_keyframe", { project_id: P, clip_id: R, property: "scale", at: 0, value: 0.5 });
  await call("add_keyframe", { project_id: P, clip_id: R, property: "scale", at: 5, value: 1 });
  await call("add_keyframe", { project_id: P, clip_id: R, property: "opacity", at: 0, value: 0 });
  await call("add_keyframe", { project_id: P, clip_id: R, property: "opacity", at: 1, value: 1 });
  await call("add_keyframe", { project_id: P, clip_id: R, property: "opacity", at: 0, value: 2 }, { expectError: true, match: /between 0 and 1/ });
  // Hide the colourful clips underneath (test patterns contain red) while measuring.
  await call("update_track", { project_id: P, track_id: V1, hidden: true });
  const early = redSpot(await frame(P, 0.25));
  const mid = redSpot(await frame(P, 2.5));
  const late = redSpot(await frame(P, 5.5));
  await call("update_track", { project_id: P, track_id: V1, hidden: false });
  console.error(`   red square: x ${early.x?.toFixed(3)} → ${mid.x?.toFixed(3)} → ${late.x?.toFixed(3)}, cells ${early.cells} → ${mid.cells} → ${late.cells}, strength ${early.strength} → ${mid.strength}`);
  // Expected centres: 0.5 + offset/1280: −400 → 0.1875, eased half way 0 → 0.5, +400 → 0.8125.
  assert.ok(Math.abs(mid.x - 0.5) < 0.03 && Math.abs(late.x - 0.8125) < 0.03, "offset keyframes move the square");
  assert.ok(late.cells > mid.cells * 1.4, "scale keyframes grow it");
  assert.ok(early.strength < mid.strength * 0.6, "opacity keyframes fade it in");

  // --- Mask and shake on the colourful clip.
  const masked = await clip(V2, A.soft, 7, 0, 3);
  await call("apply_effect", { project_id: P, clip_id: masked, effect: "mask", params: { shape: "ellipse", x: 0.25, y: 0.25, width: 0.5, height: 0.5, feather: 0.02 } });
  g = await frame(P, 8);
  assert.ok(chroma(g, 0.42, 0.42, 0.58, 0.58) > 20, "inside the ellipse: the clip");
  assert.ok(meanLuma(g, 0, 0, 0.12, 0.12) < 20 && chroma(g, 0, 0, 0.12, 0.12) < 5, "outside the ellipse: the black canvas");
  await call("apply_effect", { project_id: P, clip_id: masked, effect: "camera_shake", params: { amplitude: 20, frequency: 3 } });
  await frame(P, 8.1);
  await call("apply_effect", { project_id: P, clip_id: masked, effect: "glitch" }, { expectError: true, match: /planned/ });

  // --- Ken Burns.
  const kb = await call("animate_clip", { project_id: P, clip_id: B, motion: "pan_left", amount: 0.2 });
  assert.ok(Array.isArray(kb.data.offset_x) && kb.data.offset_x[0] < kb.data.offset_x[1], JSON.stringify(kb.data));
  await call("animate_clip", { project_id: P, clip_id: B, motion: "zoom_in", amount: 0.1 });
  const tl = (await call("get_timeline", { project_id: P })).data;
  const bView = tl.tracks.flatMap((t) => t.clips).find((c) => c.clip_id === B);
  assert.equal(bView.keyframes.filter((k) => k.property === "scale").length, 2, JSON.stringify(bView.keyframes));
  assert.equal(bView.keyframes.filter((k) => k.property === "offset_x").length, 0, "zoom replaces the pan");

  // --- Speed ramp.
  const P2 = (await call("create_project", { name: "Ramp", width: 1280, height: 720, frame_rate: 30 })).data.project_id;
  const w = (await call("import_media", { project_id: P2, paths: [path.join(fixtures, "wide.mp4")] })).data.imported[0].asset_id;
  const T2 = (await call("create_track", { project_id: P2, kind: "video", name: "V1" })).data.track.track_id;
  const W = (await call("add_clip", { project_id: P2, track_id: T2, asset_id: w, start: 0, source_in: 0, duration: 6 })).data.clip.clip_id;
  const ramp = (await call("speed_ramp", { project_id: P2, clip_id: W, start: 2, length: 2, to_speed: 3, steps: 8 })).data;
  const end = ramp.pieces[ramp.pieces.length - 1].end;
  console.error(`   ramp: ${ramp.pieces.length} pieces, speeds ${ramp.pieces.map((p) => p.speed).join(" ")}, ends at ${end}s`);
  // 2 s at 1x, 2 s of source at about 2x on average (≈1 s), 2 s of source at 3x (≈0.67 s).
  assert.ok(Math.abs(end - 3.67) < 0.12, `ramped duration ${end}`);
  assert.ok(ramp.pieces[1].speed < ramp.pieces[ramp.pieces.length - 2].speed, "speeds rise through the ramp");
  const rendered = await job("render_video", { project_id: P2, preset: "youtube_1080p" });
  const renderedSeconds = rendered.result.duration_seconds;
  assert.ok(Math.abs(renderedSeconds - end) < 0.1, JSON.stringify(rendered.result).slice(0, 800));

  // --- Motion tracking: follow the colour-bar patch, and attach the red square to it.
  const P3 = (await call("create_project", { name: "Track", width: 1280, height: 720, frame_rate: 30 })).data.project_id;
  const imp3 = (await call("import_media", { project_id: P3, paths: [path.join(fixtures, "moving.mp4"), path.join(work, "red.png")] })).data.imported;
  const T3 = (await call("create_track", { project_id: P3, kind: "video", name: "V1" })).data.track.track_id;
  const T3b = (await call("create_track", { project_id: P3, kind: "video", name: "V2" })).data.track.track_id;
  const M = (await call("add_clip", { project_id: P3, track_id: T3, asset_id: imp3[0].asset_id, start: 0, source_in: 0, duration: 6 })).data.clip.clip_id;
  const S = (await call("add_clip", { project_id: P3, track_id: T3b, asset_id: imp3[1].asset_id, start: 0, source_in: 0, duration: 6, transform: { fit: "none", scale: 0.3, offset_x: -330, offset_y: 52 } })).data.clip.clip_id;
  // Patch at t = 1: x = 60 + 170, y = 300 + 60 sin(pi/3); 160x120.
  const boxAt1 = { x: 230, y: 300 + 60 * Math.sin(Math.PI / 3), width: 160, height: 120 };
  const tracked = await job("track_motion", { project_id: P3, clip_id: M, at: 1, box: boxAt1, attach_clip_id: S });
  const tr = tracked.result;
  console.error(`   tracked ${tr.samples} samples ${tr.tracked_from}–${tr.tracked_to}s, mean confidence ${tr.mean_confidence}, keyframes ${JSON.stringify(tr.attached?.keyframes)}`);
  assert.ok(tr.samples >= 85 && tr.tracked_from <= 0.07 && tr.tracked_to >= 5.85, JSON.stringify(tr));
  assert.ok(!tr.lost_forward_at && !tr.lost_backward_at, "the patch stays trackable");
  assert.ok(tracked.content.some((c) => c.type === "image"), "track sheet returned");
  const analysis = (await call("get_analysis", { project_id: P3, analysis_id: tr.analysis_id })).data;
  const segs = analysis.segments ?? analysis.analysis?.segments;
  const at5 = segs.reduce((best, s) => (Math.abs(s.start - 5) < Math.abs(best.start - 5) ? s : best), segs[0]);
  const expectX = 60 + 170 * at5.start;
  const expectY = 300 + 60 * Math.sin((Math.PI * at5.start) / 3);
  assert.ok(Math.abs(at5.box.x - expectX) <= 4 && Math.abs(at5.box.y - expectY) <= 4, `box at ${at5.start}s: ${JSON.stringify(at5.box)} vs ${expectX.toFixed(1)}, ${expectY.toFixed(1)}`);
  // The red square started centred; it should now move by the patch's travel.
  await call("update_track", { project_id: P3, track_id: T3, hidden: true });
  const s1 = redSpot(await frame(P3, 1));
  const s5 = redSpot(await frame(P3, 5));
  await call("update_track", { project_id: P3, track_id: T3, hidden: false });
  console.error(`   attached square: x ${(s1.x * 1280).toFixed(0)} → ${(s5.x * 1280).toFixed(0)} px (patch moved ${170 * 4} px)`);
  assert.ok(Math.abs((s5.x - s1.x) * 1280 - 680) < 30, "attached clip follows the patch");
  await call("track_motion", { project_id: P3, clip_id: S, box: { x: 600, y: 300, width: 50, height: 50 } }, { expectError: true, match: /still image/ });

  // --- Following reframe: the patch crosses the frame, the vertical crop should follow it.
  const RF = await job("reframe_video", { project_id: P3, aspect: "9:16", motion: "follow" });
  const shot = RF.result.shots[0];
  console.error(`   follow reframe: ${JSON.stringify(shot.follows)}`);
  assert.ok(shot.follows && shot.follows.keyframes >= 2 && shot.follows.offset_x_range[1] - shot.follows.offset_x_range[0] > 300, JSON.stringify(RF.result.shots));
  for (const t of [0.5, 5.5]) {
    const v = await frame(RF.result.project_id, t, 640);
    // The colour bars should be inside the vertical frame at both ends of their journey.
    let best = 0;
    for (let x = 0; x < 0.8; x += 0.1) best = Math.max(best, chroma(v, x, 0.3, x + 0.2, 0.7));
    assert.ok(best > 25, `bars visible in the vertical frame at ${t}s (${best.toFixed(1)})`);
  }

  console.error(`\nMotion smoke test passed (${step} tool calls). Work dir: ${work}`);
} finally {
  await client.close();
  if (!keep) rmSync(work, { recursive: true, force: true });
}
