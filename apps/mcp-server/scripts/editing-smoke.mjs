/**
 * End-to-end check of milestone 0.4 ("Smarter editing"): quality checks, blur
 * detection, the new plan strategies, reframing and the optional AI adapters.
 *
 * The transcript-based strategies (repeated takes, keyword highlights, B-roll
 * matching) also run when whisper-cli, a ggml model and macOS `say` exist.
 * OCR runs when Tesseract and an FFmpeg with drawtext exist; scene
 * descriptions and subtitle translation when a local Ollama server has an
 * Apache-2.0 vision model (qwen3.5) and text model (qwen3) pulled. The smoke
 * enables Ollama in a temporary config; the server's default keeps it off.
 *
 *   npm run build && npm run fixtures && npm run smoke:editing [-- --keep]
 */
import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport, getDefaultEnvironment } from "@modelcontextprotocol/client/stdio";

const root = path.resolve(import.meta.dirname, "../../..");
const fixtures = path.join(root, "fixtures", "generated");
for (const f of ["talk.mp4", "broll.mp4", "soft.mp4", "cast.mp4", "beat.wav", "wide.mp4", "logo.png"]) {
  if (!existsSync(path.join(fixtures, f))) {
    console.error(`Fixture ${f} missing: run \`npm run fixtures\` first.`);
    process.exit(1);
  }
}
const work = realpathSync(mkdtempSync(path.join(tmpdir(), "vs-edit-smoke-")));
const keep = process.argv.includes("--keep");
const has = (cmd) => {
  try {
    execFileSync("/usr/bin/which", [cmd], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
};
let localConfig = {};
try {
  localConfig = JSON.parse(readFileSync(path.join(root, "video-studio.config.json"), "utf8"));
} catch {
  // optional
}
const expand = (p) => (p?.startsWith("~/") ? path.join(homedir(), p.slice(2)) : p);
const whisperModel = expand(process.env.VIDEO_STUDIO_WHISPER_MODEL ?? localConfig.engines?.whisper?.model);
const speech = !!whisperModel && existsSync(whisperModel) && has("whisper-cli") && has("say");
const ffmpegBin = process.env.VIDEO_STUDIO_FFMPEG ?? (existsSync("/opt/homebrew/opt/ffmpeg-full/bin/ffmpeg") ? "/opt/homebrew/opt/ffmpeg-full/bin/ffmpeg" : "ffmpeg");
const drawtext = execFileSync(ffmpegBin, ["-hide_banner", "-filters"], { encoding: "utf8" }).split("\n").some((l) => / drawtext +V->V/.test(l));
const ocr = has("tesseract") && drawtext;
// Optional local models: only Apache-2.0 ones are used here (licences checked with `ollama show`).
let ollamaModels = [];
try {
  const tags = await (await fetch("http://127.0.0.1:11434/api/tags", { signal: AbortSignal.timeout(2000) })).json();
  ollamaModels = (tags.models ?? []).map((m) => m.name);
} catch {
  // not running
}
const visionModel = ["qwen3.5:9b", "qwen3.5:9b-q4_K_M"].find((m) => ollamaModels.includes(m));
const textModel = ["qwen3:4b-instruct", "qwen3.5:9b"].find((m) => ollamaModels.includes(m));
const smokeConfig = path.join(work, "smoke-config.json");
writeFileSync(
  smokeConfig,
  JSON.stringify({
    ...(localConfig.ffmpegPath ? { ffmpegPath: localConfig.ffmpegPath, ffprobePath: localConfig.ffprobePath } : {}),
    engines: {
      ...(whisperModel ? { whisper: { model: whisperModel } } : {}),
      ollama: {
        enabled: Boolean(visionModel && textModel),
        url: "http://127.0.0.1:11434",
        ...(visionModel ? { visionModel: { name: visionModel, license: "Apache-2.0" } } : {}),
        ...(textModel ? { textModel: { name: textModel, license: "Apache-2.0" } } : {})
      }
    }
  })
);
// B-roll whose file name says what it shows.
copyFileSync(path.join(fixtures, "soft.mp4"), path.join(work, "pricing-chart.mp4"));

const client = new Client({ name: "video-studio-editing-smoke", version: "1.0.0" });
await client.connect(
  new StdioClientTransport({
    command: process.execPath,
    args: [path.join(root, "apps/mcp-server/dist/index.js")],
    env: {
      ...getDefaultEnvironment(),
      ...(process.env.VIDEO_STUDIO_FFMPEG ? { VIDEO_STUDIO_FFMPEG: process.env.VIDEO_STUDIO_FFMPEG } : {}),
      VIDEO_STUDIO_CONFIG: smokeConfig,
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

  // --- Plan strategies without a transcript: talk.mp4 (silent 2-4 s and 6-7.5 s, black 3-4 s) then broll.mp4
  const P2 = (await call("create_project", { name: "Planning smoke", width: 1280, height: 720, frame_rate: 30 })).data.project_id;
  const imp2 = await call("import_media", { project_id: P2, paths: [path.join(fixtures, "talk.mp4"), path.join(fixtures, "broll.mp4"), path.join(work, "pricing-chart.mp4")] });
  const B = Object.fromEntries(imp2.data.imported.map((a) => [a.name.split(".")[0], a.asset_id]));
  const W1 = (await call("create_track", { project_id: P2, kind: "video", name: "V1" })).data.track.track_id;
  await call("add_clip", { project_id: P2, track_id: W1, asset_id: B.talk, start: 0 });
  await call("add_clip", { project_id: P2, track_id: W1, asset_id: B.broll, start: 8 });

  const jc = (await call("create_edit_plan", { project_id: P2, strategy: "jump_cuts", min_pause_seconds: 0.5, keep_pause_seconds: 0.2 })).data;
  assert.equal(jc.strategy, "jump_cuts");
  assert.ok(jc.analyses_run?.length >= 1, "silence analysed on demand");
  const jcRanges = jc.operations.map((o) => [o.start, o.end]);
  assert.ok(jcRanges.some(([a, b]) => Math.abs(a - 2.1) < 0.1 && Math.abs(b - 3.9) < 0.1) && jcRanges.some(([a, b]) => Math.abs(a - 6.1) < 0.1 && Math.abs(b - 7.4) < 0.1), JSON.stringify(jcRanges));
  assert.ok(jc.operations.every((o) => o.provenance === "heuristic"));

  const hl = (await call("generate_highlights", { project_id: P2, target_seconds: 6, moment_padding_seconds: 0 })).data;
  assert.equal(hl.strategy, "highlights");
  assert.ok(hl.estimate.resulting_duration_seconds <= 6.3 && hl.estimate.resulting_duration_seconds >= 3, JSON.stringify(hl.estimate));
  const chosen = hl.moments.filter((m) => m.selected);
  assert.ok(chosen.length >= 1 && chosen.every((m) => (m.features.silence ?? 0) < 0.5), JSON.stringify(hl.moments));
  assert.ok(hl.moments.some((m) => m.source === "scene"), "moments follow the scene analysis");
  const hlPreview = await call("preview_edit_plan", { project_id: P2, plan_id: hl.plan_id, render_preview: true, wait_seconds: 55 });
  assert.equal(hlPreview.data.preview.status, "succeeded", hlPreview.text.slice(0, 800));
  assert.ok(Math.abs(hlPreview.data.preview.resulting_duration_seconds - hl.estimate.resulting_duration_seconds) < 0.05);

  const alts = (await call("generate_edit_alternatives", { project_id: P2, targets_seconds: [8, 4] })).data.versions;
  assert.deepEqual(alts.map((v) => v.target_seconds), [4, 8]);
  assert.ok(alts.every((v) => v.resulting_seconds <= v.target_seconds * 1.05 + 0.4), JSON.stringify(alts));
  assert.ok(alts[0].resulting_seconds < alts[1].resulting_seconds);

  // Apply one plan and undo it: plans are ordinary undoable edits.
  const applied = (await call("apply_edit_plan", { project_id: P2, plan_id: hl.plan_id })).data;
  assert.ok(Math.abs(applied.duration_seconds - hl.estimate.resulting_duration_seconds) < 0.05, JSON.stringify(applied));
  await call("undo", { project_id: P2 });
  // Undo returns to the content the other plans were made for, so they are not stale.
  const alt = (await call("apply_edit_plan", { project_id: P2, plan_id: alts[0].plan_id })).data;
  assert.ok(Math.abs(alt.duration_seconds - alts[0].resulting_seconds) < 0.05, JSON.stringify(alt));
  await call("undo", { project_id: P2 });

  const br = (await call("suggest_broll", { project_id: P2, min_shot_seconds: 3.5, cover_seconds: 2, add_markers: true })).data;
  assert.ok(br.suggestions.some((x) => x.shot.start >= 3.9 && x.shot.end <= 8.1), JSON.stringify(br.suggestions));
  assert.equal(br.markers_added, br.suggestions.length);
  assert.ok(br.suggestions[0].candidates.some((c) => c.asset_id === B["pricing-chart"]));


  // --- Reframing: wide.mp4 has its subject on the left for 3 s, then on the right
  const P4 = (await call("create_project", { name: "Reframe smoke", width: 1280, height: 720, frame_rate: 30 })).data.project_id;
  const imp4 = (await call("import_media", { project_id: P4, paths: [path.join(fixtures, "wide.mp4"), path.join(fixtures, "logo.png")] })).data.imported;
  const R1 = (await call("create_track", { project_id: P4, kind: "video", name: "V1" })).data.track.track_id;
  const R2 = (await call("create_track", { project_id: P4, kind: "video", name: "Logo" })).data.track.track_id;
  await call("add_clip", { project_id: P4, track_id: R1, asset_id: imp4[0].asset_id, start: 0 });
  await call("add_clip", { project_id: P4, track_id: R2, asset_id: imp4[1].asset_id, start: 0, duration: 2, transform: { scale: 0.2, offset_x: 500, offset_y: -250 } });
  const rf = (await job("reframe_video", { project_id: P4, aspect: "9:16" })).result;
  console.error(`   reframe: ${rf.shots.map((x) => `${x.start}-${x.end}s centre ${x.kept_center} (inside ${x.interest_inside})`).join("; ")}`);
  assert.deepEqual(rf.canvas, { width: 720, height: 1280 });
  assert.equal(rf.shots.length, 2, JSON.stringify(rf.shots));
  assert.ok(Math.abs(rf.shots[0].end - 3) < 0.1);
  assert.ok(rf.shots[0].kept_center > 0.1 && rf.shots[0].kept_center < 0.3, JSON.stringify(rf.shots[0]));
  assert.ok(rf.shots[1].kept_center > 0.7 && rf.shots[1].kept_center < 0.9, JSON.stringify(rf.shots[1]));
  assert.ok(rf.left_as_is?.some((x) => /full-frame/.test(x.reason)), "the logo overlay is left alone");
  assert.ok(existsSync(rf.crop_map.path));
  const vertical = (await call("get_timeline", { project_id: rf.project_id })).data;
  assert.equal(vertical.settings?.width ?? vertical.width, 720, JSON.stringify(vertical).slice(0, 300));
  const original = (await call("get_timeline", { project_id: P4 })).data;
  assert.equal(original.settings?.width ?? original.width, 1280, "the source project is unchanged");
  for (const at of [1.5, 4.5]) {
    const fr = (await call("render_frame", { project_id: rf.project_id, at, height: 1280, format: "png", include_image: false })).data;
    assert.equal(fr.width, 720);
    console.error(`   reframed frame at ${at}s: ${fr.path}`);
  }
  const centred = (await job("reframe_video", { project_id: P4, aspect: "1:1", framing: "center" })).result;
  assert.ok(centred.shots.every((x) => x.offset_x === 0) && centred.canvas.width === 720 && centred.canvas.height === 720);

  // --- Transcript-based strategies (optional engines)
  if (speech) {
    const media = path.join(work, "speech");
    execFileSync("mkdir", [media]);
    const script =
      "So today we are going to. [[slnc 900]] Sorry, let me start again. [[slnc 400]] So today we are going to talk about pricing. [[slnc 1500]] Pricing has three simple tiers. [[slnc 300]] Thanks for watching.";
    execFileSync("say", ["-o", path.join(media, "take.aiff"), script]);
    execFileSync(ffmpegBin, ["-loglevel", "error", "-y", "-f", "lavfi", "-i", "testsrc2=size=1280x720:rate=30", "-i", path.join(media, "take.aiff"), "-shortest", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-ar", "48000", path.join(media, "take.mp4")]);
    const P3 = (await call("create_project", { name: "Takes smoke", width: 1280, height: 720, frame_rate: 30 })).data.project_id;
    const imp3 = (await call("import_media", { project_id: P3, paths: [path.join(media, "take.mp4"), path.join(work, "pricing-chart.mp4")] })).data.imported;
    const T1 = (await call("create_track", { project_id: P3, kind: "video", name: "V1" })).data.track.track_id;
    await call("add_clip", { project_id: P3, track_id: T1, asset_id: imp3[0].asset_id, start: 0 });
    let tr = await call("transcribe_audio", { project_id: P3, asset_id: imp3[0].asset_id, wait_seconds: 55 });
    while (tr.data.status === "queued" || tr.data.status === "running") tr = await call("get_render_status", { job_id: tr.data.job_id, wait_seconds: 30 });
    assert.equal(tr.data.status, "succeeded", tr.text);
    console.error(`   transcript: ${tr.data.result.preview}`);

    const takes = (await call("create_edit_plan", { project_id: P3, strategy: "remove_repeated_takes" })).data;
    assert.ok(takes.operations.length >= 1, JSON.stringify(takes));
    const op = takes.operations[0];
    assert.ok(op.start < 0.5 && op.provenance === "ai_interpretation", JSON.stringify(op));
    assert.ok(op.evidence.some((e) => /^\[kept\] So,? today/i.test(e.text ?? "")), JSON.stringify(op.evidence));
    console.error(`   repeated take: ${op.start}-${op.end} s: ${op.reason}`);

    const jcw = (await call("create_edit_plan", { project_id: P3, strategy: "jump_cuts", min_pause_seconds: 0.6 })).data;
    assert.ok(jcw.operations.some((o) => o.provenance === "ai_interpretation" && o.end - o.start > 1), JSON.stringify(jcw.operations));

    const kw = (await call("generate_highlights", { project_id: P3, target_seconds: 4, keywords: ["pricing"] })).data;
    const kept = kw.moments.filter((m) => m.selected);
    assert.ok(kept.length >= 1 && kept.every((m) => /pricing/i.test(m.text ?? "")), JSON.stringify(kw.moments));

    const brw = (await call("suggest_broll", { project_id: P3, min_shot_seconds: 4, cover_seconds: 2 })).data;
    assert.ok(brw.suggestions.some((x) => x.candidates[0]?.matched_terms.includes("pricing")), JSON.stringify(brw.suggestions));
  } else console.error("   (transcript-based strategies skipped: whisper-cli, a model or `say` missing)");

  // --- Optional AI analysis
  const models = (await call("list_available_models")).data;
  assert.equal(models.ollama.enabled, Boolean(visionModel && textModel));
  assert.equal(models.ocr.available, has("tesseract"));
  if (ocr) {
    const font = ["/System/Library/Fonts/Supplemental/Arial.ttf", "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf"].find((f) => existsSync(f));
    const fontArg = font ? `fontfile=${font}:` : "";
    execFileSync(ffmpegBin, [
      "-loglevel", "error", "-y", "-f", "lavfi", "-i", "color=c=0x202830:s=1280x720:r=30:d=6",
      "-vf", `drawtext=${fontArg}text='Login screen':fontsize=96:fontcolor=white:x=(w-tw)/2:y=(h-th)/2:enable='lt(t,3)',drawtext=${fontArg}text='Pricing plans':fontsize=96:fontcolor=white:x=(w-tw)/2:y=(h-th)/2:enable='gte(t,3)',format=yuv420p`,
      "-c:v", "libx264", "-preset", "veryfast", path.join(work, "slides.mp4")
    ]);
    const slides = (await call("import_media", { project_id: P4, paths: [path.join(work, "slides.mp4")] })).data.imported[0].asset_id;
    await call("add_clip", { project_id: P4, track_id: R1, asset_id: slides, start: 6 });
    const text = (await job("detect_text", { project_id: P4, asset_id: slides, interval_seconds: 1 })).result;
    console.error(`   OCR: ${text.segments.map((x) => `${x.start}-${x.end}s "${x.text}"`).join("; ")}`);
    assert.equal(text.provenance, "ai_interpretation");
    assert.ok(text.segments.some((x) => /login screen/i.test(x.text) && x.start === 0 && x.end === 3), JSON.stringify(text.segments));
    assert.ok(text.segments.some((x) => /pricing plans/i.test(x.text) && x.start === 3), JSON.stringify(text.segments));
    const found = (await call("search_video_content", { project_id: P4, query: "pricing plans" })).data;
    assert.equal(found.hits[0].source, "on_screen_text");
    assert.equal(found.hits[0].timeline[0].start, 9, JSON.stringify(found.hits[0]));
  } else console.error("   (OCR skipped: tesseract or an FFmpeg with drawtext missing)");

  if (visionModel && textModel) {
    const desc = await call("describe_scenes", { project_id: P4, asset_id: imp4[0].asset_id, wait_seconds: 55 });
    let d = desc.data;
    while (d.status === "queued" || d.status === "running") d = (await call("get_render_status", { job_id: d.job_id, wait_seconds: 50 })).data;
    assert.equal(d.status, "succeeded", JSON.stringify(d).slice(0, 800));
    console.error(`   descriptions (${visionModel}): ${d.result.shots.map((x) => `${x.start}-${x.end}s ${x.description} [${x.objects.join(", ")}]`).join(" | ")}`);
    assert.ok(d.result.shots.length >= 2 && d.result.shots.every((x) => x.description.length > 5));
    const word = d.result.shots[0].objects[0] ?? d.result.shots[0].description.split(/\s+/).find((w) => w.length > 4);
    const byDesc = (await call("search_video_content", { project_id: P4, query: word, sources: ["description"] })).data;
    assert.ok(byDesc.hits.length >= 1 && byDesc.hits[0].source === "description", JSON.stringify(byDesc));

    const tr = await call("translate_subtitles", { project_id: P, track_id: S1, target_language: "German", wait_seconds: 55 });
    let t = tr.data;
    while (t.status === "queued" || t.status === "running") t = (await call("get_render_status", { job_id: t.job_id, wait_seconds: 50 })).data;
    assert.equal(t.status, "succeeded", JSON.stringify(t).slice(0, 800));
    console.error(`   translation (${textModel}): ${t.result.sample.map((x) => `"${x.source}" -> "${x.translated}"`).join("; ")}`);
    assert.equal(t.result.cues, 2);
    assert.ok(t.result.translated >= 1);
    const tl = (await call("get_timeline", { project_id: P })).data;
    const german = tl.tracks.find((x) => x.track_id === t.result.track_id);
    assert.ok(german && (german.hidden === true || german.flags?.hidden === true), JSON.stringify(german ?? tl.tracks.map((x) => x.name)));
  } else {
    await call("describe_scenes", { project_id: P4, asset_id: imp4[0].asset_id }, { expectError: true, match: /Ollama adapter is off|No vision model/ });
    console.error("   (scene descriptions and translation skipped: no local Ollama with qwen3.5 / qwen3)");
  }

  // --- Survey, summary, preview, renderers and project packages
  const revBefore = (await call("get_project_status", { project_id: P })).data.revision;
  const sugg = (await call("suggest_cuts", { project_id: P })).data;
  assert.ok(sugg.suggestions.some((x) => x.kind === "pauses" && x.plan_with === "remove_silence"), JSON.stringify(sugg).slice(0, 1500));
  assert.ok(sugg.suggestions.some((x) => x.kind === "bad_frames"), JSON.stringify(sugg.totals));
  assert.ok(sugg.unavailable.some((u) => u.kind === "fillers"), JSON.stringify(sugg.unavailable));
  assert.equal((await call("get_project_status", { project_id: P })).data.revision, revBefore, "suggest_cuts must not edit");
  const narrative = Boolean(visionModel && textModel);
  const sum = await call("generate_video_summary", { project_id: P, asset_id: A.talk, chapter_min_seconds: 2, narrative, wait_seconds: 55 });
  let sr = sum.data;
  while (sr.status === "queued" || sr.status === "running") sr = (await call("get_render_status", { job_id: sr.job_id, wait_seconds: 50 })).data;
  assert.equal(sr.status, "succeeded", JSON.stringify(sr).slice(0, 800));
  const outline = sr.result.outline;
  assert.ok(Math.abs(outline.duration_seconds - 8) < 0.1 && outline.shots && outline.silence_share > 0.2, JSON.stringify(outline));
  assert.ok(outline.chapters.length >= 2, JSON.stringify(outline.chapters));
  assert.ok(sr.result.missing.some((m) => m.startsWith("transcribe_audio")), JSON.stringify(sr.result.missing));
  if (narrative) {
    assert.equal(sr.result.narrative.provenance, "ai_interpretation");
    console.error(`   summary (${textModel}): ${sr.result.narrative.summary.slice(0, 200)}`);
  }
  const prev = await call("preview_project", { project_id: P, height: 240, storyboard_frames: 8, wait_seconds: 55 });
  assert.equal(prev.data.status, "succeeded", prev.text.slice(0, 800));
  assert.equal(prev.data.result.validation.ok, true, JSON.stringify(prev.data.result.validation));
  assert.ok(existsSync(prev.data.result.storyboard.path) && prev.data.result.storyboard.frames_at.length === 8, JSON.stringify(prev.data.result.storyboard));
  assert.ok(prev.content.some((c) => c.type === "image"), "storyboard returned inline");
  const rend = (await call("list_renderers")).data;
  assert.equal(rend.renderers[0].id, "ffmpeg");
  assert.equal(rend.renderers[0].video_codecs.h264.available, true);
  assert.equal(rend.renderers[1].status, "not used");

  const pkg = path.join(work, "package-all");
  const ex = await job("export_project", { project_id: P, media: "all", output_folder: pkg });
  assert.equal(ex.result.media.referenced, 0, JSON.stringify(ex.result.media));
  assert.ok(existsSync(path.join(pkg, "video-studio-package.json")) && existsSync(path.join(pkg, "timeline.otio")));
  await call("export_project", { project_id: P, output_folder: pkg }, { expectError: true, match: /already exists/ });
  const im = await job("import_project", { package_folder: pkg, name: "Imported copy" });
  assert.ok(im.result.media.every((m) => m.status === "online" && m.source === "package"), JSON.stringify(im.result.media));
  assert.ok(im.result.analyses >= 2, `analyses ${im.result.analyses}`);
  const shape = (tl) => tl.tracks.map((t) => [t.kind, (t.clips ?? t.cues ?? []).map((c) => [c.start, c.end, c.text ?? c.asset_id])]);
  const tlA = (await call("get_timeline", { project_id: P })).data;
  const tlB = (await call("get_timeline", { project_id: im.result.project_id })).data;
  assert.deepEqual(shape(tlB), shape(tlA));
  const fr = await call("render_frame", { project_id: im.result.project_id, at: 1, include_image: false });
  assert.ok(existsSync(fr.data.path));
  // Referenced media: found at its original path. A path outside the allowed folders becomes missing.
  const ref = path.join(work, "package-ref");
  await job("export_project", { project_id: P, media: "none", output_folder: ref });
  const manifest = JSON.parse(readFileSync(path.join(ref, "video-studio-package.json"), "utf8"));
  const proj = JSON.parse(readFileSync(path.join(ref, "project.json"), "utf8"));
  proj.assets[0].path = "/etc/hosts";
  writeFileSync(path.join(ref, "project.json"), JSON.stringify(proj));
  const im2 = await job("import_project", { package_folder: ref });
  const first = im2.result.media.find((m) => m.asset_id === proj.assets[0].id);
  assert.equal(first.status, "missing");
  assert.match(first.reason, /outside the allowed folders/);
  assert.ok(im2.result.media.filter((m) => m !== first).every((m) => m.status === "online" && m.source === "original path"), JSON.stringify(im2.result.media));
  manifest.project.file = "../project.json";
  writeFileSync(path.join(ref, "video-studio-package.json"), JSON.stringify(manifest));
  await call("import_project", { package_folder: ref }, { expectError: true, match: /plain relative path/ });
  await call("import_project", { package_folder: "/etc" }, { expectError: true, match: /outside the allowed folders/ });

  console.error(`\nEditing smoke test passed (${step} tool calls). Work dir: ${work}`);
} finally {
  await client.close();
  if (!keep) rmSync(work, { recursive: true, force: true });
}
