/**
 * Project packages: a folder holding a project's canonical JSON, its
 * analyses and transcripts, an OpenTimelineIO copy of the timeline, and
 * optionally its media, described by video-studio-package.json. Used by
 * export_project and import_project to move or archive editable projects.
 */
import { constants } from "node:fs";
import { copyFile, mkdir, readFile, realpath, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import * as z from "zod/v4";
import { StudioError, isInside, sampledFingerprint } from "@video-studio/core";
import { toOtio } from "@video-studio/exporters";
import { checkAssetStatus } from "@video-studio/media-engine";
import { type AnalysisResult, AnalysisResultSchema, type Asset, IdSchema, type Transcript, TranscriptSchema, type VideoProject, VideoProjectSchema } from "@video-studio/project-schema";
import { SERVER_NAME, SERVER_VERSION, type Studio } from "./studio.js";

export const PACKAGE_MANIFEST = "video-studio-package.json";
const MAX_MANIFEST_BYTES = 5 * 1024 * 1024;
const MAX_PROJECT_BYTES = 50 * 1024 * 1024;
const MAX_SIDE_FILE_BYTES = 20 * 1024 * 1024;

/** A path inside the package: one or two plain segments, no "..". */
const PackagePath = z
  .string()
  .max(256)
  .regex(/^[A-Za-z0-9_][A-Za-z0-9._-]*(\/[A-Za-z0-9_][A-Za-z0-9._-]*)?$/, "must be a plain relative path inside the package");

export const PackageManifestSchema = z.strictObject({
  format: z.literal("video_studio.package"),
  version: z.literal(1),
  exported_at: z.string().max(64),
  generator: z.strictObject({ name: z.string().max(64), version: z.string().max(32) }),
  project: z.strictObject({ id: IdSchema, name: z.string().max(256), revision: z.number().int().min(0), schema_version: z.number().int().min(1), file: PackagePath }),
  media: z
    .array(
      z.strictObject({
        asset_id: IdSchema,
        name: z.string().max(256),
        kind: z.string().max(32),
        original_path: z.string().max(4096),
        file: PackagePath.optional(),
        fingerprint: z.string().regex(/^[a-f0-9]{64}$/),
        size_bytes: z.number().int().min(0),
        license: z.string().max(128).optional()
      })
    )
    .max(5000),
  analyses: z.array(PackagePath).max(5000),
  transcripts: z.array(PackagePath).max(5000),
  timeline_otio: PackagePath.optional()
});
export type PackageManifest = z.infer<typeof PackageManifestSchema>;

export type MediaMode = "project" | "all" | "none";

export interface ExportResult {
  folder: string;
  manifest: string;
  media: Array<{ asset_id: string; name: string; packaged: boolean; reason?: string }>;
  analyses: number;
  transcripts: number;
  copiedBytes: number;
}

const safeName = (asset: Asset) => `${asset.id}${path.extname(asset.path).toLowerCase().replace(/[^a-z0-9.]/g, "").slice(0, 12)}`;

/** Write a package of `project` into the new folder `target` (which must not exist). */
export async function exportPackage(
  studio: Studio,
  project: VideoProject,
  target: string,
  options: { media: MediaMode; analyses: readonly AnalysisResult[]; transcripts: readonly Transcript[]; maxCopyBytes: number; signal?: AbortSignal; onProgress?: (fraction: number, message: string) => void }
): Promise<ExportResult> {
  await mkdir(target);
  const projectDir = await realpath(studio.store.projectDir(project.id)).catch(() => studio.store.projectDir(project.id));
  const media: ExportResult["media"] = [];
  const manifestMedia: PackageManifest["media"] = [];
  let copiedBytes = 0;
  const wanted = project.assets.filter((a) => options.media === "all" || (options.media === "project" && isInside(a.path, projectDir)));
  const total = wanted.reduce((n, a) => n + a.sizeBytes, 0);
  if (total > options.maxCopyBytes) {
    throw new StudioError("invalid_input", `Copying the media needs ${(total / 1e9).toFixed(1)} GB, over the ${(options.maxCopyBytes / 1e9).toFixed(1)} GB limit.`, 'Raise max_media_gb, or use media: "project" or "none" (media is then referenced by path and fingerprint).');
  }
  const copy = new Set(wanted.map((a) => a.id));
  if (copy.size) await mkdir(path.join(target, "media"));
  for (const [i, asset] of project.assets.entries()) {
    options.signal?.throwIfAborted();
    options.onProgress?.(0.1 + (0.8 * i) / Math.max(1, project.assets.length), `Media ${i + 1} of ${project.assets.length}`);
    let file: string | undefined;
    if (copy.has(asset.id)) {
      const status = await checkAssetStatus(asset);
      if (status === "online") {
        file = `media/${safeName(asset)}`;
        await copyFile(asset.path, path.join(target, file), constants.COPYFILE_EXCL);
        copiedBytes += asset.sizeBytes;
        media.push({ asset_id: asset.id, name: asset.name, packaged: true });
      } else {
        media.push({ asset_id: asset.id, name: asset.name, packaged: false, reason: `the media is ${status}` });
      }
    } else {
      media.push({ asset_id: asset.id, name: asset.name, packaged: false, reason: options.media === "none" ? "media not packaged (referenced by path)" : "external media, referenced by path and fingerprint" });
    }
    manifestMedia.push({
      asset_id: asset.id,
      name: asset.name,
      kind: asset.kind,
      original_path: asset.path,
      ...(file ? { file } : {}),
      fingerprint: asset.fingerprint.value,
      size_bytes: asset.sizeBytes,
      ...(asset.license?.spdx ? { license: asset.license.spdx } : {})
    });
  }
  options.onProgress?.(0.92, "Project files");
  await writeFile(path.join(target, "project.json"), JSON.stringify(project, null, 2), { flag: "wx" });
  const side = async (folder: string, items: ReadonlyArray<{ id: string }>) => {
    if (items.length === 0) return [];
    await mkdir(path.join(target, folder));
    const names: string[] = [];
    for (const item of items) {
      const name = `${folder}/${item.id}.json`;
      await writeFile(path.join(target, name), JSON.stringify(item, null, 2), { flag: "wx" });
      names.push(name);
    }
    return names;
  };
  const analyses = await side("analyses", options.analyses);
  const transcripts = await side("transcripts", options.transcripts);
  await writeFile(path.join(target, "timeline.otio"), JSON.stringify(toOtio(project), null, 2), { flag: "wx" });
  const manifest: PackageManifest = {
    format: "video_studio.package",
    version: 1,
    exported_at: new Date().toISOString(),
    generator: { name: SERVER_NAME, version: SERVER_VERSION },
    project: { id: project.id, name: project.name, revision: project.revision, schema_version: project.schemaVersion, file: "project.json" },
    media: manifestMedia,
    analyses,
    transcripts,
    timeline_otio: "timeline.otio"
  };
  const manifestPath = path.join(target, PACKAGE_MANIFEST);
  await writeFile(manifestPath, JSON.stringify(manifest, null, 2), { flag: "wx" });
  return { folder: target, manifest: manifestPath, media, analyses: analyses.length, transcripts: transcripts.length, copiedBytes };
}

/** Read a file named by the manifest: it must resolve inside the package and stay under `max` bytes. */
async function packageFile(folder: string, name: string, max: number, label: string): Promise<string> {
  const full = path.join(folder, name);
  let real: string;
  try {
    real = await realpath(full);
  } catch {
    throw new StudioError("not_found", `The package lists ${label} "${name}", which is missing.`);
  }
  if (!isInside(real, folder)) throw new StudioError("forbidden_path", `${label} "${name}" points outside the package.`);
  const info = await stat(real);
  if (!info.isFile()) throw new StudioError("invalid_input", `${label} "${name}" is not a file.`);
  if (info.size > max) throw new StudioError("invalid_input", `${label} "${name}" is larger than ${Math.round(max / 1024 / 1024)} MiB.`);
  return real;
}

async function readJsonFile(file: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(file, "utf8"));
  } catch {
    throw new StudioError("invalid_input", `${path.basename(file)} is not valid JSON.`);
  }
}

