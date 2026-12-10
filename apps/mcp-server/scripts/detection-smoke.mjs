/**
 * Object and face detection self-check (0.6).
 *
 * Always: without ONNX Runtime and models, detect_objects refuses with a
 * setup hint and the capabilities say why.
 *
 * With the runtime and models (npm run setup:detection; found through
 * VIDEO_STUDIO_DETECTION_RUNTIME / _OBJECT_MODEL / _FACE_MODEL, the local
 * config's engines.detection, or the setup script's default folders): a video
 * made from macOS's built-in account pictures (zebra, black, parrot) must show
 * a zebra, then nothing, then a bird, and no faces; labels filter, still
 * images, search by object name and the licence report are checked. Needs
 * macOS `sips` for the pictures; skips that part otherwise.
 *
 *   npm run build && node apps/mcp-server/scripts/detection-smoke.mjs [--keep]
 */
import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport, getDefaultEnvironment } from "@modelcontextprotocol/client/stdio";

const root = path.resolve(import.meta.dirname, "../../..");
const keep = process.argv.includes("--keep");
let localConfig = {};
try {
  localConfig = JSON.parse(readFileSync(path.join(root, "video-studio.config.json"), "utf8"));
} catch {
  // optional
}
const expand = (p) => (p?.startsWith("~/") ? path.join(homedir(), p.slice(2)) : p);
const ffmpeg = process.env.VIDEO_STUDIO_FFMPEG ?? localConfig.ffmpegPath ?? "ffmpeg";
const ffprobe = ffmpeg.replace(/ffmpeg$/, "ffprobe");
const ff = (...args) => execFileSync(ffmpeg, ["-loglevel", "error", "-y", ...args]);

const dataDefault = expand(localConfig.dataDir ?? "~/.video-studio");
const local = localConfig.engines?.detection ?? {};
const runtimeDir = expand(process.env.VIDEO_STUDIO_DETECTION_RUNTIME ?? local.runtimeDir ?? path.join(dataDefault, "runtime"));
const objectModel = expand(process.env.VIDEO_STUDIO_DETECTION_OBJECT_MODEL ?? local.objectModel?.path ?? path.join(dataDefault, "models/detection/yolox_s.onnx"));
const faceModel = expand(process.env.VIDEO_STUDIO_DETECTION_FACE_MODEL ?? local.faceModel?.path ?? path.join(dataDefault, "models/detection/face_detection_yunet_2023mar.onnx"));
const real = existsSync(path.join(runtimeDir, "node_modules/onnxruntime-node")) && existsSync(objectModel) && existsSync(faceModel);
const hasSips = existsSync("/usr/bin/sips") && existsSync("/Library/User Pictures/Animals/Zebra.heic");

const work = realpathSync(mkdtempSync(path.join(tmpdir(), "vs-detect-")));
const media = path.join(work, "media");
mkdirSync(media);
mkdirSync(path.join(work, "out"));

function startServer(name, detection) {
  const configPath = path.join(work, `${name}.json`);
  writeFileSync(
    configPath,
    JSON.stringify({
      allowedRoots: [media, path.join(work, "out")],
      dataDir: path.join(work, `data-${name}`),
      ffmpegPath: ffmpeg,
      ffprobePath: ffprobe,
      logLevel: "warn",
      engines: { detection }
    })
  );
  return { configPath };
}

