import path from "node:path";
import { readFile, stat } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import * as z from "zod/v4";
import { StudioError } from "@video-studio/core";
import { OtioError, buildTimeline, guessFrameRate, parseOtio } from "@video-studio/exporters";
import { buildAsset } from "@video-studio/media-engine";
import { type Asset, LicenseInfoSchema, ProjectSettingsSchema, type Rational, framesToTicks, parseRational, rationalFromNumber } from "@video-studio/project-schema";
import { randomId, sourceFrameSize } from "@video-studio/timeline";
import { respond } from "../util.js";
import { projectSummary } from "../views.js";
import { EDIT, type ToolModule } from "./shared.js";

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
  const { store, guard, ffmpeg, config } = studio;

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
};
