import {
  type AnalysisResult,
  type EditPlan,
  type PlanOperation,
  type Ticks,
  type VideoProject,
  TICKS_PER_SECOND,
  invert,
  scaleTicks,
  snapToFrame
} from "@video-studio/project-schema";
import { type EditContext, type EditTools, clipEnd, defaultContext, projectDuration, rippleDelete, rollEdit, sourceOut, contentFingerprint } from "@video-studio/timeline";
import { pickReferenceTrack } from "./common.js";
import { PlanError } from "./errors.js";

export { PlanError } from "./errors.js";
export * from "./transcript.js";
export * from "./beats.js";
export * from "./selection.js";
export * from "./reframe.js";
export { latestAnalysis, pickReferenceTrack, sourceSpans, transcriptReferenceTrack } from "./common.js";

export interface RemoveSilenceParams {
  /** Track whose audio decides what is silent. Defaults to the first unlocked track with audible clips. */
  referenceTrackId?: string;
  /** Only remove silent stretches at least this long (after padding). */
  minRemoveSeconds: number;
  /** Silence kept on each side of speech so cuts do not clip words. */
  paddingSeconds: number;
}


/** Assets on the reference track that still need a silence analysis. */
export function assetsNeedingSilenceAnalysis(project: VideoProject, analyses: readonly AnalysisResult[], referenceTrackId?: string): string[] {
  const track = pickReferenceTrack(project, referenceTrackId);
  const have = new Set(analyses.filter((a) => a.kind === "silence").map((a) => a.assetId));
  return [...new Set(track.clips.filter((c) => c.audioEnabled).map((c) => c.assetId))].filter((id) => !have.has(id));
}

/**
 * Build an inspectable plan that ripple-deletes silent stretches. It never
 * touches the timeline; apply it with applyEditPlan after review.
 */
