/**
 * End-to-end check of 0.5 interchange: GIF, PNG-sequence and transparent
 * exports, proxies, image-sequence import and OpenTimelineIO export/import.
 * Outputs are probed and frames measured, not just produced.
 *
 *   npm run build && npm run fixtures && npm run smoke:interchange [-- --keep]
 */
import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport, getDefaultEnvironment } from "@modelcontextprotocol/client/stdio";

const root = path.resolve(import.meta.dirname, "../../..");
const fixtures = path.join(root, "fixtures", "generated");
for (const f of ["soft.mp4", "moving.mp4", "talk.mp4"]) {
  if (!existsSync(path.join(fixtures, f))) {
    console.error(`Fixture ${f} missing: run \`npm run fixtures\` first.`);
    process.exit(1);
  }
}
const work = realpathSync(mkdtempSync(path.join(tmpdir(), "vs-interchange-smoke-")));
const keep = process.argv.includes("--keep");
let localConfig = {};
try {
  localConfig = JSON.parse(readFileSync(path.join(root, "video-studio.config.json"), "utf8"));
} catch {
  // optional
}
const ffmpegBin = process.env.VIDEO_STUDIO_FFMPEG ?? localConfig.ffmpegPath ?? "ffmpeg";
const ffprobeBin = process.env.VIDEO_STUDIO_FFPROBE ?? localConfig.ffprobePath ?? "ffprobe";
const ff = (...args) => execFileSync(ffmpegBin, ["-hide_banner", "-loglevel", "error", ...args]);
const probe = (file) => JSON.parse(execFileSync(ffprobeBin, ["-v", "error", "-show_streams", "-show_format", "-of", "json", file], { encoding: "utf8" }));

// A 2 s, 24 fps RGBA sequence whose right half is transparent, in a folder
// whose name contains "%" (must not be read as a pattern).
const seqDir = path.join(work, "100% renders");
mkdirSync(seqDir);
ff("-f", "lavfi", "-i", "testsrc2=s=320x240:r=24:d=2", "-vf", "format=rgba,geq=r='r(X,Y)':g='g(X,Y)':b='b(X,Y)':a='if(lt(X,160),255,0)'", "-start_number", "1", path.join(seqDir.replaceAll("%", "%%"), "shot_%04d.png"));
// A shorter one with frame 5 missing.
const gapDir = path.join(work, "gap");
mkdirSync(gapDir);
ff("-f", "lavfi", "-i", "color=c=blue:s=64x64:r=24:d=0.5", "-start_number", "1", path.join(gapDir, "g_%03d.png"));
rmSync(path.join(gapDir, "g_005.png"));
ff("-f", "lavfi", "-i", "color=c=red:s=200x200:d=1", "-frames:v", "1", path.join(work, "red.png"));

const client = new Client({ name: "video-studio-interchange-smoke", version: "1.0.0" });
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
  return { ...r.data, result: r.data.result };
};

const GW = 64;
const GH = 36;
function grid(file, filter = "") {
  // FFmpeg's own VP9 decoder drops WebM alpha; libvpx keeps it.
  const decoder = file.endsWith(".webm") ? ["-c:v", "libvpx-vp9"] : [];
  const raw = execFileSync(ffmpegBin, ["-hide_banner", "-loglevel", "error", ...decoder, "-i", file, "-frames:v", "1", "-vf", `${filter}scale=${GW}:${GH}:flags=area,format=yuv444p`, "-f", "rawvideo", "pipe:1"]);
  return { at: (x, y) => ({ y: raw[y * GW + x], u: raw[GW * GH + y * GW + x], v: raw[2 * GW * GH + y * GW + x] }) };
}
function region(g, x0, y0, x1, y1, f) {
  let sum = 0;
  let n = 0;
  for (let y = Math.floor(y0 * GH); y < Math.ceil(y1 * GH); y++) {
    for (let x = Math.floor(x0 * GW); x < Math.ceil(x1 * GW); x++) {
      sum += f(g.at(x, y));
      n++;
    }
  }
  return sum / n;
}
const chroma = (g, ...r) => region(g, ...r, (p) => Math.abs(p.u - 128) + Math.abs(p.v - 128));
const luma = (g, ...r) => region(g, ...r, (p) => p.y);
const frameFile = async (project_id, at, extra = {}) => (await call("render_frame", { project_id, at, format: "png", include_image: false, ...extra })).data;

