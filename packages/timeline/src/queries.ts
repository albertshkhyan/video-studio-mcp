import {
  type Asset,
  type Clip,
  type Interpolation,
  type Keyframe,
  type Rational,
  type Ticks,
  type Track,
  type TrackKind,
  type VideoProject,
  framesToTicks,
  invert,
  scaleTicks,
  snapToFrame
} from "@video-studio/project-schema";
import { TimelineError } from "./errors.js";

export const clipEnd = (clip: Clip): Ticks => clip.start + clip.duration;

/** Source media consumed by the clip. */
export const sourceDuration = (clip: Clip): Ticks => scaleTicks(clip.duration, clip.speed);

export const sourceOut = (clip: Clip): Ticks => clip.sourceIn + sourceDuration(clip);

export function requireTrack(project: VideoProject, trackId: string): Track {
  const track = project.tracks.find((t) => t.id === trackId);
  if (!track) {
    throw new TimelineError("not_found", `Track ${trackId} not found.`, "Call get_timeline to list track ids.");
  }
  return track;
}

export interface ClipLocation {
  track: Track;
  clip: Clip;
  index: number;
}

export function findClip(project: VideoProject, clipId: string): ClipLocation | undefined {
  for (const track of project.tracks) {
    const index = track.clips.findIndex((c) => c.id === clipId);
    if (index >= 0) return { track, clip: track.clips[index]!, index };
  }
  return undefined;
}

export function requireClip(project: VideoProject, clipId: string): ClipLocation {
  const found = findClip(project, clipId);
  if (!found) throw new TimelineError("not_found", `Clip ${clipId} not found.`, "Call get_timeline to list clip ids.");
  return found;
}

export function requireAsset(project: VideoProject, assetId: string): Asset {
  const asset = project.assets.find((a) => a.id === assetId);
  if (!asset) throw new TimelineError("not_found", `Asset ${assetId} not found.`, "Call list_assets, or import_media first.");
  return asset;
}

export function assertUnlocked(track: Track): void {
  if (track.locked) {
    throw new TimelineError("locked", `Track "${track.name}" (${track.id}) is locked.`, "Unlock it with update_track, or edit another track.");
  }
}

/** Source length available for a clip; still images are unbounded. */
export function assetSourceLength(asset: Asset): Ticks {
  return asset.kind === "image" ? Number.MAX_SAFE_INTEGER : asset.media.durationTicks;
}

export function frameTicks(project: VideoProject): Ticks {
  return framesToTicks(1, project.settings.frameRate);
}

export function snap(project: VideoProject, ticks: Ticks, mode: "floor" | "round" | "ceil" = "round"): Ticks {
  return snapToFrame(ticks, project.settings.frameRate, mode);
}

export function isTrackCompatible(kind: TrackKind, asset: Asset): boolean {
  if (kind === "video") return asset.kind === "video" || asset.kind === "image";
  if (kind === "audio") return asset.kind === "audio" || (asset.kind === "video" && asset.media.hasAudio);
  return false;
}

export function overlapping(track: Track, start: Ticks, end: Ticks, excludeIds: ReadonlySet<string> = new Set()): Clip[] {
  return track.clips.filter((c) => !excludeIds.has(c.id) && c.start < end && clipEnd(c) > start);
}

export function projectDuration(project: VideoProject): Ticks {
  let end = 0;
  for (const track of project.tracks) {
    for (const clip of track.clips) end = Math.max(end, clipEnd(clip));
    for (const cue of track.cues) end = Math.max(end, cue.end);
  }
  return end;
}

/**
 * Fingerprint of what a project contains (settings, assets, tracks, markers),
 * ignoring revision and timestamps: two states with equal fingerprints edit
 * identically. FNV-1a over the JSON; for change detection, not security.
 */
export function contentFingerprint(project: VideoProject): string {
  const text = JSON.stringify([project.settings, project.assets, project.tracks, project.markers]);
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193 ^ text.length;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193);
    h2 = Math.imul(h2 ^ c, 0x5bd1e995);
  }
  return `fnv1a-${(h1 >>> 0).toString(16).padStart(8, "0")}${(h2 >>> 0).toString(16).padStart(8, "0")}`;
}

export function sortTrack(track: Track): void {
  track.clips.sort((a, b) => a.start - b.start);
  track.cues.sort((a, b) => a.start - b.start);
}

/** The clip that ends exactly where `clip` starts on the same track. */
export function previousAdjacent(track: Track, clip: Clip): Clip | undefined {
  return track.clips.find((c) => c.id !== clip.id && clipEnd(c) === clip.start);
}

export function nextAdjacent(track: Track, clip: Clip): Clip | undefined {
  return track.clips.find((c) => c.id !== clip.id && c.start === clipEnd(clip));
}