export function planRemoveSilence(
  project: VideoProject,
  analyses: readonly AnalysisResult[],
  params: RemoveSilenceParams,
  ctx: EditContext = defaultContext
): EditPlan {
  const track = pickReferenceTrack(project, params.referenceTrackId);
  const rate = project.settings.frameRate;
  const padding = Math.round(params.paddingSeconds * TICKS_PER_SECOND);
  const minRemove = Math.round(params.minRemoveSeconds * TICKS_PER_SECOND);
  const byAsset = new Map<string, AnalysisResult>();
  for (const a of analyses) if (a.kind === "silence" && !byAsset.has(a.assetId)) byAsset.set(a.assetId, a);

  interface Range {
    start: Ticks;
    end: Ticks;
    evidence: PlanOperation["evidence"];
    noiseDb: number;
  }
  const ranges: Range[] = [];
  const warnings: string[] = [];
  for (const clip of track.clips) {
    if (!clip.enabled || !clip.audioEnabled) continue;
    const analysis = byAsset.get(clip.assetId);
    if (!analysis) {
      warnings.push(`No silence analysis for asset ${clip.assetId}; clip ${clip.id} was skipped.`);
      continue;
    }
    const inv = invert(clip.speed);
    for (const seg of analysis.segments) {
      const s = Math.max(seg.start, clip.sourceIn);
      const e = Math.min(seg.end, sourceOut(clip));
      if (e <= s) continue;
      let start = clip.start + scaleTicks(s - clip.sourceIn, inv) + padding;
      let end = clip.start + scaleTicks(e - clip.sourceIn, inv) - padding;
      start = Math.max(clip.start, snapToFrame(start, rate, "ceil"));
      end = Math.min(clipEnd(clip), snapToFrame(end, rate, "floor"));
      if (end - start < minRemove) continue;
      ranges.push({
        start,
        end,
        noiseDb: Number(analysis.parameters.noiseDb ?? -35),
        evidence: [{ analysisId: analysis.id, assetId: clip.assetId, sourceStart: s, sourceEnd: e }]
      });
    }
  }
  ranges.sort((a, b) => a.start - b.start);
  const merged: Range[] = [];
  for (const r of ranges) {
    const last = merged[merged.length - 1];
    if (last && r.start <= last.end) {
      last.end = Math.max(last.end, r.end);
      last.evidence.push(...r.evidence);
    } else merged.push({ ...r, evidence: [...r.evidence] });
  }

  const operations: PlanOperation[] = merged.map((r) => {
    const seconds = (r.end - r.start) / TICKS_PER_SECOND;
    // Longer silences are safer to remove; short ones may be deliberate pauses.
    const confidence = Math.min(0.97, 0.6 + 0.37 * Math.min(1, (seconds - params.minRemoveSeconds) / 2));
    return {
      id: ctx.newId("op"),
      kind: "remove_range",
      start: r.start,
      end: r.end,
      reason: `Audio below ${r.noiseDb} dB for ${seconds.toFixed(2)} s (keeping ${params.paddingSeconds.toFixed(2)} s padding each side).`,
      confidence: Number(confidence.toFixed(3)),
      provenance: "heuristic",
      evidence: r.evidence
    };
  });

  const removed = operations.reduce((acc, op) => acc + (op.end - op.start), 0);
  const original = projectDuration(project);
  const locked = project.tracks.filter((t) => t.locked && (t.clips.length > 0 || t.cues.length > 0));
  if (locked.length > 0) warnings.push(`Locked tracks will not be rippled and will drift out of sync: ${locked.map((t) => t.name).join(", ")}.`);
  const others = project.tracks.filter((t) => t.id !== track.id && !t.locked && (t.clips.length > 0 || t.cues.length > 0));
  if (others.length > 0) warnings.push(`Cuts ripple every unlocked track, including: ${others.map((t) => t.name).join(", ")}. Music beds will be cut too; lock them to keep them continuous.`);

  return {
    schemaVersion: 1,
    id: ctx.newId("plan"),
    projectId: project.id,
    strategy: "remove_silence",
    status: "proposed",
    createdAt: ctx.now(),
    basedOnRevision: project.revision,
    basedOnFingerprint: contentFingerprint(project),
    parameters: {
      referenceTrackId: track.id,
      minRemoveSeconds: params.minRemoveSeconds,
      paddingSeconds: params.paddingSeconds
    },
    summary:
      operations.length === 0
        ? "No silent stretches long enough to remove."
        : `Remove ${operations.length} silent stretch(es), ${(removed / TICKS_PER_SECOND).toFixed(2)} s in total (${original ? ((removed / original) * 100).toFixed(1) : "0"}% of the timeline).`,
    operations,
    estimate: { originalDurationTicks: original, resultingDurationTicks: Math.max(0, original - removed), removedTicks: removed },
    warnings
  };
}

/**
 * Whether a plan still describes the project: same revision, or the same
 * content (for example after undoing back to the state it was made for).
 */
export function planIsCurrent(plan: EditPlan, project: VideoProject): boolean {
  return project.revision === plan.basedOnRevision || (plan.basedOnFingerprint !== undefined && plan.basedOnFingerprint === contentFingerprint(project));
}

/**
 * Apply selected operations of a plan to a draft project (inside an edit).
 * Operations are applied from last to first so earlier timestamps stay valid.
 */
export function applyPlanOperations(draft: VideoProject, tools: EditTools, plan: EditPlan, operationIds?: readonly string[]): { applied: number; removedTicks: Ticks } {
  const selected = plan.operations.filter((op) => !operationIds || operationIds.includes(op.id));
  if (operationIds) {
    const unknown = operationIds.filter((id) => !plan.operations.some((op) => op.id === id));
    if (unknown.length) throw new PlanError(`Unknown operation id(s): ${unknown.join(", ")}.`, "Use ids from preview_edit_plan.");
  }
  let removed = 0;
  // Cut moves first: they shift nothing, so the remove ranges stay valid.
  for (const op of selected) {
    if (op.kind !== "move_cut") continue;
    if (!op.clipId || op.to === undefined) throw new PlanError(`Operation ${op.id} is incomplete.`);
    rollEdit(draft, op.clipId, op.to);
  }
  for (const op of [...selected].filter((o) => o.kind === "remove_range").sort((a, b) => b.start - a.start)) {
    removed += rippleDelete(draft, tools, { start: op.start, end: op.end }).removedTicks;
  }
  return { applied: selected.length, removedTicks: removed };
}