try {
  // --- A small edit to export in every format.
  const P = (await call("create_project", { name: "Interchange", width: 1280, height: 720, frame_rate: 30 })).data.project_id;
  const imp = await call("import_media", { project_id: P, paths: [path.join(fixtures, "soft.mp4"), path.join(fixtures, "moving.mp4"), path.join(fixtures, "talk.mp4"), path.join(work, "red.png")] });
  const A = Object.fromEntries(imp.data.imported.map((a) => [a.name.split(".")[0], a.asset_id]));
  const V1 = (await call("create_track", { project_id: P, kind: "video", name: "V1" })).data.track.track_id;
  const A1 = (await call("create_track", { project_id: P, kind: "audio", name: "Voice" })).data.track.track_id;
  const add = async (track, asset, start, source_in, duration, extra = {}, project_id = P) =>
    (await call("add_clip", { project_id, track_id: track, asset_id: asset, start, source_in, duration, ...extra })).data.clip.clip_id;
  await add(V1, A.soft, 0, 0, 3);
  const M = await add(V1, A.moving, 3, 0, 3, { transform: { scale: 1.2 } });
  await call("add_transition", { project_id: P, clip_id: M, type: "wipe_left", duration: 0.5 });
  await call("set_clip_speed", { project_id: P, clip_id: M, speed: 1.5 });
  await add(A1, A.talk, 0.5, 1, 4);
  await call("add_marker", { project_id: P, at: 2, label: "Chapter", color: "blue", note: "check" });

  // --- GIF: palette-optimised, small, the requested rate.
  const gif = await job("render_video", { project_id: P, preset: "gif", start: 0, end: 2 });
  assert.equal(gif.result.validation.ok, true, JSON.stringify(gif.result.validation));
  const gp = probe(gif.output).streams[0];
  assert.equal(gp.codec_name, "gif");
  assert.deepEqual([gp.width, gp.height], [480, 270]);
  assert.equal(gp.r_frame_rate, "20/1");
  await call("render_video", { project_id: P, preset: "gif", settings: { frame_rate: 24 } }, { expectError: true, match: /whole hundredths/ });

  // --- PNG sequence: a new folder with one file per frame.
  const pngs = await job("render_video", { project_id: P, preset: "png_sequence", start: 0, end: 1 });
  assert.equal(pngs.result.validation.ok, true, JSON.stringify(pngs.result.validation));
  const files = readdirSync(pngs.output).filter((f) => f.endsWith(".png"));
  assert.equal(files.length, 30, `30 frames for 1 s at 30 fps, got ${files.length}`);
  await call("render_video", { project_id: P, preset: "png_sequence", output_path: seqDir }, { expectError: true, match: /exists|overwrit/i });

  // --- Transparent video: a square on an empty canvas; the rest must be clear.
  const PA = (await call("create_project", { name: "Alpha", width: 640, height: 360, frame_rate: 30 })).data.project_id;
  const red = (await call("import_media", { project_id: PA, paths: [path.join(work, "red.png")] })).data.imported[0].asset_id;
  const TA = (await call("create_track", { project_id: PA, kind: "video", name: "Title" })).data.track.track_id;
  await add(TA, red, 0, 0, 1, { transform: { fit: "none" } }, PA);
  const transparent = {};
  for (const preset of ["transparent_prores", "transparent_webm"]) {
    const r = await job("render_video", { project_id: PA, preset });
    transparent[preset] = r.output;
    assert.equal(r.result.validation.ok, true, `${preset}: ${JSON.stringify(r.result.validation)}`);
    const a = grid(r.output);
    const alpha = grid(r.output, "alphaextract,");
    const corner = luma(alpha, 0, 0, 0.15, 0.2);
    const centre = luma(alpha, 0.45, 0.4, 0.55, 0.6);
    console.error(`   ${preset}: alpha corner ${corner.toFixed(0)}, centre ${centre.toFixed(0)}`);
    // The alpha plane is measured as limited-range luma: 16 = clear, 235 = opaque.
    assert.ok(corner < 20 && centre > 230, `${preset} alpha: corner ${corner}, centre ${centre}`);
    assert.ok(chroma(a, 0.45, 0.4, 0.55, 0.6) > 60, `${preset}: red square visible`);
  }
  await call("render_video", { project_id: PA, preset: "youtube_1080p", settings: { alpha: true } }, { expectError: true, match: /cannot store transparency/ });
  // Both come back in as overlays: the clip underneath shows around the square.
  const PB = (await call("create_project", { name: "Overlay", width: 640, height: 360, frame_rate: 30 })).data.project_id;
  const ov = await call("import_media", { project_id: PB, paths: [path.join(fixtures, "soft.mp4"), transparent.transparent_prores, transparent.transparent_webm] });
  assert.ok(ov.data.imported.slice(1).every((a) => a.video.has_alpha), JSON.stringify(ov.data.imported.map((a) => a.video)));
  const [bg, ...overlays] = ov.data.imported.map((a) => a.asset_id);
  const TB = (await call("create_track", { project_id: PB, kind: "video", name: "BG" })).data.track.track_id;
  const TO = (await call("create_track", { project_id: PB, kind: "video", name: "Overlay" })).data.track.track_id;
  await add(TB, bg, 0, 0, 1, {}, PB);
  for (const o of overlays) {
    const oc = await add(TO, o, 0, 0, 1, {}, PB);
    const g = grid((await frameFile(PB, 0.5, { height: 360 })).path);
    const square = region(g, 0.45, 0.4, 0.55, 0.6, (p) => p.v - 128);
    const around = chroma(g, 0, 0, 0.3, 0.3);
    console.error(`   overlay ${o}: square red ${square.toFixed(0)}, background chroma ${around.toFixed(1)}`);
    assert.ok(square > 60 && around > 15, "transparent export composites over the clip below");
    await call("remove_clip", { project_id: PB, clip_id: oc });
  }
  const noProxy = await call("generate_proxy", { project_id: PB, asset_ids: overlays, height: 144 });
  assert.match(JSON.stringify(noProxy.data.skipped), /transparency/);

  // --- Proxies: used by previews when tall enough, never by exports.
  const px = await job("generate_proxy", { project_id: P, height: 360 });
  assert.equal(px.result.made.length, 3, JSON.stringify(px.result));
  const pinfo = probe(px.result.made[0].path).streams.find((s) => s.codec_type === "video");
  assert.equal(pinfo.height, 360);
  const skip = await call("generate_proxy", { project_id: P, height: 360 });
  assert.ok(skip.data.skipped?.length >= 3 && !skip.data.job_id, "existing proxies are kept");
  const listed = (await call("list_assets", { project_id: P })).data.assets.find((a) => a.asset_id === A.soft);
  assert.equal(listed.proxy?.height, 360, JSON.stringify(listed));
  const withProxy = await frameFile(P, 1, { height: 360 });
  const original = await frameFile(P, 1, { height: 360, use_proxies: false });
  assert.equal(withProxy.proxies_used, 3, JSON.stringify(withProxy));
  assert.equal(original.proxies_used, 0);
  const gp1 = grid(withProxy.path);
  const go1 = grid(original.path);
  const diff = Math.abs(luma(gp1, 0, 0, 1, 1) - luma(go1, 0, 0, 1, 1)) + Math.abs(chroma(gp1, 0, 0, 1, 1) - chroma(go1, 0, 0, 1, 1));
  console.error(`   proxy vs original frame difference: ${diff.toFixed(2)}`);
  assert.ok(diff < 4, `proxy frame matches the original (${diff})`);
  const big = await frameFile(P, 1, { height: 720 });
  assert.equal(big.proxies_used, 0);
  assert.match(big.proxy_notes.join(" "), /too small/);
  const seg = await job("render_segment", { project_id: P, start: 2, end: 4, height: 360 });
  assert.equal(seg.proxies_used, 3, JSON.stringify(seg));
  const relinked = await call("relink_asset", { project_id: P, asset_id: A.soft, path: path.join(fixtures, "soft.mp4") });
  assert.equal(relinked.data.relinked.proxy, undefined, "relinking drops the proxy");

  // --- Image sequence import (alpha kept, "%" in the folder name is literal).
  const seq = await job("import_image_sequence", { project_id: P, first_frame: path.join(seqDir, "shot_0001.png"), frame_rate: 24 });
  assert.equal(seq.frames, 48);
  const sa = seq.result.asset;
  assert.equal(sa.kind, "video");
  assert.equal(sa.duration_seconds, 2);
  assert.equal(sa.video.has_alpha, true, JSON.stringify(sa.video));
  assert.equal(sa.derived_from.frames, 48);
  const again = await call("import_image_sequence", { project_id: P, first_frame: path.join(seqDir, "shot_0001.png"), frame_rate: 24 });
  assert.equal(again.data.already_present?.asset_id, sa.asset_id);
  const V2 = (await call("create_track", { project_id: P, kind: "video", name: "Overlay" })).data.track.track_id;
  await add(V2, sa.asset_id, 0, 0, 2, { transform: { fit: "none" } });
  await call("update_track", { project_id: P, track_id: V1, hidden: true });
  const over = grid((await frameFile(P, 1, { height: 720, use_proxies: false })).path);
  const left = chroma(over, 0.39, 0.37, 0.49, 0.63);
  const right = chroma(over, 0.51, 0.37, 0.61, 0.63) + luma(over, 0.51, 0.37, 0.61, 0.63);
  console.error(`   sequence overlay: opaque half chroma ${left.toFixed(1)}, transparent half ${right.toFixed(1)}`);
  assert.ok(left > 20 && right < 25, "sequence alpha: left half drawn, right half shows the (black) canvas");
  await call("update_track", { project_id: P, track_id: V1, hidden: false });
  await call("remove_clip", { project_id: P, clip_id: (await call("get_timeline", { project_id: P })).data.tracks.find((t) => t.track_id === V2).clips[0].clip_id });
  const gap = await job("import_image_sequence", { project_id: P, first_frame: path.join(gapDir, "g_001.png"), frame_rate: 24 });
  assert.equal(gap.frames, 4);
  assert.match(JSON.stringify(gap.result.warnings), /Frame 5 of g_%03d\.png is missing.*only 1-4 were imported/);
  await call("import_image_sequence", { project_id: P, first_frame: path.join(work, "red.png"), frame_rate: 24 }, { expectError: true, match: /numbered frame/ });
  await call("import_image_sequence", { project_id: P, first_frame: "/etc/hosts1.png", frame_rate: 24 }, { expectError: true, match: /not exist|outside/ });

  // --- OpenTimelineIO round trip.
  const exp = await call("export_timeline", { project_id: P, format: "otio" });
  const doc = JSON.parse(readFileSync(exp.data.path, "utf8"));
  assert.equal(doc.OTIO_SCHEMA, "Timeline.1");
  // soft.mp4 and moving.mp4 are silent, so V1 needs no companion audio track.
  assert.deepEqual(doc.tracks.children.map((t) => t.kind), ["Video", "Video", "Audio"]);
  const imported = await call("import_timeline", { path: exp.data.path });
  assert.equal(imported.data.clips_left_as_gaps, 0, imported.text);
  assert.equal(imported.data.warnings, undefined, imported.text);
  const Q = imported.data.project_id;
  const tl = async (id) => (await call("get_timeline", { project_id: id })).data;
  const [tp, tq] = [await tl(P), await tl(Q)];
  const shape = (t) =>
    t.tracks.map((k) => ({ kind: k.kind, name: k.name, clips: (k.clips ?? []).map((c) => [c.start, c.duration, c.source_in, c.speed ?? 1, c.transition_in?.type ?? null, c.transform?.scale ?? 1, c.audio_enabled ?? true]) }));
  assert.deepEqual(shape(tq), shape(tp), "OTIO round trip keeps tracks, cuts, speed, transitions and transforms");
  assert.deepEqual(tq.markers.map((m) => [m.at, m.label, m.color, m.note]), [[2, "Chapter", "blue", "check"]]);
  for (const at of [1, 3.25, 4.5]) {
    const [fp, fq] = [grid((await frameFile(P, at, { height: 360, use_proxies: false })).path), grid((await frameFile(Q, at, { height: 360 })).path)];
    const d = Math.abs(luma(fp, 0, 0, 1, 1) - luma(fq, 0, 0, 1, 1)) + Math.abs(chroma(fp, 0, 0, 1, 1) - chroma(fq, 0, 0, 1, 1));
    assert.ok(d < 1, `imported timeline renders the same at ${at}s (${d})`);
  }

  // --- An OTIO from another editor: relative and missing media, a centred dissolve.
  cpSync(path.join(fixtures, "moving.mp4"), path.join(work, "moving copy.mp4"));
  const rtime = (value) => ({ OTIO_SCHEMA: "RationalTime.1", rate: 30, value });
  const range = (s, d) => ({ OTIO_SCHEMA: "TimeRange.1", start_time: rtime(s), duration: rtime(d) });
  const clipJson = (name, url, s, d) => ({ OTIO_SCHEMA: "Clip.1", name, source_range: range(s, d), media_reference: { OTIO_SCHEMA: "ExternalReference.1", target_url: url, available_range: range(0, 180) } });
  const foreign = {
    OTIO_SCHEMA: "Timeline.1",
    name: "Resolve cut",
    tracks: {
      OTIO_SCHEMA: "Stack.1",
      children: [
        {
          OTIO_SCHEMA: "Track.1",
          name: "Video 1",
          kind: "Video",
          children: [
            clipJson("soft", pathToFileURL(path.join(fixtures, "soft.mp4")).href, 15, 60),
            { OTIO_SCHEMA: "Transition.1", transition_type: "SMPTE_Dissolve", in_offset: rtime(10), out_offset: rtime(10) },
            clipJson("moving", "moving copy.mp4", 30, 60),
            clipJson("lost", "missing.mov", 0, 30),
            clipJson("outside", "file:///etc/hosts", 0, 30)
          ]
        }
      ],
      markers: [{ OTIO_SCHEMA: "Marker.2", name: "Note", color: "RED", marked_range: range(45, 0), comment: "" }]
    }
  };
  const foreignFile = path.join(work, "resolve.otio");
  writeFileSync(foreignFile, JSON.stringify(foreign));
  const fr = await call("import_timeline", { path: foreignFile });
  assert.equal(fr.data.clips_imported, 2, fr.text);
  assert.equal(fr.data.clips_left_as_gaps, 2, fr.text);
  assert.match(fr.data.warnings.join("\n"), /missing\.mov/);
  assert.match(fr.data.warnings.join("\n"), /outside the allowed folders|could not be used/);
  assert.deepEqual([fr.data.settings.width, fr.data.settings.height], [1280, 720]);
  assert.match(String(fr.data.settings.frame_rate), /^30(\/1)?$/);
  const ft = await tl(fr.data.project_id);
  const [c1, c2] = ft.tracks[0].clips;
  const near = (got, want, label) => got.forEach((g, i) => assert.ok(Math.abs(g - want[i]) < 1e-3, `${label}: ${JSON.stringify(got)} vs ${JSON.stringify(want)}`));
  // The 20-frame dissolve centred on the cut becomes one starting 10 frames earlier.
  near([c1.start, c1.duration, c1.source_in], [0, 50 / 30, 0.5], "outgoing clip");
  near([c2.start, c2.source_in, c2.transition_in.duration], [50 / 30, 20 / 30, 20 / 30], "incoming clip");
  assert.equal(c2.transition_in.type, "cross_dissolve");
  assert.equal(c1.audio_enabled, false, "picture only on video tracks from other editors");
  await job("render_segment", { project_id: fr.data.project_id, start: 1, end: 3 });
  writeFileSync(path.join(work, "bad.otio"), JSON.stringify({ OTIO_SCHEMA: "Clip.1" }));
  await call("import_timeline", { path: path.join(work, "bad.otio") }, { expectError: true, match: /Timeline/ });

  console.error(`\nInterchange smoke test passed (${step} tool calls). Work dir: ${work}`);
} finally {
  await client.close();
  if (!keep) rmSync(work, { recursive: true, force: true });
}