export interface ImportPlan {
  manifest: PackageManifest;
  project: VideoProject;
  analyses: AnalysisResult[];
  transcripts: Transcript[];
  warnings: string[];
}

/** Read and validate a package folder (already resolved by PathGuard). Nothing is written. */
export async function readPackage(folder: string): Promise<ImportPlan> {
  const manifestFile = await packageFile(folder, PACKAGE_MANIFEST, MAX_MANIFEST_BYTES, "manifest");
  const parsed = PackageManifestSchema.safeParse(await readJsonFile(manifestFile));
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new StudioError("invalid_input", `${PACKAGE_MANIFEST} is not a valid package manifest: ${issue?.path.join(".")}: ${issue?.message}`);
  }
  const manifest = parsed.data;
  const projectRaw = await readJsonFile(await packageFile(folder, manifest.project.file, MAX_PROJECT_BYTES, "project file"));
  const project = VideoProjectSchema.safeParse(projectRaw);
  if (!project.success) {
    const issue = project.error.issues[0];
    throw new StudioError("invalid_input", `The packaged project is not valid: ${issue?.path.join(".")}: ${issue?.message}`, "It may come from a newer version of this server.");
  }
  const warnings: string[] = [];
  const byId = new Map(manifest.media.map((m) => [m.asset_id, m]));
  for (const asset of project.data.assets) {
    if (!byId.has(asset.id)) throw new StudioError("invalid_input", `Asset ${asset.id} is in the project but not in the manifest.`);
  }
  const side = async <T>(names: readonly string[], schema: z.ZodType<T>, label: string): Promise<T[]> => {
    const out: T[] = [];
    for (const name of names) {
      const result = schema.safeParse(await readJsonFile(await packageFile(folder, name, MAX_SIDE_FILE_BYTES, label)));
      if (result.success) out.push(result.data);
      else warnings.push(`${label} ${name} is not valid and was skipped.`);
    }
    return out;
  };
  const analyses = await side(manifest.analyses, AnalysisResultSchema, "analysis");
  const transcripts = await side(manifest.transcripts, TranscriptSchema, "transcript");
  const assetIds = new Set(project.data.assets.map((a) => a.id));
  const keep = <T extends { assetId: string }>(items: T[], label: string) => {
    const kept = items.filter((x) => assetIds.has(x.assetId));
    if (kept.length < items.length) warnings.push(`${items.length - kept.length} ${label}(s) refer to media not in the project and were skipped.`);
    return kept;
  };
  return { manifest, project: project.data, analyses: keep(analyses, "analysis"), transcripts: keep(transcripts, "transcript"), warnings };
}

