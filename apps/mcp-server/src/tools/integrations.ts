import path from "node:path";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import * as z from "zod/v4";
import { StudioError, ensureDir } from "@video-studio/core";
import { toOtio } from "@video-studio/exporters";
import {
  type ArtifactItem,
  ArtifactManifestSchema,
  DeliveryManifestSchema,
  type DemoSubmission,
  DemoSubmissionSchema,
  type DeliveryManifest,
  defaultTrackFor,
  demoScenes,
  describeIssues,
  planDemo,
  resolvePlacement
} from "@video-studio/integration-sdk";
import { CONTAINER_RULES, type ExportSettings, buildAsset, checkSettings, extractFrame, getPreset, renderFrame, renderProject, EXPORT_PRESETS } from "@video-studio/media-engine";
import { requireVoice } from "@video-studio/piper";
import { type Asset, TICKS_PER_SECOND, type TransitionType, type VideoProject, framesToTicks } from "@video-studio/project-schema";
import { toSrt, toVtt } from "@video-studio/subtitle-engine";
import {
  type EditTools,
  addClip,
  addMarker,
  addTransition,
  applyEffect,
  createTrack,
  projectDuration,
  randomId,
  setSubtitleCues,
  sourceFrameSize
} from "@video-studio/timeline";
import { engineStatus } from "../engines.js";
import { type AssetOrigin, frameRateFrom, importFile, licenseFrom, prepareSequence, sequenceAsset, speak } from "../importing.js";
import type { Studio } from "../studio.js";
import { WaitSeconds, jobView, protectedPaths, respond, sec, slug, ticks, waitForJob } from "../util.js";
import { projectSummary } from "../views.js";
import { ProjectId } from "./project.js";
import { EDIT, type ToolModule, preflightAssets } from "./shared.js";

const MAX_MANIFEST_BYTES = 5 * 1024 * 1024;

/** Read and validate a contract file. Relative paths inside it are resolved against its folder. */
async function readContract<T>(studio: Studio, file: string, schema: z.ZodType<T>, label: string): Promise<{ data: T; real: string; folder: string }> {
  const real = await studio.guard.readableFile(file, label);
  const size = (await stat(real)).size;
  if (size > MAX_MANIFEST_BYTES) throw new StudioError("unsupported", `${label} is ${(size / 1024 ** 2).toFixed(1)} MiB; at most 5 MiB is read.`);
  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(real, "utf8"));
  } catch (error) {
    throw new StudioError("invalid_input", `${label} is not valid JSON: ${(error as Error).message.slice(0, 200)}`);
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) throw new StudioError("invalid_input", `${label} does not match the contract: ${describeIssues(parsed.error)}`, "See docs/integrations.md and the JSON Schemas in integrations/.");
  return { data: parsed.data, real, folder: path.dirname(real) };
}

const resolveIn = (folder: string, p: string) => (path.isAbsolute(p) ? p : path.resolve(folder, p));

/** Import one manifest item (file or sequence) as an asset, with where it came from. */
async function importItem(
  studio: Studio,
  projectId: string,
  item: ArtifactItem,
  context: { folder: string; origin: Omit<AssetOrigin, "itemId" | "role" | "sourceProject"> },
  options: { signal: AbortSignal; onProgress?: (f: number) => void }
): Promise<{ asset: Asset; warnings: string[] }> {
  const origin: AssetOrigin = {
    ...context.origin,
    itemId: item.id,
    role: item.role,
    ...(item.source_project
      ? {
          sourceProject: {
            path: resolveIn(context.folder, item.source_project.path),
            application: item.source_project.application,
            ...(item.source_project.version ? { version: item.source_project.version } : {}),
            ...(item.source_project.scene ? { scene: item.source_project.scene } : {}),
            ...(item.source_project.notes ? { notes: item.source_project.notes } : {})
          }
        }
      : {})
  };
  const license = licenseFrom(item.license);
  const warnings: string[] = [];
  let asset: Asset;
  if (item.sequence) {
    const prepared = await prepareSequence(studio, resolveIn(context.folder, item.sequence.first_frame), options.signal);
    warnings.push(...prepared.warnings);
    asset = await sequenceAsset(studio, projectId, prepared, frameRateFrom(item.sequence.frame_rate), { name: item.label, license, origin }, options);
  } else {
    asset = await importFile(studio, resolveIn(context.folder, item.file!), { ...(item.label ? { name: item.label } : {}), license, origin }, options.signal);
  }
  const hasAlpha = Boolean(asset.media.streams.find((s) => s.type === "video")?.hasAlpha);
  if (item.alpha !== undefined && item.alpha !== hasAlpha) {
    warnings.push(`${item.id}: the producer says alpha ${item.alpha}, but the file ${hasAlpha ? "has" : "has no"} transparency.`);
  }
  return { asset, warnings };
}

