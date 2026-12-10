/**
 * Speech workflow self-check (milestone 0.2): transcription, transcript search,
 * filler removal, generated + burned-in captions, narration and ducking.
 *
 * Needs whisper-cli and a ggml model (VIDEO_STUDIO_WHISPER_MODEL or the local
 * config) and macOS `say` to make a speech fixture; skips otherwise. Piper is
 * replaced by a stub that writes a tone, so only the contract is tested.
 * Burn-in is checked when FFmpeg has libass (VIDEO_STUDIO_FFMPEG or ffmpeg-full).
 *
 *   npm run build && node apps/mcp-server/scripts/speech-smoke.mjs [--keep]
 */
import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport, getDefaultEnvironment } from "@modelcontextprotocol/client/stdio";

const root = path.resolve(import.meta.dirname, "../../..");
const keep = process.argv.includes("--keep");
const skip = (why) => {
  console.error(`Speech smoke test skipped: ${why}`);
  process.exit(0);
};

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
const model = expand(process.env.VIDEO_STUDIO_WHISPER_MODEL ?? localConfig.engines?.whisper?.model);
if (!model || !existsSync(model)) skip("no whisper model (set VIDEO_STUDIO_WHISPER_MODEL).");
if (!has("whisper-cli")) skip("whisper-cli not found.");
if (!has("say")) skip("macOS `say` is needed to make the speech fixture.");

const full = "/opt/homebrew/opt/ffmpeg-full/bin/ffmpeg";
const ffmpeg = process.env.VIDEO_STUDIO_FFMPEG ?? (existsSync(full) ? full : "ffmpeg");
const ffprobe = ffmpeg.replace(/ffmpeg$/, "ffprobe");
const libass = execFileSync(ffmpeg, ["-hide_banner", "-filters"], { encoding: "utf8" }).split("\n").some((l) => / ass +V->V/.test(l));

const work = realpathSync(mkdtempSync(path.join(tmpdir(), "vs-speech-")));
const media = path.join(work, "media");
mkdirSync(media);

// Speech fixture: a synthetic voice with hesitations over a test picture.
const script = "Hello everyone. Um, today we are going to edit a video together. Uh, first we look at the pricing page. Then, um, we export it. Thanks for watching.";
execFileSync("say", ["-o", path.join(media, "speech.aiff"), script]);
execFileSync(ffmpeg, ["-loglevel", "error", "-y", "-f", "lavfi", "-i", "testsrc2=size=1280x720:rate=30", "-i", path.join(media, "speech.aiff"), "-shortest", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-ar", "48000", path.join(media, "speech.mp4")]);
execFileSync(ffmpeg, ["-loglevel", "error", "-y", "-f", "lavfi", "-i", "sine=frequency=330:duration=20", "-ar", "48000", "-ac", "2", path.join(media, "music.wav")]);

// Piper stand-in: same command-line contract (--model, --output_file, text on stdin).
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
    allowedRoots: [media, path.join(work, "out")],
    dataDir: path.join(work, "data"),
    ffmpegPath: ffmpeg,
    ffprobePath: ffprobe,
    logLevel: "warn",
    engines: {
      whisper: { path: "whisper-cli", model, language: "en" },
      piper: { path: stub, voices: [{ id: "test_voice", model: voiceModel, license: "CC0-1.0", attribution: "Test tone, not a voice" }] }
    }
  })
);
mkdirSync(path.join(work, "out"));

const client = new Client({ name: "video-studio-speech-smoke", version: "1.0.0" });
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
    assert.equal(res.isError, true, `${name} should have failed: ${text.slice(0, 400)}`);
    if (match) assert.match(text, match, `${name} failed for the wrong reason: ${text.slice(0, 400)}`);
  } else assert.ok(!res.isError, `${name} failed: ${text.slice(0, 1500)}`);
  console.error(`${String(step).padStart(2)}. ${name}${expectError ? " (expected error)" : ""} ${Date.now() - started}ms`);
  return { data: res.structuredContent, text };
}
async function finish(job) {
  let r = job;
  while (r.data.status === "queued" || r.data.status === "running") r = await call("get_render_status", { job_id: r.data.job_id, wait_seconds: 30 });
  assert.equal(r.data.status, "succeeded", r.text);
  return r.data.result;
}

