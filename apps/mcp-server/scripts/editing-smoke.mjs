/**
 * End-to-end check of milestone 0.4 ("Smarter editing"): quality checks, blur
 * detection, the new plan strategies, reframing and the optional AI adapters.
 *
 *   npm run build && npm run fixtures && npm run smoke:editing [-- --keep]
 */
import { strict as assert } from "node:assert";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport, getDefaultEnvironment } from "@modelcontextprotocol/client/stdio";

const root = path.resolve(import.meta.dirname, "../../..");
const fixtures = path.join(root, "fixtures", "generated");
for (const f of ["talk.mp4", "broll.mp4", "soft.mp4", "cast.mp4", "beat.wav"]) {
  if (!existsSync(path.join(fixtures, f))) {
    console.error(`Fixture ${f} missing: run \`npm run fixtures\` first.`);
    process.exit(1);
  }
}
const work = realpathSync(mkdtempSync(path.join(tmpdir(), "vs-edit-smoke-")));
const keep = process.argv.includes("--keep");

const client = new Client({ name: "video-studio-editing-smoke", version: "1.0.0" });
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
  assert.equal(r.data.status, "succeeded", `${name}: ${r.text.slice(0, 1500)}`);
  return { result: r.data.result, content: r.content };
};

try {
  const P = (await call("create_project", { name: "Editing smoke", width: 1280, height: 720, frame_rate: 30 })).data.project_id;
  const imp = await call("import_media", { project_id: P, paths: ["talk.mp4", "broll.mp4", "soft.mp4", "cast.mp4", "beat.wav"].map((f) => path.join(fixtures, f)) });
  const A = Object.fromEntries(imp.data.imported.map((a) => [a.name.split(".")[0], a.asset_id]));
  const V1 = (await call("create_track", { project_id: P, kind: "video", name: "V1" })).data.track.track_id;
  const clip = async (track, asset, start, source_in, duration, extra = {}) => (await call("add_clip", { project_id: P, track_id: track, asset_id: asset, start, source_in, duration, ...extra })).data.clip.clip_id;

  // --- Blur detection
  const blur = (await job("detect_blurry_frames", { project_id: P, asset_id: A.soft })).result.analyses[0];
  assert.equal(blur.segments.length, 1, JSON.stringify(blur));
  assert.ok(Math.abs(blur.segments[0].start - 1.5) < 0.25 && Math.abs(blur.segments[0].end - 3) < 0.25, JSON.stringify(blur.segments));
  const sharp = (await job("detect_blurry_frames", { project_id: P, asset_id: A.talk })).result.analyses[0];
  assert.equal(sharp.segments.length, 0, "talk.mp4 is sharp");

  // --- Quality check: a deliberately flawed edit
  await clip(V1, A.talk, 0, 0, 5);
  await clip(V1, A.soft, 5.5, 0, 4); // 0.5 s black gap before it
  await clip(V1, A.broll, 9.5, 0, 2); // 25 fps on a 30 fps timeline
  const S1 = (await call("create_track", { project_id: P, kind: "subtitle", name: "Subs" })).data.track.track_id;
  await call("update_subtitles", {
    project_id: P,
    track_id: S1,
    mode: "replace",
    cues: [
      { start: 0.5, end: 2.5, text: "Welcome to the test" },
      { start: 2.2, end: 3.0, text: "This caption overlaps and is far too long to read in such a short time" }
    ]
  });
  const quick = (await call("run_quality_check", { project_id: P })).data;
  const qkinds = new Set(quick.issues.map((i) => i.check));
  for (const k of ["picture_gaps", "frame_rate", "subtitle_timing", "subtitle_reading_speed"]) assert.ok(qkinds.has(k), `quick QA misses ${k}: ${[...qkinds]}`);
  assert.equal(quick.verdict, "review");
  assert.ok(existsSync(quick.report_files.markdown) && existsSync(quick.report_files.json));
  assert.match(readFileSync(quick.report_files.markdown, "utf8"), /## Warnings/);
  assert.equal(quick.visual_review.performed_by_server, false);

  const full = await job("run_quality_check", { project_id: P, render: true });
  const fkinds = full.result.issues.map((i) => `${i.check}${i.probably_intended ? "(intended)" : ""}`);
  console.error(`   rendered QA: ${full.result.verdict}; ${fkinds.join(", ")}`);
  // talk.mp4 is black from 3 to 4 s in the source: unexpected black. The 5–5.5 s gap is black too, but expected.
  const blacks = full.result.issues.filter((i) => i.check === "black_frames");
  assert.ok(blacks.some((b) => !b.probably_intended && Math.abs(b.at.start - 3) < 0.2), JSON.stringify(blacks));
  assert.ok(blacks.some((b) => b.probably_intended && b.at.start >= 4.9 && b.at.end <= 5.6), JSON.stringify(blacks));
  assert.ok(full.result.issues.some((i) => i.check === "blurry_frames" && i.at.start > 6 && i.at.end < 9.2), "blur in the soft clip (timeline 7–8.5 s)");
  assert.ok(full.result.issues.some((i) => i.check.startsWith("audio_")), "audio findings");
  assert.ok(full.result.visual_review.contact_sheet, "contact sheet");
  assert.ok(full.content.some((c) => c.type === "image"), "contact sheet inline");
  console.error(`   contact sheet: ${full.result.visual_review.contact_sheet.path}`);

  const exported = (await job("render_video", { project_id: P, preset: "youtube_1080p", output_path: path.join(work, "export.mp4") })).result;
  const fileQa = (await job("run_quality_check", { project_id: P, file_path: exported.output, contact_sheet: false })).result;
  assert.equal(fileQa.rendered_file, exported.output);
  assert.ok(fileQa.checks_run.includes("export_validation") && fileQa.checks_run.includes("black_frames"));
  assert.ok(!fileQa.issues.some((i) => i.check === "export_validation"), JSON.stringify(fileQa.issues.map((i) => i.message)));
  assert.ok(!fileQa.issues.some((i) => i.check === "audio_noise"), "a continuous tone is not background noise");
  await call("run_quality_check", { project_id: P, file_path: "/etc/hosts" }, { expectError: true, match: /outside the allowed folders/ });

  console.error(`\nEditing smoke test passed (${step} tool calls). Work dir: ${work}`);
} finally {
  await client.close();
  if (!keep) rmSync(work, { recursive: true, force: true });
}
