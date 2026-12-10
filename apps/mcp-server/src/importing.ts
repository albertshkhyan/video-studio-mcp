import path from "node:path";
import { NON_COMMERCIAL_LICENSE, StudioError, ensureDir } from "@video-studio/core";
import { type ImageSequence, buildAsset, encodeSequence, findSequence, probeMedia } from "@video-studio/media-engine";
import { type PiperVoice, synthesize } from "@video-studio/piper";
import { type Asset, type LicenseInfo, type Rational, parseRational, rationalFromNumber } from "@video-studio/project-schema";
import { randomId } from "@video-studio/timeline";
import type { Studio } from "./studio.js";
import { slug, stamp } from "./util.js";

/**
 * Getting media into a project, shared by import tools, artifact manifests,
 * Demo Pilot submissions and narration. Each returns a ready asset; the
 * caller adds it to the project.
 */

export type AssetOrigin = NonNullable<Asset["origin"]>;

export function frameRateFrom(input: number | string): Rational {
  const rate = typeof input === "number" ? rationalFromNumber(input) : parseRational(input);
  if (!rate || rate.num / rate.den > 240 || rate.num / rate.den < 1) {
    throw new StudioError("invalid_input", `Frame rate "${input}" is not usable.`, 'Use a number from 1 to 240, or a ratio like "30000/1001".');
  }
  return rate;
}

/** snake_case licence from a contract or tool argument, as stored on assets. */
export function licenseFrom(l: { spdx?: string | undefined; attribution?: string | undefined; source_url?: string | undefined; notes?: string | undefined } | undefined): LicenseInfo | undefined {
  if (!l) return undefined;
  return { ...(l.spdx ? { spdx: l.spdx } : {}), ...(l.attribution ? { attribution: l.attribution } : {}), ...(l.source_url ? { sourceUrl: l.source_url } : {}), ...(l.notes ? { notes: l.notes } : {}) };
}

export type LicenseFlag = "unknown" | "non_commercial" | "no_derivatives" | "share_alike" | "attribution_missing";

/**
 * Warnings a recorded licence raises, read from its SPDX id (CC-BY-NC-SA-4.0
 * and similar). A heuristic aid for get_license_report, not a legal verdict.
 */
export function licenseFlags(license: LicenseInfo | undefined): LicenseFlag[] {
  const id = license?.spdx?.trim();
  if (!id) return ["unknown"];
  const flags: LicenseFlag[] = [];
  if (NON_COMMERCIAL_LICENSE.test(id)) flags.push("non_commercial");
  if (/(^|[^a-z])nd([^a-z]|$)/i.test(id)) flags.push("no_derivatives");
  if (/(^|[^a-z])sa([^a-z]|$)/i.test(id)) flags.push("share_alike");
  if (/^cc-by/i.test(id) && !license?.attribution?.trim()) flags.push("attribution_missing");
  return flags;
}

export async function importFile(
  studio: Studio,
  file: string,
  meta: { name?: string; license?: LicenseInfo | undefined; origin?: AssetOrigin },
  signal?: AbortSignal
): Promise<Asset> {
  const real = await studio.guard.readableFile(file, "Media path");
  const asset = await buildAsset(
    studio.ffmpeg,
    real,
    { id: randomId("asset"), now: new Date().toISOString(), maxBytes: studio.config.limits.maxImportBytes, ...(meta.name ? { name: meta.name } : {}), ...(meta.license ? { license: meta.license } : {}) },
    signal
  );
  if (meta.origin) asset.origin = meta.origin;
  return asset;
}