/** Put an imported item on the timeline. Throws with a reason when it cannot. */
function placeItem(draft: VideoProject, tools: EditTools, item: ArtifactItem, asset: Asset, at: number): { clipId: string; trackId: string; start: number; end: number } {
  const p = item.placement!;
  const kind = asset.kind === "audio" ? "audio" : "video";
  const name = p.track ?? (kind === "audio" ? "Sound" : defaultTrackFor(item.role));
  const track = draft.tracks.find((t) => t.kind === kind && t.name === name) ?? createTrack(draft, tools.ctx, { kind, name });
  const duration = p.duration !== undefined ? ticks(p.duration) : asset.kind === "image" ? ticks(5) : undefined;
  const clip = addClip(draft, tools, {
    trackId: track.id,
    assetId: asset.id,
    start: ticks(at),
    ...(duration !== undefined ? { duration } : {}),
    name: item.label ?? item.id,
    transform: {
      ...(p.fit ? { fit: p.fit } : {}),
      ...(p.scale !== undefined ? { scale: p.scale } : {}),
      ...(p.offset_x !== undefined ? { offsetX: p.offset_x } : {}),
      ...(p.offset_y !== undefined ? { offsetY: p.offset_y } : {})
    }
  });
  const video = kind === "video";
  if (p.fade_in) applyEffect(draft, tools.ctx, clip.id, video ? "fade_in" : "audio_fade_in", { duration: p.fade_in });
  if (p.fade_out) applyEffect(draft, tools.ctx, clip.id, video ? "fade_out" : "audio_fade_out", { duration: p.fade_out });
  return { clipId: clip.id, trackId: track.id, start: sec(clip.start), end: sec(clip.start + clip.duration) };
}

