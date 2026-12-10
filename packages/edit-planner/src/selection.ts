import {
  type AnalysisResult,
  type EditPlan,
  type Ticks,
  type Track,
  type Transcript,
  type TranscriptWord,
  type VideoProject,
  TICKS_PER_SECOND,
  snapToFrame
} from "@video-studio/project-schema";
import { type EditContext, clipEnd, defaultContext, projectDuration, sourceRangeToTimeline } from "@video-studio/timeline";
import { type PlanDraft, latestAnalysis, pickReferenceTrack, sourceSpans, transcriptReferenceTrack } from "./common.js";
import { PlanError } from "./errors.js";
import { DEFAULT_FILLERS, assemblePlan, normalizeWord } from "./transcript.js";

const S = TICKS_PER_SECOND;
const toTicks = (seconds: number): Ticks => Math.round(seconds * S);
const secs = (t: Ticks): number => Number((t / S).toFixed(3));
const clamp01 = (x: number): number => Math.max(0, Math.min(1, x));
const quote = (text: string, max = 60): string => `"${text.length > max ? `${text.slice(0, max - 1)}…` : text}"`;
const FILLERS = new Set(DEFAULT_FILLERS);
/** Highlights: moments scoring under this share of the best are not used to pad a cut. */
const WEAK_SHARE = 0.6;

// ---------------------------------------------------------------------------
// Speech units

/** A sentence, or a run of words ended by a long pause, in source time. Text is untrusted. */
export interface SpeechUnit {
  transcriptId: string;
  assetId: string;
  start: Ticks;
  end: Ticks;
  text: string;
  /** Normalised words without fillers. */
  tokens: string[];
  confidence: number;
}

const SENTENCE_END = /[.?!…]["”»')\]]*$/u;

/** Split a transcript into sentences (or pause-separated runs when there is no punctuation). */
export function speechUnits(transcript: Transcript, maxPauseSeconds = 0.7): SpeechUnit[] {
  const units: SpeechUnit[] = [];
  const pause = toTicks(maxPauseSeconds);
  const push = (start: Ticks, end: Ticks, text: string, confidence: number) => {
    const tokens = text.split(/\s+/).map(normalizeWord).filter((t) => t && !FILLERS.has(t));
    if (tokens.length === 0 || end <= start) return;
    units.push({ transcriptId: transcript.id, assetId: transcript.assetId, start, end, text: text.trim().slice(0, 500), tokens, confidence });
  };
  for (const seg of transcript.segments) {
    if (seg.words.length === 0) {
      push(seg.start, seg.end, seg.text, seg.confidence);
      continue;
    }
    let run: TranscriptWord[] = [];
    const flush = () => {
      if (run.length) push(run[0]!.start, run[run.length - 1]!.end, run.map((w) => w.text.trim()).join(" "), run.reduce((a, w) => a + w.confidence, 0) / run.length);
      run = [];
    };
    seg.words.forEach((w, i) => {
      run.push(w);
      const next = seg.words[i + 1];
      if (SENTENCE_END.test(w.text.trim()) || (next && next.start - w.end >= pause)) flush();
    });
    flush();
  }
  return units.sort((a, b) => a.start - b.start);
}

/** Length of the longest common subsequence of two token lists (capped at 200 tokens each). */
export function commonTokens(a: readonly string[], b: readonly string[]): number {
  const m = Math.min(a.length, 200);
  const n = Math.min(b.length, 200);
  let prev = new Uint16Array(n + 1);
  let cur = new Uint16Array(n + 1);
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) cur[j] = a[i - 1] === b[j - 1] ? prev[j - 1]! + 1 : Math.max(prev[j]!, cur[j - 1]!);
    [prev, cur] = [cur, prev];
    cur.fill(0);
  }
  return prev[n]!;
}

