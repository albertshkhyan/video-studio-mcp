/**
 * Speaker diarization self-check (0.5): a two-voice conversation is
 * transcribed, split into speakers, named, searched by speaker and turned
 * into captions that carry the names (VTT voice tags, ASS names).
 *
 * Needs whisper-cli with a model and macOS `say` (two voices), like the speech
 * smoke test; skips otherwise. Diarization runs the real sherpa-onnx when it is
 * configured (engines.diarization in the local config, or
 * VIDEO_STUDIO_DIARIZATION, VIDEO_STUDIO_DIARIZATION_SEGMENTATION and
 * VIDEO_STUDIO_DIARIZATION_EMBEDDING); otherwise a stub that prints the known
 * turns, so only the contract is tested.
 *
 *   npm run build && node apps/mcp-server/scripts/speakers-smoke.mjs [--keep]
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
  console.error(`Speakers smoke test skipped: ${why}`);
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
if (!has("say")) skip("macOS `say` is needed to make the conversation fixture.");
const voices = execFileSync("say", ["-v", "?"], { encoding: "utf8" });
const pick = (...names) => names.find((n) => new RegExp(`^${n}\\s`, "m").test(voices));
const voiceA = pick("Samantha", "Karen", "Moira", "Tessa");
const voiceB = pick("Daniel", "Fred", "Ralph", "Alex");
if (!voiceA || !voiceB) skip("two English `say` voices are needed (e.g. Samantha and Daniel).");

const ffmpeg = process.env.VIDEO_STUDIO_FFMPEG ?? localConfig.ffmpegPath ?? "ffmpeg";
const ffprobe = ffmpeg.replace(/ffmpeg$/, "ffprobe");
const ff = (...args) => execFileSync(ffmpeg, ["-loglevel", "error", "-y", ...args]);
const duration = (file) => Number(execFileSync(ffprobe, ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", file], { encoding: "utf8" }).trim());

const work = realpathSync(mkdtempSync(path.join(tmpdir(), "vs-speakers-")));
const media = path.join(work, "media");
mkdirSync(media);

// A conversation: A, B, A, B with short pauses, over a test picture.
const lines = [
  [voiceA, "Welcome to the show. Today we are talking about editing video on a laptop, and what makes a cut feel natural."],
  [voiceB, "Thanks for having me. I think the most important thing is rhythm. Every cut should land on a beat in the conversation."],
  [voiceA, "That is a great point. Can you give an example from your own work?"],
  [voiceB, "Sure. In my last documentary we removed almost every pause, and it felt rushed, so we put some of them back."]
];
const PAUSE = 0.6;
const parts = [];
const turns = [];
let t = 0;
for (const [i, [voice, text]] of lines.entries()) {
  const aiff = path.join(media, `line${i}.aiff`);
  execFileSync("say", ["-v", voice, "-o", aiff, text]);
  const wav = path.join(media, `line${i}.wav`);
  ff("-i", aiff, "-ar", "16000", "-ac", "1", wav);
  const d = duration(wav);
  turns.push([t, t + d, i % 2 === 0 ? "speaker_00" : "speaker_01"]);
  t += d + PAUSE;
  parts.push(wav);
}
const pause = path.join(media, "pause.wav");
ff("-f", "lavfi", "-i", `anullsrc=r=16000:cl=mono:d=${PAUSE}`, pause);
const inputs = parts.flatMap((p, i) => (i ? ["-i", pause, "-i", p] : ["-i", p]));
const talkWav = path.join(media, "talk.wav");
ff(...inputs, "-filter_complex", `concat=n=${parts.length * 2 - 1}:v=0:a=1`, talkWav);
const talk = path.join(media, "conversation.mp4");
ff("-f", "lavfi", "-i", "testsrc2=size=1280x720:rate=30", "-i", talkWav, "-shortest", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-ar", "48000", talk);

// The real engine when configured, otherwise a stand-in with the same command-line contract.
const local = localConfig.engines?.diarization ?? {};
const realBinary = process.env.VIDEO_STUDIO_DIARIZATION ?? local.path;
const realSeg = expand(process.env.VIDEO_STUDIO_DIARIZATION_SEGMENTATION ?? local.segmentationModel?.path);
const realEmb = expand(process.env.VIDEO_STUDIO_DIARIZATION_EMBEDDING ?? local.embeddingModel?.path);
const real = Boolean(realBinary && realSeg && realEmb && existsSync(realSeg) && existsSync(realEmb));
let diarization;
if (real) {
  diarization = {
    path: realBinary,
    segmentationModel: { path: realSeg, license: local.segmentationModel?.license ?? "MIT" },
    embeddingModel: { path: realEmb, license: local.embeddingModel?.license ?? "LicenseRef-see-model-card" }
  };
} else {
  const stub = path.join(work, "diarization-stub.sh");
  writeFileSync(
    stub,
    `#!/bin/sh
# Stand-in for sherpa-onnx-offline-speaker-diarization: checks the arguments, prints the known turns.
for a in "$@"; do case "$a" in --segmentation.pyannote-model=*|--embedding.model=*|--clustering.*|--min-duration-*|--*num-threads=*|--print-args=*) ;; --*) echo "unknown flag $a" >&2; exit 2;; *) wav="$a";; esac; done
[ -f "$wav" ] || { echo "no wave file" >&2; exit 1; }
echo "OfflineSpeakerDiarizationConfig(...)"
echo "Started"
${turns.map(([a, b, s]) => `echo "${a.toFixed(3)} -- ${b.toFixed(3)} ${s} confidence=0.9"`).join("\n")}
echo "progress 100.00%" >&2
`
  );
  chmodSync(stub, 0o755);
  const models = path.join(work, "models");
  mkdirSync(models);
  writeFileSync(path.join(models, "segmentation.onnx"), "stub");
  writeFileSync(path.join(models, "embedding.onnx"), "stub");
  diarization = { path: stub, segmentationModel: { path: path.join(models, "segmentation.onnx"), license: "MIT" }, embeddingModel: { path: path.join(models, "embedding.onnx"), license: "CC-BY-4.0" } };
}
console.error(`Diarization: ${real ? `real sherpa-onnx (${path.basename(realEmb)})` : "stub"}`);

const configPath = path.join(work, "config.json");
mkdirSync(path.join(work, "out"));
writeFileSync(
  configPath,
  JSON.stringify({
    allowedRoots: [media, path.join(work, "out")],
    dataDir: path.join(work, "data"),
    ffmpegPath: ffmpeg,
    ffprobePath: ffprobe,
    logLevel: "warn",
    engines: { whisper: { path: "whisper-cli", model, language: "en" }, diarization }
  })
);

const client = new Client({ name: "video-studio-speakers-smoke", version: "1.0.0" });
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
  assert.equal(speech.diarization.available, true, JSON.stringify(speech.diarization));
  assert.deepEqual(speech.diarization.tools, ["detect_speakers", "rename_speakers"]);

  const P = (await call("create_project", { name: "Speakers smoke", width: 1280, height: 720, frame_rate: 30 })).data.project_id;
  const asset = (await call("import_media", { project_id: P, paths: [talk], license: { spdx: "CC0-1.0" } })).data.imported[0].asset_id;
  const V1 = (await call("create_track", { project_id: P, kind: "video", name: "V1" })).data.track.track_id;
  await call("add_clip", { project_id: P, track_id: V1, asset_id: asset, start: 0 });

  await call("search_transcript", { project_id: P, query: "rhythm", speaker: "speaker_00" }, { expectError: true, match: /no transcripts yet/ });
  const transcript = await finish(await call("transcribe_audio", { project_id: P, asset_id: asset, language: "en", keep_fillers: false, wait_seconds: 55 }));
  await call("search_transcript", { project_id: P, query: "rhythm", speaker: "speaker_00" }, { expectError: true, match: /no speakers yet/ });
  await call("detect_speakers", { project_id: P, asset_id: asset, num_speakers: 2, threshold: 0.5 }, { expectError: true, match: /not both/ });

  // Who speaks when.
  const found = await finish(await call("detect_speakers", { project_id: P, asset_id: asset, wait_seconds: 55 }));
  assert.equal(found.provenance, "ai_interpretation");
  assert.equal(found.speakers.length, 2, JSON.stringify(found.speakers));
  assert.equal(found.turns.length, 4, JSON.stringify(found.turns));
  for (const [i, turn] of found.turns.entries()) {
    const [a, b] = turns[i];
    assert.ok(Math.abs(turn.start - a) < 0.6 && Math.abs(turn.end - b) < 0.6, `turn ${i} ${JSON.stringify(turn)} should be near ${a.toFixed(2)}-${b.toFixed(2)}`);
  }
  const first = found.turns[0].speaker;
  const second = found.turns[1].speaker;
  assert.notEqual(first, second, "the two voices get different labels");
  assert.equal(found.turns[2].speaker, first, "the first voice is recognised when it comes back");
  assert.equal(found.turns[3].speaker, second);
  assert.equal(found.transcripts_labelled.length, 1);
  assert.equal(found.transcripts_labelled[0].transcript_id, transcript.transcript_id);

  // Transcript segments now carry speakers, in conversation order.
  const seg = (await call("get_transcript", { project_id: P, transcript_id: transcript.transcript_id, include_words: true })).data;
  assert.equal(seg.speaker_analysis_id, found.analysis_id);
  const order = seg.segments.map((s) => s.speaker).filter((s, i, a) => s !== a[i - 1]);
  assert.deepEqual(order, [first, second, first, second], `speaker changes: ${JSON.stringify(seg.segments.map((s) => [s.speaker, s.text]))}`);
  const welcome = seg.segments.find((s) => /welcome/i.test(s.text));
  const thanks = seg.segments.find((s) => /thanks/i.test(s.text));
  assert.equal(welcome.speaker, first);
  assert.equal(thanks.speaker, second);
  assert.ok(seg.segments.every((s) => s.words.every((w) => w.speaker === s.speaker)), "words agree with their segment");

  // Names.
  await call("rename_speakers", { project_id: P, analysis_id: found.analysis_id, names: { speaker_09: "Nobody" } }, { expectError: true, match: /No speaker "speaker_09"/ });
  const named = (await call("rename_speakers", { project_id: P, analysis_id: found.analysis_id, names: { [first]: "Anna", [second]: "Ben, the guest" } })).data;
  assert.deepEqual(named.transcripts_updated, [transcript.transcript_id]);
  assert.deepEqual(named.speakers.map((s) => s.speaker).sort(), ["Anna", "Ben, the guest"]);
  const analysis = (await call("get_analysis", { project_id: P, analysis_id: found.analysis_id })).data;
  assert.equal(analysis.kind, "speakers");
  assert.equal(analysis.provenance, "ai_interpretation");
  assert.ok(analysis.segments.every((s) => s.label === "Anna" || s.label === "Ben, the guest"));

  // Search by speaker.
  const byBen = (await call("search_transcript", { project_id: P, query: "rhythm", speaker: "Ben, the guest" })).data;
  assert.equal(byBen.total_matches, 1);
  assert.equal(byBen.matches[0].speaker, "Ben, the guest");
  assert.equal((await call("search_transcript", { project_id: P, query: "rhythm", speaker: "Anna" })).data.total_matches, 0);

  // Captions carry the names; a cue never mixes two speakers.
  const subs = (await call("generate_subtitles", { project_id: P, preset: "documentary" })).data;
  assert.ok(subs.sample.every((c) => c.speaker === "Anna" || c.speaker === "Ben, the guest"), JSON.stringify(subs.sample));
  const vtt = path.join(work, "out", "captions.vtt");
  await call("export_timeline", { project_id: P, format: "vtt", track_id: subs.track_id, output_path: vtt });
  const vttText = readFileSync(vtt, "utf8");
  assert.match(vttText, /<v Anna>Welcome/);
  assert.match(vttText, /<v Ben, the guest>Thanks/);
  const ass = path.join(work, "out", "captions.ass");
  await call("export_timeline", { project_id: P, format: "ass", track_id: subs.track_id, output_path: ass });
  assert.match(readFileSync(ass, "utf8"), /^Dialogue: 0,[^,]+,[^,]+,Default,Ben the guest,0,0,0,,/m, "ASS names cannot break the field list");

  const report = (await call("get_license_report")).data;
  const engine = report.optional_engines.find((e) => e.name === "sherpa-onnx");
  assert.equal(engine.license, "Apache-2.0");
  assert.equal(engine.models.length, 2);

  console.error(`\nSpeakers smoke test passed (${step} tool calls, ${real ? "real engine" : "stub engine"}). Work dir: ${work}`);
} finally {
  await client.close();
  if (!keep) rmSync(work, { recursive: true, force: true });
}
