/**
 * End-to-end check of the 0.5 integration contracts: an artifact manifest
 * (motion graphics and a Blender-style sequence), a Demo Pilot submission
 * with narration (Piper replaced by a stub that writes a tone of known
 * length), a delivery folder, and the CLI driving the same server.
 *
 *   npm run build && npm run fixtures && npm run smoke:integrations [-- --keep]
 */
import { strict as assert } from "node:assert";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport, getDefaultEnvironment } from "@modelcontextprotocol/client/stdio";
import { DeliveryManifestSchema } from "../../../packages/integration-sdk/dist/index.js";

const root = path.resolve(import.meta.dirname, "../../..");
const fixtures = path.join(root, "fixtures", "generated");
for (const f of ["moving.mp4", "talk.mp4"]) {
  if (!existsSync(path.join(fixtures, f))) {
    console.error(`Fixture ${f} missing: run \`npm run fixtures\` first.`);
    process.exit(1);
  }
}
const work = realpathSync(mkdtempSync(path.join(tmpdir(), "vs-integrations-smoke-")));
const keep = process.argv.includes("--keep");
let localConfig = {};
try {
  localConfig = JSON.parse(readFileSync(path.join(root, "video-studio.config.json"), "utf8"));
} catch {
  // optional
}
const ffmpeg = process.env.VIDEO_STUDIO_FFMPEG ?? localConfig.ffmpegPath ?? "ffmpeg";
const ffprobe = process.env.VIDEO_STUDIO_FFPROBE ?? localConfig.ffprobePath ?? "ffprobe";
const ff = (...args) => execFileSync(ffmpeg, ["-hide_banner", "-loglevel", "error", "-y", ...args]);

// --- What a motion-graphics tool and a Blender script would hand over.
const drop = path.join(work, "drop");
mkdirSync(path.join(drop, "spin"), { recursive: true });
ff("-f", "lavfi", "-i", "color=c=red:s=400x80:r=30:d=3,format=yuva444p,pad=1280:720:100:560:color=black@0", "-c:v", "prores_ks", "-profile:v", "4", "-pix_fmt", "yuva444p10le", path.join(drop, "lower-third.mov"));
ff("-f", "lavfi", "-i", "color=c=blue:s=200x200:r=24:d=1", "-start_number", "1", path.join(drop, "spin", "spin_%04d.png"));
ff("-f", "lavfi", "-i", "color=c=white:s=120x60:d=1", "-frames:v", "1", path.join(drop, "logo.png"));
ff("-f", "lavfi", "-i", "testsrc2=s=1280x720:d=1", "-frames:v", "1", path.join(drop, "screen.png"));
writeFileSync(
  path.join(drop, "artifacts.json"),
  JSON.stringify({
    format: "video_studio.artifacts",
    version: 1,
    producer: { name: "motion-graphics-mcp", version: "0.1.0" },
    items: [
      {
        id: "lt1",
        role: "lower_third",
        file: "lower-third.mov",
        alpha: true,
        source_project: { path: "projects/lower-third.json", application: "motion-graphics-mcp", scene: "Lower third A" },
        license: { spdx: "CC0-1.0" },
        placement: { marker: "Intro", offset: 0.5, duration: 2, fade_in: 0.3 }
      },
      { id: "spin", role: "3d_render", sequence: { first_frame: "spin/spin_0001.png", frame_rate: 24 }, source_project: { path: "spin.blend", application: "blender", version: "4.2" }, placement: { at: 1, track: "Graphics", fit: "none" } },
      { id: "logo", role: "logo", file: "logo.png", alpha: true },
      { id: "late", role: "overlay", file: "logo.png", placement: { marker: "Outro" } },
      { id: "missing", role: "other", file: "missing.mov" }
    ]
  })
);

