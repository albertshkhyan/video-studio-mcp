/**
 * End-to-end self-check: starts the built server over stdio and drives a real
 * editing workflow against the generated fixtures. Exits non-zero on failure.
 *
 *   npm run build && npm run fixtures && npm run smoke
 */
import { strict as assert } from "node:assert";
import { existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport, getDefaultEnvironment } from "@modelcontextprotocol/client/stdio";

const root = path.resolve(import.meta.dirname, "../../..");
const fixtures = path.join(root, "fixtures", "generated");
if (!existsSync(path.join(fixtures, "talk.mp4"))) {
  console.error("Fixtures missing: run `npm run fixtures` first.");
  process.exit(1);
}
const work = realpathSync(mkdtempSync(path.join(tmpdir(), "vs-smoke-")));
const keep = process.argv.includes("--keep");

const client = new Client({ name: "video-studio-smoke", version: "1.0.0" });
await client.connect(
  new StdioClientTransport({
    command: process.execPath,
    args: [path.join(root, "apps/mcp-server/dist/index.js")],
    env: {
      ...getDefaultEnvironment(),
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
    assert.ok(!res.isError, `${name} failed: ${text.slice(0, 1200)}`);
  }
  console.error(`${String(step).padStart(2)}. ${name}${expectError ? " (expected error)" : ""} ${Date.now() - started}ms`);
  return { data: res.structuredContent, text, content: res.content };
}

try {
  const { tools } = await client.listTools();
  const names = new Set(tools.map((t) => t.name));
  for (const required of ["create_project", "import_media", "add_clip", "trim_clip", "remove_silence", "apply_edit_plan", "render_video", "render_frame", "list_capabilities"]) {
    assert.ok(names.has(required), `missing tool ${required}`);
  }
  for (const t of tools) assert.ok(t.description && t.annotations, `${t.name} needs a description and annotations`);
  console.error(`${tools.length} tools registered`);

  const deps = await call("check_dependencies");
  assert.equal(deps.data.ok, true, JSON.stringify(deps.data.missing_core_filters));

  const { data: project } = await call("create_project", { name: "Smoke test", width: 1280, height: 720, frame_rate: 30 });
  const P = project.project_id;

  // Import: three good files, one outside the allowed roots, one URL
  const imp = await call("import_media", {
    project_id: P,
    paths: ["talk.mp4", "broll.mp4", "logo.png", "music.wav"].map((f) => path.join(fixtures, f)).concat(["/etc/hosts", "http://example.com/a.mp4"]),
    license: { spdx: "CC0-1.0", notes: "generated test media" }
  });
  assert.equal(imp.data.imported.length, 4);
  assert.equal(imp.data.failed.length, 2);
  assert.match(JSON.stringify(imp.data.failed), /outside the allowed folders/);
  const asset = Object.fromEntries(imp.data.imported.map((a) => [a.name.split(".")[0], a.asset_id]));
  const again = await call("import_media", { project_id: P, paths: [path.join(fixtures, "talk.mp4")] });
  assert.equal(again.data.already_present.length, 1, "duplicate import should be detected");

  await call("inspect_media", { path: path.join(fixtures, "..", "generated", "broll.mp4") });
  await call("inspect_media", { path: "relative/clip.mp4" }, { expectError: true, match: /absolute path/ });

  const track = async (kind, name) => (await call("create_track", { project_id: P, kind, name })).data.track.track_id;
  const V1 = await track("video", "Main");
  const V2 = await track("video", "Overlay");
  const A1 = await track("audio", "Music");
  const S1 = await track("subtitle", "Captions");

  const talk = (await call("add_clip", { project_id: P, track_id: V1, asset_id: asset.talk, start: 0 })).data;
  assert.equal(talk.clip.duration, 8);
  const pip = (
    await call("add_clip", { project_id: P, track_id: V2, asset_id: asset.broll, start: 1, duration: 3, audio_enabled: false, transform: { scale: 0.35, offset_x: 380, offset_y: -200 } })
  ).data.clip;
  await call("apply_effect", { project_id: P, clip_id: pip.clip_id, effect: "color_adjust", params: { saturation: 1.4 } });
  await call("apply_effect", { project_id: P, clip_id: pip.clip_id, effect: "fade_in", params: { duration: 0.3 } });
  await call("apply_effect", { project_id: P, clip_id: pip.clip_id, effect: "glitch" }, { expectError: true, match: /planned but not implemented/ });
  await call("apply_effect", { project_id: P, clip_id: pip.clip_id, effect: "color_adjust", params: { saturation: 99 } }, { expectError: true, match: /out of range/ });
  await call("add_clip", { project_id: P, track_id: V2, asset_id: asset.logo, start: 5, duration: 2, transform: { scale: 0.3, offset_y: 250 } });
  await call("add_clip", { project_id: P, track_id: V2, asset_id: asset.logo, start: 6, duration: 1 }, { expectError: true, match: /overlap/i });
  const music = (await call("add_clip", { project_id: P, track_id: A1, asset_id: asset.music, start: 0, duration: 8, volume: 0.3 })).data.clip;
  await call("add_keyframe", { project_id: P, clip_id: music.clip_id, at: 0, value: 0 });
  await call("add_keyframe", { project_id: P, clip_id: music.clip_id, at: 1, value: 0.3 });

  const split = (await call("split_clip", { project_id: P, clip_id: talk.clip.clip_id, at: 5 })).data;
  await call("add_transition", { project_id: P, clip_id: split.right_clip.clip_id, type: "cross_dissolve", duration: 0.5 });
  await call("trim_clip", { project_id: P, clip_id: talk.clip.clip_id, mode: "roll", to: 5.5 });
  await call("trim_clip", { project_id: P, clip_id: talk.clip.clip_id, mode: "roll", to: 5 });
  await call("update_subtitles", {
    project_id: P,
    track_id: S1,
    cues: [
      { start: 0.2, end: 1.8, text: "Hello and welcome." },
      { start: 4.1, end: 5.9, text: "Here is the <b>main</b> point." }
    ]
  });

  const tl = (await call("get_timeline", { project_id: P })).data;
  assert.equal(tl.duration_seconds, 8);
  assert.equal(tl.tracks.length, 4);

  // Stale revision guard
  await call("add_marker", { project_id: P, at: 1, label: "intro", expected_revision: 0 }, { expectError: true, match: /expected revision 0/ });
  await call("add_marker", { project_id: P, at: 1, label: "intro", expected_revision: tl.revision });

  // Look at the edit
  const frame = await call("render_frame", { project_id: P, at: 2 });
  assert.ok(frame.content.some((c) => c.type === "image"), "render_frame should attach the image");
  const sheet = await call("generate_contact_sheet", { project_id: P, asset_id: asset.talk, columns: 3, rows: 2, tile_height: 90 });
  assert.ok(sheet.content.some((c) => c.type === "image"));

  // Analysis
  const scenes = await call("detect_scenes", { project_id: P, asset_id: asset.broll, wait_seconds: 55 });
  assert.equal(scenes.data.status, "succeeded", scenes.text);
  const audio = await call("analyze_audio", { project_id: P, asset_id: asset.talk, wait_seconds: 55 });
  assert.equal(audio.data.status, "succeeded", audio.text);

  // Automatic edit through a reviewed plan
  const plan = (await call("remove_silence", { project_id: P, min_remove_seconds: 0.4, padding_seconds: 0.15 })).data;
  assert.ok(plan.operations.length >= 1, "plan should cut the fixture's silences");
  assert.equal(plan.stale, false);
  const preview = await call("preview_edit_plan", { project_id: P, plan_id: plan.plan_id, render_preview: true, wait_seconds: 55 });
  assert.equal(preview.data.preview.status, "succeeded", preview.text);
  const applied = (await call("apply_edit_plan", { project_id: P, plan_id: plan.plan_id })).data;
  assert.ok(applied.duration_seconds < 8);
  await call("apply_edit_plan", { project_id: P, plan_id: plan.plan_id }, { expectError: true, match: /is applied/ });
  const undone = (await call("undo", { project_id: P })).data;
  assert.equal(undone.duration_seconds, 8);
  const redone = (await call("redo", { project_id: P })).data;
  assert.equal(redone.duration_seconds, applied.duration_seconds);

  // Export
  const render = await call("render_video", { project_id: P, preset: "youtube_1080p", output_path: path.join(work, "out", "smoke.mp4"), wait_seconds: 55 });
  assert.equal(render.data.status, "succeeded", render.text);
  assert.equal(render.data.result.validation.ok, true, JSON.stringify(render.data.result.validation.problems));
  await call("render_video", { project_id: P, output_path: path.join(work, "out", "smoke.mp4") }, { expectError: true, match: /already exists/ });
  await call("render_video", { project_id: P, output_path: path.join(fixtures, "talk.mp4"), overwrite: true }, { expectError: true, match: /never overwritten/ });
  await call("render_video", { project_id: P, output_path: "/tmp/outside-roots.mp4" }, { expectError: true, match: /outside the allowed folders/ });
  const seg = await call("render_segment", { project_id: P, start: 1, end: 3, wait_seconds: 55 });
  assert.equal(seg.data.status, "succeeded", seg.text);
  const v = await call("validate_export", { path: path.join(work, "out", "smoke.mp4"), width: 1280, height: 720, frame_rate: "30" });
  assert.equal(v.data.ok, true);
  const srt = await call("export_timeline", { project_id: P, format: "srt" });
  assert.equal(srt.data.cues, 2);

  // Project management
  await call("save_project", { project_id: P, label: "smoke done" });
  const status = (await call("get_project_status", { project_id: P })).data;
  assert.equal(status.snapshots.length, 1);
  await call("list_capabilities", { section: "effects" });
  const lic0 = (await call("get_license_report", { project_id: P })).data;
  assert.equal(lic0.project_summary.unknown, 0, "imported with CC0, so nothing is unknown");
  const setLic = (await call("set_asset_license", { project_id: P, asset_ids: [asset.music], license: { spdx: "CC-BY-NC-SA-4.0", source_url: "https://example.org/track" } })).data;
  assert.deepEqual(setLic.assets[0].flags, ["non_commercial", "share_alike", "attribution_missing"]);
  const lic1 = (await call("get_license_report", { project_id: P })).data;
  assert.equal(lic1.project_summary.non_commercial, 1);
  assert.match(lic1.project_note, /non-commercial/);
  await call("set_asset_license", { project_id: P, asset_ids: [asset.logo], license: null });
  assert.equal((await call("get_license_report", { project_id: P })).data.project_summary.unknown, 1);
  await call("set_asset_license", { project_id: P, asset_ids: ["asset_nope"], license: null }, { expectError: true, match: /not found|No asset|Unknown asset/i });
  await call("undo", { project_id: P });
  await call("undo", { project_id: P });
  assert.equal((await call("get_license_report", { project_id: P })).data.project_summary.non_commercial, 0, "licence edits are undoable");
  await call("get_diagnostics");
  await call("get_system_resources");
  await call("delete_project", { project_id: P }, { expectError: true, match: /confirm/ });

  // Resources and prompts
  const res = await client.readResource({ uri: `video-studio://projects/${P}/timeline` });
  assert.match(res.contents[0].text, /Captions/);
  const { prompts } = await client.listPrompts();
  assert.ok(prompts.length >= 4);
  const skillIndex = JSON.parse((await client.readResource({ uri: "video-studio://skills" })).contents[0].text);
  assert.equal(skillIndex.length, 17, "all production skills are served");
  const qaSkill = (await client.readResource({ uri: "video-studio://skills/video-qa" })).contents[0];
  assert.equal(qaSkill.mimeType, "text/markdown");
  assert.match(qaSkill.text, /## Validation criteria/);
  await assert.rejects(client.readResource({ uri: "video-studio://skills/..%2F..%2Fpackage.json" }));
  await assert.rejects(client.readResource({ uri: "video-studio://skills/no-such-skill" }));

  console.error(`\nSmoke test passed (${step} tool calls). Work dir: ${work}`);
} finally {
  await client.close();
  if (!keep) rmSync(work, { recursive: true, force: true });
}
