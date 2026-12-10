import path from "node:path";
import * as z from "zod/v4";
import { StudioError, ensureDir } from "@video-studio/core";
import { buildAsset, contactSheet, encodeSequence, extractAudio, extractFrame, findSequence, makeProxy, probeMedia, sampleTimes, waveform } from "@video-studio/media-engine";
import { type Asset, LicenseInfoSchema, parseRational } from "@video-studio/project-schema";
import { randomId, requireAsset } from "@video-studio/timeline";
import { type ImageRef, Seconds, WaitSeconds, jobView, respond, sec, ticks, waitForJob } from "../util.js";
import { assetView } from "../views.js";
import { ProjectId } from "./project.js";
import { EDIT, READ_ONLY, type ToolModule, outputPath, refreshAssetStatus, requireOnline } from "./shared.js";

const AssetId = z.string().min(1).max(64).describe('Asset id, e.g. "asset_ab12cd34ef56" (from import_media or list_assets)');
const License = z
  .strictObject({
    spdx: z.string().max(64).optional().describe('SPDX id, e.g. "CC-BY-4.0" or "LicenseRef-Proprietary"'),
    attribution: z.string().max(1000).optional().describe("Credit line required by the licence"),
    source_url: z.string().max(2000).optional().describe("Where the file came from"),
    notes: z.string().max(2000).optional()
  })
  .optional()
  .describe("Licence and attribution, recorded for get_license_report");

