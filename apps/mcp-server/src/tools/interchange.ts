import path from "node:path";
import { readFile, stat } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import * as z from "zod/v4";
import { StudioError } from "@video-studio/core";
import { OtioError, buildTimeline, guessFrameRate, parseOtio } from "@video-studio/exporters";
import { buildAsset } from "@video-studio/media-engine";
import { type Asset, LicenseInfoSchema, ProjectSettingsSchema, type Rational, framesToTicks, parseRational, rationalFromNumber } from "@video-studio/project-schema";
import { randomId, sourceFrameSize } from "@video-studio/timeline";
import { exportPackage, placeMedia, readPackage } from "../packaging.js";
import { WaitSeconds, jobView, protectedPaths, respond, waitForJob } from "../util.js";
import { projectSummary } from "../views.js";
import { ProjectId } from "./project.js";
import { EDIT, type ToolModule, outputPath } from "./shared.js";

const MAX_OTIO_BYTES = 50 * 1024 * 1024;
const MAX_MEDIA_FILES = 500;

/** A media URL from the document, as a local path, or the reason it cannot be one. */
function mediaPath(url: string, otioFolder: string): string | { reason: string } {
  if (/^file:/i.test(url)) {
    try {
      return fileURLToPath(url);
    } catch {
      return { reason: `the file URL "${url.slice(0, 200)}" is not a local path` };
    }
  }
  if (/^[a-z][a-z0-9+.-]+:/i.test(url)) return { reason: `remote media (${url.split(":")[0]}) is not fetched; network access is off` };
  return path.isAbsolute(url) ? url : path.resolve(otioFolder, url);
}