/** Progress 0..1 through a segment, shaped by the segment's interpolation. */
export function easeFraction(interpolation: Interpolation, p: number): number {
  const x = Math.min(1, Math.max(0, p));
  switch (interpolation) {
    case "hold":
      return 0;
    case "ease_in":
      return x * x;
    case "ease_out":
      return 1 - (1 - x) * (1 - x);
    case "ease_in_out":
      return x * x * (3 - 2 * x);
    default:
      return x;
  }
}

const EASED = new Set<Interpolation>(["ease_in", "ease_out", "ease_in_out"]);

/** Interpolated keyframe value at clip-relative time `at`. */
export function keyframeValueAt(keyframes: readonly Keyframe[], at: Ticks): number | undefined {
  if (keyframes.length === 0) return undefined;
  const sorted = [...keyframes].sort((a, b) => a.at - b.at);
  const first = sorted[0]!;
  if (at <= first.at) return first.value;
  for (let i = 0; i < sorted.length - 1; i++) {
    const a = sorted[i]!;
    const b = sorted[i + 1]!;
    if (at >= a.at && at <= b.at) {
      if (a.interpolation === "hold" || b.at === a.at) return at === b.at && a.interpolation === "hold" ? b.value : a.value;
      return a.value + (b.value - a.value) * easeFraction(a.interpolation, (at - a.at) / (b.at - a.at));
    }
  }
  return sorted[sorted.length - 1]!.value;
}

/** Eased segments that a cut falls inside become 32 linear pieces, so slicing keeps their shape (within about 0.1 % of the move). */
function expandEasedAround(own: Keyframe[], cuts: readonly Ticks[]): Keyframe[] {
  const out: Keyframe[] = [];
  for (let i = 0; i < own.length; i++) {
    const a = own[i]!;
    const b = own[i + 1];
    if (b && EASED.has(a.interpolation) && cuts.some((c) => c > a.at && c < b.at)) {
      for (let j = 0; j < 32; j++) {
        const at = Math.round(a.at + ((b.at - a.at) * j) / 32);
        out.push({ property: a.property, at, value: a.value + (b.value - a.value) * easeFraction(a.interpolation, j / 32), interpolation: "linear" });
      }
    } else out.push(a);
  }
  return out;
}

/**
 * Keyframes restricted to clip-relative [from, to], rebased so `from` becomes 0.
 * Boundary points are interpolated so the envelope keeps its shape.
 */
export function sliceKeyframes(keyframes: readonly Keyframe[], from: Ticks, to: Ticks): Keyframe[] {
  if (keyframes.length === 0) return [];
  const out: Keyframe[] = [];
  const properties = new Set(keyframes.map((k) => k.property));
  for (const property of properties) {
    const own = expandEasedAround(
      keyframes.filter((k) => k.property === property).sort((a, b) => a.at - b.at),
      [from, to]
    );
    const inside = own.filter((k) => k.at >= from && k.at <= to).map((k) => ({ ...k, at: k.at - from }));
    const startValue = keyframeValueAt(own, from)!;
    const endValue = keyframeValueAt(own, to)!;
    if (!inside.some((k) => k.at === 0)) inside.unshift({ property, at: 0, value: startValue, interpolation: "linear" });
    if (!inside.some((k) => k.at === to - from)) inside.push({ property, at: to - from, value: endValue, interpolation: "linear" });
    out.push(...inside);
  }
  return out;
}

export function speedIsValid(speed: Rational): boolean {
  const v = speed.num / speed.den;
  return v >= 0.1 && v <= 16;
}

export interface TimelineSpan {
  trackId: string;
  clipId: string;
  start: Ticks;
  end: Ticks;
}

/**
 * Where a source range of an asset appears on the timeline: one span per
 * enabled clip that shows part of it (a range can appear several times, or
 * not at all if it was cut).
 */
export function sourceRangeToTimeline(
  project: VideoProject,
  assetId: string,
  srcStart: Ticks,
  srcEnd: Ticks,
  options: { trackIds?: readonly string[] } = {}
): TimelineSpan[] {
  const out: TimelineSpan[] = [];
  for (const track of project.tracks) {
    if (track.kind === "subtitle") continue;
    if (options.trackIds && !options.trackIds.includes(track.id)) continue;
    for (const clip of track.clips) {
      if (!clip.enabled || clip.assetId !== assetId) continue;
      const from = Math.max(srcStart, clip.sourceIn);
      const to = Math.min(srcEnd, sourceOut(clip));
      if (to <= from) continue;
      const toTimeline = (src: Ticks) => clip.start + scaleTicks(src - clip.sourceIn, invert(clip.speed));
      const start = toTimeline(from);
      const end = Math.min(clipEnd(clip), toTimeline(to));
      if (end > start) out.push({ trackId: track.id, clipId: clip.id, start, end });
    }
  }
  return out.sort((a, b) => a.start - b.start);
}