export const mediaTools: ToolModule = (server, studio) => {
  const { store, guard, ffmpeg, config, jobs } = studio;

  server.registerTool(
    "import_media",
    {
      title: "Import media",
      description: `Add video, audio or image files to a project's media library. Files are probed and fingerprinted, never copied or modified.

Paths must be absolute and inside the configured allowed folders. Each file succeeds or fails on its own; a corrupt file does not block the others. A file already in the project (same fingerprint) is not added twice.
Next: add_clip with the returned asset_id.`,
      inputSchema: z.strictObject({
        project_id: ProjectId,
        paths: z.array(z.string().min(1).max(4096)).min(1).max(100).describe("Absolute file paths"),
        license: License
      }),
      annotations: EDIT
    },
    async ({ project_id, paths, license }, ctx) =>
      respond(async () => {
        const project = await store.load(project_id);
        const byFingerprint = new Map(project.assets.map((a) => [a.fingerprint.value, a]));
        const imported: Asset[] = [];
        const existing: Array<Record<string, unknown>> = [];
        const failed: Array<{ path: string; error: string; hint?: string }> = [];
        const now = new Date().toISOString();
        for (const p of paths) {
          try {
            const real = await guard.readableFile(p, "Media path");
            const asset = await buildAsset(
              ffmpeg,
              real,
              {
                id: randomId("asset"),
                now,
                maxBytes: config.limits.maxImportBytes,
                ...(license ? { license: LicenseInfoSchema.parse({ spdx: license.spdx, attribution: license.attribution, sourceUrl: license.source_url, notes: license.notes }) } : {})
              },
              ctx.mcpReq.signal
            );
            const dup = byFingerprint.get(asset.fingerprint.value) ?? imported.find((a) => a.fingerprint.value === asset.fingerprint.value);
            if (dup) {
              existing.push({ path: real, asset_id: dup.id, note: "Already in the project; reusing it." });
              continue;
            }
            imported.push(asset);
          } catch (error) {
            const e = error as { message?: string; hint?: string };
            failed.push({ path: p, error: e.message ?? String(error), ...(e.hint ? { hint: e.hint } : {}) });
          }
        }
        if (imported.length) {
          await store.mutate(project_id, `Import ${imported.length} file(s)`, (draft) => {
            draft.assets.push(...imported);
          });
        }
        const warnings = imported.flatMap((a) => {
          const v = a.media.streams.find((s) => s.type === "video");
          const w: string[] = [];
          if (v?.variableFrameRate) w.push(`${a.name}: variable frame rate source; timing is preserved but frames are conformed to the project rate on render.`);
          if (v?.hasAlpha) w.push(`${a.name}: has an alpha channel; transparency is kept when composited.`);
          return w;
        });
        return {
          data: {
            project_id,
            imported: imported.map(assetView),
            ...(existing.length ? { already_present: existing } : {}),
            ...(failed.length ? { failed } : {}),
            ...(warnings.length ? { warnings } : {})
          }
        };
      })
  );

  server.registerTool(
    "inspect_media",
    {
      title: "Inspect media file",
      description: "Probe a media file without importing it: container, duration, codecs, resolution, frame rate (and whether it is variable), colour tags, alpha, audio layout.",
      inputSchema: z.strictObject({ path: z.string().min(1).max(4096).describe("Absolute file path inside the allowed folders") }),
      annotations: READ_ONLY
    },
    async ({ path: p }, ctx) =>
      respond(async () => {
        const real = await guard.readableFile(p, "Media path");
        const { media, kind } = await probeMedia(ffmpeg, real, ctx.mcpReq.signal);
        return {
          data: {
            path: real,
            kind,
            duration_seconds: kind === "image" ? null : sec(media.durationTicks),
            size_bytes: media.sizeBytes,
            container: media.formatName,
            bit_rate: media.bitRate,
            streams: media.streams.map((s) => ({ ...s, durationTicks: undefined, duration_seconds: s.durationTicks !== undefined ? sec(s.durationTicks) : undefined })),
            tags_note: "Container tags are untrusted text from the file.",
            tags: media.tags
          }
        };
      })
  );

  server.registerTool(
    "list_assets",
    {
      title: "List assets",
      description: "List a project's media with technical details and status (online / missing / changed). With check_files, re-checks the files on disk first.",
      inputSchema: z.strictObject({
        project_id: ProjectId,
        kind: z.enum(["video", "audio", "image"]).optional().describe("Only this kind"),
        check_files: z.boolean().default(false).describe("Re-check that files still exist and are unchanged")
      }),
      annotations: READ_ONLY
    },
    async ({ project_id, kind, check_files }) =>
      respond(async () => {
        const project = check_files ? (await refreshAssetStatus(studio, project_id)).project : await store.load(project_id);
        const usage = new Map<string, number>();
        for (const t of project.tracks) for (const c of t.clips) usage.set(c.assetId, (usage.get(c.assetId) ?? 0) + 1);
        const assets = project.assets.filter((a) => !kind || a.kind === kind);
        return { data: { project_id, count: assets.length, assets: assets.map((a) => ({ ...assetView(a), clips_using: usage.get(a.id) ?? 0 })) } };
      })
  );

  server.registerTool(
    "relink_asset",
    {
      title: "Relink asset",
      description: "Point an asset at a new file location (e.g. after the media was moved). The new file must have the same content fingerprint unless allow_different is true, in which case clips are kept as long as the new file is long enough.",
      inputSchema: z.strictObject({
        project_id: ProjectId,
        asset_id: AssetId,
        path: z.string().min(1).max(4096).describe("Absolute path of the file's new location"),
        allow_different: z.boolean().default(false).describe("Accept a file with different content (e.g. a re-export)")
      }),
      annotations: EDIT
    },
    async ({ project_id, asset_id, path: p, allow_different }, ctx) =>
      respond(async () => {
        const project = await store.load(project_id);
        const old = requireAsset(project, asset_id);
        const real = await guard.readableFile(p, "Media path", false);
        const fresh = await buildAsset(ffmpeg, real, { id: old.id, now: new Date().toISOString(), name: old.name, maxBytes: config.limits.maxImportBytes, ...(old.license ? { license: old.license } : {}) }, ctx.mcpReq.signal);
        const same = fresh.fingerprint.value === old.fingerprint.value;
        if (!same && !allow_different) {
          throw new StudioError("conflict", "The new file's content differs from the original.", "Pass allow_different: true if this is an intended replacement.");
        }
        if (fresh.kind !== old.kind) throw new StudioError("conflict", `The new file is ${fresh.kind}, the original was ${old.kind}.`);
        const needed = Math.max(0, ...project.tracks.flatMap((t) => t.clips.filter((c) => c.assetId === old.id).map((c) => c.sourceIn + Math.round((c.duration * c.speed.num) / c.speed.den))));
        if (fresh.kind !== "image" && needed > fresh.media.durationTicks + 1) {
          throw new StudioError("conflict", `Clips use up to ${sec(needed)} s of this asset, but the new file is ${sec(fresh.media.durationTicks)} s long.`, "Trim those clips first, or pick a longer file.");
        }
        await store.mutate(project_id, `Relink ${old.name}`, (draft) => {
          const i = draft.assets.findIndex((a) => a.id === old.id);
          draft.assets[i] = { ...fresh, importedAt: old.importedAt };
        });
        return { data: { project_id, relinked: assetView(fresh), same_content: same } };
      })
  );

  server.registerTool(
    "remove_asset",
    {
      title: "Remove asset",
      description: "Remove an unused asset from the project's library (the file on disk is not touched). Fails if any clip still uses it.",
      inputSchema: z.strictObject({ project_id: ProjectId, asset_id: AssetId }),
      annotations: EDIT
    },
    async ({ project_id, asset_id }) =>
      respond(async () => {
        const project = await store.load(project_id);
        const asset = requireAsset(project, asset_id);
        const used = project.tracks.flatMap((t) => t.clips.filter((c) => c.assetId === asset_id).map((c) => c.id));
        if (used.length) throw new StudioError("conflict", `${used.length} clip(s) still use "${asset.name}".`, `Remove these clips first: ${used.slice(0, 10).join(", ")}.`);
        await store.mutate(project_id, `Remove asset ${asset.name}`, (draft) => {
          draft.assets = draft.assets.filter((a) => a.id !== asset_id);
        });
        return { data: { project_id, removed: asset_id, name: asset.name, note: "The file on disk was not touched." } };
      })
  );

  server.registerTool(
    "generate_thumbnails",
    {
      title: "Generate thumbnails",
      description: "Extract evenly spaced still frames from a video asset as JPEG files. Set include_images to look at them directly.",
      inputSchema: z.strictObject({
        project_id: ProjectId,
        asset_id: AssetId,
        count: z.number().int().min(1).max(24).default(6).describe("Number of frames"),
        height: z.number().int().min(64).max(2160).default(240).describe("Frame height in pixels"),
        include_images: z.boolean().default(false).describe("Attach the images to the result")
      }),
      annotations: EDIT
    },
    async ({ project_id, asset_id, count, height, include_images }, ctx) =>
      respond(async () => {
        const project = await store.load(project_id);
        const asset = requireOnline(requireAsset(project, asset_id));
        if (!asset.media.hasVideo) throw new StudioError("unsupported", `"${asset.name}" has no picture.`, "Use generate_waveform for audio.");
        const dir = await ensureDir(path.join(store.artifactDir(project_id, "thumbnails"), asset.id));
        const times = asset.kind === "image" ? [0] : sampleTimes(asset.media.durationTicks, count);
        const frames: Array<{ at: number; path: string }> = [];
        for (const [i, t] of times.entries()) {
          const file = path.join(dir, `thumb-${String(i + 1).padStart(2, "0")}-${Math.round(sec(t) * 1000)}ms.jpg`);
          await extractFrame(ffmpeg, asset, t, file, height, ctx.mcpReq.signal);
          frames.push({ at: sec(t), path: file });
        }
        return { data: { project_id, asset_id, time_unit: "source seconds", frames }, ...(include_images ? { images: frames.map((f): ImageRef => ({ path: f.path })) } : {}) };
      })
  );

  server.registerTool(
    "extract_frames",
    {
      title: "Extract frames",
      description: "Extract still frames from a source asset at specific source times (seconds). Use render_frame instead to see the edited timeline with effects and overlays.",
      inputSchema: z.strictObject({
        project_id: ProjectId,
        asset_id: AssetId,
        times: z.array(Seconds("Source time")).min(1).max(24).describe("Source times in seconds"),
        height: z.number().int().min(64).max(2160).default(360).describe("Frame height in pixels"),
        include_images: z.boolean().default(true).describe("Attach the images to the result")
      }),
      annotations: EDIT
    },
    async ({ project_id, asset_id, times, height, include_images }, ctx) =>
      respond(async () => {
        const project = await store.load(project_id);
        const asset = requireOnline(requireAsset(project, asset_id));
        if (!asset.media.hasVideo) throw new StudioError("unsupported", `"${asset.name}" has no picture.`);
        const dir = await ensureDir(path.join(store.artifactDir(project_id, "frames"), asset.id));
        const frames: Array<{ at: number; path: string }> = [];
        for (const s of times) {
          const t = ticks(s);
          if (asset.kind !== "image" && t >= asset.media.durationTicks) throw new StudioError("out_of_bounds", `${s} s is past the end of "${asset.name}" (${sec(asset.media.durationTicks)} s).`);
          const file = path.join(dir, `frame-${Math.round(s * 1000)}ms.jpg`);
          await extractFrame(ffmpeg, asset, t, file, height, ctx.mcpReq.signal);
          frames.push({ at: s, path: file });
        }
        return { data: { project_id, asset_id, frames }, ...(include_images ? { images: frames.map((f): ImageRef => ({ path: f.path })) } : {}) };
      })
  );

  server.registerTool(
    "generate_contact_sheet",
    {
      title: "Contact sheet",
      description: "One image with a grid of evenly spaced frames from a video asset: the quickest way to see what a clip contains. Returns the image inline by default.",
      inputSchema: z.strictObject({
        project_id: ProjectId,
        asset_id: AssetId,
        columns: z.number().int().min(1).max(8).default(4),
        rows: z.number().int().min(1).max(8).default(3),
        tile_height: z.number().int().min(64).max(540).default(160).describe("Height of each tile in pixels"),
        include_image: z.boolean().default(true).describe("Attach the sheet to the result")
      }),
      annotations: EDIT
    },
    async ({ project_id, asset_id, columns, rows, tile_height, include_image }, ctx) =>
      respond(async () => {
        const project = await store.load(project_id);
        const asset = requireOnline(requireAsset(project, asset_id));
        if (!asset.media.hasVideo) throw new StudioError("unsupported", `"${asset.name}" has no picture.`);
        const file = await outputPath(studio, project, { kind: "thumbnails", baseName: `${asset.name}-sheet`, extension: "jpg" });
        const sheet = await contactSheet(ffmpeg, asset, file, { columns, rows, tileHeight: tile_height }, ctx.mcpReq.signal);
        return {
          data: { project_id, asset_id, path: sheet.output, layout: `${columns}x${rows}, left-to-right then top-to-bottom`, tile_times_seconds: sheet.times },
          ...(include_image ? { images: [{ path: sheet.output }] } : {})
        };
      })
  );

  server.registerTool(
    "generate_waveform",
    {
      title: "Waveform image",
      description: "Render an asset's audio waveform as a PNG (useful to spot loud and quiet parts at a glance).",
      inputSchema: z.strictObject({
        project_id: ProjectId,
        asset_id: AssetId,
        width: z.number().int().min(200).max(4000).default(1200),
        height: z.number().int().min(50).max(1000).default(200),
        include_image: z.boolean().default(true)
      }),
      annotations: EDIT
    },
    async ({ project_id, asset_id, width, height, include_image }, ctx) =>
      respond(async () => {
        const project = await store.load(project_id);
        const asset = requireOnline(requireAsset(project, asset_id));
        const file = await outputPath(studio, project, { kind: "waveforms", baseName: asset.name, extension: "png" });
        await waveform(ffmpeg, asset, file, { width, height }, ctx.mcpReq.signal);
        return { data: { project_id, asset_id, path: file, duration_seconds: sec(asset.media.durationTicks) }, ...(include_image ? { images: [{ path: file }] } : {}) };
      })
  );

  server.registerTool(
    "extract_audio",
    {
      title: "Extract audio",
      description: "Write an asset's audio (or a source-time range of it) to WAV, FLAC, M4A or MP3. Source media is never overwritten.",
      inputSchema: z.strictObject({
        project_id: ProjectId,
        asset_id: AssetId,
        format: z.enum(["wav", "flac", "m4a", "mp3"]).default("wav"),
        start: Seconds("Source start").optional(),
        end: Seconds("Source end").optional(),
        sample_rate: z.number().int().min(8000).max(192000).optional().describe("Resample to this rate"),
        mono: z.boolean().default(false).describe("Downmix to mono"),
        output_path: z.string().max(4096).optional().describe("Absolute output path inside the allowed folders; default is the project's audio folder"),
        overwrite: z.boolean().default(false).describe("Replace output_path if it exists")
      }),
      annotations: EDIT
    },
    async (args, ctx) =>
      respond(async () => {
        const project = await store.load(args.project_id);
        const asset = requireOnline(requireAsset(project, args.asset_id));
        const file = await outputPath(studio, project, { requested: args.output_path, overwrite: args.overwrite, kind: "audio", baseName: asset.name, extension: args.format });
        await extractAudio(
          ffmpeg,
          asset,
          file,
          {
            ...(args.start !== undefined ? { start: ticks(args.start) } : {}),
            ...(args.end !== undefined ? { end: ticks(args.end) } : {}),
            ...(args.sample_rate ? { sampleRate: args.sample_rate } : {}),
            mono: args.mono
          },
          ctx.mcpReq.signal
        );
        return { data: { project_id: args.project_id, asset_id: asset.id, path: file, format: args.format, hint: "Import it with import_media to use it on the timeline." } };
      })
  );

  server.registerTool(
    "generate_proxy",
    {
      title: "Generate proxies",
      description: `Make small H.264 stand-ins (default 540p, every frame kept, same length and audio) for video assets, in a background job. render_frame and render_segment then read the proxies for speed when they are tall enough; render_video and every measurement always read the originals. Relinking an asset drops its proxy. Returns when done or after wait_seconds; poll get_render_status.`,
      inputSchema: z.strictObject({
        project_id: ProjectId,
        asset_ids: z.array(AssetId).min(1).max(50).optional().describe("Default: every online video asset taller than height"),
        height: z.number().int().min(144).max(1080).default(540).describe("Proxy height in pixels"),
        replace: z.boolean().default(false).describe("Remake proxies that already exist"),
        wait_seconds: WaitSeconds
      }),
      annotations: EDIT
    },
    async (args, ctx) =>
      respond(async () => {
        const project = await store.load(args.project_id);
        const chosen = args.asset_ids ? args.asset_ids.map((id) => requireOnline(requireAsset(project, id))) : project.assets.filter((a) => a.kind === "video" && a.status === "online");
        const skipped: { asset_id: string; reason: string }[] = [];
        const todo: Asset[] = [];
        for (const a of chosen) {
          const v = a.media.streams.find((st) => st.type === "video" && !st.isAttachedPicture);
          const tall = v?.width && v.height ? Math.min(v.width, v.height) : 0;
          if (a.kind !== "video" || !v) skipped.push({ asset_id: a.id, reason: `${a.kind} asset; only moving pictures get proxies` });
          else if (v.hasAlpha) skipped.push({ asset_id: a.id, reason: "has transparency, which an H.264 proxy would lose" });
          else if (tall <= args.height) skipped.push({ asset_id: a.id, reason: `already ${tall}p or smaller` });
          else if (a.proxy && !args.replace) skipped.push({ asset_id: a.id, reason: `has a ${a.proxy.height}p proxy (pass replace: true to remake it)` });
          else todo.push(a);
        }
        if (!todo.length) return { data: { project_id: args.project_id, made: [], skipped } };
        const dir = await ensureDir(store.artifactDir(project.id, "proxies"));
        const job = jobs.submit(
          "media",
          `Proxies for ${todo.length} asset(s) in ${project.name}`,
          async (jctx) => {
            const made: { asset_id: string; path: string; width: number; height: number }[] = [];
            const failed: { asset_id: string; error: string }[] = [];
            for (const [i, a] of todo.entries()) {
              const file = path.join(dir, `${a.id}-${args.height}p-${randomId("p", 6).slice(2)}.mp4`);
              try {
                const size = await makeProxy(ffmpeg, a, file, args.height, {
                  signal: jctx.signal,
                  onProgress: (f) => jctx.progress((i + f) / todo.length, `Proxy ${i + 1}/${todo.length}: ${a.name}`)
                });
                made.push({ asset_id: a.id, path: file, ...size });
              } catch (error) {
                if (jctx.signal.aborted) throw error;
                failed.push({ asset_id: a.id, error: error instanceof Error ? error.message : String(error) });
              }
            }
            if (made.length) {
              const createdAt = new Date().toISOString();
              await store.mutate(project.id, `Proxies for ${made.length} asset(s)`, (draft) => {
                for (const m of made) {
                  const asset = draft.assets.find((x) => x.id === m.asset_id);
                  // Only if the asset was not relinked while the job ran.
                  const original = todo.find((x) => x.id === m.asset_id)!;
                  if (asset && asset.fingerprint.value === original.fingerprint.value) asset.proxy = { path: m.path, width: m.width, height: m.height, createdAt };
                }
              });
            }
            return { made, ...(failed.length ? { failed } : {}) };
          },
          { projectId: project.id, params: { assets: todo.map((a) => a.id), height: args.height } }
        );
        const record = await waitForJob(jobs, job.id, args.wait_seconds, ctx.mcpReq.signal);
        return { data: { ...jobView(record), ...(skipped.length ? { skipped } : {}) } };
      })
  );

  server.registerTool(
    "import_image_sequence",
    {
      title: "Import image sequence",
      description: `Add a numbered image sequence (PNG, JPEG, TIFF, EXR, DPX, WebP, BMP, TGA, e.g. renders from Blender or a motion-graphics tool) as one video asset.

Give the first frame; the following numbers in the same folder are counted until one is missing. The frames are converted once, losslessly, into an FFV1 .mkv in the project folder (transparency is kept), so it edits like any clip; the frames themselves are never changed. This runs as a background job; returns when done or after wait_seconds.`,
      inputSchema: z.strictObject({
        project_id: ProjectId,
        first_frame: z.string().min(1).max(4096).describe("Absolute path of the first frame, e.g. /renders/shot_0001.png"),
        frame_rate: z.union([z.number().positive().max(240), z.string().max(32)]).describe('Frames per second, e.g. 24, 25, 30 or "30000/1001"'),
        name: z.string().min(1).max(200).optional().describe("Asset name; default is the pattern"),
        license: License,
        wait_seconds: WaitSeconds
      }),
      annotations: EDIT
    },
    async (args, ctx) =>
      respond(async () => {
        const project = await store.load(args.project_id);
        const rate =
          typeof args.frame_rate === "number"
            ? Number.isInteger(args.frame_rate)
              ? { num: args.frame_rate, den: 1 }
              : { num: Math.round(args.frame_rate * 1000), den: 1000 }
            : parseRational(args.frame_rate);
        if (!rate || rate.num / rate.den > 240 || rate.num / rate.den < 1) throw new StudioError("invalid_input", `Frame rate "${args.frame_rate}" is not usable.`, 'Use a number from 1 to 240, or a ratio like "30000/1001".');
        const first = await guard.readableFile(args.first_frame, "First frame");
        const seq = await findSequence(first, (f) => guard.readableFile(f, "Frame"));
        if (seq.totalBytes > config.limits.maxImportBytes) {
          throw new StudioError("unsupported", `The frames add up to ${(seq.totalBytes / 1024 ** 3).toFixed(1)} GiB, above the configured import limit.`, "Raise limits.maxImportBytes in video-studio.config.json.");
        }
        const same = project.assets.find((a) => a.derivedFrom?.pattern === seq.pattern && a.derivedFrom.firstFrame === seq.firstFrame && a.derivedFrom.frames === seq.frames);
        if (same) return { data: { project_id: args.project_id, already_present: assetView(same), note: "This sequence is already in the project; reusing it." } };
        const probe = await probeMedia(ffmpeg, first, ctx.mcpReq.signal);
        const still = probe.media.streams.find((st) => st.type === "video");
        if (probe.kind !== "image" || !still?.width || !still.height) throw new StudioError("unsupported", `${path.basename(first)} is not a still image FFmpeg can read.`);

        const dir = await ensureDir(store.artifactDir(project.id, "media"));
        const output = path.join(dir, `${seq.prefix.replace(/[^A-Za-z0-9_-]+/g, "_").slice(0, 60) || "sequence"}-${randomId("s", 8).slice(2)}.mkv`);
        const warnings: string[] = [];
        if (seq.gapAfter !== undefined) warnings.push(`Frame ${seq.gapAfter + 1} is missing but later frames exist; only ${seq.firstFrame}-${seq.gapAfter} were imported. Import the rest from the frame after the gap.`);
        const job = jobs.submit(
          "media",
          `Import sequence ${path.basename(seq.pattern)} (${seq.frames} frames)`,
          async (jctx) => {
            await encodeSequence(ffmpeg, seq, output, rate, { signal: jctx.signal, onProgress: (f) => jctx.progress(0.95 * f, "Converting frames") });
            const asset = await buildAsset(
              ffmpeg,
              output,
              {
                id: randomId("asset"),
                now: new Date().toISOString(),
                name: args.name ?? path.basename(seq.pattern),
                maxBytes: Number.MAX_SAFE_INTEGER,
                ...(args.license ? { license: LicenseInfoSchema.parse({ spdx: args.license.spdx, attribution: args.license.attribution, sourceUrl: args.license.source_url, notes: args.license.notes }) } : {})
              },
              jctx.signal
            );
            asset.derivedFrom = { kind: "image_sequence", pattern: seq.pattern, firstFrame: seq.firstFrame, frames: seq.frames, frameRate: rate, codec: still.codec ?? "unknown" };
            const got = asset.media.streams.find((st) => st.type === "video");
            if (asset.kind !== "video" || !got) throw new StudioError("process_failed", "The converted sequence did not probe as video.");
            await store.mutate(args.project_id, `Import sequence ${asset.name}`, (draft) => {
              draft.assets.push(asset);
            });
            return { asset: assetView(asset), frames: seq.frames, first_frame: seq.firstFrame, ...(warnings.length ? { warnings } : {}) };
          },
          { projectId: project.id, params: { pattern: seq.pattern, frames: seq.frames } }
        );
        const record = await waitForJob(jobs, job.id, args.wait_seconds, ctx.mcpReq.signal);
        return { data: { ...jobView(record), pattern: seq.pattern, frames: seq.frames, size: `${still.width}x${still.height}`, has_alpha: Boolean(still.hasAlpha) } };
      })
  );
};

export { AssetId };