export const integrationTools: ToolModule = (server, studio) => {
  const { store, jobs, ffmpeg, config } = studio;

  server.registerTool(
    "import_artifacts",
    {
      title: "Import artifacts (motion graphics, 3D and 2D renders)",
      description: `Import the renders listed in an artifact manifest (format "video_studio.artifacts", written by motion-graphics-mcp, a Blender script, a 2D animation tool, or by hand) and optionally place them on the timeline.

Each item is a file or a numbered image sequence (converted losslessly, transparency kept). The producer, the item id and the editable source project (e.g. the .blend file) are recorded on the asset; the source project is never opened. Items with a placement are put at a time, at a marker's label (to sync with timeline events) or after it, on a named track ("Titles" for titles and lower thirds, "Graphics" for overlays by default). Contract: docs/integrations.md. Runs as a job.`,
      inputSchema: z.strictObject({
        project_id: ProjectId,
        manifest_path: z.string().min(1).max(4096).describe("Absolute path of the manifest JSON"),
        place: z.boolean().default(true).describe("false: import only, ignore placements"),
        wait_seconds: WaitSeconds
      }),
      annotations: EDIT
    },
    async (args, ctx) =>
      respond(async () => {
        const project = await store.load(args.project_id);
        const { data: manifest, real, folder } = await readContract(studio, args.manifest_path, ArtifactManifestSchema, "Manifest");
        const job = jobs.submit(
          "media",
          `Import ${manifest.items.length} artifact(s) from ${manifest.producer.name}`,
          async (jctx) => {
            const warnings: string[] = [];
            const imported: { item: ArtifactItem; asset: Asset }[] = [];
            const failed: { item_id: string; error: string }[] = [];
            const origin = { producer: manifest.producer.name, ...(manifest.producer.version ? { producerVersion: manifest.producer.version } : {}), manifest: real };
            for (const [i, item] of manifest.items.entries()) {
              try {
                const r = await importItem(studio, project.id, item, { folder, origin }, { signal: jctx.signal, onProgress: (f) => jctx.progress((i + 0.9 * f) / manifest.items.length, `Importing ${item.id}`) });
                warnings.push(...r.warnings);
                imported.push({ item, asset: r.asset });
              } catch (error) {
                if (jctx.signal.aborted) throw error;
                failed.push({ item_id: item.id, error: (error as Error).message });
              }
              jctx.progress((i + 1) / manifest.items.length, `Imported ${i + 1} of ${manifest.items.length}`);
            }
            if (imported.length) {
              await store.mutate(project.id, `Import artifacts from ${manifest.producer.name}`, (draft) => {
                draft.assets.push(...imported.map((x) => x.asset));
              });
            }
            const placed: Record<string, unknown>[] = [];
            if (args.place) {
              for (const { item, asset } of imported) {
                if (!item.placement) continue;
                const current = await store.load(project.id);
                const where = resolvePlacement(item.placement, { markers: current.markers.map((m) => ({ label: m.label, at: m.at / TICKS_PER_SECOND })) });
                if ("error" in where) {
                  warnings.push(`${item.id} was imported but not placed: ${where.error}.`);
                  continue;
                }
                try {
                  const out = await store.mutate(project.id, `Place ${item.id}`, (draft, tools) => placeItem(draft, tools, item, asset, where.at));
                  placed.push({ item_id: item.id, asset_id: asset.id, clip_id: out.result.clipId, track_id: out.result.trackId, start: out.result.start, end: out.result.end });
                } catch (error) {
                  warnings.push(`${item.id} was imported but not placed: ${(error as Error).message}`);
                }
              }
            }
            return {
              producer: manifest.producer,
              imported: imported.map(({ item, asset }) => ({
                item_id: item.id,
                role: item.role,
                asset_id: asset.id,
                name: asset.name,
                kind: asset.kind,
                has_alpha: Boolean(asset.media.streams.find((s) => s.type === "video")?.hasAlpha),
                ...(asset.origin?.sourceProject ? { source_project: asset.origin.sourceProject } : {})
              })),
              placed,
              ...(failed.length ? { failed } : {}),
              ...(warnings.length ? { warnings } : {})
            };
          },
          { projectId: project.id, params: { manifest: real, items: manifest.items.length } }
        );
        const record = await waitForJob(jobs, job.id, args.wait_seconds, ctx.mcpReq.signal);
        return { data: jobView(record) };
      })
  );

  server.registerTool(
    "build_demo_project",
    {
      title: "Build a demo from a Demo Pilot submission",
      description: `Create an editable project from a Demo Pilot submission (format "demo_pilot.submission"): screen recordings, screenshots, interaction timestamps, features, narration script, storyboard and motion graphics.

Scenes follow the storyboard (or the feature ranges, or each recording whole). Interactions and features become markers. With narration.voice_id and Piper available, each scene's narration is spoken and the scene is lengthened to fit it (a recording holds its last frame; a screenshot stays longer); the recording's own sound is turned off under narration. Without a voice the script becomes captions timed to reading speed. Titles and narration fill a caption track. Motion graphics are imported like import_artifacts and can be tied to a scene (placement.scene).
Then check it (render_frame, render_segment) and hand it back with deliver_project. Contract: docs/integrations.md. Runs as a job.`,
      inputSchema: z.strictObject({
        submission_path: z.string().min(1).max(4096).describe("Absolute path of the submission JSON"),
        name: z.string().min(1).max(256).optional().describe("Project name; default is the submission title"),
        wait_seconds: WaitSeconds
      }),
      annotations: EDIT
    },
    async (args, ctx) =>
      respond(async () => {
        const { data: sub, real, folder } = await readContract(studio, args.submission_path, DemoSubmissionSchema, "Submission");
        const job = jobs.submit("media", `Build demo "${sub.title}"`, (jctx) => buildDemo(studio, sub, { real, folder, name: args.name }, jctx), { params: { submission: real } });
        const record = await waitForJob(jobs, job.id, args.wait_seconds, ctx.mcpReq.signal);
        return { data: jobView(record) };
      })
  );

  server.registerTool(
    "deliver_project",
    {
      title: "Deliver a project",
      description: `Render a project and hand everything back in one new folder: the video (validated with ffprobe), SRT and VTT files for each subtitle track, a thumbnail, the timeline as OpenTimelineIO, and delivery.json (format "video_studio.delivery") listing all of it with the asset manifest (paths, fingerprints, licences, origins) and the validation report. This is the answer to a Demo Pilot submission or any other integration. Runs as a job.`,
      inputSchema: z.strictObject({
        project_id: ProjectId,
        output_folder: z.string().min(1).max(4096).describe("Absolute path of a new folder inside the allowed folders"),
        preset: z.enum(EXPORT_PRESETS.map((p) => p.id) as [string, ...string[]]).default("product_demo"),
        thumbnail_at: z.number().min(0).optional().describe('Timeline seconds; default a marker labelled "Thumbnail", else a quarter of the way in'),
        subtitles: z.array(z.enum(["srt", "vtt"])).max(2).default(["srt", "vtt"]),
        include_otio: z.boolean().default(true),
        wait_seconds: WaitSeconds
      }),
      annotations: EDIT
    },
    async (args, ctx) =>
      respond(async () => {
        const project = await preflightAssets(studio, args.project_id);
        const duration = projectDuration(project);
        if (duration === 0) throw new StudioError("invalid_input", "The timeline is empty.");
        const preset = getPreset(args.preset)!;
        const settings: ExportSettings = { ...preset.settings, ...(config.hardwareAcceleration === "off" ? { hardware: "off" as const } : {}) };
        checkSettings(settings);
        const target = await studio.guard.writableFile(args.output_folder, { overwrite: false, protectedPaths: protectedPaths(project), createParent: true, label: "Output folder" });
        if (await stat(target).then(() => true, () => false)) throw new StudioError("conflict", `${target} already exists.`, "Deliveries go to a new folder.");
        const job = jobs.submit(
          "render",
          `Deliver ${project.name} -> ${path.basename(target)}`,
          async (jctx) => {
            await mkdir(target);
            const warnings: string[] = [];
            const base = slug(project.name) || "video";
            const ext = CONTAINER_RULES[settings.container].extension;
            const videoPath = path.join(target, ext ? `${base}.${ext}` : `${base}-frames`);
            const result = await renderProject(ffmpeg, { project, output: videoPath, settings, signal: jctx.signal, onProgress: (f, m) => jctx.progress(0.85 * f, m) });
            warnings.push(...result.warnings);
            if (!result.validation.ok) warnings.push("The video did not pass every export check; see validation.");

            const subtitles: DeliveryManifest["subtitles"] = [];
            for (const t of project.tracks.filter((x) => x.kind === "subtitle" && x.cues.length)) {
              for (const format of args.subtitles) {
                const file = path.join(target, `${base}-${slug(t.name) || t.id}.${format}`);
                await writeFile(file, format === "srt" ? toSrt(t.cues) : toVtt(t.cues), "utf8");
                subtitles.push({ path: file, format, track: t.name, cues: t.cues.length });
              }
            }

            jctx.progress(0.9, "Thumbnail");
            const marker = project.markers.find((m) => m.label.toLowerCase() === "thumbnail");
            const at = Math.min(args.thumbnail_at !== undefined ? ticks(args.thumbnail_at) : (marker?.at ?? Math.floor(duration / 4)), duration - 1);
            const thumb = await renderFrame(ffmpeg, project, at, path.join(target, `${base}-thumbnail.jpg`), Math.min(1080, project.settings.height), jctx.signal);

            let timeline: DeliveryManifest["timeline"];
            if (args.include_otio) {
              const file = path.join(target, `${base}.otio`);
              await writeFile(file, JSON.stringify(toOtio(project), null, 2), "utf8");
              timeline = { path: file, format: "otio" };
            }
            const used = new Set(project.tracks.flatMap((t) => t.clips.map((c) => c.assetId)));
            const manifest: DeliveryManifest = DeliveryManifestSchema.parse({
              format: "video_studio.delivery",
              version: 1,
              created_at: new Date().toISOString(),
              project: { id: project.id, name: project.name, revision: project.revision, file: path.join(store.projectDir(project.id), "project.json") },
              video: { path: result.output, preset: preset.id, duration_seconds: Math.round(result.durationSeconds * 1000) / 1000, size_bytes: result.sizeBytes, encoder: result.encoder.video ?? "none" },
              validation: {
                ok: result.validation.ok,
                checks: result.validation.checks.map((c) => ({ name: c.name, status: c.status, ...(c.message ? { detail: c.message } : {}) })),
                scope: "Technical ffprobe checks; the picture was not judged."
              },
              subtitles,
              thumbnail: { path: thumb.output, at_seconds: sec(at) },
              ...(timeline ? { timeline } : {}),
              assets: project.assets.map((a) => ({
                asset_id: a.id,
                name: a.name,
                kind: a.kind,
                path: a.path,
                fingerprint: a.fingerprint.value,
                used: used.has(a.id),
                ...(a.license ? { license: { ...(a.license.spdx ? { spdx: a.license.spdx } : {}), ...(a.license.attribution ? { attribution: a.license.attribution } : {}), ...(a.license.sourceUrl ? { source_url: a.license.sourceUrl } : {}), ...(a.license.notes ? { notes: a.license.notes } : {}) } } : {}),
                ...(a.origin ? { origin: a.origin } : {})
              })),
              warnings
            });
            const manifestPath = path.join(target, "delivery.json");
            await writeFile(manifestPath, JSON.stringify(manifest, null, 2), "utf8");
            return { delivery_manifest: manifestPath, ...manifest };
          },
          { projectId: project.id, params: { revision: project.revision, folder: target } }
        );
        const record = await waitForJob(jobs, job.id, args.wait_seconds, ctx.mcpReq.signal);
        return { data: jobView(record) };
      })
  );
};