export interface ImportedMedia {
  asset_id: string;
  name: string;
  status: Asset["status"];
  source: "package" | "original path" | "unavailable";
  original_path?: string;
  reason?: string;
}

/**
 * Decide where each asset of an imported project lives: packaged files are
 * copied into the new project's media folder; other media keeps its original
 * path only if that path is inside the allowed folders. Anything else becomes
 * missing (pointing at a path that does not exist) until relink_asset.
 */
export async function placeMedia(
  studio: Studio,
  folder: string,
  plan: ImportPlan,
  newProjectId: string,
  options: { signal?: AbortSignal; onProgress?: (fraction: number, message: string) => void }
): Promise<{ assets: Asset[]; report: ImportedMedia[] }> {
  const mediaDir = studio.store.artifactDir(newProjectId, "media");
  const byId = new Map(plan.manifest.media.map((m) => [m.asset_id, m]));
  const assets: Asset[] = [];
  const report: ImportedMedia[] = [];
  for (const [i, original] of plan.project.assets.entries()) {
    options.signal?.throwIfAborted();
    options.onProgress?.(0.1 + (0.75 * i) / Math.max(1, plan.project.assets.length), `Media ${i + 1} of ${plan.project.assets.length}`);
    const entry = byId.get(original.id)!;
    const { proxy: _proxy, ...rest } = original;
    const asset: Asset = { ...rest };
    const unavailable = (reason: string) => {
      asset.path = path.join(mediaDir, "missing", safeName(original));
      asset.status = "missing";
      report.push({ asset_id: asset.id, name: asset.name, status: "missing", source: "unavailable", original_path: original.path, reason });
    };
    if (entry.file) {
      const src = await packageFile(folder, entry.file, Number.MAX_SAFE_INTEGER, "media file").catch((e: unknown) => e as StudioError);
      if (src instanceof StudioError) {
        unavailable(src.message);
      } else {
        await mkdir(mediaDir, { recursive: true });
        const dest = path.join(mediaDir, safeName(original));
        await copyFile(src, dest, constants.COPYFILE_EXCL);
        const info = await stat(dest);
        const fp = await sampledFingerprint(dest, info.size);
        asset.path = dest;
        asset.mtimeMs = info.mtimeMs;
        asset.status = fp === original.fingerprint.value && info.size === original.sizeBytes ? "online" : "changed";
        report.push({ asset_id: asset.id, name: asset.name, status: asset.status, source: "package", ...(asset.status === "changed" ? { reason: "the packaged file does not match the recorded fingerprint" } : {}) });
      }
    } else {
      let real: string | undefined;
      try {
        real = await studio.guard.readableFile(original.path, "Media path");
      } catch (error) {
        unavailable(error instanceof StudioError ? error.message : "not readable");
      }
      if (real) {
        asset.path = real;
        asset.status = await checkAssetStatus(asset);
        report.push({ asset_id: asset.id, name: asset.name, status: asset.status, source: "original path", ...(asset.status !== "online" ? { reason: `the file at the original path is ${asset.status}` } : {}) });
      }
    }
    assets.push(asset);
  }
  return { assets, report };
}