// --- Piper stand-in: a tone of 0.35 s per word plus 0.3 s.
const stub = path.join(work, "piper-stub.sh");
writeFileSync(
  stub,
  `#!/bin/sh
out=""
while [ $# -gt 0 ]; do case "$1" in --output_file) out="$2"; shift 2;; *) shift;; esac; done
words=$(cat | wc -w)
dur=$(awk "BEGIN { print $words * 0.35 + 0.3 }")
exec "${ffmpeg}" -loglevel error -y -f lavfi -i "sine=frequency=220:duration=$dur" -ar 22050 -ac 1 "$out"
`
);
chmodSync(stub, 0o755);
const voiceModel = path.join(work, "voices", "test_voice.onnx");
mkdirSync(path.dirname(voiceModel));
writeFileSync(voiceModel, "stub");
writeFileSync(`${voiceModel}.json`, JSON.stringify({ language: { code: "en_US" }, audio: { sample_rate: 22050 }, dataset: "stub" }));
const configPath = path.join(work, "config.json");
writeFileSync(
  configPath,
  JSON.stringify({
    allowedRoots: [fixtures, drop, path.join(work, "out")],
    dataDir: path.join(work, "data"),
    ffmpegPath: ffmpeg,
    ffprobePath: ffprobe,
    logLevel: "warn",
    engines: { piper: { path: stub, voices: [{ id: "test_voice", model: voiceModel, license: "CC0-1.0", attribution: "Test tone, not a voice" }] } }
  })
);
mkdirSync(path.join(work, "out"));

const submission = (extra = {}) => ({
  format: "demo_pilot.submission",
  version: 1,
  title: "Invoice demo",
  recordings: [
    { id: "rec1", file: path.join(fixtures, "moving.mp4"), label: "Dashboard" },
    { id: "rec2", file: path.join(fixtures, "talk.mp4") }
  ],
  screenshots: [{ id: "shot1", file: "screen.png", caption: "Settings page" }],
  interactions: [
    { recording_id: "rec1", at: 1, kind: "click", label: "New invoice" },
    { recording_id: "rec1", at: 5.5, kind: "screen_change" },
    { recording_id: "rec2", at: 2, kind: "type", label: "Customer" }
  ],
  features: [{ id: "f1", title: "Create an invoice", description: "From the dashboard" }],
  storyboard: [
    { id: "s1", feature_id: "f1", source: { recording_id: "rec1", start: 0.5, end: 2.5 }, title: "Create an invoice", narration: "Click New invoice to start a draft. The form opens with today's date." },
    { id: "s2", source: { screenshot_id: "shot1", duration: 2 }, narration: "Settings live here.", transition: "cross_dissolve" },
    { id: "s3", source: { recording_id: "rec2", start: 1, end: 5 }, title: "Typing the customer", transition: "dip_to_black" }
  ],
  narration: { voice_id: "test_voice", padding: 0.4 },
  motion_graphics: [{ id: "title", role: "title", file: "lower-third.mov", placement: { scene: "s3", offset: 0.2, duration: 1.5 } }],
  output: { preset: "product_demo", captions: true, thumbnail_at: 1 },
  ...extra
});
writeFileSync(path.join(drop, "submission.json"), JSON.stringify(submission()));

