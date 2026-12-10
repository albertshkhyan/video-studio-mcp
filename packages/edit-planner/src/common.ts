import { type AnalysisResult, type PlanOperation, type Ticks, type Track, type Transcript, type VideoProject, snapToFrame } from "@video-studio/project-schema";
import { sourceRangeToTimeline } from "@video-studio/timeline";
import { PlanError } from "./errors.js";

/** A proposed removal before merging and numbering (shared by all strategies). */
export interface PlanDraft {
  start: Ticks;
  end: Ticks;
  reason: string;
  confidence: number;
  provenance: PlanOperation["provenance"];
  evidence: PlanOperation["evidence"];
}

/** The track whose audio drives a plan: the given one, or the first unlocked track with audible clips. */
export function pickReferenceTrack(project: VideoProject, id?: string): Track {
  if (id) {
    const track = project.tracks.find((t) => t.id === id);
    if (!track) throw new PlanError(`Track ${id} not found.`, "Call get_timeline for track ids.");
    return track;
  }
  const assets = new Map(project.assets.map((a) => [a.id, a]));
  const track = project.tracks.find((t) => t.kind !== "subtitle" && !t.locked && !t.muted && t.clips.some((c) => c.audioEnabled && assets.get(c.assetId)?.media.hasAudio));
  if (!track) throw new PlanError("No unlocked track has clips with audio.", "Add a clip with audio, or pass reference_track_id.");
  return track;
}

/** The track that shows a transcribed asset: the given one, or the first unlocked one. */
export function transcriptReferenceTrack(project: VideoProject, transcripts: readonly Transcript[], id?: string): Track {
  if (id) {
    const t = project.tracks.find((x) => x.id === id);
    if (!t) throw new PlanError(`Track ${id} not found.`, "Call get_timeline for track ids.");
    return t;
  }
  const assets = new Set(transcripts.map((t) => t.assetId));
  const t = project.tracks.find((x) => x.kind !== "subtitle" && !x.locked && x.clips.some((c) => c.enabled && assets.has(c.assetId)));
  if (!t) throw new PlanError("No unlocked track shows a transcribed asset.", "Transcribe the main dialogue asset with transcribe_audio, or pass reference_track_id.");
  return t;
}

/** Where a source range of an asset appears on one track, snapped to frames. */
export function sourceSpans(project: VideoProject, track: Track, assetId: string, from: Ticks, to: Ticks): Array<{ start: Ticks; end: Ticks; clipId: string }> {
  const rate = project.settings.frameRate;
  return sourceRangeToTimeline(project, assetId, from, to, { trackIds: [track.id] })
    .map((s) => ({ start: snapToFrame(s.start, rate, "round"), end: snapToFrame(s.end, rate, "round"), clipId: s.clipId }))
    .filter((s) => s.end > s.start);
}

/** The newest analysis of a kind for an asset (analyses are listed newest first by the store, but do not rely on it). */
export function latestAnalysis(analyses: readonly AnalysisResult[], assetId: string, kind: AnalysisResult["kind"]): AnalysisResult | undefined {
  let best: AnalysisResult | undefined;
  for (const a of analyses) if (a.assetId === assetId && a.kind === kind && (!best || a.createdAt > best.createdAt)) best = a;
  return best;
}