export const interchangeTools: ToolModule = (server, studio) => {
  const { store, guard, ffmpeg, config, jobs } = studio;

  server.registerTool(
    "import_timeline",
    {
      title: "Import timeline (OpenTimelineIO)",
      description: `Create a new project from an OpenTimelineIO .otio file (from DaVinci Resolve, Premiere via adapters, Kdenlive, another studio, or export_timeline).

Imported: video and audio tracks, clips with in/out points, gaps, constant speed changes (LinearTimeWarp), dissolves (as cross_dissolve), and stack/track/clip markers. Files written by this studio also bring back transforms, effects, keyframes, exact transition types and subtitle tracks.
Not imported, each reported in warnings: nested stacks (left as gaps), reverse/freeze speed, other editors' effects, missing or remote media (left as gaps).
Media paths are checked against the allowed folders like import_media; relative paths are read from the .otio file's folder. The source files are never changed.`,
      inputSchema: z.strictObject({
        path: z.string().min(1).max(4096).describe("Absolute path of the .otio file"),
        name: z.string().min(1).max(256).optional().describe("Project name; default is the timeline's name"),
        width: z.number().int().min(16).max(8192).optional().describe("Canvas width; default from the file, else the first video"),
        height: z.number().int().min(16).max(8192).optional(),
        frame_rate: z.union([z.number().positive().max(240), z.string().max(32)]).optional().describe('Default from the file, e.g. 24 or "30000/1001"'),
        license: z
          .strictObject({ spdx: z.string().max(64).optional(), attribution: z.string().max(1000).optional(), source_url: z.string().max(2000).optional(), notes: z.string().max(2000).optional() })
          .optional()
          .describe("Licence recorded on every imported media file")
      }),
      annotations: EDIT
    },
    async (args, ctx) =>
      respond(async () => {
        const file = await guard.readableFile(args.path, "Timeline file");
        if (path.extname(file).toLowerCase() !== ".otio") throw new StudioError("invalid_input", "Expected an .otio file.", "Convert other formats with OpenTimelineIO's otioconvert first.");
        const size = (await stat(file)).size;
        if (size > MAX_OTIO_BYTES) throw new StudioError("unsupported", `The file is ${(size / 1024 ** 2).toFixed(0)} MiB; at most ${MAX_OTIO_BYTES / 1024 ** 2} MiB is read.`);
        let doc: unknown;
        try {
          doc = JSON.parse(await readFile(file, "utf8"));
        } catch (error) {
          throw new StudioError("invalid_input", `The file is not valid JSON: ${(error as Error).message.slice(0, 200)}`, "Only the JSON .otio format is read (not .otioz or .otiod bundles).");
        }
        let parsed;
        try {
          parsed = parseOtio(doc);
        } catch (error) {
          if (error instanceof OtioError) throw new StudioError("invalid_input", error.message);
          throw error;
        }

        // Import each referenced file once.
        const folder = path.dirname(file);
        const license = args.license ? LicenseInfoSchema.parse({ spdx: args.license.spdx, attribution: args.license.attribution, sourceUrl: args.license.source_url, notes: args.license.notes }) : undefined;
        const urls = [...new Set(parsed.tracks.flatMap((t) => t.items.flatMap((i) => (i.type === "clip" && i.media.kind === "external" ? [i.media.url] : []))))];
        if (urls.length > MAX_MEDIA_FILES) throw new StudioError("unsupported", `The timeline references ${urls.length} files; at most ${MAX_MEDIA_FILES} are imported at once.`);
        const byUrl = new Map<string, Asset | string>();
        const byFingerprint = new Map<string, Asset>();
        const now = new Date().toISOString();
        for (const url of urls) {
          const p = mediaPath(url, folder);
          if (typeof p !== "string") {
            byUrl.set(url, p.reason);
            continue;
          }
          try {
            const real = await guard.readableFile(p, "Media path");
            const asset = await buildAsset(ffmpeg, real, { id: randomId("asset"), now, maxBytes: config.limits.maxImportBytes, ...(license ? { license } : {}) }, ctx.mcpReq.signal);
            const same = byFingerprint.get(asset.fingerprint.value);
            byUrl.set(url, same ?? asset);
            if (!same) byFingerprint.set(asset.fingerprint.value, asset);
          } catch (error) {
            if (ctx.mcpReq.signal.aborted) throw error;
            byUrl.set(url, `its media ${path.basename(p)} could not be used (${(error as Error).message.slice(0, 200)})`);
          }
        }

        // Canvas and rate: arguments, then the file's own studio settings, then the media.
        const fromFile = ProjectSettingsSchema.safeParse(parsed.studio?.settings);
        const firstVideo = [...byFingerprint.values()].find((a) => a.kind === "video");
        const shown = firstVideo ? sourceFrameSize(firstVideo) : undefined;
        let rate: Rational | undefined;
        if (args.frame_rate !== undefined) {
          rate = typeof args.frame_rate === "number" ? rationalFromNumber(args.frame_rate) : parseRational(args.frame_rate);
          if (!rate) throw new StudioError("invalid_input", `Frame rate "${args.frame_rate}" is not usable.`);
        }
        rate ??= fromFile.success ? fromFile.data.frameRate : (guessFrameRate(parsed) ?? firstVideo?.media.streams.find((s) => s.type === "video")?.frameRate ?? { num: 30, den: 1 });
        const even = (n: number) => Math.max(16, Math.round(n / 2) * 2);
        const width = args.width ?? (fromFile.success ? fromFile.data.width : shown ? even(shown.width) : 1920);
        const height = args.height ?? (fromFile.success ? fromFile.data.height : shown ? even(shown.height) : 1080);
        if (width % 2 || height % 2) throw new StudioError("invalid_input", "Width and height must be even.");

        const built = buildTimeline(parsed, {
          assetFor: (m) => byUrl.get(m.url) ?? "its media was not imported",
          newId: (prefix) => randomId(prefix),
          frameTicks: framesToTicks(1, rate)
        });
        const used = new Set(built.tracks.flatMap((t) => t.clips.map((c) => c.assetId)));
        const assets = [...byFingerprint.values()].filter((a) => used.has(a.id));

        const created = await store.create({
          name: args.name ?? parsed.name,
          settings: { ...(fromFile.success ? fromFile.data : {}), width, height, frameRate: rate },
          ...(typeof parsed.studio?.description === "string" ? { description: parsed.studio.description.slice(0, 4000) } : {})
        });
        const { project } = await store.mutate(created.id, `Import ${path.basename(file)}`, (draft) => {
          draft.assets.push(...assets);
          draft.tracks.push(...built.tracks);
          draft.markers.push(...built.markers);
        });
        const warnings = [...parsed.warnings, ...built.warnings];
        return {
          data: {
            ...projectSummary(project),
            source: file,
            clips_imported: built.tracks.reduce((n, t) => n + t.clips.length, 0),
            clips_left_as_gaps: built.dropped,
            restored_studio_metadata: Boolean(parsed.studio),
            ...(warnings.length ? { warnings: warnings.slice(0, 50), ...(warnings.length > 50 ? { more_warnings: warnings.length - 50 } : {}) } : {}),
            next: "Check the result with get_timeline and render_frame. Clips whose media could not be used became gaps: import those files with import_media and place them with add_clip."
          }
        };
      })
  );

  server.registerTool(
    "export_project",
    {
      title: "Export project package",
      description: `Write the editable project to a new folder so it can be archived, moved to another machine or opened by another studio: project.json (the canonical project, every track, clip, effect and keyframe), its analyses and transcripts, timeline.otio for other editors, and video-studio-package.json listing every media file with its original path, fingerprint, size and licence. Runs as a job.
media: "project" (default) copies media the studio made itself (narration, image-sequence conversions) and references the rest by path and fingerprint; "all" copies every media file too (a self-contained package); "none" copies no media. Proxies, renders and undo history are not included. Open a package with import_project.`,
      inputSchema: z.strictObject({
        project_id: ProjectId,
        output_folder: z.string().max(4096).optional().describe("A new folder inside the allowed folders (default: the project's exports folder)"),
        media: z.enum(["project", "all", "none"]).default("project"),
        include_analyses: z.boolean().default(true),
        include_transcripts: z.boolean().default(true),
        max_media_gb: z.number().min(0.1).max(2000).default(50).describe("Refuse to copy more media than this"),
        wait_seconds: WaitSeconds
      }),
      annotations: EDIT
    },
    async (args, ctx) =>
      respond(async () => {
        const project = await store.load(args.project_id);
        const target = args.output_folder
          ? await guard.writableFile(args.output_folder, { overwrite: false, protectedPaths: protectedPaths(project), createParent: true, label: "Output folder" })
          : await outputPath(studio, project, { kind: "exports", baseName: `${project.name}-package`, extension: "" });
        if (await stat(target).then(() => true, () => false)) throw new StudioError("conflict", `${target} already exists.`, "Packages go to a new folder.");
        const analyses = args.include_analyses ? await store.listAnalyses(project.id) : [];
        const transcripts = args.include_transcripts ? await store.listTranscripts(project.id) : [];
        const job = jobs.submit(
          "media",
          `Export package of ${project.name}`,
          async (jctx) => {
            const out = await exportPackage(studio, project, target, {
              media: args.media,
              analyses,
              transcripts,
              maxCopyBytes: args.max_media_gb * 1e9,
              signal: jctx.signal,
              onProgress: (f, m) => jctx.progress(f, m)
            });
            const packaged = out.media.filter((m) => m.packaged).length;
            return {
              project_id: project.id,
              revision: project.revision,
              folder: out.folder,
              manifest: out.manifest,
              media: { packaged, referenced: out.media.length - packaged, copied_mb: Math.round(out.copiedBytes / 1e5) / 10, items: out.media.slice(0, 200) },
              analyses: out.analyses,
              transcripts: out.transcripts,
              next_step:
                packaged < out.media.length
                  ? "Media that is only referenced must exist at the same path (or be relinked with relink_asset) where the package is opened. Use media: \"all\" for a self-contained package."
                  : "Open it anywhere with import_project."
            };
          },
          { projectId: project.id, params: { folder: target, media: args.media } }
        );
        return { data: jobView(await waitForJob(jobs, job.id, args.wait_seconds, ctx.mcpReq.signal)) };
      })
  );

  server.registerTool(
    "import_project",
    {
      title: "Import project package",
      description: `Open a package written by export_project as a new project (the package is only read). Packaged media is copied into the new project's folder; other media is used from its original path if that file is inside the allowed folders and matches its fingerprint. Media that cannot be found or is outside the allowed folders is marked missing: relink it with relink_asset. Analyses and transcripts come along. The manifest and every file in the package are validated before anything is created. Runs as a job.`,
      inputSchema: z.strictObject({
        package_folder: z.string().min(1).max(4096).describe("Folder containing video-studio-package.json"),
        name: z.string().min(1).max(256).optional().describe("Name of the new project (default: the packaged name)"),
        wait_seconds: WaitSeconds
      }),
      annotations: EDIT
    },
    async (args, ctx) =>
      respond(async () => {
        const folder = await guard.readableDirectory(args.package_folder, "Package folder");
        const plan = await readPackage(folder);
        const job = jobs.submit(
          "media",
          `Import package ${plan.manifest.project.name}`,
          async (jctx) => {
            const source = plan.project;
            const created = await store.create({ name: args.name ?? source.name, settings: source.settings, ...(source.description ? { description: source.description } : {}) });
            const { assets, report } = await placeMedia(studio, folder, plan, created.id, { signal: jctx.signal, onProgress: (f, m) => jctx.progress(f, m) });
            jctx.progress(0.9, "Timeline");
            const { project } = await store.mutate(created.id, `Import package ${source.name}`, (draft) => {
              const { id: _id, name: _name, revision: _revision, createdAt: _created, updatedAt: _updated, assets: _assets, ...content } = source;
              Object.assign(draft, structuredClone(content));
              draft.assets = assets;
            });
            for (const a of plan.analyses) await store.saveAnalysis({ ...a, projectId: project.id });
            for (const t of plan.transcripts) await store.saveTranscript({ ...t, projectId: project.id });
            const missing = report.filter((r) => r.status !== "online");
            return {
              ...projectSummary(project),
              imported_from: folder,
              packaged_revision: plan.manifest.project.revision,
              media: report.slice(0, 200),
              analyses: plan.analyses.length,
              transcripts: plan.transcripts.length,
              ...(plan.warnings.length ? { warnings: plan.warnings } : {}),
              next_step: missing.length
                ? `${missing.length} media file(s) are not usable yet: relink them with relink_asset (each entry has its original path). Then check with get_timeline and render_frame.`
                : "Check the result with get_timeline and render_frame."
            };
          },
          { params: { folder } }
        );
        return { data: jobView(await waitForJob(jobs, job.id, args.wait_seconds, ctx.mcpReq.signal)) };
      })
  );
};
