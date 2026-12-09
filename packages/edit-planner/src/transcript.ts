import {
  type EditPlan,
  type EditPlanStrategy,
  type PlanOperation,
  type Ticks,
  type Track,
  type Transcript,
  type TranscriptWord,
  type VideoProject,
  TICKS_PER_SECOND,
  snapToFrame
} from "@video-studio/project-schema";
import { type EditContext, defaultContext, projectDuration, sourceRangeToTimeline } from "@video-studio/timeline";
import { PlanError } from "./errors.js";

/** Hesitations that carry no meaning. "like", "you know" and "I mean" are left out on purpose: they often do. */
export const DEFAULT_FILLERS = ["um", "umm", "uh", "uhm", "uhh", "erm", "er", "ah", "hmm", "mm", "mhm"];

export const normalizeWord = (w: string): string =>
  w
    .toLocaleLowerCase()
    .replace(/[“”"«»]/g, "")
    .replace(/^[^\p{L}\p{N}']+|[^\p{L}\p{N}']+$/gu, "");

interface Draft {
  start: Ticks;
  end: Ticks;
  reason: string;
  confidence: number;
  provenance: PlanOperation["provenance"];
  evidence: PlanOperation["evidence"];
}

/** Merge, number and summarise operations into a plan (shared by all strategies). */
export function assemblePlan(
  project: VideoProject,
  input: { strategy: EditPlanStrategy; reference: Track; drafts: Draft[]; parameters: EditPlan["parameters"]; warnings: string[]; describe: (count: number, removedSeconds: number, percent: string) => string },
  ctx: EditContext = defaultContext
): EditPlan {
  const sorted = [...input.drafts].filter((d) => d.end > d.start).sort((a, b) => a.start - b.start);
  const merged: Draft[] = [];
  for (const d of sorted) {
    const last = merged[merged.length - 1];
    if (last && d.start <= last.end) {
      last.end = Math.max(last.end, d.end);
      last.confidence = Math.min(last.confidence, d.confidence);
      last.reason = `${last.reason} ${d.reason}`.slice(0, 500);
      last.evidence.push(...d.evidence);
    } else merged.push({ ...d, evidence: [...d.evidence] });
  }
  const operations: PlanOperation[] = merged.map((d) => ({
    id: ctx.newId("op"),
    kind: "remove_range",
    start: d.start,
    end: d.end,
    reason: d.reason.slice(0, 500),
    confidence: Number(Math.max(0, Math.min(1, d.confidence)).toFixed(3)),
    provenance: d.provenance,
    evidence: d.evidence.slice(0, 20)
  }));
  const removed = operations.reduce((acc, op) => acc + (op.end - op.start), 0);
  const original = projectDuration(project);
  const warnings = [...input.warnings];
  const locked = project.tracks.filter((t) => t.locked && (t.clips.length > 0 || t.cues.length > 0));
  if (locked.length > 0) warnings.push(`Locked tracks will not be rippled and will drift out of sync: ${locked.map((t) => t.name).join(", ")}.`);
  const others = project.tracks.filter((t) => t.id !== input.reference.id && !t.locked && (t.clips.length > 0 || t.cues.length > 0));
  if (others.length > 0) warnings.push(`Cuts ripple every unlocked track, including: ${others.map((t) => t.name).join(", ")}. Lock a music bed to keep it continuous.`);
  const percent = original ? ((removed / original) * 100).toFixed(1) : "0";
  return {
    schemaVersion: 1,
    id: ctx.newId("plan"),
    projectId: project.id,
    strategy: input.strategy,
    status: "proposed",
    createdAt: ctx.now(),
    basedOnRevision: project.revision,
    parameters: input.parameters,
    summary: input.describe(operations.length, removed / TICKS_PER_SECOND, percent),
    operations,
    estimate: { originalDurationTicks: original, resultingDurationTicks: Math.max(0, original - removed), removedTicks: removed },
    warnings
  };
}

function referenceTrack(project: VideoProject, transcripts: readonly Transcript[], id?: string): Track {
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

function toTimeline(project: VideoProject, track: Track, assetId: string, from: Ticks, to: Ticks): Array<{ start: Ticks; end: Ticks }> {
  const rate = project.settings.frameRate;
  return sourceRangeToTimeline(project, assetId, from, to, { trackIds: [track.id] })
    .map((s) => ({ start: snapToFrame(s.start, rate, "round"), end: snapToFrame(s.end, rate, "round") }))
    .filter((s) => s.end > s.start);
}

export interface RemoveWordsParams {
  referenceTrackId?: string;
  /** Words or phrases to remove, matched case-insensitively without punctuation. Default: DEFAULT_FILLERS. */
  words?: readonly string[];
  /** How far past the matched words the cut may extend into the following pause (seconds). */
  maxTrailingSeconds: number;
  /** Skip matches whose recognition confidence is below this. */
  minConfidence: number;
}

/**
 * Cut words or phrases found in transcripts (fillers by default). Word times
 * come from speech recognition, so operations are ai_interpretation and
 * confidence includes the recogniser's own.
 */
export function planRemoveWords(project: VideoProject, transcripts: readonly Transcript[], params: RemoveWordsParams, ctx: EditContext = defaultContext): EditPlan {
  const track = referenceTrack(project, transcripts, params.referenceTrackId);
  const phrases = (params.words?.length ? params.words : DEFAULT_FILLERS)
    .map((p) => p.split(/\s+/).map(normalizeWord).filter(Boolean))
    .filter((p) => p.length > 0)
    .sort((a, b) => b.length - a.length);
  if (phrases.length === 0) throw new PlanError("No words to look for.", "Pass words such as [\"um\", \"uh\"] or leave it empty for the default fillers.");
  const trailing = Math.round(params.maxTrailingSeconds * TICKS_PER_SECOND);
  const drafts: Draft[] = [];
  const warnings: string[] = ["Word timings come from speech recognition and can be off by about 0.1 s. Preview the plan (render_preview) before applying."];
  const onTrack = new Set(track.clips.map((c) => c.assetId));
  let skippedLow = 0;
  for (const transcript of transcripts) {
    if (!onTrack.has(transcript.assetId)) continue;
    const words: TranscriptWord[] = transcript.segments.flatMap((s) => s.words);
    const norm = words.map((w) => normalizeWord(w.text));
    for (let i = 0; i < words.length; i++) {
      const phrase = phrases.find((p) => p.every((token, k) => norm[i + k] === token));
      if (!phrase) continue;
      const last = i + phrase.length - 1;
      const hit = words.slice(i, last + 1);
      const confidence = hit.reduce((a, w) => a + w.confidence, 0) / hit.length;
      if (confidence < params.minConfidence) {
        skippedLow++;
        i = last;
        continue;
      }
      const next = words[last + 1];
      const srcStart = words[i]!.start;
      const srcEnd = next ? Math.min(next.start, words[last]!.end + trailing) : words[last]!.end;
      const text = hit.map((w) => w.text).join(" ");
      for (const span of toTimeline(project, track, transcript.assetId, srcStart, Math.max(srcEnd, words[last]!.end))) {
        drafts.push({
          ...span,
          reason: `"${text.slice(0, 80)}" (transcribed, recogniser confidence ${(confidence * 100).toFixed(0)}%).`,
          confidence: confidence * 0.85,
          provenance: "ai_interpretation",
          evidence: [{ transcriptId: transcript.id, assetId: transcript.assetId, sourceStart: srcStart, sourceEnd: srcEnd, text: text.slice(0, 500) }]
        });
      }
      i = last;
    }
  }
  if (skippedLow) warnings.push(`${skippedLow} match(es) skipped because recognition confidence was below ${params.minConfidence}.`);
  const wordList = phrases.map((p) => p.join(" "));
  return assemblePlan(
    project,
    {
      strategy: "remove_words",
      reference: track,
      drafts,
      parameters: { referenceTrackId: track.id, words: wordList.join(", ").slice(0, 500), maxTrailingSeconds: params.maxTrailingSeconds, minConfidence: params.minConfidence },
      warnings,
      describe: (n, secs, pct) => (n === 0 ? `No occurrences of: ${wordList.slice(0, 12).join(", ")}.` : `Remove ${n} occurrence(s) of ${wordList.slice(0, 6).join(", ")}${wordList.length > 6 ? "…" : ""}: ${secs.toFixed(2)} s (${pct}% of the timeline).`)
    },
    ctx
  );
}

export interface KeepSegmentsParams {
  referenceTrackId?: string;
  transcriptId: string;
  segmentIds: readonly string[];
  /** Extra source time kept before and after each kept segment (seconds). */
  paddingSeconds: number;
}

/**
 * Transcript-driven editing: keep only the chosen transcript segments of an
 * asset and cut the rest of its clips on the reference track.
 */
export function planKeepSegments(project: VideoProject, transcript: Transcript, params: KeepSegmentsParams, ctx: EditContext = defaultContext): EditPlan {
  const track = referenceTrack(project, [transcript], params.referenceTrackId);
  const byId = new Map(transcript.segments.map((s) => [s.id, s]));
  const unknown = params.segmentIds.filter((id) => !byId.has(id));
  if (unknown.length) throw new PlanError(`Unknown segment id(s): ${unknown.slice(0, 5).join(", ")}.`, "Use segment ids from get_transcript.");
  if (params.segmentIds.length === 0) throw new PlanError("Choose at least one segment to keep.");
  const pad = Math.round(params.paddingSeconds * TICKS_PER_SECOND);
  const keep = params.segmentIds
    .map((id) => byId.get(id)!)
    .map((s) => ({ start: Math.max(0, s.start - pad), end: s.end + pad }))
    .sort((a, b) => a.start - b.start)
    .reduce<Array<{ start: Ticks; end: Ticks }>>((acc, r) => {
      const last = acc[acc.length - 1];
      if (last && r.start <= last.end) last.end = Math.max(last.end, r.end);
      else acc.push({ ...r });
      return acc;
    }, []);

  const drafts: Draft[] = [];
  const warnings: string[] = [];
  const clips = track.clips.filter((c) => c.enabled && c.assetId === transcript.assetId);
  if (clips.length === 0) throw new PlanError(`No clip on track "${track.name}" shows the transcribed asset.`);
  const other = track.clips.filter((c) => c.assetId !== transcript.assetId).length;
  if (other) warnings.push(`${other} clip(s) of other assets on "${track.name}" are left as they are.`);
  for (const clip of clips) {
    const srcIn = clip.sourceIn;
    const srcOut = srcIn + Math.round((clip.duration * clip.speed.num) / clip.speed.den);
    let cursor = srcIn;
    const cut: Array<{ start: Ticks; end: Ticks }> = [];
    for (const k of keep) {
      if (k.end <= cursor || k.start >= srcOut) continue;
      if (k.start > cursor) cut.push({ start: cursor, end: Math.min(k.start, srcOut) });
      cursor = Math.max(cursor, k.end);
    }
    if (cursor < srcOut) cut.push({ start: cursor, end: srcOut });
    for (const c of cut) {
      for (const span of toTimeline(project, track, transcript.assetId, c.start, c.end)) {
        if (span.start < clip.start || span.end > clip.start + clip.duration) continue;
        drafts.push({
          ...span,
          reason: "Not part of the transcript segments chosen to keep.",
          confidence: 0.9,
          provenance: "heuristic",
          evidence: [{ transcriptId: transcript.id, assetId: transcript.assetId, sourceStart: c.start, sourceEnd: c.end }]
        });
      }
    }
  }
  return assemblePlan(
    project,
    {
      strategy: "keep_segments",
      reference: track,
      drafts,
      parameters: { referenceTrackId: track.id, transcriptId: transcript.id, segments: params.segmentIds.length, paddingSeconds: params.paddingSeconds },
      warnings,
      describe: (n, secs, pct) => `Keep ${params.segmentIds.length} transcript segment(s); remove ${n} range(s), ${secs.toFixed(2)} s (${pct}% of the timeline).`
    },
    ctx
  );
}
