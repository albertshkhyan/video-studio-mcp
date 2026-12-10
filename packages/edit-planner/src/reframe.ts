import type { AnalysisResult, Asset, Clip, Ticks, Track, VideoProject } from "@video-studio/project-schema";
import { TICKS_PER_SECOND, invert, scaleTicks, snapToFrame } from "@video-studio/project-schema";
import { clipEnd, sourceOut } from "@video-studio/timeline";
import { latestAnalysis } from "./common.js";
import { PlanError } from "./errors.js";

export type ReframeAspect = "9:16" | "4:5" | "1:1";

/** Canvas for a reframe: the source height becomes the width, so vertical output keeps the original detail. */
export function reframeCanvas(project: VideoProject, aspect: ReframeAspect): { width: number; height: number } {
  const [aw, ah] = aspect.split(":").map(Number) as [number, number];
  const even = (x: number) => Math.max(2, Math.round(x / 2) * 2);
  const width = even(Math.min(project.settings.width, project.settings.height));
  const height = even((width * ah) / aw);
  if (width / height >= project.settings.width / project.settings.height) {
    throw new PlanError(`The project is already ${project.settings.width}x${project.settings.height}; ${aspect} would not be narrower.`, "Reframing is for wide footage going to a narrower canvas.");
  }
  return { width, height };
}

export interface ReframePiece {
  /** The clip this piece is (or will be split from). */
  clipId: string;
  trackId: string;
  assetId: string;
  start: Ticks;
  end: Ticks;
  /** Source range in seconds, for sampling frames. */
  sourceStart: number;
  sourceEnd: number;
  /** Source picture size (after the clip's own crop). */
  sourceWidth: number;
  sourceHeight: number;
  still: boolean;
}

export interface ReframeSelection {
  pieces: ReframePiece[];
  /** Clips left as they are (overlays, rotated, scaled) with the reason. */
  skipped: Array<{ clipId: string; trackId: string; reason: string }>;
}

const sourceSize = (asset: Asset, clip: Clip): { width: number; height: number } | undefined => {
  const v = asset.media.streams.find((s) => s.type === "video" && !s.isAttachedPicture);
  if (!v?.width || !v.height) return undefined;
  const c = clip.transform.crop;
  return { width: v.width - c.left - c.right, height: v.height - c.top - c.bottom };
};

/**
 * Which clips get a reframe crop: full-frame pictures (fit contain or cover,
 * scale 1, no offset or rotation) on video tracks. Each is split at the scene
 * cuts found in it, so every shot gets its own crop.
 */
export function reframePieces(project: VideoProject, analyses: readonly AnalysisResult[], options: { minShotSeconds: number }): ReframeSelection {
  const rate = project.settings.frameRate;
  const assets = new Map(project.assets.map((a) => [a.id, a]));
  const minShot = Math.round(options.minShotSeconds * TICKS_PER_SECOND);
  const pieces: ReframePiece[] = [];
  const skipped: ReframeSelection["skipped"] = [];
  for (const track of project.tracks as Track[]) {
    if (track.kind !== "video") continue;
    for (const clip of track.clips) {
      if (!clip.enabled) continue;
      const asset = assets.get(clip.assetId);
      if (!asset?.media.hasVideo) continue;
      const tr = clip.transform;
      if (tr.fit === "stretch" || tr.fit === "none" || tr.scale !== 1 || tr.offsetX !== 0 || tr.offsetY !== 0) {
        skipped.push({ clipId: clip.id, trackId: track.id, reason: "Not a full-frame picture (scaled, offset or fit none/stretch): kept as it is; check its position on the new canvas." });
        continue;
      }
      if (clip.keyframes.some((k) => k.property !== "volume")) {
        skipped.push({ clipId: clip.id, trackId: track.id, reason: "Clip has scale, offset or opacity keyframes: kept as it is." });
        continue;
      }
      if (tr.rotation !== 0) {
        skipped.push({ clipId: clip.id, trackId: track.id, reason: "Rotated clip: kept as it is." });
        continue;
      }
      if (track.locked) {
        skipped.push({ clipId: clip.id, trackId: track.id, reason: "Track is locked." });
        continue;
      }
      const size = sourceSize(asset, clip);
      if (!size) continue;
      const still = asset.media.isStillImage;
      const inv = invert(clip.speed);
      const cutsAt = still
        ? []
        : (latestAnalysis(analyses, clip.assetId, "scenes")?.segments ?? [])
            .map((s) => s.start)
            .filter((src) => src > clip.sourceIn && src < sourceOut(clip))
            .map((src) => snapToFrame(clip.start + scaleTicks(src - clip.sourceIn, inv), rate, "round"))
            .filter((t) => t - clip.start >= minShot && clipEnd(clip) - t >= minShot)
            .sort((a, b) => a - b);
      // Drop cuts that would leave a shot shorter than minShot between them.
      const cuts: Ticks[] = [];
      for (const t of cutsAt) if (cuts.length === 0 || t - cuts[cuts.length - 1]! >= minShot) cuts.push(t);
      const bounds = [clip.start, ...cuts, clipEnd(clip)];
      for (let i = 0; i + 1 < bounds.length; i++) {
        const start = bounds[i]!;
        const end = bounds[i + 1]!;
        const toSource = (t: Ticks) => (clip.sourceIn + scaleTicks(t - clip.start, clip.speed)) / TICKS_PER_SECOND;
        pieces.push({ clipId: clip.id, trackId: track.id, assetId: clip.assetId, start, end, sourceStart: toSource(start), sourceEnd: toSource(end), sourceWidth: size.width, sourceHeight: size.height, still });
      }
    }
  }
  return { pieces, skipped };
}

/**
 * Cover-fit framing on a canvas: the share of the source width that stays
 * visible, and the horizontal offset (project pixels) that centres a source
 * column (`center`, 0-1). The offset is clamped so the picture always fills
 * the canvas.
 */
export function coverFraming(source: { width: number; height: number }, canvas: { width: number; height: number }, center: number): { windowFraction: number; offsetX: number; center: number } {
  const k = Math.max(canvas.width / source.width, canvas.height / source.height);
  const rendered = source.width * k;
  const windowFraction = Math.min(1, canvas.width / rendered);
  const limit = Math.max(0, (rendered - canvas.width) / 2);
  const offsetX = Math.round(Math.max(-limit, Math.min(limit, (0.5 - center) * rendered)));
  return { windowFraction, offsetX, center: 0.5 - offsetX / rendered };
}
