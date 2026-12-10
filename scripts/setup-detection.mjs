#!/usr/bin/env node
/**
 * Installs the optional pieces detect_objects needs, after saying what they
 * are and under which licence:
 *   - onnxruntime-node (MIT, ~300 MB) into <dataDir>/runtime (or --runtime-dir)
 *   - YOLOX-S or YOLOX-Nano (Apache-2.0, Megvii) for objects
 *   - YuNet 2023mar (MIT, OpenCV Zoo) for faces
 * Model files are checked against pinned SHA-256 hashes. Nothing is changed
 * in your config: the settings to add are printed at the end.
 *
 *   npm run setup:detection                      # runtime + YOLOX-S + YuNet
 *   npm run setup:detection -- --object-model nano --no-faces
 *   npm run setup:detection -- --skip-runtime --models-dir ~/models
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { loadConfig } from "../packages/core/dist/index.js";

const RUNTIME = { name: "onnxruntime-node", version: "1.31.1", license: "MIT" };
const MODELS = {
  s: {
    file: "yolox_s.onnx",
    url: "https://github.com/Megvii-BaseDetection/YOLOX/releases/download/0.1.1rc0/yolox_s.onnx",
    sha256: "c5c2d13e59ae883e6af3b45daea64af4833a4951c92d116ec270d9ddbe998063",
    license: "Apache-2.0",
    attribution: "YOLOX-S, Megvii (github.com/Megvii-BaseDetection/YOLOX), trained on COCO",
    note: "36 MB, 640x640, COCO mAP 40.5"
  },
  nano: {
    file: "yolox_nano.onnx",
    url: "https://github.com/Megvii-BaseDetection/YOLOX/releases/download/0.1.1rc0/yolox_nano.onnx",
    sha256: "c789161ed43c8269fcd4e67c67eeeb4e80c622da2eb296a20bc6007bd18a0b7d",
    license: "Apache-2.0",
    attribution: "YOLOX-Nano, Megvii (github.com/Megvii-BaseDetection/YOLOX), trained on COCO",
    note: "4 MB, 416x416, COCO mAP 25.8: faster, misses more"
  },
  faces: {
    file: "face_detection_yunet_2023mar.onnx",
    url: "https://github.com/opencv/opencv_zoo/raw/main/models/face_detection_yunet/face_detection_yunet_2023mar.onnx",
    sha256: "8f2383e4dd3cfbb4553ea8718107fc0423210dc964f9f4280604804ed2552fa4",
    license: "MIT",
    attribution: "YuNet face detector (2023mar), Shiqi Yu et al., OpenCV Zoo",
    note: "0.2 MB, 640x640"
  }
};

const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const option = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const expand = (p) => (p.startsWith("~") ? path.join(homedir(), p.slice(1)) : path.resolve(p));

if (flag("--help")) {
  console.log(readFileSync(new URL(import.meta.url), "utf8").split("\n").slice(1, 15).join("\n"));
  process.exit(0);
}

const config = loadConfig();
const runtimeDir = expand(option("--runtime-dir") ?? config.engines.detection.runtimeDir ?? path.join(config.dataDir, "runtime"));
const modelsDir = expand(option("--models-dir") ?? path.join(config.dataDir, "models", "detection"));
const objectChoice = option("--object-model") ?? "s";
if (!["s", "nano", "none"].includes(objectChoice)) {
  console.error('--object-model must be "s", "nano" or "none".');
  process.exit(2);
}
const wanted = [...(objectChoice === "none" ? [] : [["objects", MODELS[objectChoice]]]), ...(flag("--no-faces") ? [] : [["faces", MODELS.faces]])];

console.log("Video Studio: optional object and face detection\n");
if (!flag("--skip-runtime")) console.log(`  runtime  ${RUNTIME.name} ${RUNTIME.version} (${RUNTIME.license}, about 300 MB) -> ${runtimeDir}`);
for (const [kind, m] of wanted) console.log(`  ${kind.padEnd(8)} ${m.file} (${m.license}; ${m.note}) -> ${modelsDir}\n           ${m.attribution}`);
console.log("\nDetection runs on this machine; frames are never sent anywhere. Check each licence fits your use.\n");

if (!flag("--skip-runtime")) {
  mkdirSync(runtimeDir, { recursive: true });
  if (!existsSync(path.join(runtimeDir, "package.json"))) writeFileSync(path.join(runtimeDir, "package.json"), JSON.stringify({ name: "video-studio-runtime", private: true }, null, 2));
  console.log(`Installing ${RUNTIME.name}@${RUNTIME.version}...`);
  const npm = process.platform === "win32" ? "npm.cmd" : "npm";
  const r = spawnSync(npm, ["install", "--prefix", runtimeDir, "--no-audit", "--no-fund", `${RUNTIME.name}@${RUNTIME.version}`], { stdio: "inherit" });
  if (r.status !== 0) {
    console.error("npm install failed.");
    process.exit(1);
  }
}

mkdirSync(modelsDir, { recursive: true });
const sha256 = (buf) => createHash("sha256").update(buf).digest("hex");
for (const [kind, m] of wanted) {
  const target = path.join(modelsDir, m.file);
  if (existsSync(target) && sha256(readFileSync(target)) === m.sha256) {
    console.log(`${m.file}: already present, hash matches.`);
    continue;
  }
  console.log(`Downloading ${m.file} (${kind})...`);
  const res = await fetch(m.url, { redirect: "follow" });
  if (!res.ok) {
    console.error(`Download failed: HTTP ${res.status} for ${m.url}`);
    process.exit(1);
  }
  const buf = Buffer.from(await res.arrayBuffer());
  const got = sha256(buf);
  if (got !== m.sha256) {
    console.error(`${m.file}: SHA-256 ${got} does not match the pinned ${m.sha256}. Not installed.`);
    process.exit(1);
  }
  writeFileSync(`${target}.partial`, buf);
  renameSync(`${target}.partial`, target);
  console.log(`${m.file}: ${(buf.length / 1e6).toFixed(1)} MB, hash verified.`);
}

const detection = {
  ...(option("--runtime-dir") ? { runtimeDir } : {}),
  ...Object.fromEntries(wanted.map(([kind, m]) => [kind === "objects" ? "objectModel" : "faceModel", { path: path.join(modelsDir, m.file), license: m.license, attribution: m.attribution }]))
};
console.log(`\nDone. Add this under "engines" in ${config.source === "defaults" ? "your video-studio.config.json" : config.source}, then restart the server:\n`);
console.log(JSON.stringify({ detection }, null, 2).split("\n").slice(1, -1).join("\n"));
console.log("\nCheck with list_available_models or list_capabilities (section analysis).");