const client = new Client({ name: "video-studio-integrations-smoke", version: "1.0.0" });
await client.connect(
  new StdioClientTransport({
    command: process.execPath,
    args: [path.join(root, "apps/mcp-server/dist/index.js")],
    env: { ...getDefaultEnvironment(), VIDEO_STUDIO_CONFIG: configPath },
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
  return { data: res.structuredContent, text };
}
const job = async (name, args) => {
  const r = await call(name, { ...args, wait_seconds: 55 });
  assert.equal(r.data.status, "succeeded", `${name}: ${r.text.slice(0, 3000)}`);
  return r.data.result;
};

const GW = 64;
const GH = 36;
function grid(file) {
  const raw = execFileSync(ffmpeg, ["-hide_banner", "-loglevel", "error", "-i", file, "-frames:v", "1", "-vf", `scale=${GW}:${GH}:flags=area,format=yuv444p`, "-f", "rawvideo", "pipe:1"]);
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
const near = (got, want, tol, label) => assert.ok(Math.abs(got - want) <= tol, `${label}: ${got} vs ${want}`);

try {
  // --- Artifact manifest into an existing edit, synced to a marker.
  const P = (await call("create_project", { name: "Artifacts", width: 1280, height: 720, frame_rate: 30 })).data.project_id;
  const bg = (await call("import_media", { project_id: P, paths: [path.join(fixtures, "moving.mp4")] })).data.imported[0].asset_id;
  const V1 = (await call("create_track", { project_id: P, kind: "video", name: "V1" })).data.track.track_id;
  await call("add_clip", { project_id: P, track_id: V1, asset_id: bg, start: 0, source_in: 0, duration: 6 });
  await call("add_marker", { project_id: P, at: 1, label: "Intro" });
  const art = await job("import_artifacts", { project_id: P, manifest_path: path.join(drop, "artifacts.json") });
  assert.deepEqual(art.imported.map((i) => i.item_id), ["lt1", "spin", "logo", "late"]);
  assert.deepEqual(art.failed.map((f) => f.item_id), ["missing"]);
  assert.deepEqual(art.placed.map((p) => [p.item_id, p.start, p.end]), [["lt1", 1.5, 3.5], ["spin", 1, 2]]);
  assert.equal(art.imported.find((i) => i.item_id === "lt1").has_alpha, true);
  assert.equal(art.imported.find((i) => i.item_id === "spin").source_project.application, "blender");
  const w = art.warnings.join("\n");
  assert.match(w, /logo: the producer says alpha true, but the file has no transparency/);
  assert.match(w, /late was imported but not placed: no marker labelled "Outro"/);
  const assets = (await call("list_assets", { project_id: P })).data.assets;
  const lt = assets.find((a) => a.origin?.item_id === "lt1");
  assert.equal(lt.origin.producer, "motion-graphics-mcp");
  assert.equal(lt.origin.source_project.path, path.join(drop, "projects/lower-third.json"));
  assert.equal(lt.license?.spdx ?? "CC0-1.0", "CC0-1.0");
  const tl = (await call("get_timeline", { project_id: P })).data;
  assert.deepEqual(tl.tracks.map((t) => t.name), ["V1", "Titles", "Graphics"]);
  const g = grid((await call("render_frame", { project_id: P, at: 1.9, height: 360, format: "png", include_image: false })).data.path);
  const lowerThirdRed = region(g, 0.1, 0.8, 0.37, 0.87, (p) => p.v - 128);
  const squareBlue = region(g, 0.45, 0.4, 0.55, 0.6, (p) => p.u - 128);
  const corner = region(g, 0, 0, 0.15, 0.2, (p) => Math.abs(p.u - 128) + Math.abs(p.v - 128));
  console.error(`   artifacts on screen: lower third red ${lowerThirdRed.toFixed(0)}, square blue ${squareBlue.toFixed(0)}, uncovered corner chroma ${corner.toFixed(1)}`);
  assert.ok(lowerThirdRed > 60 && squareBlue > 60 && corner < 15, "lower third and 3D render composite over the edit");
  writeFileSync(path.join(drop, "bad.json"), JSON.stringify({ format: "video_studio.artifacts", version: 1, producer: { name: "x" }, items: [{ id: "a b", file: "x" }] }));
  await call("import_artifacts", { project_id: P, manifest_path: path.join(drop, "bad.json") }, { expectError: true, match: /items\.0\.id/ });

  // --- Demo Pilot: submission in, editable project out.
  const demo = await job("build_demo_project", { submission_path: path.join(drop, "submission.json") });
  const D = demo.project_id;
  const [s1, s2, s3] = demo.scenes;
  // Stub narration: 13 words -> 4.85 s, so s1 = 0.25 + 4.85 + 0.4 = 5.5 s (2 s recorded + 3.5 s held frame).
  near(s1.duration, 5.5, 0.05, "s1 lengthened to its narration");
  near(s1.held_frame_seconds, 3.5, 0.05, "s1 holds its last frame");
  near(s1.narration.spoken_seconds, 4.85, 0.05, "s1 spoken length");
  near(s2.duration, 2, 0.05, "s2 already long enough");
  near(s3.duration, 4, 0.001, "s3 unchanged");
  assert.equal(s3.transition, "dip_to_black");
  assert.deepEqual(demo.motion_graphics_placed.map((m) => m.item_id), ["title"]);
  near(demo.motion_graphics_placed[0].start, s3.start + 0.2, 0.04, "title tied to scene s3");
  const dt = (await call("get_timeline", { project_id: D })).data;
  const byName = Object.fromEntries(dt.tracks.map((t) => [t.name, t]));
  assert.deepEqual(Object.keys(byName).sort(), ["Captions", "Demo", "Narration", "Titles"]);
  const demoClips = byName.Demo.clips;
  assert.equal(demoClips.length, 4, "rec1, held frame, screenshot, rec2");
  assert.equal(demoClips[0].audio_enabled, false, "recording sound off under narration");
  assert.equal(demoClips[3].audio_enabled, undefined, "unvoiced scene keeps its sound");
  assert.equal(demoClips[2].transition_in?.type, "cross_dissolve");
  assert.equal(demoClips[3].transition_in?.type, "dip_to_black");
  assert.equal(byName.Narration.clips.length, 2);
  near(byName.Narration.clips[0].start, 0.25, 0.04, "narration lead");
  const cues = byName.Captions.cues.map((c) => c.text);
  assert.deepEqual(cues, ["Click New invoice to start a draft.", "The form opens with today's date.", "Settings live here.", "Typing the customer"]);
  const markers = dt.markers.map((m) => [m.label, Math.round(m.at * 100) / 100]);
  assert.deepEqual(markers, [["Feature: Create an invoice", 0], ["click: New invoice", 0.5], ["Thumbnail", 1], ["type: Customer", Math.round((s3.start + 1) * 100) / 100]]);
  const held = grid((await call("render_frame", { project_id: D, at: 4, height: 360, format: "png", include_image: false })).data.path);
  assert.ok(region(held, 0, 0, 1, 1, (p) => p.y) > 40, "held frame is a picture, not black");
  const noVoice = path.join(drop, "no-voice.json");
  writeFileSync(noVoice, JSON.stringify(submission({ narration: undefined, motion_graphics: [] })));
  const quiet = await job("build_demo_project", { submission_path: noVoice, name: "No voice" });
  assert.match(quiet.warnings.join(" "), /captions timed for reading/);
  near(quiet.scenes[0].duration, 0.25 + "Click New invoice to start a draft. The form opens with today's date.".length / 15 + 0.4, 0.05, "reading time without a voice");
  writeFileSync(path.join(drop, "bad-sub.json"), JSON.stringify({ format: "demo_pilot.submission", version: 1, title: "x" }));
  await call("build_demo_project", { submission_path: path.join(drop, "bad-sub.json") }, { expectError: true, match: /at least one recording or screenshot/ });

  // --- Delivery: everything back in one folder, described by delivery.json.
  const outDir = path.join(work, "out", "delivery");
  const del = await job("deliver_project", { project_id: D, output_folder: outDir });
  const manifest = DeliveryManifestSchema.parse(JSON.parse(readFileSync(path.join(outDir, "delivery.json"), "utf8")));
  assert.equal(manifest.validation.ok, true, JSON.stringify(manifest.validation));
  near(manifest.video.duration_seconds, s3.start + s3.duration, 0.1, "delivered length");
  assert.deepEqual(manifest.subtitles.map((s) => s.format), ["srt", "vtt"]);
  assert.equal(manifest.thumbnail.at_seconds, 1);
  assert.ok(manifest.assets.some((a) => a.origin?.producer === "demo-pilot" && a.used));
  assert.ok(manifest.assets.some((a) => a.license?.spdx === "CC0-1.0" && a.name.startsWith("Narration")));
  assert.deepEqual(readdirSync(outDir).sort(), ["delivery.json", "invoice-demo-captions.srt", "invoice-demo-captions.vtt", "invoice-demo-thumbnail.jpg", "invoice-demo.mp4", "invoice-demo.otio"]);
  assert.match(readFileSync(manifest.subtitles[0].path, "utf8"), /Click New invoice/);
  assert.equal(del.delivery_manifest, path.join(outDir, "delivery.json"));
  await call("deliver_project", { project_id: D, output_folder: outDir }, { expectError: true, match: /already exists|exists/ });
  await call("deliver_project", { project_id: D, output_folder: "/etc/vs-out" }, { expectError: true, match: /outside the allowed/ });

  // --- The CLI drives the same server: submission in, delivery out.
  const cliOut = path.join(work, "out", "cli-delivery");
  const cli = spawnSync(process.execPath, [path.join(root, "apps/cli/dist/index.js"), "demo", path.join(drop, "submission.json"), "--deliver", cliOut, "--quiet"], {
    env: { ...process.env, VIDEO_STUDIO_CONFIG: configPath },
    encoding: "utf8",
    timeout: 300_000
  });
  assert.equal(cli.status, 0, `CLI exit ${cli.status}: ${cli.stderr.slice(0, 2000)}`);
  const cliResult = JSON.parse(cli.stdout);
  assert.equal(cliResult.status, "succeeded");
  assert.equal(cliResult.result.delivery_manifest, path.join(cliOut, "delivery.json"));
  const usage = spawnSync(process.execPath, [path.join(root, "apps/cli/dist/index.js"), "render"], { env: { ...process.env, VIDEO_STUDIO_CONFIG: configPath }, encoding: "utf8" });
  assert.equal(usage.status, 2, "missing arguments are a usage error");
  console.error("   CLI: demo --deliver succeeded; usage errors exit 2");

  console.error(`\nIntegrations smoke test passed (${step} tool calls + CLI). Work dir: ${work}`);
} finally {
  await client.close();
  if (!keep) rmSync(work, { recursive: true, force: true });
}