let step = 0;
async function connect(configPath) {
  const client = new Client({ name: "video-studio-detection-smoke", version: "1.0.0" });
  await client.connect(
    new StdioClientTransport({ command: process.execPath, args: [path.join(root, "apps/mcp-server/dist/index.js")], env: { ...getDefaultEnvironment(), VIDEO_STUDIO_CONFIG: configPath }, stderr: "inherit" })
  );
  const call = async (name, args = {}, { expectError = false, match } = {}) => {
    step++;
    const started = Date.now();
    const res = await client.callTool({ name, arguments: args });
    const text = res.content.filter((c) => c.type === "text").map((c) => c.text).join("\n");
    if (expectError) {
      assert.equal(res.isError, true, `${name} should have failed: ${text.slice(0, 400)}`);
      if (match) assert.match(text, match, `${name} failed for the wrong reason: ${text.slice(0, 400)}`);
    } else assert.ok(!res.isError, `${name} failed: ${text.slice(0, 1500)}`);
    console.error(`${String(step).padStart(2)}. ${name}${expectError ? " (expected error)" : ""} ${Date.now() - started}ms`);
    return { data: res.structuredContent, text, images: res.content.filter((c) => c.type === "image") };
  };
  const finish = async (job) => {
    let r = job;
    while (r.data.status === "queued" || r.data.status === "running") r = await call("get_render_status", { job_id: r.data.job_id, wait_seconds: 30 });
    assert.equal(r.data.status, "succeeded", r.text);
    return { result: r.data.result, images: job.images };
  };
  return { client, call, finish };
}

// A small test clip, enough to call the tool.
const bars = path.join(media, "bars.mp4");
ff("-f", "lavfi", "-i", "testsrc2=size=640x360:rate=25:duration=2", "-c:v", "libx264", "-pix_fmt", "yuv420p", bars);

