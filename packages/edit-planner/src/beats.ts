import { type AnalysisResult, type EditPlan, type PlanOperation, type Ticks, type Track, type VideoProject, TICKS_PER_SECOND, snapToFrame } from "@video-studio/project-schema";
import { type EditContext, clipEnd, defaultContext, edit, nextAdjacent, projectDuration, rollEdit, sourceRangeToTimeline, contentFingerprint } from "@video-studio/timeline";
import { PlanError } from "./errors.js";

export interface SnapToBeatsParams {
  /** Track whose cuts move (default: the first video track with adjacent clips). */
  trackId?: string;
  /** Furthest a cut may move to reach a beat (seconds). */
  maxShiftSeconds: number;
  /** Use every Nth beat (2 = every other beat, 4 = once per bar in 4/4), counted from the first beat. */
  everyNthBeat: number;
  /** Ignore beats weaker than this (0..1, relative to the track's strong beats). */
  minStrength: number;
}

interface BeatPoint {
  at: Ticks;
  strength: number;
  sourceAt: Ticks;
}

/** Beats of the analysed music, placed on the timeline through its clips (any track). */
export function timelineBeats(project: VideoProject, analysis: AnalysisResult, everyNth = 1, minStrength = 0): BeatPoint[] {
  const out: BeatPoint[] = [];
  analysis.segments.forEach((beat, i) => {
    if (i % everyNth !== 0 || beat.confidence < minStrength) return;
    for (const span of sourceRangeToTimeline(project, analysis.assetId, beat.start, beat.start + 1)) {
      out.push({ at: span.start, strength: beat.confidence, sourceAt: beat.start });
    }
  });
  return out.sort((a, b) => a.at - b.at);
}

function cutTrack(project: VideoProject, id?: string): Track {
  if (id) {
    const t = project.tracks.find((x) => x.id === id);
    if (!t) throw new PlanError(`Track ${id} not found.`, "Call get_timeline for track ids.");
    if (t.kind === "subtitle") throw new PlanError("Subtitle tracks have no cuts to move.");
    return t;
  }
  const t = project.tracks.find((x) => x.kind === "video" && !x.locked && x.clips.some((c) => nextAdjacent(x, c)));
  if (!t) throw new PlanError("No unlocked video track has two clips that meet at a cut.", "Place clips back to back first, or pass track_id.");
  return t;
}

/**
 * Propose moving existing cuts onto nearby music beats with roll edits: the
 * cut moves, the clips around it trim and extend, and nothing else shifts.
 */
export function planSnapToBeats(project: VideoProject, analysis: AnalysisResult, params: SnapToBeatsParams, ctx: EditContext = defaultContext): EditPlan {
  if (analysis.kind !== "beats") throw new PlanError(`Analysis ${analysis.id} is a ${analysis.kind} analysis, not beats.`, "Run detect_beats on the music asset.");
  const track = cutTrack(project, params.trackId);
  if (track.locked) throw new PlanError(`Track "${track.name}" is locked.`);
  const beats = timelineBeats(project, analysis, params.everyNthBeat, params.minStrength);
  if (beats.length === 0) throw new PlanError("None of the detected beats are on the timeline.", "Add the analysed music to the timeline, or lower min_strength.");
  const rate = project.settings.frameRate;
  const halfFrame = Math.round((TICKS_PER_SECOND * rate.den) / rate.num / 2);
  const maxShift = Math.round(params.maxShiftSeconds * TICKS_PER_SECOND);
  const operations: PlanOperation[] = [];
  const warnings: string[] = [];
  let cuts = 0;
  let onBeat = 0;
  const unreachable: string[] = [];
  const shifts: number[] = [];

  for (const left of track.clips) {
    if (!left.enabled) continue;
    const right = nextAdjacent(track, left);
    if (!right || !right.enabled) continue;
    cuts++;
    const cut = clipEnd(left);
    const near = beats.filter((b) => Math.abs(b.at - cut) <= maxShift).sort((a, b) => Math.abs(a.at - cut) - Math.abs(b.at - cut));
    if (near.length === 0) continue;
    if (Math.abs(near[0]!.at - cut) <= halfFrame) {
      onBeat++;
      continue;
    }
    let chosen: BeatPoint | undefined;
    let target = cut;
    let alreadyOn = false;
    for (const beat of near) {
      const to = snapToFrame(beat.at, rate, "round");
      if (to === cut) {
        alreadyOn = true;
        onBeat++;
        break;
      }
      try {
        edit(project, (draft) => rollEdit(draft, left.id, to), ctx);
        chosen = beat;
        target = to;
        break;
      } catch {
        // Not enough source media on one side; try the next beat.
      }
    }
    if (!chosen) {
      if (!alreadyOn) unreachable.push((cut / TICKS_PER_SECOND).toFixed(2));
      continue;
    }
    const shift = target - cut;
    shifts.push(Math.abs(shift));
    operations.push({
      id: ctx.newId("op"),
      kind: "move_cut",
      start: Math.min(cut, target),
      end: Math.max(cut, target),
      clipId: left.id,
      to: target,
      reason: `Cut at ${(cut / TICKS_PER_SECOND).toFixed(3)} s moves ${shift > 0 ? "later" : "earlier"} by ${(Math.abs(shift) / TICKS_PER_SECOND).toFixed(3)} s onto the beat at ${(beat(chosen) / TICKS_PER_SECOND).toFixed(3)} s (beat strength ${chosen.strength.toFixed(2)}).`,
      confidence: Number((0.5 + 0.5 * chosen.strength).toFixed(3)),
      provenance: "heuristic",
      evidence: [{ analysisId: analysis.id, assetId: analysis.assetId, sourceStart: chosen.sourceAt, sourceEnd: chosen.sourceAt }]
    });
  }
  if (unreachable.length) warnings.push(`${unreachable.length} cut(s) could not reach a beat because a clip has no spare source media there: ${unreachable.slice(0, 10).join(", ")} s.`);
  const linked = project.tracks.filter((t) => t.id !== track.id && t.kind !== "subtitle" && t.clips.length > 1);
  if (linked.length && operations.length) warnings.push(`Only cuts on "${track.name}" move. Cuts on ${linked.map((t) => t.name).join(", ")} stay where they are.`);
  warnings.push(`Cuts land on the nearest frame, so up to ${((halfFrame / TICKS_PER_SECOND) * 1000).toFixed(0)} ms from the exact beat.`);
  const average = shifts.length ? shifts.reduce((a, b) => a + b, 0) / shifts.length / TICKS_PER_SECOND : 0;
  const duration = projectDuration(project);
  return {
    schemaVersion: 1,
    id: ctx.newId("plan"),
    projectId: project.id,
    strategy: "snap_to_beats",
    status: "proposed",
    createdAt: ctx.now(),
    basedOnRevision: project.revision,
    basedOnFingerprint: contentFingerprint(project),
    parameters: { trackId: track.id, analysisId: analysis.id, maxShiftSeconds: params.maxShiftSeconds, everyNthBeat: params.everyNthBeat, minStrength: params.minStrength },
    summary:
      cuts === 0
        ? `Track "${track.name}" has no cuts between adjacent clips.`
        : `Move ${operations.length} of ${cuts} cut(s) onto beats (average shift ${(average * 1000).toFixed(0)} ms); ${onBeat} already on a beat; ${cuts - operations.length - onBeat} out of reach within ${params.maxShiftSeconds} s.`,
    operations,
    estimate: { originalDurationTicks: duration, resultingDurationTicks: duration, removedTicks: 0 },
    warnings
  };
}

const beat = (b: BeatPoint) => b.at;
