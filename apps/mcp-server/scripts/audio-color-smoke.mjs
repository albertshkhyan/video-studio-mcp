/**
 * End-to-end check of the audio and colour tools (milestone 0.3): beat
 * detection and cutting to music, audio QA, audio effects, colour analysis,
 * correction, matching, LUTs, scopes and before/after frames.
 *
 *   npm run build && npm run fixtures && npm run smoke:audio-color [-- --keep]
 *
 * With --keep the work folder (rendered scopes and before/after images) is
 * left in place for visual inspection. Set VIDEO_STUDIO_FFMPEG to test another
 * FFmpeg build (e.g. one with rubberband and zscale).
 */
import { strict as assert } from "node:assert";
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport, getDefaultEnvironment } from "@modelcontextprotocol/client/stdio";

const root = path.resolve(import.meta.dirname, "../../..");
const fixtures = path.join(root, "fixtures", "generated");
for (const f of ["talk.mp4", "broll.mp4", "beat.wav", "clipped.wav", "cast.mp4"]) {
  if (!existsSync(path.join(fixtures, f))) {
    console.error(`Fixture ${f} missing: run \`npm run fixtures\` first.`);
    process.exit(1);
  }
}
const work = realpathSync(mkdtempSync(path.join(tmpdir(), "vs-av-smoke-")));
const keep = process.argv.includes("--keep");