try {
  const speech = (await call("list_capabilities", { section: "speech" })).data.speech;
  assert.equal(speech.transcription.available, true, JSON.stringify(speech.transcription));
  assert.equal(speech.narration.available, true, JSON.stringify(speech.narration));

  const P = (await call("create_project", { name: "Speech smoke", width: 1280, height: 720, frame_rate: 30 })).data.project_id;
  const imp = (await call("import_media", { project_id: P, paths: [path.join(media, "speech.mp4"), path.join(media, "music.wav")], license: { spdx: "CC0-1.0" } })).data;
  const [talk, music] = imp.imported.map((a) => a.asset_id);
  const V1 = (await call("create_track", { project_id: P, kind: "video", name: "V1" })).data.track.track_id;
  const A1 = (await call("create_track", { project_id: P, kind: "audio", name: "Music" })).data.track.track_id;
  await call("add_clip", { project_id: P, track_id: V1, asset_id: talk, start: 0 });
  await call("add_clip", { project_id: P, track_id: A1, asset_id: music, start: 0, volume: 0.5 });

  // Transcription
  const tr = await finish(await call("transcribe_audio", { project_id: P, asset_id: talk, keep_fillers: true, wait_seconds: 55 }));
  assert.ok(tr.words > 15, `few words: ${JSON.stringify(tr)}`);
  console.error(`   transcript: ${tr.preview}`);
  const T = tr.transcript_id;
  const listed = (await call("get_transcript", { project_id: P })).data;
  assert.equal(listed.count, 1);
  const full = (await call("get_transcript", { project_id: P, transcript_id: T, include_words: true })).data;
  assert.ok(full.segments[0].words.length > 0 && full.segments[0].timeline.length > 0);
  const found = (await call("search_transcript", { project_id: P, query: "pricing page" })).data;
  assert.equal(found.total_matches, 1, JSON.stringify(found));
  assert.equal(found.matches[0].timeline.length, 1);
  const res = await client.readResource({ uri: `video-studio://projects/${P}/transcripts/${T}` });
  assert.match(res.contents[0].text, /ai_interpretation/);

  // Filler removal through a plan
  const FILLER = /^(um+|uh+m?|erm?|ah|hmm+|mm+|mhm)$/;
  const fillersIn = (text) => text.toLowerCase().split(/\s+/).map((w) => w.replace(/[^a-z']/g, "")).filter((w) => FILLER.test(w));
  const spoken = full.segments.flatMap((s) => s.words.map((w) => w.text)).join(" ");
  const plan = (await call("remove_fillers", { project_id: P })).data;
  console.error(`   fillers: ${plan.summary}`);
  if (plan.operations.length) {
    const applied = (await call("apply_edit_plan", { project_id: P, plan_id: plan.plan_id })).data;
    assert.equal(applied.operations_applied, plan.operations.length);
    for (const filler of new Set(fillersIn(spoken))) {
      const after = (await call("search_transcript", { project_id: P, query: filler })).data;
      assert.ok(after.total_matches > 0 && after.matches.every((m) => m.timeline.length === 0), `cut filler "${filler}" is still on the timeline: ${JSON.stringify(after.matches)}`);
    }
  } else console.error("   (whisper dropped the fillers for this voice; nothing to cut)");

  // keep_segments plan (previewed only)
  const keepPlan = (await call("create_edit_plan", { project_id: P, strategy: "keep_segments", transcript_id: T, segment_ids: [found.matches[0].segment_id] })).data;
  assert.ok(keepPlan.operations.length >= 1);
  await call("reject_edit_plan", { project_id: P, plan_id: keepPlan.plan_id });

  // Captions
  const subs = (await call("generate_subtitles", { project_id: P, preset: "product_demo", burn_in: libass })).data;
  assert.ok(subs.cues >= 3, JSON.stringify(subs));
  console.error(`   captions: ${subs.sample.map((c) => c.text.replace("\n", " / ")).join(" | ")}`);
  if (plan.operations.length) {
    const cueText = (await call("get_timeline", { project_id: P })).data.tracks.find((t) => t.track_id === subs.track_id).cues.map((c) => c.text).join(" ");
    assert.deepEqual(fillersIn(cueText), [], `captions still contain cut fillers: ${cueText}`);
  }
  const styled = (await call("apply_caption_style", { project_id: P, track_id: subs.track_id, preset: "shorts", style: { position: "bottom", margin_v: 60 } })).data;
  assert.ok(styled.cues_regrouped >= subs.cues, "shorter preset lines should give more cues");
  const ass = (await call("export_timeline", { project_id: P, format: "ass", output_path: path.join(work, "out", "captions.ass") })).data;
  assert.match(readFileSync(ass.path, "utf8"), /PlayResX: 1280/);
  await call("export_timeline", { project_id: P, format: "srt", output_path: path.join(work, "out", "captions.srt") });
  if (libass) {
    const timeline = (await call("get_timeline", { project_id: P })).data;
    const cues = timeline.tracks.find((t) => t.track_id === subs.track_id).cues;
    for (const [i, cue] of [cues[1], cues[3]].entries()) {
      const at = Math.round(((cue.start + cue.end) / 2) * 100) / 100;
      const frame = (await call("render_frame", { project_id: P, at, format: "png", include_image: false })).data;
      const target = path.join(work, "out", `caption-frame-${i + 1}.png`);
      execFileSync("cp", [frame.path, target]);
      console.error(`   frame at ${at}s (cue "${cue.text.replace("\n", " / ")}"): ${target}`);
    }
  } else {
    console.error("   burn-in not checked: this FFmpeg has no libass");
    await call("render_frame", { project_id: P, at: 1 });
  }

  // Narration (stub engine) and ducking
  const voices = (await call("list_voices")).data;
  assert.equal(voices.voices[0].license, "CC0-1.0");
  await call("generate_narration", { project_id: P, voice_id: "nobody", segments: [{ text: "x" }] }, { expectError: true, match: /not configured/ });
  const narr = await finish(
    await call("generate_narration", { project_id: P, voice_id: "test_voice", segments: [{ text: "Welcome to the demo." }, { text: "Here is the pricing page in detail." }, { text: "Goodbye.", at: 9 }], start_at: 0.5, wait_seconds: 55 })
  );
  assert.equal(narr.segments.length, 3);
  assert.equal(narr.segments[2].start, 9);
  assert.ok(Math.abs(narr.segments[1].start - (narr.segments[0].end + 0.4)) < 0.05, JSON.stringify(narr.segments));
  // Narration timing: re-time the clips to anchors, then undo.
  await call("synchronize_narration", { project_id: P, track_id: narr.track_id, anchors: "markers" }, { expectError: true, match: /no markers/ });
  await call("synchronize_narration", { project_id: P, track_id: V1, anchors: "times", times: [1] }, { expectError: true, match: /not an audio track/ });
  const sync = (await call("synchronize_narration", { project_id: P, track_id: narr.track_id, anchors: "times", times: [12, 1, 5], offset_seconds: 0.2 })).data;
  assert.equal(sync.clips.length, 3);
  assert.ok(Math.abs(sync.clips[0].to - 1.2) < 0.05, JSON.stringify(sync.clips));
  assert.ok(sync.clips[1].to >= 5.2 - 0.05 && sync.clips[1].to >= sync.clips[0].to, JSON.stringify(sync.clips));
  assert.ok(sync.clips[2].to >= 12.2 - 0.05, JSON.stringify(sync.clips));
  await call("undo", { project_id: P });
  const duck = (await call("apply_audio_ducking", { project_id: P, track_id: A1, trigger: "clips", trigger_track_id: narr.track_id, duck_db: -14 })).data;
  assert.ok(duck.ducked_ranges >= 2);
  await call("apply_audio_ducking", { project_id: P, track_id: A1, trigger: "speech", trigger_track_id: V1 }, { expectError: true, match: /keyframes/ });
  await call("undo", { project_id: P });
  const duck2 = (await call("apply_audio_ducking", { project_id: P, track_id: A1, trigger: "speech", trigger_track_id: V1, duck_db: -12 })).data;
  assert.ok(duck2.ducked_ranges >= 1);
  const report = (await call("get_license_report", { project_id: P })).data;
  assert.match(JSON.stringify(report.project_media), /Piper voice/);

  const out = await finish(await call("render_segment", { project_id: P, start: 0, end: 6, wait_seconds: 55 }));
  assert.equal(out.validation.ok, true, JSON.stringify(out.validation));

  console.error(`\nSpeech smoke test passed (${step} tool calls). Work dir: ${work}`);
} finally {
  await client.close();
  if (!keep) rmSync(work, { recursive: true, force: true });
}