try {
  // 1. Without the runtime and models: a clear refusal.
  {
    const { configPath } = startServer("off", { runtimeDir: path.join(work, "no-runtime") });
    const { client, call } = await connect(configPath);
    try {
      const models = (await call("list_available_models")).data;
      assert.equal(models.detection.available, false);
      assert.match(models.detection.hint, /setup:detection/);
      const P = (await call("create_project", { name: "Detect off", width: 640, height: 360, frame_rate: 25 })).data.project_id;
      const asset = (await call("import_media", { project_id: P, paths: [bars] })).data.imported[0].asset_id;
      await call("detect_objects", { project_id: P, asset_id: asset }, { expectError: true, match: /setup:detection/ });
      await call("analyze_video", { project_id: P, asset_id: asset, analyses: ["objects"] }, { expectError: true });
    } finally {
      await client.close();
    }
  }

  if (!real) {
    console.error(`\nDetection smoke test passed (${step} tool calls, contract only: no runtime or models; run npm run setup:detection for the full check). Work dir: ${work}`);
  } else if (!hasSips) {
    console.error(`\nDetection smoke test passed (${step} tool calls; the real-model part needs macOS sips and its account pictures). Work dir: ${work}`);
  } else {
    // 2. Real models on known pictures.
    const pic = (name, folder = "Animals") => {
      const out = path.join(media, `${name.toLowerCase()}.jpg`);
      execFileSync("/usr/bin/sips", ["-s", "format", "jpeg", `/Library/User Pictures/${folder}/${name}.heic`, "--out", out], { stdio: "ignore" });
      return out;
    };
    const zebra = pic("Zebra");
    const parrot = pic("Parrot");
    const video = path.join(media, "animals.mp4");
    const still = (file) => ["-loop", "1", "-t", "3", "-i", file];
    ff(...still(zebra), "-f", "lavfi", "-i", "color=black:size=512x512:duration=2:rate=25", ...still(parrot), "-filter_complex", "[0:v]fps=25,setsar=1[a];[1:v]setsar=1[b];[2:v]fps=25,setsar=1[c];[a][b][c]concat=n=3:v=1:a=0,format=yuv420p", "-c:v", "libx264", video);

    const { configPath } = startServer("on", {
      runtimeDir,
      objectModel: { path: objectModel, license: "Apache-2.0", attribution: "YOLOX, Megvii" },
      faceModel: { path: faceModel, license: "MIT" }
    });
    const { client, call, finish } = await connect(configPath);
    try {
      const caps = (await call("list_capabilities", { section: "analysis" })).data.analysis;
      const objectsCap = caps.available.find((a) => a.kind === "objects");
      assert.deepEqual(objectsCap.engine.kinds, ["objects", "faces"]);

      const P = (await call("create_project", { name: "Detect", width: 1280, height: 720, frame_rate: 25 })).data.project_id;
      const imported = (await call("import_media", { project_id: P, paths: [video, zebra], license: { spdx: "LicenseRef-Apple-macOS", notes: "macOS account picture, local test only" } })).data.imported;
      const [V, Z] = imported.map((a) => a.asset_id);
      const V1 = (await call("create_track", { project_id: P, kind: "video", name: "V1" })).data.track.track_id;
      await call("add_clip", { project_id: P, track_id: V1, asset_id: V, start: 10 });

      await call("detect_objects", { project_id: P, asset_id: V, labels: ["unicorn"] }, { expectError: true, match: /Unknown object categories/ });
      await call("detect_objects", { project_id: P, asset_id: V, find: ["faces"], labels: ["zebra"] }, { expectError: true, match: /labels filter objects/ });

      const { result: run, images } = await finish(await call("detect_objects", { project_id: P, asset_id: V, interval_seconds: 0.5, wait_seconds: 55 }));
      assert.equal(run.provenance, "ai_interpretation");
      assert.equal(run.samples, 16);
      const labels = Object.fromEntries(run.objects.labels.map((l) => [l.label, l]));
      assert.ok(labels.zebra && labels.bird, `zebra and bird expected: ${JSON.stringify(run.objects.labels)}`);
      const zebraRange = run.objects.visible.find((v) => v.label === "zebra");
      const birdRange = run.objects.visible.find((v) => v.label === "bird");
      assert.ok(zebraRange.source_start === 0 && zebraRange.source_end <= 3.5 && zebraRange.source_end >= 2.5, JSON.stringify(zebraRange));
      assert.ok(birdRange.source_start >= 4.5 && birdRange.source_start <= 5.5 && birdRange.source_end === 8, JSON.stringify(birdRange));
      assert.equal(zebraRange.timeline[0].start, 10, "ranges are placed on the timeline");
      assert.ok(!run.objects.visible.some((v) => v.source_start >= 3.2 && v.source_end <= 4.8), "nothing during the black stretch");
      assert.equal(run.faces.max_per_frame, 0, "no faces on animals");
      assert.equal(images.length, 1, "the detection sheet is attached");
      assert.ok(existsSync(run.detection_sheet.path));

      const only = (await finish(await call("detect_objects", { project_id: P, asset_id: V, find: ["objects"], labels: ["zebra"], interval_seconds: 1, include_image: false, wait_seconds: 55 }))).result;
      assert.deepEqual(only.objects.labels.map((l) => l.label), ["zebra"]);
      assert.equal(only.faces, undefined);

      const pic1 = (await finish(await call("detect_objects", { project_id: P, asset_id: Z, wait_seconds: 55 }))).result;
      assert.equal(pic1.samples, 1);
      assert.equal(pic1.objects.labels[0].label, "zebra");

      const analysis = (await call("get_analysis", { project_id: P, analysis_id: run.objects.analysis_id })).data;
      assert.equal(analysis.kind, "objects");
      assert.ok(analysis.segments[0].box.width > 100, JSON.stringify(analysis.segments[0]));

      const hits = (await call("search_video_content", { project_id: P, query: "zebra", sources: ["objects"] })).data.hits;
      assert.ok(hits.length >= 1 && hits[0].source === "objects", JSON.stringify(hits));
      assert.equal(hits.find((h) => h.asset_id === V).timeline[0].start, 10);
      const birds = (await call("search_video_content", { project_id: P, query: "birds" })).data;
      assert.ok(birds.hits.some((h) => h.source_start >= 4.5), JSON.stringify(birds.hits));

      const report = (await call("get_license_report")).data;
      assert.deepEqual(report.detection.models.map((m) => m.license), ["Apache-2.0", "MIT"]);
      console.error(`\nDetection smoke test passed (${step} tool calls, real models: ${path.basename(objectModel)} + ${path.basename(faceModel)}). Work dir: ${work}`);
    } finally {
      await client.close();
    }
  }
} finally {
  if (!keep) rmSync(work, { recursive: true, force: true });
}