const client = new Client({ name: "video-studio-av-smoke", version: "1.0.0" });
await client.connect(
  new StdioClientTransport({
    command: process.execPath,
    args: [path.join(root, "apps/mcp-server/dist/index.js")],
    env: {
      ...getDefaultEnvironment(),
      ...(process.env.VIDEO_STUDIO_FFMPEG ? { VIDEO_STUDIO_FFMPEG: process.env.VIDEO_STUDIO_FFMPEG } : {}),
      ...(process.env.VIDEO_STUDIO_FFPROBE ? { VIDEO_STUDIO_FFPROBE: process.env.VIDEO_STUDIO_FFPROBE } : {}),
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
  return r.data.result;
};
const near = (a, b, tol) => Math.abs(a - b) <= tol;

try {
  const { tools } = await client.listTools();
  const names = new Set(tools.map((t) => t.name));
  for (const t of ["detect_beats", "synchronize_to_music", "audio_quality_report", "enhance_audio", "update_effect", "analyze_colors", "apply_color_correction", "apply_lut", "match_color_grade", "generate_color_scopes", "render_before_after"]) {
    assert.ok(names.has(t), `missing tool ${t}`);
  }
  const caps = (await call("list_capabilities", { section: "all" })).data;
  const effect = (id) => caps.effects.find((e) => e.id === id);
  assert.ok(caps.analysis.available.some((a) => a.kind === "beats"));
  assert.ok(caps.analysis.edit_plan_strategies.some((s) => s.strategy === "snap_to_beats"));
  const hasRubberband = effect("pitch_shift").status === "available";
  const hasZscale = effect("tonemap_sdr").status === "available";
  console.error(`   (FFmpeg: rubberband ${hasRubberband ? "yes" : "no"}, zscale ${hasZscale ? "yes" : "no"})`);

  const P = (await call("create_project", { name: "AV smoke", width: 1280, height: 720, frame_rate: 30 })).data.project_id;
  const imp = await call("import_media", { project_id: P, paths: ["talk.mp4", "broll.mp4", "beat.wav", "clipped.wav", "cast.mp4"].map((f) => path.join(fixtures, f)) });
  assert.equal(imp.data.imported.length, 5);
  const A = Object.fromEntries(imp.data.imported.map((a) => [a.name.split(".")[0], a.asset_id]));
  const V1 = (await call("create_track", { project_id: P, kind: "video", name: "V1" })).data.track.track_id;
  const M = (await call("create_track", { project_id: P, kind: "audio", name: "Music" })).data.track.track_id;
  const clip = async (track, asset, start, source_in, duration) => (await call("add_clip", { project_id: P, track_id: track, asset_id: asset, start, source_in, duration })).data.clip.clip_id;
  const talk = await clip(V1, A.talk, 0, 0.5, 2.4);
  const broll = await clip(V1, A.broll, 2.4, 3.2, 2.4);
  const cast = await clip(V1, A.cast, 4.8, 0.3, 2.5);
  await clip(M, A.beat, 0, 0, 7.3);
  console.error(`   clips: talk ${talk}, broll ${broll}, cast ${cast}`);

  // --- Beats and cutting to music
  const beats = (await job("detect_beats", { project_id: P, asset_id: A.beat, add_markers: true, marker_every: 4 })).analyses[0];
  assert.ok(near(beats.summary.bpm, 128, 128 * 0.02), `expected ~128 BPM, got ${beats.summary.bpm}`);
  const firstBeats = beats.segments.slice(0, 4).map((s) => s.start);
  firstBeats.forEach((t, i) => assert.ok(near(t, i * 0.46875, 0.035), `beat ${i} at ${t}`));
  const markers = (await call("get_timeline", { project_id: P })).data.markers;
  assert.ok(markers.length >= 3, `beat markers: ${JSON.stringify(markers).slice(0, 300)}`);
  await call("detect_beats", { project_id: P, asset_id: A.beat, min_bpm: 100, max_bpm: 150 }, { expectError: true, match: /factor of 2/ });

  const plan = (await call("synchronize_to_music", { project_id: P, music_asset_id: A.beat, max_shift_seconds: 0.25 })).data;
  assert.equal(plan.strategy, "snap_to_beats");
  assert.equal(plan.operations.length, 2, JSON.stringify(plan).slice(0, 1200));
  assert.ok(plan.operations.every((o) => o.kind === "move_cut" && o.cut_to !== undefined));
  await call("apply_edit_plan", { project_id: P, plan_id: plan.plan_id });
  const tl = (await call("get_timeline", { project_id: P })).data;
  const v1 = tl.tracks.find((t) => t.track_id === V1);
  const cutTimes = v1.clips.slice(0, -1).map((c) => c.end);
  // Beats at 2.344 and 4.688 s, landing on the nearest 30 fps frame.
  assert.ok(near(cutTimes[0], 2.344, 0.02) && near(cutTimes[1], 4.6875, 0.02), `cuts after sync: ${cutTimes}`);
  assert.ok(near(v1.clips.at(-1).end, 7.3, 0.001), "beat sync must not change the duration");

  // --- Audio quality
  const qa = await job("audio_quality_report", { project_id: P, asset_id: A.clipped, min_silence_seconds: 1 });
  const kinds = qa.issues.map((i) => i.kind);
  assert.ok(kinds.includes("clipping"), `QA kinds: ${kinds}`);
  assert.ok(kinds.includes("silence"), `QA kinds: ${kinds}`);
  assert.equal(qa.verdict, "problems");
  const clip0 = qa.issues.find((i) => i.kind === "clipping");
  assert.ok(clip0.at?.some((s) => s.start >= 2.9 && s.end <= 4.1), `clipping times ${JSON.stringify(clip0.at)}`);
  assert.ok(qa.measured.noiseFloorDbfs !== null && qa.measured.noiseFloorDbfs < -30, `noise floor ${qa.measured.noiseFloorDbfs}`);
  const range = await job("audio_quality_report", { project_id: P, asset_id: A.clipped, source_start: 0, source_end: 2.5 });
  assert.ok(!range.issues.some((i) => i.kind === "clipping"), "the first 2.5 s have no clipping");
  const mix = await job("audio_quality_report", { project_id: P, timeline: true, start: 0, end: 5 });
  assert.equal(mix.times_are, "timeline seconds");
  assert.ok(Number.isFinite(mix.measured.integratedLufs));
  await job("audio_quality_report", { project_id: P, file_path: path.join(fixtures, "beat.wav") });
  await call("audio_quality_report", { project_id: P, asset_id: A.clipped, timeline: true }, { expectError: true, match: /exactly one/ });

  // --- Audio effects
  const enh = (await call("enhance_audio", { project_id: P, clip_id: talk, strength: 0.4 })).data;
  assert.match(enh.action, /added/);
  assert.match((await call("enhance_audio", { project_id: P, clip_id: talk, strength: 0.7 })).data.action, /updated/);
  const A2 = (await call("create_track", { project_id: P, kind: "audio", name: "VO" })).data.track.track_id;
  const vo = await clip(A2, A.clipped, 0, 0, 3);
  for (const [fx, params] of [
    ["equalizer", { low_gain: -3, mid_gain: 2, high_gain: 1 }],
    ["limiter", { ceiling: -1.5 }],
    ["channels", { mode: "mono_mix" }]
  ]) {
    await call("apply_effect", { project_id: P, clip_id: vo, effect: fx, params });
  }
  if (hasRubberband) await call("apply_effect", { project_id: P, clip_id: vo, effect: "pitch_shift", params: { semitones: 2 } });
  else await call("apply_effect", { project_id: P, clip_id: vo, effect: "pitch_shift", params: { semitones: 2 } }, { expectError: true, match: /rubberband/ });
  // broll.mp4 has mono audio: there is no left/right to pick.
  await call("apply_effect", { project_id: P, clip_id: broll, effect: "channels", params: { mode: "left_only" } }, { expectError: true, match: /mono/ });
  // --- Levels: normalise, mix, and check the result by measuring the rendered mix
  const dry = await job("normalize_audio", { project_id: P, track_ids: [V1], target_lufs: -20, dry_run: true });
  assert.equal(dry.applied, false);
  assert.ok(dry.clips.length >= 2, JSON.stringify(dry));
  for (const c of dry.clips) assert.ok(c.limited_by !== "target" || Math.abs(c.result_lufs + 20) < 0.11, JSON.stringify(c));
  const norm = await job("normalize_audio", { project_id: P, mode: "tracks", track_ids: [M], target_lufs: -23 });
  assert.equal(norm.applied, true);
  assert.equal(norm.tracks.length, 1);
  assert.ok(norm.tracks[0].limited_by === "target" && Math.abs(norm.tracks[0].result_lufs + 23) < 0.11, JSON.stringify(norm.tracks));
  await call("normalize_audio", { project_id: P, mode: "tracks", clip_ids: [talk] }, { expectError: true, match: /clip_ids only works/ });
  await call("mix_audio", { project_id: P, tracks: [{ track_id: A2, gain_db: -3, target_lufs: -20 }] }, { expectError: true, match: /only one/ });
  await call("mix_audio", { project_id: P, tracks: [{ track_id: A2, relative_to: { track_id: A2, offset_lu: -6 } }] }, { expectError: true, match: /itself/ });
  const mixed = await job("mix_audio", { project_id: P, tracks: [{ track_id: A2, relative_to: { track_id: M, offset_lu: 3 } }, { track_id: V1, gain_db: -6 }] });
  const vo2 = mixed.tracks.find((t) => t.track_id === A2);
  assert.ok(vo2.limited_by !== "target" || Math.abs(vo2.estimated_lufs + 20) < 0.11, JSON.stringify(vo2));
  assert.equal(mixed.tracks.find((t) => t.track_id === V1).level_db.to, -6);
  // Solo the music and measure the rendered mix: it must be close to the -23 LUFS target.
  const solo = (await call("mix_audio", { project_id: P, tracks: [{ track_id: M, solo: true }] })).data;
  assert.match(solo.warnings.join(" "), /soloed/);
  const musicOnly = await job("audio_quality_report", { project_id: P, timeline: true });
  assert.ok(Math.abs(musicOnly.measured.integratedLufs + 23) < 1, `music mix at ${musicOnly.measured.integratedLufs} LUFS`);
  await call("mix_audio", { project_id: P, tracks: [{ track_id: M, solo: false }] });

  const seg = await job("render_segment", { project_id: P, start: 0, end: 3 });
  assert.equal(seg.validation.ok, true, JSON.stringify(seg.validation));

  // --- Colour
  const before = (await call("analyze_colors", { project_id: P, clip_id: cast, samples: 3 })).data;
  const beforeKinds = before.issues.map((i) => i.kind);
  assert.ok(beforeKinds.includes("color_cast") && beforeKinds.includes("low_contrast"), `cast clip issues: ${beforeKinds}`);
  const assetStats = (await call("analyze_colors", { project_id: P, asset_id: A.cast, source_times: [1] })).data;
  assert.equal(assetStats.frames_measured, 1);
  const tlStats = (await call("analyze_colors", { project_id: P, timeline_times: [1, 6] })).data;
  assert.equal(tlStats.frames_measured, 2);

  const auto = (await call("apply_color_correction", { project_id: P, clip_id: cast, mode: "auto", strength: 1, samples: 3 })).data;
  assert.match(auto.action, /added lift_gamma_gain/);
  assert.ok(auto.after.cast.strength < auto.before.cast.strength / 2, `cast ${auto.before.cast.strength} -> ${auto.after.cast.strength}`);
  assert.ok(auto.after.luma.p99 - auto.after.luma.p01 > auto.before.luma.p99 - auto.before.luma.p01 + 0.15, `contrast should widen: ${JSON.stringify({ before: auto.before, after: auto.after, params: auto.params, explanation: auto.explanation })}`);
  const ba = await call("render_before_after", { project_id: P, clip_id: cast });
  assert.ok(ba.content.some((c) => c.type === "image"), "before/after image should be inline");
  console.error(`   before/after: ${ba.data.path}`);

  const scopes = await call("generate_color_scopes", { project_id: P, at: 6 });
  assert.deepEqual(scopes.data.panels, ["picture", "histogram", "waveform", "parade", "vectorscope"]);
  assert.ok(scopes.content.some((c) => c.type === "image"));
  console.error(`   scopes: ${scopes.data.path}`);
  const clipScopes = await call("generate_color_scopes", { project_id: P, clip_id: cast, scopes: ["parade"] });
  assert.deepEqual(clipScopes.data.panels, ["picture", "parade"]);
  await call("generate_color_scopes", { project_id: P, asset_id: A.cast, source_time: 1, scopes: ["vectorscope"], include_image: false });

  // Matching replaces the auto grade (same lift_gamma_gain effect) and must bring the clip closer to the reference.
  const match = (await call("match_color_grade", { project_id: P, clip_id: cast, reference_clip_id: talk, samples: 3 })).data;
  assert.match(match.action, /updated lift_gamma_gain/);
  assert.ok(match.distance_to_reference.after < match.distance_to_reference.before, JSON.stringify(match.distance_to_reference));
  await call("match_color_grade", { project_id: P, clip_id: cast, reference_clip_id: cast }, { expectError: true, match: /different clip/ });

  // LUT: a 2-point warm LUT written to the work folder.
  const lutFile = path.join(work, "warm.cube");
  const entries = [];
  for (let b = 0; b < 2; b++) for (let g = 0; g < 2; g++) for (let r = 0; r < 2; r++) entries.push(`${Math.min(1, r * 1.05).toFixed(4)} ${g.toFixed(4)} ${(b * 0.9).toFixed(4)}`);
  writeFileSync(lutFile, `TITLE "warm"\nLUT_3D_SIZE 2\n${entries.join("\n")}\n`);
  const lut = (await call("apply_lut", { project_id: P, clip_id: broll, lut_path: lutFile, intensity: 0.7 })).data;
  const off = (await call("update_effect", { project_id: P, clip_id: broll, effect_id: lut.effect_id, enabled: false })).data;
  assert.equal(off.effect.enabled, false);
  await call("update_effect", { project_id: P, clip_id: broll, effect_id: lut.effect_id, params: { intensity: 0.5 }, enabled: true });
  await call("update_effect", { project_id: P, clip_id: broll, effect_id: lut.effect_id, params: { intensity: 3 } }, { expectError: true, match: /intensity/ });
  await call("apply_lut", { project_id: P, clip_id: broll, lut_path: "/etc/hosts" }, { expectError: true, match: /outside the allowed folders/ });

  const manual = (await call("apply_color_correction", { project_id: P, clip_id: broll, mode: "manual", exposure: 0.3, temperature: 5200, saturation: 1.1, balance: { highlights_blue: -0.05 } })).data;
  assert.deepEqual(manual.effects.map((e) => e.type), ["exposure", "color_adjust", "color_temperature", "color_balance"]);
  await call("apply_effect", { project_id: P, clip_id: broll, effect: "curves", params: { preset: "medium_contrast", master: "0/0 0.5/0.55 1/1" } });
  await call("apply_effect", { project_id: P, clip_id: broll, effect: "tonemap_sdr", params: {} }, { expectError: true, match: hasZscale ? /HDR/ : /lacks filter/ });
  const frame = await call("render_frame", { project_id: P, at: 3.5 });
  assert.ok(frame.content.some((c) => c.type === "image"));
  const ba2 = await call("render_before_after", { project_id: P, clip_id: broll, at: 3.5 });
  console.error(`   before/after (manual + LUT + curves): ${ba2.data.path}`);
  const full = await job("render_video", { project_id: P, preset: "youtube_1080p", output_path: path.join(work, "av.mp4") });
  assert.equal(full.validation.ok, true, JSON.stringify(full.validation));

  // Undo the last colour edits one by one still works with new effects.
  await call("undo", { project_id: P });

  const { prompts } = await client.listPrompts();
  for (const p of ["clean_up_audio", "color_grade", "cut_to_music"]) assert.ok(prompts.some((x) => x.name === p), `prompt ${p}`);

  console.error(`\nAudio/colour smoke test passed (${step} tool calls). Work dir: ${work}`);
} finally {
  await client.close();
  if (!keep) rmSync(work, { recursive: true, force: true });
}