/** Find and check the frames of a sequence (fast; nothing is converted yet). */
export async function prepareSequence(studio: Studio, firstFrame: string, signal?: AbortSignal): Promise<{ seq: ImageSequence; first: string; codec: string; size: string; hasAlpha: boolean; warnings: string[] }> {
  const first = await studio.guard.readableFile(firstFrame, "First frame");
  const seq = await findSequence(first, (f) => studio.guard.readableFile(f, "Frame"));
  if (seq.totalBytes > studio.config.limits.maxImportBytes) {
    throw new StudioError("unsupported", `The frames add up to ${(seq.totalBytes / 1024 ** 3).toFixed(1)} GiB, above the configured import limit.`, "Raise limits.maxImportBytes in video-studio.config.json.");
  }
  const probe = await probeMedia(studio.ffmpeg, first, signal);
  const still = probe.media.streams.find((st) => st.type === "video");
  if (probe.kind !== "image" || !still?.width || !still.height) throw new StudioError("unsupported", `${path.basename(first)} is not a still image FFmpeg can read.`);
  const warnings: string[] = [];
  if (seq.gapAfter !== undefined) {
    warnings.push(`Frame ${seq.gapAfter + 1} of ${path.basename(seq.pattern)} is missing but later frames exist; only ${seq.firstFrame}-${seq.gapAfter} were imported. Import the rest from the frame after the gap.`);
  }
  return { seq, first, codec: still.codec ?? "unknown", size: `${still.width}x${still.height}`, hasAlpha: Boolean(still.hasAlpha), warnings };
}

/** Convert prepared frames to a lossless FFV1 file in the project folder and describe it as an asset. */
export async function sequenceAsset(
  studio: Studio,
  projectId: string,
  prepared: Awaited<ReturnType<typeof prepareSequence>>,
  rate: Rational,
  meta: { name?: string | undefined; license?: LicenseInfo | undefined; origin?: AssetOrigin },
  options: { signal?: AbortSignal; onProgress?: (fraction: number) => void } = {}
): Promise<Asset> {
  const { seq } = prepared;
  const dir = await ensureDir(studio.store.artifactDir(projectId, "media"));
  const output = path.join(dir, `${seq.prefix.replace(/[^A-Za-z0-9_-]+/g, "_").slice(0, 60) || "sequence"}-${randomId("s", 8).slice(2)}.mkv`);
  await encodeSequence(studio.ffmpeg, seq, output, rate, options);
  const asset = await buildAsset(
    studio.ffmpeg,
    output,
    { id: randomId("asset"), now: new Date().toISOString(), name: meta.name ?? path.basename(seq.pattern), maxBytes: Number.MAX_SAFE_INTEGER, ...(meta.license ? { license: meta.license } : {}) },
    options.signal
  );
  if (asset.kind !== "video") throw new StudioError("process_failed", "The converted sequence did not probe as video.");
  asset.derivedFrom = { kind: "image_sequence", pattern: seq.pattern, firstFrame: seq.firstFrame, frames: seq.frames, frameRate: rate, codec: prepared.codec };
  if (meta.origin) asset.origin = meta.origin;
  return asset;
}

/** Speak one piece of narration with a configured Piper voice into the project's audio folder. */
export async function speak(
  studio: Studio,
  projectId: string,
  voice: PiperVoice,
  text: string,
  options: { index: number; speed: number; loudnessLufs: number; signal?: AbortSignal }
): Promise<Asset> {
  const dir = await ensureDir(studio.store.artifactDir(projectId, "audio"));
  const file = path.join(dir, `narration-${slug(voice.id)}-${stamp()}-${String(options.index + 1).padStart(3, "0")}-${randomId("f", 6).slice(2)}.wav`);
  await synthesize(studio.ffmpeg, studio.config.engines.piper, voice.id, text, file, { speed: options.speed, loudnessLufs: options.loudnessLufs, ...(options.signal ? { signal: options.signal } : {}) });
  return buildAsset(
    studio.ffmpeg,
    file,
    {
      id: randomId("asset"),
      now: new Date().toISOString(),
      name: `Narration ${options.index + 1}: ${text.slice(0, 60)}`,
      maxBytes: studio.config.limits.maxImportBytes,
      license: {
        spdx: voice.license,
        ...(voice.attribution ? { attribution: voice.attribution } : {}),
        notes: `Synthetic speech generated locally with Piper voice "${voice.id}" (${path.basename(voice.model)}). The voice model licence applies.`
      }
    },
    options.signal
  );
}
