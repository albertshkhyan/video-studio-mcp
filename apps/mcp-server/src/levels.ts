import { MIN_LOUDNESS_SECONDS, type RangeLoudness, combineLoudness, gainToDb, measureRangeLoudness } from "@video-studio/media-engine";
import { type Clip, type Track, type VideoProject, TICKS_PER_SECOND } from "@video-studio/project-schema";
import { sourceDuration } from "@video-studio/timeline";
import type { Studio } from "./studio.js";

/** A clip whose audio reaches the mix. */
export interface AudibleClip {
  track: Track;
  clip: Clip;
}

export type ClipLevel = { clipId: string; trackId: string; seconds: number } & (
  | { ok: true; lufs: number; peak: number | null }
  | { ok: false; reason: string }
);

/** Clips whose audio is heard: enabled, audio on, from media with an audio stream. */
export function audibleClips(project: VideoProject, trackIds?: ReadonlySet<string>): AudibleClip[] {
  const assets = new Map(project.assets.map((a) => [a.id, a]));
  const out: AudibleClip[] = [];
  for (const track of project.tracks) {
    if (track.kind === "subtitle") continue;
    if (trackIds ? !trackIds.has(track.id) : track.muted) continue;
    for (const clip of track.clips) {
      const asset = assets.get(clip.assetId);
      if (!clip.enabled || clip.audioEnabled === false || !asset?.media.hasAudio) continue;
      out.push({ track, clip });
    }
  }
  return out;
}

/**
 * Measure each clip's source range with EBU R128 (originals, not proxies).
 * Identical ranges are measured once; two measurements run at a time.
 */
export async function measureClipLevels(
  studio: Studio,
  project: VideoProject,
  clips: readonly AudibleClip[],
  ctx: { signal?: AbortSignal; onProgress?: (fraction: number, message: string) => void }
): Promise<ClipLevel[]> {
  const assets = new Map(project.assets.map((a) => [a.id, a]));
  const cache = new Map<string, Promise<RangeLoudness>>();
  let done = 0;
  const measure = async ({ track, clip }: AudibleClip): Promise<ClipLevel> => {
    const base = { clipId: clip.id, trackId: track.id };
    const asset = assets.get(clip.assetId)!;
    const duration = sourceDuration(clip);
    const seconds = clip.duration / TICKS_PER_SECOND;
    if (asset.status !== "online") return { ...base, seconds, ok: false, reason: `media "${asset.name}" is ${asset.status}` };
    if (duration / TICKS_PER_SECOND < MIN_LOUDNESS_SECONDS) return { ...base, seconds, ok: false, reason: `shorter than ${MIN_LOUDNESS_SECONDS} s, too short to measure` };
    const key = `${asset.id}:${clip.sourceIn}:${duration}`;
    let pending = cache.get(key);
    if (!pending) {
      pending = measureRangeLoudness(studio.ffmpeg, asset.path, { start: clip.sourceIn, duration }, ctx.signal ? { signal: ctx.signal } : {});
      cache.set(key, pending);
    }
    const m = await pending;
    ctx.onProgress?.(++done / clips.length, `Measured ${done} of ${clips.length} clip(s)`);
    if (m.integratedLufs === null) return { ...base, seconds, ok: false, reason: "silent (below the -70 LUFS gate)" };
    return { ...base, seconds, ok: true, lufs: m.integratedLufs, peak: m.truePeakDbtp };
  };
  const results: ClipLevel[] = new Array(clips.length);
  let next = 0;
  const worker = async () => {
    while (next < clips.length) {
      const i = next++;
      results[i] = await measure(clips[i]!);
    }
  };
  await Promise.all([worker(), worker()]);
  return results;
}

/**
 * Estimated loudness and true peak of a track as heard, from its clips'
 * measurements and the clip volumes (volume keyframes such as ducking are not
 * included). `trackGainDb` replaces the track's own volume when given.
 */
export function trackLevel(
  track: Track,
  levels: readonly ClipLevel[],
  trackGainDb: number = gainToDb(track.volume)
): { lufs: number | null; peak: number | null; measuredClips: number } {
  const byId = new Map(track.clips.map((c) => [c.id, c]));
  const parts: Array<{ lufs: number; seconds: number }> = [];
  let peak: number | null = null;
  for (const l of levels) {
    const clip = byId.get(l.clipId);
    if (!clip || !l.ok || clip.volume <= 0) continue;
    const clipDb = gainToDb(clip.volume) + trackGainDb;
    parts.push({ lufs: l.lufs + clipDb, seconds: l.seconds });
    if (l.peak !== null) peak = Math.max(peak ?? -Infinity, l.peak + clipDb);
  }
  const lufs = combineLoudness(parts);
  return { lufs: lufs === null ? null : Math.round(lufs * 10) / 10, peak: peak === null ? null : Math.round(peak * 10) / 10, measuredClips: parts.length };
}
