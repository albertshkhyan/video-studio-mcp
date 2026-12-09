import { stat } from "node:fs/promises";
import path from "node:path";
import { StudioError, sampledFingerprint } from "@video-studio/core";
import { type Asset, type LicenseInfo, AssetSchema } from "@video-studio/project-schema";
import type { Ffmpeg } from "./ffmpeg.js";
import { probeMedia } from "./probe.js";

/** Probe, fingerprint and describe a media file. The file is only read, never changed. */
export async function buildAsset(
  ffmpeg: Ffmpeg,
  realPath: string,
  input: { id: string; now: string; name?: string; license?: LicenseInfo; maxBytes: number },
  signal?: AbortSignal
): Promise<Asset> {
  const info = await stat(realPath);
  if (info.size === 0) throw new StudioError("unsupported", "The file is empty.");
  if (info.size > input.maxBytes) {
    throw new StudioError("unsupported", `The file is ${(info.size / 1024 ** 3).toFixed(1)} GiB, above the configured import limit.`, "Raise limits.maxImportBytes in video-studio.config.json.");
  }
  const { media, kind } = await probeMedia(ffmpeg, realPath, signal);
  const fingerprint = await sampledFingerprint(realPath, info.size);
  return AssetSchema.parse({
    id: input.id,
    kind,
    name: (input.name ?? path.basename(realPath)).slice(0, 256),
    path: realPath,
    fingerprint: { algorithm: "sha256-sampled-v1", value: fingerprint },
    sizeBytes: info.size,
    mtimeMs: info.mtimeMs,
    media,
    status: "online",
    importedAt: input.now,
    ...(input.license ? { license: input.license } : {})
  });
}

/** Check whether an asset's file is still there and unchanged. */
export async function checkAssetStatus(asset: Asset): Promise<Asset["status"]> {
  try {
    const info = await stat(asset.path);
    if (info.size === asset.sizeBytes && info.mtimeMs === asset.mtimeMs) return "online";
    const fp = await sampledFingerprint(asset.path, info.size);
    return fp === asset.fingerprint.value ? "online" : "changed";
  } catch {
    return "missing";
  }
}