/** Fraction of [start, end) covered by spans (overlapping spans count once). */
function coverage(spans: ReadonlyArray<{ start: Ticks; end: Ticks }>, start: Ticks, end: Ticks): number {
  if (end <= start) return 0;
  const parts = spans
    .filter((s) => s.end > start && s.start < end)
    .map((s) => ({ start: Math.max(s.start, start), end: Math.min(s.end, end) }))
    .sort((a, b) => a.start - b.start);
  let covered = 0;
  let cursor = start;
  for (const p of parts) {
    if (p.end <= cursor) continue;
    covered += p.end - Math.max(p.start, cursor);
    cursor = p.end;
  }
  return covered / (end - start);
}

/** Map an analysis's segments onto one clip of a track. Zero-length segments (scene cuts) become one-tick spans. */
function mapAnalysis(project: VideoProject, track: Track, analysis: AnalysisResult | undefined, clipId?: string): Array<{ start: Ticks; end: Ticks; value?: number }> {
  if (!analysis) return [];
  const out: Array<{ start: Ticks; end: Ticks; value?: number }> = [];
  for (const seg of analysis.segments) {
    // Not snapped: a one-tick span would vanish, and features do not need frame accuracy.
    const end = seg.end > seg.start ? seg.end : seg.start + 1;
    for (const span of sourceRangeToTimeline(project, analysis.assetId, seg.start, end, { trackIds: [track.id] })) {
      if (clipId && span.clipId !== clipId) continue;
      out.push({ start: span.start, end: Math.max(span.end, span.start + 1), ...(seg.value !== undefined ? { value: seg.value } : {}) });
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Jump cuts

export interface JumpCutParams {
  referenceTrackId?: string;
  /** Pauses at least this long are cut. */
  minPauseSeconds: number;
  /** Pause kept at each cut, split evenly before and after it. */
  keepPauseSeconds: number;
}

/**
 * Jump cuts: remove the pauses between words (from transcript word timings),
 * keeping a short breath at each cut. Assets without word timings fall back to
 * their silence analysis. Pauses the silence analysis confirms as quiet get a
 * higher confidence.
 */
export function planJumpCuts(project: VideoProject, transcripts: readonly Transcript[], analyses: readonly AnalysisResult[], params: JumpCutParams, ctx: EditContext = defaultContext): EditPlan {
  const track = pickReferenceTrack(project, params.referenceTrackId);
  if (params.keepPauseSeconds >= params.minPauseSeconds) throw new PlanError("keep_pause_seconds must be shorter than min_pause_seconds.", "For example min_pause_seconds 0.4 and keep_pause_seconds 0.15.");
  const half = toTicks(params.keepPauseSeconds / 2);
  const minPause = toTicks(params.minPauseSeconds);
  const drafts: PlanDraft[] = [];
  const warnings: string[] = [];
  const assetIds = [...new Set(track.clips.filter((c) => c.enabled && c.audioEnabled).map((c) => c.assetId))];
  let fromWords = 0;
  let fromSilence = 0;
  for (const assetId of assetIds) {
    const transcript = transcripts.find((t) => t.assetId === assetId && t.segments.some((s) => s.words.length > 0));
    const silence = latestAnalysis(analyses, assetId, "silence");
    if (transcript) {
      fromWords++;
      const words = transcript.segments.flatMap((s) => s.words).sort((a, b) => a.start - b.start);
      const edges = [{ end: transcript.range.start, text: "", confidence: 1 }, ...words, { start: transcript.range.end, text: "", confidence: 1 }];
      for (let i = 0; i + 1 < edges.length; i++) {
        const prev = edges[i] as { end: Ticks; text: string; confidence: number };
        const next = edges[i + 1] as { start: Ticks; text: string; confidence: number };
        const gap = next.start - prev.end;
        if (gap < minPause) continue;
        const from = prev.end + half;
        const to = next.start - half;
        const quiet = silence ? coverage(silence.segments, from, to) : undefined;
        const where = !prev.text ? `before ${quote(next.text, 30)}` : !next.text ? `after ${quote(prev.text, 30)}` : `between ${quote(prev.text, 30)} and ${quote(next.text, 30)}`;
        const base = 0.55 + 0.3 * clamp01((gap - minPause) / S);
        const confidence = (quiet === undefined ? base : quiet >= 0.8 ? Math.min(0.97, base + 0.12) : base - 0.15) * Math.min(prev.confidence, next.confidence);
        for (const span of sourceSpans(project, track, assetId, from, to)) {
          drafts.push({
            start: span.start,
            end: span.end,
            reason: `Pause of ${secs(gap)} s ${where} (word timings from speech recognition${quiet === undefined ? "" : quiet >= 0.8 ? ", measured silent" : `, only ${(quiet * 100).toFixed(0)}% measured silent`}); keeping ${params.keepPauseSeconds} s.`,
            confidence,
            provenance: "ai_interpretation",
            evidence: [{ transcriptId: transcript.id, assetId, sourceStart: from, sourceEnd: to, ...(quiet !== undefined && silence ? { analysisId: silence.id } : {}) }]
          });
        }
      }
    } else if (silence) {
      fromSilence++;
      for (const seg of silence.segments) {
        const gap = seg.end - seg.start;
        if (gap < minPause) continue;
        const from = seg.start + half;
        const to = seg.end - half;
        for (const span of sourceSpans(project, track, assetId, from, to)) {
          drafts.push({
            start: span.start,
            end: span.end,
            reason: `Audio below ${silence.parameters.noiseDb ?? -35} dB for ${secs(gap)} s; keeping ${params.keepPauseSeconds} s.`,
            confidence: 0.6 + 0.3 * clamp01((gap - minPause) / S),
            provenance: "heuristic",
            evidence: [{ analysisId: silence.id, assetId, sourceStart: from, sourceEnd: to }]
          });
        }
      }
    } else warnings.push(`Asset ${assetId} has neither word timings nor a silence analysis; its clips were skipped.`);
  }
  if (assetIds.length > 0 && fromWords + fromSilence === 0) {
    throw new PlanError("Nothing to measure pauses with: no transcript with word timings and no silence analysis for the reference track.", "Run transcribe_audio or detect_silence first.");
  }
  if (fromWords) warnings.push("Pauses come from speech-recognition word timings, which can be off by about 0.1 s. Preview before applying.");
  // Cuts ripple: drop pieces that would leave a sliver of picture under one frame.
  const frame = snapToFrame(1, project.settings.frameRate, "ceil");
  return assemblePlan(
    project,
    {
      strategy: "jump_cuts",
      reference: track,
      drafts: drafts.filter((d) => d.end - d.start >= frame),
      parameters: { referenceTrackId: track.id, minPauseSeconds: params.minPauseSeconds, keepPauseSeconds: params.keepPauseSeconds, assetsFromWords: fromWords, assetsFromSilence: fromSilence },
      warnings,
      describe: (n, removed, pct) => (n === 0 ? `No pauses of ${params.minPauseSeconds} s or more.` : `Jump cuts: remove ${n} pause(s), ${removed.toFixed(2)} s (${pct}% of the timeline).`)
    },
    ctx
  );
}

// ---------------------------------------------------------------------------
// Repeated takes

export interface RepeatedTakesParams {
  referenceTrackId?: string;
  /** Share of the earlier take's words that must reappear, in order, in the later one (0-1). */
  similarity: number;
  /** Takes shorter than this many words (fillers excluded) are not compared. */
  minWords: number;
  /** How many following sentences to compare each sentence with. */
  lookahead: number;
  /** Only compare sentences that start within this many seconds of each other's end. */
  maxGapSeconds: number;
}

/**
 * Repeated takes: when a sentence is said again shortly after (a false start
 * or a retake), remove the earlier attempt and anything said between the two,
 * keeping the last take. Matching is on transcript words, so it is an AI
 * interpretation; similar phrasing that is meant to repeat will be flagged too.
 */
export function planRemoveRepeatedTakes(project: VideoProject, transcripts: readonly Transcript[], params: RepeatedTakesParams, ctx: EditContext = defaultContext): EditPlan {
  const track = transcriptReferenceTrack(project, transcripts, params.referenceTrackId);
  const onTrack = new Set(track.clips.filter((c) => c.enabled).map((c) => c.assetId));
  const maxGap = toTicks(params.maxGapSeconds);
  const drafts: PlanDraft[] = [];
  let found = 0;
  for (const transcript of transcripts) {
    if (!onTrack.has(transcript.assetId)) continue;
    const units = speechUnits(transcript);
    let i = 0;
    while (i < units.length) {
      const a = units[i]!;
      let best: { j: number; score: number; reach: number } | undefined;
      if (a.tokens.length >= params.minWords) {
        for (let j = i + 1; j < units.length && j <= i + params.lookahead; j++) {
          const b = units[j]!;
          if (b.start - a.end > maxGap) break;
          if (b.tokens.length < params.minWords) continue;
          const common = commonTokens(a.tokens, b.tokens);
          const score = common / a.tokens.length;
          // The retake should be mostly the same sentence, not a longer one that happens to contain it.
          const reach = common / b.tokens.length;
          if (common >= params.minWords && score >= params.similarity && reach >= 0.35 && (!best || score > best.score)) best = { j, score, reach };
        }
      }
      if (!best) {
        i++;
        continue;
      }
      const b = units[best.j]!;
      const between = units.slice(i + 1, best.j);
      found++;
      const confidence = (0.45 + 0.4 * best.score + 0.1 * best.reach) * Math.min(a.confidence, b.confidence);
      for (const span of sourceSpans(project, track, transcript.assetId, a.start, b.start)) {
        drafts.push({
          start: span.start,
          end: span.end,
          reason: `Earlier take ${quote(a.text)} is said again as ${quote(b.text)} (${(best.score * 100).toFixed(0)}% of its words repeat)${between.length ? `; also removes ${between.length} sentence(s) said in between` : ""}. Keeps the later take.`,
          confidence,
          provenance: "ai_interpretation",
          evidence: [
            { transcriptId: transcript.id, assetId: transcript.assetId, sourceStart: a.start, sourceEnd: a.end, text: a.text },
            ...between.map((u) => ({ transcriptId: transcript.id, assetId: transcript.assetId, sourceStart: u.start, sourceEnd: u.end, text: u.text })),
            { transcriptId: transcript.id, assetId: transcript.assetId, sourceStart: b.start, sourceEnd: b.end, text: `[kept] ${b.text}`.slice(0, 500) }
          ]
        });
      }
      // The kept take may itself be retaken later.
      i = best.j;
    }
  }
  return assemblePlan(
    project,
    {
      strategy: "remove_repeated_takes",
      reference: track,
      drafts,
      parameters: { referenceTrackId: track.id, similarity: params.similarity, minWords: params.minWords, lookahead: params.lookahead, maxGapSeconds: params.maxGapSeconds },
      warnings: ["Takes are matched on transcript words: a deliberate repetition (a refrain, a callback) looks the same. Check each operation's text before applying."],
      describe: (n, removed, pct) => (n === 0 ? "No repeated takes found." : `Remove ${found} earlier take(s) in ${n} range(s): ${removed.toFixed(2)} s (${pct}% of the timeline).`)
    },
    ctx
  );
}

// ---------------------------------------------------------------------------
// Highlights and cut-downs

export interface HighlightParams {
  referenceTrackId?: string;
  /** Length to cut down to. */
  targetSeconds: number;
  /** Words or phrases that make a moment more relevant (matched in transcripts). */
  keywords?: readonly string[];
  /** Untranscribed footage is split into moments no longer than this. */
  maxMomentSeconds: number;
  /** Extra time kept around each chosen moment. */
  paddingSeconds: number;
}

export interface MomentFeatures {
  /** Share of the moment that is silent (measured), when a silence analysis exists. */
  silence?: number;
  /** Share covered by black, frozen or blurry frames (measured). */
  defects: number;
  /** Scene cuts per 10 seconds (measured), when a scene analysis exists. */
  cutsPer10s?: number;
  /** Words per second (transcript). */
  wordsPerSecond?: number;
  /** Keyword matches (transcript). */
  keywordHits: number;
}

export interface Moment {
  start: Ticks;
  end: Ticks;
  score: number;
  selected: boolean;
  /** "transcript" moments are sentences; "scene" moments are shots; "window" moments are fixed slices. */
  source: "transcript" | "scene" | "window";
  text?: string;
  features: MomentFeatures;
}

export interface HighlightResult {
  plan: EditPlan;
  moments: Moment[];
}

/**
 * Score moments of the reference track and keep the best ones, in their
 * original order, until the target length is reached. Scores combine measured
 * features (silence, black/frozen/blurry frames, scene-cut rate) with
 * transcript features (keywords, speaking rate); the ranking is a heuristic,
 * not a judgement of what is interesting.
 */
export function planHighlights(project: VideoProject, transcripts: readonly Transcript[], analyses: readonly AnalysisResult[], params: HighlightParams, ctx: EditContext = defaultContext): HighlightResult {
  const track = pickReferenceTrack(project, params.referenceTrackId);
  const rate = project.settings.frameRate;
  const keywords = (params.keywords ?? []).map((k) => k.split(/\s+/).map(normalizeWord).filter(Boolean)).filter((k) => k.length > 0);
  const window = toTicks(Math.max(1, Math.min(params.maxMomentSeconds, params.targetSeconds / 6)));
  const moments: Moment[] = [];
  const warnings: string[] = [];
  let usedTranscript = false;
  let measured = 0;

  for (const clip of track.clips) {
    if (!clip.enabled) continue;
    const silence = mapAnalysis(project, track, latestAnalysis(analyses, clip.assetId, "silence"), clip.id);
    const hasSilence = !!latestAnalysis(analyses, clip.assetId, "silence");
    const sceneAnalysis = latestAnalysis(analyses, clip.assetId, "scenes");
    const cuts = mapAnalysis(project, track, sceneAnalysis, clip.id).map((c) => c.start).sort((a, b) => a - b);
    const defects = (["black_frames", "frozen_frames", "blurry_frames"] as const).flatMap((k) => mapAnalysis(project, track, latestAnalysis(analyses, clip.assetId, k), clip.id));
    if (hasSilence || sceneAnalysis || defects.length) measured++;

    const pieces: Array<{ start: Ticks; end: Ticks; source: Moment["source"]; unit?: SpeechUnit }> = [];
    const transcript = transcripts.find((t) => t.assetId === clip.assetId);
    if (transcript) {
      usedTranscript = true;
      for (const unit of speechUnits(transcript)) {
        for (const span of sourceSpans(project, track, clip.assetId, unit.start, unit.end)) if (span.clipId === clip.id) pieces.push({ start: span.start, end: span.end, source: "transcript", unit });
      }
    } else {
      const bounds = [clip.start, ...cuts.filter((c) => c > clip.start && c < clipEnd(clip)), clipEnd(clip)];
      for (let k = 0; k + 1 < bounds.length; k++) {
        const from = bounds[k]!;
        const to = bounds[k + 1]!;
        // Shots are split only when longer than a moment may be; plain footage is sliced finer.
        const parts = Math.max(1, Math.ceil((to - from) / (sceneAnalysis ? toTicks(params.maxMomentSeconds) : window)));
        for (let p = 0; p < parts; p++) {
          const start = snapToFrame(from + ((to - from) * p) / parts, rate, "round");
          const end = snapToFrame(from + ((to - from) * (p + 1)) / parts, rate, "round");
          if (end > start) pieces.push({ start, end, source: sceneAnalysis ? "scene" : "window" });
        }
      }
    }

    for (const piece of pieces) {
      const dur = piece.end - piece.start;
      const features: MomentFeatures = { defects: clamp01(coverage(defects, piece.start, piece.end)), keywordHits: 0 };
      if (hasSilence) features.silence = Number(coverage(silence, piece.start, piece.end).toFixed(3));
      if (sceneAnalysis) features.cutsPer10s = Number(((cuts.filter((c) => c > piece.start && c < piece.end).length * 10 * S) / dur).toFixed(2));
      if (piece.unit) {
        features.wordsPerSecond = Number((piece.unit.tokens.length / (dur / S)).toFixed(2));
        const tokens = piece.unit.tokens;
        for (const k of keywords) for (let i = 0; i + k.length <= tokens.length; i++) if (k.every((t, j) => tokens[i + j] === t)) features.keywordHits++;
      }
      let score = 0;
      let weight = 0;
      if (features.silence !== undefined) {
        score += 0.35 * (1 - features.silence);
        weight += 0.35;
      }
      if (features.wordsPerSecond !== undefined) {
        score += 0.2 * clamp01(features.wordsPerSecond / 3);
        weight += 0.2;
      }
      if (features.cutsPer10s !== undefined) {
        score += 0.15 * clamp01(features.cutsPer10s / 3);
        weight += 0.15;
      }
      if (keywords.length) {
        score += 0.5 * clamp01(features.keywordHits / 2);
        weight += 0.5;
      }
      score = (weight ? score / weight : 0.5) * (1 - 0.8 * features.defects);
      moments.push({ start: piece.start, end: piece.end, score: Number(score.toFixed(3)), selected: false, source: piece.source, ...(piece.unit ? { text: piece.unit.text } : {}), features });
    }
  }
  if (moments.length === 0) throw new PlanError(`Nothing to choose from on track "${track.name}".`, "Pass reference_track_id of the track with the main footage.");
  if (!usedTranscript && measured === 0) warnings.push("No transcript or analyses: every moment scores the same, so the earliest ones are kept. Run analyze_video and transcribe_audio first.");
  if (usedTranscript) warnings.push("Transcribed footage is chosen sentence by sentence; stretches without speech are never kept.");

  // Choose the best moments that fit, then keep them in timeline order.
  const pad = toTicks(params.paddingSeconds);
  const target = toTicks(params.targetSeconds);
  const order = moments.map((_, i) => i).sort((a, b) => moments[b]!.score - moments[a]!.score || moments[a]!.start - moments[b]!.start);
  const bestScore = moments[order[0]!]!.score;
  let total = 0;
  let weakSkipped = 0;
  for (const i of order) {
    const m = moments[i]!;
    const d = m.end - m.start + 2 * pad;
    if (total + d > target * 1.05) continue;
    // Weak moments may make up half the target, but are not used to pad a cut that already has substance.
    if (m.score < WEAK_SHARE * bestScore && total >= target / 2) {
      weakSkipped++;
      continue;
    }
    m.selected = true;
    total += d;
  }
  if (!moments.some((m) => m.selected)) {
    moments[order[0]!]!.selected = true;
    warnings.push(`Every moment is longer than the ${params.targetSeconds} s target; the best one is kept whole.`);
  }
  if (weakSkipped && total < target * 0.9) {
    warnings.push(`${weakSkipped} moment(s) scoring under ${WEAK_SHARE * 100}% of the best were left out, so the cut is shorter than the target. Lower the target or add keywords to change the ranking.`);
  }
  const selected = moments.filter((m) => m.selected);
  const cutoff = Math.min(...selected.map((m) => m.score));
  const end = projectDuration(project);
  const keep = selected
    .map((m) => ({ start: Math.max(0, snapToFrame(m.start - pad, rate, "floor")), end: Math.min(end, snapToFrame(m.end + pad, rate, "ceil")) }))
    .sort((a, b) => a.start - b.start)
    .reduce<Array<{ start: Ticks; end: Ticks }>>((acc, r) => {
      const last = acc[acc.length - 1];
      if (last && r.start <= last.end) last.end = Math.max(last.end, r.end);
      else acc.push({ ...r });
      return acc;
    }, []);

  const drafts: PlanDraft[] = [];
  let cursor = 0;
  const provenance = usedTranscript ? "ai_interpretation" : "heuristic";
  for (const range of [...keep, { start: end, end }]) {
    if (range.start > cursor) {
      const dropped = moments.filter((m) => !m.selected && m.start < range.start && m.end > cursor);
      const best = dropped.length ? Math.max(...dropped.map((m) => m.score)) : undefined;
      drafts.push({
        start: cursor,
        end: range.start,
        reason:
          best === undefined
            ? "Between chosen moments (no scored content here)."
            : `${dropped.length} moment(s) not chosen; best score ${best.toFixed(2)} against ${cutoff.toFixed(2)} for the weakest chosen one${dropped[0]?.text ? `, e.g. ${quote(dropped[0].text, 50)}` : ""}.`,
        confidence: best === undefined ? 0.8 : 0.5 + 0.4 * clamp01((cutoff - best) / Math.max(cutoff, 0.05)),
        provenance,
        evidence: []
      });
    }
    cursor = Math.max(cursor, range.end);
  }
  const plan = assemblePlan(
    project,
    {
      strategy: "highlights",
      reference: track,
      drafts,
      parameters: {
        referenceTrackId: track.id,
        targetSeconds: params.targetSeconds,
        keywords: (params.keywords ?? []).join(", ").slice(0, 500),
        maxMomentSeconds: params.maxMomentSeconds,
        paddingSeconds: params.paddingSeconds,
        momentsChosen: selected.length,
        momentsScored: moments.length
      },
      warnings,
      describe: (n, removed, pct) => `Cut down to about ${secs(Math.max(0, end - toTicks(removed)))} s (target ${params.targetSeconds} s): keep ${selected.length} of ${moments.length} moment(s), remove ${n} range(s), ${removed.toFixed(2)} s (${pct}%).`
    },
    ctx
  );
  return { plan, moments };
}

// ---------------------------------------------------------------------------
// B-roll suggestions

export interface BrollParams {
  referenceTrackId?: string;
  /** Shots at least this long without a cut get a suggestion. */
  minShotSeconds: number;
  /** Length of each suggested cover. */
  coverSeconds: number;
  maxSuggestions: number;
}

export interface BrollCandidate {
  assetId: string;
  name: string;
  /** Words of the file name also said near the suggestion (lexical match, not semantic). */
  matchedTerms: string[];
  usedOnTimeline: boolean;
}

export interface BrollSuggestion {
  start: Ticks;
  end: Ticks;
  shotStart: Ticks;
  shotEnd: Ticks;
  reason: string;
  /** What is said under the suggestion (untrusted transcript text). */
  text?: string;
  candidates: BrollCandidate[];
}

const NAME_NOISE = new Set(["mp4", "mov", "mkv", "webm", "png", "jpg", "jpeg", "img", "clip", "final", "broll", "roll", "take", "copy", "export", "video", "edit", "the", "and", "with", "for"]);
const nameTerms = (name: string): string[] => [...new Set(name.toLocaleLowerCase().split(/[^\p{L}\p{N}]+/u).filter((t) => t.length >= 3 && !NAME_NOISE.has(t) && !/^\d+$/.test(t)))];

/**
 * Suggest where cut-away footage would break up long unbroken shots, and which
 * imported assets might fit (by file-name words said nearby). Suggestions do
 * not change the project; place footage with add_clip on an upper track.
 */
export function suggestBroll(project: VideoProject, transcripts: readonly Transcript[], analyses: readonly AnalysisResult[], params: BrollParams): BrollSuggestion[] {
  const track = pickReferenceTrack(project, params.referenceTrackId);
  const rate = project.settings.frameRate;
  const minShot = toTicks(params.minShotSeconds);
  const cover = toTicks(params.coverSeconds);
  const used = new Set(project.tracks.flatMap((t) => t.clips.map((c) => c.assetId)));
  const refAssets = new Set(track.clips.map((c) => c.assetId));
  const pool = project.assets
    .filter((a) => a.status === "online" && a.media.hasVideo && !refAssets.has(a.id))
    .map((a) => ({ asset: a, terms: nameTerms(a.name) }));
  const out: BrollSuggestion[] = [];
  for (const clip of track.clips) {
    if (!clip.enabled) continue;
    const asset = project.assets.find((a) => a.id === clip.assetId);
    if (!asset?.media.hasVideo) continue;
    const cuts = mapAnalysis(project, track, latestAnalysis(analyses, clip.assetId, "scenes"), clip.id).map((c) => c.start).sort((a, b) => a - b);
    const bounds = [clip.start, ...cuts.filter((c) => c > clip.start && c < clipEnd(clip)), clipEnd(clip)];
    const transcript = transcripts.find((t) => t.assetId === clip.assetId);
    const units = transcript
      ? speechUnits(transcript).flatMap((u) => sourceSpans(project, track, clip.assetId, u.start, u.end).filter((s) => s.clipId === clip.id).map((s) => ({ ...s, unit: u })))
      : [];
    for (let k = 0; k + 1 < bounds.length; k++) {
      const shotStart = bounds[k]!;
      const shotEnd = bounds[k + 1]!;
      const length = shotEnd - shotStart;
      if (length < minShot) continue;
      const count = Math.max(1, Math.floor(length / minShot));
      for (let p = 0; p < count; p++) {
        const centre = shotStart + (length * (2 * p + 1)) / (2 * count);
        // Start on a sentence near the centre when there is one, so the cut-away lands with a thought.
        const near = units.filter((u) => u.start >= shotStart && u.start + cover <= shotEnd).sort((a, b) => Math.abs(a.start - centre) - Math.abs(b.start - centre))[0];
        const start = snapToFrame(near && Math.abs(near.start - centre) < length / (2 * count) ? near.start : Math.max(shotStart, centre - cover / 2), rate, "round");
        const endAt = Math.min(shotEnd, snapToFrame(start + cover, rate, "round"));
        if (endAt <= start) continue;
        const spoken = units.filter((u) => u.end > start - 3 * S && u.start < endAt + 3 * S);
        const said = new Set(spoken.flatMap((u) => u.unit.tokens));
        const candidates = pool
          .map(({ asset: a, terms }) => ({ assetId: a.id, name: a.name, matchedTerms: terms.filter((t) => said.has(t)), usedOnTimeline: used.has(a.id) }))
          .sort((a, b) => b.matchedTerms.length - a.matchedTerms.length || Number(a.usedOnTimeline) - Number(b.usedOnTimeline) || a.name.localeCompare(b.name))
          .slice(0, 3);
        const text = units.filter((u) => u.end > start && u.start < endAt).map((u) => u.unit.text).join(" ");
        out.push({
          start,
          end: endAt,
          shotStart,
          shotEnd,
          reason: `${secs(length)} s without a cut${cuts.length || latestAnalysis(analyses, clip.assetId, "scenes") ? " (scene analysis)" : " (no scene analysis: whole clip treated as one shot)"}.`,
          ...(text ? { text: text.slice(0, 300) } : {}),
          candidates
        });
      }
    }
  }
  return out.sort((a, b) => b.shotEnd - b.shotStart - (a.shotEnd - a.shotStart) || a.start - b.start).slice(0, params.maxSuggestions).sort((a, b) => a.start - b.start);
}