/** The build_demo_project job. */
async function buildDemo(
  studio: Studio,
  sub: DemoSubmission,
  source: { real: string; folder: string; name?: string | undefined },
  jctx: { signal: AbortSignal; progress: (fraction: number, message?: string) => void }
): Promise<Record<string, unknown>> {
  const { store, ffmpeg } = studio;
  const warnings: string[] = [];
  const origin = { producer: "demo-pilot", manifest: source.real };
  const signal = jctx.signal;

  // 1. Media. A file that cannot be used drops its scenes, with a warning.
  jctx.progress(0.02, "Importing recordings and screenshots");
  const recordings = new Map<string, Asset>();
  const screenshots = new Map<string, Asset>();
  for (const r of sub.recordings) {
    try {
      const a = await importFile(studio, resolveIn(source.folder, r.file), { name: r.label ?? path.basename(r.file), license: licenseFrom(r.license), origin: { ...origin, itemId: r.id, role: "recording" } }, signal);
      if (a.kind !== "video") throw new StudioError("unsupported", `it is ${a.kind}, not a video`);
      recordings.set(r.id, a);
    } catch (error) {
      if (signal.aborted) throw error;
      warnings.push(`Recording ${r.id} could not be used: ${(error as Error).message}`);
    }
  }
  for (const s of sub.screenshots) {
    try {
      const a = await importFile(studio, resolveIn(source.folder, s.file), { name: s.caption ?? path.basename(s.file), origin: { ...origin, itemId: s.id, role: "screenshot" } }, signal);
      if (a.kind !== "image") throw new StudioError("unsupported", `it is ${a.kind}, not an image`);
      screenshots.set(s.id, a);
    } catch (error) {
      if (signal.aborted) throw error;
      warnings.push(`Screenshot ${s.id} could not be used: ${(error as Error).message}`);
    }
  }
  const media = {
    recordings: new Map([...recordings].map(([id, a]) => [id, a.media.durationTicks / TICKS_PER_SECOND])),
    screenshots: new Set(screenshots.keys())
  };

  // 2. Canvas from the submission, else the first recording or screenshot.
  const first = [...recordings.values()][0] ?? [...screenshots.values()][0];
  const shown = first ? sourceFrameSize(first) : undefined;
  const even = (n: number) => Math.max(16, Math.round(n / 2) * 2);
  const frameRate = sub.canvas ? frameRateFrom(sub.canvas.frame_rate) : (first?.media.streams.find((s) => s.type === "video")?.frameRate ?? { num: 30, den: 1 });
  const settings = sub.canvas ? { width: even(sub.canvas.width), height: even(sub.canvas.height), frameRate } : { width: shown ? even(shown.width) : 1920, height: shown ? even(shown.height) : 1080, frameRate };
  const created = await store.create({ name: source.name ?? sub.title, settings, description: `Built from Demo Pilot submission "${sub.title}" (${source.real}). Suggested export preset: ${sub.output.preset}.` });

  // 3. Narration, spoken per scene when a voice is available.
  const narrationAssets = new Map<number, Asset>();
  const voiceId = sub.narration?.voice_id;
  const scenesForText = demoScenes(sub, media, []);
  if (voiceId && scenesForText.some((s) => s.narration?.trim())) {
    const status = (await engineStatus(studio)).narration;
    let voice;
    try {
      if (!status.binary_found) throw new StudioError("dependency_missing", status.reason ?? "Piper is not available");
      voice = requireVoice(studio.config.engines.piper, voiceId);
    } catch (error) {
      warnings.push(`No spoken narration (${(error as Error).message}); the script is shown as captions timed for reading.`);
    }
    if (voice) {
      const spoken = scenesForText.map((s, i) => [i, s.narration?.trim()] as const).filter(([, t]) => t);
      for (const [n, [i, text]] of spoken.entries()) {
        jctx.progress(0.1 + (0.5 * n) / spoken.length, `Speaking scene ${i + 1}`);
        narrationAssets.set(i, await speak(studio, created.id, voice, text!, { index: i, speed: sub.narration!.speed, loudnessLufs: -16, signal }));
      }
    }
  } else if (scenesForText.some((s) => s.narration?.trim())) {
    warnings.push("No narration.voice_id: the script is shown as captions timed for reading, with no voice.");
  }
  const plan = planDemo(sub, media, new Map([...narrationAssets].map(([i, a]) => [i, a.media.durationTicks / TICKS_PER_SECOND])));
  warnings.push(...plan.warnings);

  // 4. Still frames for recordings that must hold while narration finishes.
  jctx.progress(0.65, "Preparing held frames");
  const frame = framesToTicks(1, settings.frameRate);
  const holds = new Map<number, Asset>();
  const framesDir = await ensureDir(store.artifactDir(created.id, "frames"));
  for (const sc of plan.scenes) {
    if (sc.hold <= 0 || sc.source.kind !== "recording") continue;
    const rec = recordings.get(sc.source.recordingId)!;
    const file = path.join(framesDir, `hold-${sc.id}-${randomId("h", 6).slice(2)}.png`);
    await extractFrame(ffmpeg, rec, Math.max(0, ticks(sc.source.out) - frame), file, sourceFrameSize(rec)?.height ?? settings.height, signal);
    holds.set(sc.index, await buildAsset(ffmpeg, file, { id: randomId("asset"), now: new Date().toISOString(), name: `Hold: ${sc.id}`, maxBytes: studio.config.limits.maxImportBytes }, signal));
  }

  // 5. Motion graphics.
  jctx.progress(0.75, "Importing motion graphics");
  const graphics: { item: ArtifactItem; asset: Asset }[] = [];
  for (const item of sub.motion_graphics) {
    try {
      const r = await importItem(studio, created.id, item, { folder: source.folder, origin }, { signal });
      warnings.push(...r.warnings);
      graphics.push({ item, asset: r.asset });
    } catch (error) {
      if (signal.aborted) throw error;
      warnings.push(`Motion graphic ${item.id} could not be used: ${(error as Error).message}`);
    }
  }

  // 6. The timeline, as one undoable edit.
  jctx.progress(0.85, "Building the timeline");
  const out = await store.mutate(created.id, `Build demo "${sub.title}"`, (draft, tools) => {
    draft.assets.push(...recordings.values(), ...screenshots.values(), ...narrationAssets.values(), ...holds.values(), ...graphics.map((g) => g.asset));
    const notes: string[] = [];
    const v1 = createTrack(draft, tools.ctx, { kind: "video", name: "Demo" });
    // Clips snap to frames; keep each scene where its first clip really starts.
    const actual = new Map<number, number>();
    let cursor = 0;
    for (const sc of plan.scenes) {
      actual.set(sc.index, cursor);
      const voiced = narrationAssets.has(sc.index);
      let firstClip: string | undefined;
      if (sc.source.kind === "recording") {
        const c = addClip(draft, tools, { trackId: v1.id, assetId: recordings.get(sc.source.recordingId)!.id, start: cursor, sourceIn: ticks(sc.source.in), duration: ticks(sc.source.out - sc.source.in), name: sc.id, audioEnabled: !voiced });
        firstClip = c.id;
        cursor = c.start + c.duration;
        const hold = holds.get(sc.index);
        if (hold) {
          const h = addClip(draft, tools, { trackId: v1.id, assetId: hold.id, start: cursor, duration: ticks(sc.hold), name: `${sc.id} (held frame)` });
          cursor = h.start + h.duration;
        }
      } else {
        const c = addClip(draft, tools, { trackId: v1.id, assetId: screenshots.get(sc.source.screenshotId)!.id, start: cursor, duration: ticks(sc.duration), name: sc.id });
        firstClip = c.id;
        cursor = c.start + c.duration;
      }
      if (sc.transition !== "cut" && firstClip) {
        const length = Math.min(ticks(0.5), Math.floor(ticks(sc.duration) / 3));
        try {
          addTransition(draft, firstClip, sc.transition as TransitionType, length);
        } catch (error) {
          notes.push(`Scene ${sc.id}: the ${sc.transition} was left out (${(error as Error).message}); it is a cut.`);
        }
      }
    }
    const shift = (t: number): number => {
      const sc = [...plan.scenes].reverse().find((s) => t >= s.start - 1e-6);
      return sc ? actual.get(sc.index)! + ticks(t - sc.start) : ticks(t);
    };
    const sceneStarts = new Map(plan.scenes.map((s) => [s.id, actual.get(s.index)! / TICKS_PER_SECOND]));

    if (narrationAssets.size) {
      const a1 = createTrack(draft, tools.ctx, { kind: "audio", name: "Narration" });
      for (const sc of plan.scenes) {
        const a = narrationAssets.get(sc.index);
        if (a && sc.narrationAt !== undefined) addClip(draft, tools, { trackId: a1.id, assetId: a.id, start: shift(sc.narrationAt), name: `Narration: ${sc.id}` });
      }
    }
    if (plan.captions.length) {
      const st = createTrack(draft, tools.ctx, { kind: "subtitle", name: "Captions" });
      st.burnIn = sub.output.burn_in;
      setSubtitleCues(draft, tools, st.id, plan.captions.map((c) => ({ start: shift(c.start), end: Math.max(shift(c.start) + frame, shift(c.end)), text: c.text })), "replace");
    }
    for (const m of plan.markers) addMarker(draft, tools.ctx, { at: shift(m.at), label: m.label, ...(m.note ? { note: m.note } : {}) });
    if (sub.output.thumbnail_at !== undefined) addMarker(draft, tools.ctx, { at: ticks(sub.output.thumbnail_at), label: "Thumbnail" });

    const placed: Record<string, unknown>[] = [];
    for (const { item, asset } of graphics) {
      if (!item.placement) continue;
      const where = resolvePlacement(item.placement, { markers: draft.markers.map((m) => ({ label: m.label, at: m.at / TICKS_PER_SECOND })), scenes: sceneStarts });
      if ("error" in where) {
        notes.push(`${item.id} was imported but not placed: ${where.error}.`);
        continue;
      }
      try {
        placed.push({ item_id: item.id, ...placeItem(draft, tools, item, asset, where.at) });
      } catch (error) {
        notes.push(`${item.id} was imported but not placed: ${(error as Error).message}`);
      }
    }
    return { notes, placed, actual };
  });
  warnings.push(...out.result.notes);
  const project = out.project;
  return {
    ...projectSummary(project),
    scenes: plan.scenes.map((s) => ({
      scene_id: s.id,
      start: sec(out.result.actual.get(s.index)!),
      duration: s.duration,
      source: s.source.kind === "recording" ? { recording_id: s.source.recordingId, in: s.source.in, out: s.source.out } : { screenshot_id: s.source.screenshotId },
      ...(s.hold ? { held_frame_seconds: s.hold } : {}),
      ...(s.narration ? { narration: narrationAssets.has(s.index) ? { spoken_seconds: s.narrationSeconds } : { caption_only: true } } : {}),
      transition: s.transition
    })),
    motion_graphics_placed: out.result.placed,
    ...(warnings.length ? { warnings } : {}),
    next: `Look at it (render_frame, render_segment), adjust with the timeline tools, then deliver_project {project_id: "${project.id}", output_folder, preset: "${sub.output.preset}"}.`
  };
}
