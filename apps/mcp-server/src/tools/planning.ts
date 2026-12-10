import * as z from "zod/v4";
import { StudioError } from "@video-studio/core";
import {
  DEFAULT_FILLERS,
  type Moment,
  applyPlanOperations,
  assetsNeedingSilenceAnalysis,
  pickReferenceTrack,
  planHighlights,
  planIsCurrent,
  planJumpCuts,
  planKeepSegments,
  planRemoveRepeatedTakes,
  planRemoveSilence,
  planRemoveWords,
  planSnapToBeats,
  suggestBroll
} from "@video-studio/edit-planner";
import type { AnalysisResult, EditPlan, VideoProject } from "@video-studio/project-schema";
import { addMarker, edit, frameTicks, projectDuration, sourceRangeToTimeline } from "@video-studio/timeline";
import type { Studio } from "../studio.js";
import { WaitSeconds, jobView, respond, sec, waitForJob } from "../util.js";
import { planView, projectHeader } from "../views.js";
import { ProjectId } from "./project.js";
import { renderPreview, renderSummary } from "./render.js";
import { EDIT, type ToolModule, outputPath, preflightAssets, runAnalysis, usableProxies } from "./shared.js";
import { loadTranscripts } from "./words.js";

const PlanId = z.string().min(1).max(64).describe('Edit plan id, e.g. "plan_ab12cd34ef56"');

const RemoveSilenceInput = {
  project_id: ProjectId,
  reference_track_id: z.string().max(64).optional().describe("Track whose audio decides what is silent (default: the first unlocked track with audible clips)"),
  min_remove_seconds: z.number().min(0.1).max(60).default(0.6).describe("Only cut pauses at least this long (after padding)"),
  padding_seconds: z.number().min(0).max(2).default(0.15).describe("Silence kept around speech so words are not clipped"),
  noise_db: z.number().min(-90).max(-10).default(-35).describe("Silence threshold used when an analysis has to be run (dBFS)"),
  analyze_missing: z.boolean().default(true).describe("Run silence detection for assets that have none yet")
};

const RemoveWordsInput = {
  words: z
    .array(z.string().min(1).max(100))
    .max(200)
    .optional()
    .describe(`Words or phrases to cut (case and punctuation ignored). Default: hesitation fillers (${DEFAULT_FILLERS.join(", ")})`),
  max_trailing_seconds: z.number().min(0).max(2).default(0.25).describe("How far the cut may extend into the pause after the words"),
  min_confidence: z.number().min(0).max(1).default(0.3).describe("Skip matches the recogniser was less sure about")
};

const KeepSegmentsInput = {
  transcript_id: z.string().max(64).optional().describe("keep_segments: transcript the segment ids come from"),
  segment_ids: z.array(z.string().max(64)).max(2000).optional().describe("keep_segments: transcript segments to keep, from get_transcript / search_transcript"),
  keep_padding_seconds: z.number().min(0).max(2).default(0.15).describe("keep_segments: source time kept around each kept segment")
};

const SnapToBeatsInput = {
  music_asset_id: z.string().max(64).optional().describe("snap_to_beats: the music asset (its latest beats analysis is used, or detect_beats is run)"),
  analysis_id: z.string().max(64).optional().describe("snap_to_beats: a specific beats analysis (from detect_beats)"),
  track_id: z.string().max(64).optional().describe("snap_to_beats: track whose cuts move (default: the first unlocked video track with back-to-back clips)"),
  max_shift_seconds: z.number().min(0.01).max(2).default(0.25).describe("snap_to_beats: furthest a cut may move to reach a beat"),
  every_nth_beat: z.number().int().min(1).max(16).default(1).describe("snap_to_beats: only use every Nth beat (2 = half time, 4 = once per bar in 4/4)"),
  min_strength: z.number().min(0).max(1).default(0).describe("snap_to_beats: ignore beats weaker than this (0–1)")
};

const JumpCutsInput = {
  min_pause_seconds: z.number().min(0.1).max(10).default(0.4).describe("jump_cuts: cut pauses at least this long"),
  keep_pause_seconds: z.number().min(0).max(2).default(0.12).describe("jump_cuts: pause kept at each cut, half before and half after")
};

const RepeatedTakesInput = {
  similarity: z.number().min(0.3).max(1).default(0.7).describe("remove_repeated_takes: share of the earlier take's words that must reappear in order in the later one"),
  min_words: z.number().int().min(2).max(50).default(3).describe("remove_repeated_takes: ignore sentences shorter than this (fillers not counted)"),
  lookahead: z.number().int().min(1).max(10).default(3).describe("remove_repeated_takes: how many following sentences to compare with"),
  max_gap_seconds: z.number().min(1).max(120).default(15).describe("remove_repeated_takes: only compare sentences this close together")
};

const HighlightsInput = {
  target_seconds: z.number().min(1).max(3600).optional().describe("highlights: length to cut down to, e.g. 30 for a short"),
  keywords: z.array(z.string().min(1).max(100)).max(50).optional().describe("highlights: words or phrases that make a moment more relevant"),
  max_moment_seconds: z.number().min(1).max(60).default(8).describe("highlights: footage without a transcript is split into moments no longer than this"),
  moment_padding_seconds: z.number().min(0).max(2).default(0.15).describe("highlights: extra time kept around each chosen moment")
};

const momentView = (m: Moment) => ({
  start: sec(m.start),
  end: sec(m.end),
  score: m.score,
  selected: m.selected,
  source: m.source,
  ...(m.text ? { text: m.text.slice(0, 160) } : {}),
  features: m.features
});

export const planningTools: ToolModule = (server, studio: Studio) => {
  const { store, jobs } = studio;

  async function createRemoveSilencePlan(
    args: { project_id: string; reference_track_id?: string | undefined; min_remove_seconds: number; padding_seconds: number; noise_db: number; analyze_missing: boolean },
    signal: AbortSignal
  ) {
    let project = await store.load(args.project_id);
    let analyses = await store.listAnalyses(args.project_id, { kind: "silence" });
    const missing = assetsNeedingSilenceAnalysis(project, analyses, args.reference_track_id);
    const ran: string[] = [];
    if (missing.length) {
      if (!args.analyze_missing) {
        throw new StudioError("conflict", `Assets without a silence analysis: ${missing.join(", ")}.`, "Run detect_silence on them, or pass analyze_missing: true.");
      }
      for (const assetId of missing) {
        const result = await runAnalysis(studio, args.project_id, assetId, "silence", { noise_db: args.noise_db, min_duration: Math.min(0.3, args.min_remove_seconds) }, { signal });
        ran.push(result.id);
      }
      analyses = await store.listAnalyses(args.project_id, { kind: "silence" });
      project = await store.load(args.project_id);
    }
    const plan = planRemoveSilence(project, analyses, {
      ...(args.reference_track_id ? { referenceTrackId: args.reference_track_id } : {}),
      minRemoveSeconds: args.min_remove_seconds,
      paddingSeconds: args.padding_seconds
    });
    await store.savePlan(plan);
    return {
      data: {
        ...planView(plan, project),
        ...(ran.length ? { analyses_run: ran } : {}),
        next_step:
          plan.operations.length === 0
            ? "Nothing to remove with these settings. Try a lower min_remove_seconds or a higher noise_db."
            : "Review the operations. preview_edit_plan can render a preview; apply_edit_plan applies all or selected operation_ids as one undoable edit."
      }
    };
  }

  function planned(plan: EditPlan, project: VideoProject, extra: Record<string, unknown> = {}) {
    return {
      data: {
        ...planView(plan, project),
        ...extra,
        next_step:
          plan.operations.length === 0
            ? "Nothing to remove with these settings."
            : "Review the operations (reasons, confidence, evidence). preview_edit_plan with render_preview renders the result; apply_edit_plan applies all or selected operation_ids as one undoable edit."
      }
    };
  }

  async function createRemoveWordsPlan(args: { project_id: string; reference_track_id?: string | undefined; words?: string[] | undefined; max_trailing_seconds: number; min_confidence: number }) {
    const project = await store.load(args.project_id);
    const transcripts = await loadTranscripts(studio, args.project_id);
    const plan = planRemoveWords(project, transcripts, {
      ...(args.reference_track_id ? { referenceTrackId: args.reference_track_id } : {}),
      ...(args.words?.length ? { words: args.words } : {}),
      maxTrailingSeconds: args.max_trailing_seconds,
      minConfidence: args.min_confidence
    });
    if (!args.words?.length && transcripts.some((t) => t.parameters.keepFillers === false)) {
      plan.warnings.push("Some transcripts were made with keep_fillers false, so most fillers are missing from them. Re-run transcribe_audio with keep_fillers true.");
    }
    await store.savePlan(plan);
    return planned(plan, project);
  }

  async function createKeepSegmentsPlan(args: { project_id: string; reference_track_id?: string | undefined; transcript_id?: string | undefined; segment_ids?: string[] | undefined; keep_padding_seconds: number }) {
    if (!args.transcript_id || !args.segment_ids?.length) throw new StudioError("invalid_input", "keep_segments needs transcript_id and segment_ids.", "Find segment ids with get_transcript or search_transcript.");
    const project = await store.load(args.project_id);
    const transcript = await store.getTranscript(args.project_id, args.transcript_id);
    const plan = planKeepSegments(project, transcript, {
      ...(args.reference_track_id ? { referenceTrackId: args.reference_track_id } : {}),
      transcriptId: transcript.id,
      segmentIds: args.segment_ids,
      paddingSeconds: args.keep_padding_seconds
    });
    await store.savePlan(plan);
    return planned(plan, project);
  }

  async function createSnapToBeatsPlan(
    args: {
      project_id: string;
      music_asset_id?: string | undefined;
      analysis_id?: string | undefined;
      track_id?: string | undefined;
      max_shift_seconds: number;
      every_nth_beat: number;
      min_strength: number;
    },
    signal: AbortSignal
  ) {
    let analysis: AnalysisResult | undefined;
    let ran: string | undefined;
    if (args.analysis_id) {
      analysis = await store.getAnalysis(args.project_id, args.analysis_id);
    } else if (args.music_asset_id) {
      analysis = (await store.listAnalyses(args.project_id, { assetId: args.music_asset_id, kind: "beats" }))[0];
      if (!analysis) {
        analysis = await runAnalysis(studio, args.project_id, args.music_asset_id, "beats", {}, { signal });
        ran = analysis.id;
      }
    } else {
      const project = await store.load(args.project_id);
      const onTimeline = new Set(project.tracks.flatMap((t) => t.clips.map((c) => c.assetId)));
      analysis = (await store.listAnalyses(args.project_id, { kind: "beats" })).find((a) => onTimeline.has(a.assetId));
      if (!analysis) throw new StudioError("invalid_input", "No beats analysis of music on the timeline.", "Pass music_asset_id (beats are detected automatically) or run detect_beats first.");
    }
    const project = await store.load(args.project_id);
    const plan = planSnapToBeats(project, analysis, {
      ...(args.track_id ? { trackId: args.track_id } : {}),
      maxShiftSeconds: args.max_shift_seconds,
      everyNthBeat: args.every_nth_beat,
      minStrength: args.min_strength
    });
    await store.savePlan(plan);
    const bpm = analysis.summary.bpm;
    return {
      data: {
        ...planView(plan, project),
        beats: { analysis_id: analysis.id, asset_id: analysis.assetId, bpm, tempo_confidence: analysis.summary.tempoConfidence },
        ...(ran ? { analyses_run: [ran] } : {}),
        next_step:
          plan.operations.length === 0
            ? "No cut is within max_shift_seconds of a beat. Raise max_shift_seconds, or lower every_nth_beat / min_strength."
            : "Each operation moves one cut (roll edit: the clips on both sides trim and extend; the duration does not change). Review, preview_edit_plan with render_preview, then apply_edit_plan."
      }
    };
  }

  /** Transcripts are optional for these strategies: they sharpen the result when present. */
  const optionalTranscripts = (projectId: string) => store.listTranscripts(projectId, { latestPerAsset: true });

  /** Run silence (audio) and scene (video) analyses missing for the reference track's assets. */
  async function ensureAnalyses(projectId: string, referenceTrackId: string | undefined, kinds: ReadonlyArray<"silence" | "scenes">, noiseDb: number, signal: AbortSignal): Promise<string[]> {
    const project = await store.load(projectId);
    const track = pickReferenceTrack(project, referenceTrackId);
    const have = await store.listAnalyses(projectId);
    const ran: string[] = [];
    for (const assetId of new Set(track.clips.filter((c) => c.enabled).map((c) => c.assetId))) {
      const asset = project.assets.find((a) => a.id === assetId);
      if (!asset || asset.status !== "online") continue;
      for (const kind of kinds) {
        if (have.some((a) => a.assetId === assetId && a.kind === kind)) continue;
        if (kind === "silence" && !asset.media.hasAudio) continue;
        if (kind === "scenes" && (!asset.media.hasVideo || asset.media.isStillImage)) continue;
        const result = await runAnalysis(studio, projectId, assetId, kind, kind === "silence" ? { noise_db: noiseDb, min_duration: 0.2 } : {}, { signal });
        ran.push(result.id);
      }
    }
    return ran;
  }

  async function createJumpCutsPlan(
    args: { project_id: string; reference_track_id?: string | undefined; min_pause_seconds: number; keep_pause_seconds: number; noise_db: number; analyze_missing: boolean },
    signal: AbortSignal
  ) {
    const ran = args.analyze_missing ? await ensureAnalyses(args.project_id, args.reference_track_id, ["silence"], args.noise_db, signal) : [];
    const project = await store.load(args.project_id);
    const plan = planJumpCuts(project, await optionalTranscripts(args.project_id), await store.listAnalyses(args.project_id, { kind: "silence" }), {
      ...(args.reference_track_id ? { referenceTrackId: args.reference_track_id } : {}),
      minPauseSeconds: args.min_pause_seconds,
      keepPauseSeconds: args.keep_pause_seconds
    });
    await store.savePlan(plan);
    return planned(plan, project, ran.length ? { analyses_run: ran } : {});
  }

  async function createRepeatedTakesPlan(args: { project_id: string; reference_track_id?: string | undefined; similarity: number; min_words: number; lookahead: number; max_gap_seconds: number }) {
    const project = await store.load(args.project_id);
    const transcripts = await loadTranscripts(studio, args.project_id);
    const plan = planRemoveRepeatedTakes(project, transcripts, {
      ...(args.reference_track_id ? { referenceTrackId: args.reference_track_id } : {}),
      similarity: args.similarity,
      minWords: args.min_words,
      lookahead: args.lookahead,
      maxGapSeconds: args.max_gap_seconds
    });
    await store.savePlan(plan);
    return planned(plan, project);
  }

  async function highlightsPlan(
    args: { project_id: string; reference_track_id?: string | undefined; target_seconds?: number | undefined; keywords?: string[] | undefined; max_moment_seconds: number; moment_padding_seconds: number },
    target: number
  ) {
    const project = await store.load(args.project_id);
    const result = planHighlights(project, await optionalTranscripts(args.project_id), await store.listAnalyses(args.project_id), {
      ...(args.reference_track_id ? { referenceTrackId: args.reference_track_id } : {}),
      targetSeconds: target,
      ...(args.keywords?.length ? { keywords: args.keywords } : {}),
      maxMomentSeconds: args.max_moment_seconds,
      paddingSeconds: args.moment_padding_seconds
    });
    await store.savePlan(result.plan);
    return { project, ...result };
  }

  async function createHighlightsPlan(
    args: {
      project_id: string;
      reference_track_id?: string | undefined;
      target_seconds?: number | undefined;
      keywords?: string[] | undefined;
      max_moment_seconds: number;
      moment_padding_seconds: number;
      noise_db: number;
      analyze_missing: boolean;
    },
    signal: AbortSignal
  ) {
    if (!args.target_seconds) throw new StudioError("invalid_input", "highlights needs target_seconds.", "For example target_seconds: 30 for a short.");
    const ran = args.analyze_missing ? await ensureAnalyses(args.project_id, args.reference_track_id, ["silence", "scenes"], args.noise_db, signal) : [];
    const { project, plan, moments } = await highlightsPlan(args, args.target_seconds);
    const shown = moments.length > 60 ? [...moments].sort((a, b) => Number(b.selected) - Number(a.selected) || b.score - a.score).slice(0, 60).sort((a, b) => a.start - b.start) : moments;
    return planned(plan, project, {
      moments: shown.map(momentView),
      ...(shown.length < moments.length ? { moments_note: `Showing ${shown.length} of ${moments.length} moments (all chosen ones first, then the best of the rest).` } : {}),
      scoring:
        "score = weighted mean of: 1 - silent share (measured), words per second (transcript), scene cuts per 10 s (measured), keyword hits (transcript); multiplied by 1 - 0.8 x share of black/frozen/blurry frames (measured). A ranking heuristic, not a judgement of what is interesting: check the chosen moments.",
      ...(ran.length ? { analyses_run: ran } : {})
    });
  }

  server.registerTool(
    "suggest_cuts",
    {
      title: "Suggest cuts",
      description: `Look over the timeline and list places worth cutting, with reasons, confidence and where the evidence comes from, without making a plan or changing anything. A quick survey before create_edit_plan.
Kinds: "pauses" (long silences, measured; silence detection runs for media that has none when analyze_missing is true), "fillers" (um, uh… from transcripts), "repeated_takes" (a sentence said again, the earlier take marked; transcripts), "bad_frames" (black, frozen or blurry stretches from existing analyses, measured; black can be an intended fade).
Kinds without the data they need are listed under unavailable with what to run. Each suggestion names the create_edit_plan strategy that would make it an inspectable, revertible plan.`,
      inputSchema: z.strictObject({
        project_id: ProjectId,
        reference_track_id: z.string().max(64).optional().describe("Track to look at (default: the first unlocked track with audible clips)"),
        kinds: z.array(z.enum(["pauses", "fillers", "repeated_takes", "bad_frames"])).min(1).max(4).default(["pauses", "fillers", "repeated_takes", "bad_frames"]),
        min_pause_seconds: z.number().min(0.2).max(60).default(0.8),
        analyze_missing: z.boolean().default(true).describe("Run silence detection for media without it (stored as an analysis; the timeline is not changed)"),
        max_results: z.number().int().min(1).max(300).default(100)
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false }
    },
    async (args, ctx) =>
      respond(async () => {
        const kinds = new Set(args.kinds);
        const ran = kinds.has("pauses") && args.analyze_missing ? await ensureAnalyses(args.project_id, args.reference_track_id, ["silence"], -35, ctx.mcpReq.signal) : [];
        const project = await store.load(args.project_id);
        const ref = pickReferenceTrack(project, args.reference_track_id);
        const refArg = { referenceTrackId: ref.id };
        const transcripts = await optionalTranscripts(args.project_id);
        const analyses = await store.listAnalyses(args.project_id);
        type Suggestion = { start: number; end: number; kind: string; reason: string; confidence: number; provenance: string; strategy?: string; text?: string };
        const found: Suggestion[] = [];
        const unavailable: Array<{ kind: string; reason: string; next_step: string }> = [];
        const warnings: string[] = [];
        const fromPlan = (kind: string, strategy: string, plan: EditPlan) => {
          warnings.push(...plan.warnings.map((w) => `${kind}: ${w}`));
          for (const op of plan.operations) {
            if (op.kind !== "remove_range") continue;
            const text = op.evidence.map((e) => e.text).filter(Boolean).join(" ").slice(0, 160);
            found.push({ start: op.start, end: op.end, kind, reason: op.reason, confidence: op.confidence, provenance: op.provenance, strategy, ...(text ? { text } : {}) });
          }
        };
        const attempt = (kind: string, next: string, work: () => void) => {
          try {
            work();
          } catch (error) {
            unavailable.push({ kind, reason: error instanceof Error ? error.message : String(error), next_step: next });
          }
        };
        if (kinds.has("pauses")) {
          attempt("pauses", "Run detect_silence on the media of the track.", () =>
            fromPlan("pauses", "remove_silence", planRemoveSilence(project, analyses.filter((a) => a.kind === "silence"), { ...refArg, minRemoveSeconds: args.min_pause_seconds, paddingSeconds: 0.15 }))
          );
        }
        const needTranscripts = (kind: string, work: () => void) => {
          if (transcripts.length === 0) unavailable.push({ kind, reason: "no transcripts", next_step: "Run transcribe_audio (with keep_fillers true for fillers)." });
          else attempt(kind, "Check the transcripts with get_transcript.", work);
        };
        if (kinds.has("fillers")) needTranscripts("fillers", () => fromPlan("fillers", "remove_words", planRemoveWords(project, transcripts, { ...refArg, maxTrailingSeconds: 0.25, minConfidence: 0.3 })));
        if (kinds.has("repeated_takes")) {
          needTranscripts("repeated_takes", () =>
            fromPlan("repeated_takes", "remove_repeated_takes", planRemoveRepeatedTakes(project, transcripts, { ...refArg, similarity: 0.7, minWords: 3, lookahead: 3, maxGapSeconds: 15 }))
          );
        }
        if (kinds.has("bad_frames")) {
          const onTrack = new Set(ref.clips.filter((c) => c.enabled).map((c) => c.assetId));
          const frameKinds = { black_frames: "black frames", frozen_frames: "frozen picture", blurry_frames: "blurry frames" } as const;
          const relevant = analyses.filter((a): a is AnalysisResult & { kind: keyof typeof frameKinds } => a.kind in frameKinds && onTrack.has(a.assetId));
          if (relevant.length === 0) {
            unavailable.push({ kind: "bad_frames", reason: "no black, frozen or blurry frame analyses for the media on the track", next_step: "Run analyze_video with black_frames, frozen_frames and blurry_frames, or run_quality_check." });
          }
          for (const a of relevant) {
            for (const s of a.segments) {
              for (const r of sourceRangeToTimeline(project, a.assetId, s.start, s.end, { trackIds: [ref.id] })) {
                if (r.end - r.start < frameTicks(project)) continue;
                found.push({
                  start: r.start,
                  end: r.end,
                  kind: "bad_frames",
                  reason: `${frameKinds[a.kind]} (${a.kind === "black_frames" ? "may be an intended fade or title gap" : "check before cutting"})`,
                  confidence: s.confidence,
                  provenance: a.provenance
                });
              }
            }
          }
        }
        found.sort((a, b) => a.start - b.start || a.end - b.end);
        // Union of all ranges: what cutting everything would remove at most.
        let union = 0;
        let reach = -1;
        for (const f of found) {
          const from = Math.max(f.start, reach);
          if (f.end > from) union += f.end - from;
          reach = Math.max(reach, f.end);
        }
        const byKind = Object.fromEntries(
          [...new Set(found.map((f) => f.kind))].map((k) => {
            const list = found.filter((f) => f.kind === k);
            return [k, { count: list.length, seconds: sec(list.reduce((n, f) => n + f.end - f.start, 0)), strategy: list[0]!.strategy ?? "none (cut by hand with ripple_delete, or check the frames first)" }];
          })
        );
        const shown = found.length > args.max_results ? [...found].sort((a, b) => b.confidence - a.confidence).slice(0, args.max_results).sort((a, b) => a.start - b.start) : found;
        return {
          data: {
            ...projectHeader(project),
            reference_track_id: ref.id,
            timeline_seconds: sec(projectDuration(project)),
            totals: { suggestions: found.length, at_most_removed_seconds: sec(union), by_kind: byKind },
            suggestions: shown.map((f) => ({
              start: sec(f.start),
              end: sec(f.end),
              seconds: sec(f.end - f.start),
              kind: f.kind,
              reason: f.reason,
              confidence: Math.round(f.confidence * 100) / 100,
              provenance: f.provenance,
              ...(f.text ? { words: f.text } : {}),
              ...(f.strategy ? { plan_with: f.strategy } : {})
            })),
            ...(shown.length < found.length ? { suggestions_note: `Showing the ${shown.length} most confident of ${found.length}.` } : {}),
            ...(unavailable.length ? { unavailable } : {}),
            ...(ran.length ? { analyses_run: ran } : {}),
            ...(warnings.length ? { warnings: [...new Set(warnings)].slice(0, 20) } : {}),
            note: "Suggestions only: nothing was changed and no plan was stored. Times are timeline seconds now; they move after any edit.",
            next_step: found.length
              ? "Make a plan for the kinds you want with create_edit_plan (strategy as in plan_with), review it, then apply_edit_plan."
              : "Nothing to suggest with what is known; see unavailable for analyses that would help."
          }
        };
      })
  );

  server.registerTool(
    "create_edit_plan",
    {
      title: "Create edit plan",
      description: `Propose an automatic edit as an inspectable plan. Nothing on the timeline changes until apply_edit_plan.

Strategies (cuts ripple all unlocked tracks so they stay in sync):
- remove_silence: cut pauses measured in the reference track's audio. Uses stored silence analyses and runs missing ones. Params: min_remove_seconds, padding_seconds, noise_db.
- remove_words: cut words or phrases found in transcripts; default the hesitation fillers. Params: words, max_trailing_seconds, min_confidence. Needs transcribe_audio.
- keep_segments: keep only the chosen transcript segments of the asset and cut the rest (select footage by what is said). Params: transcript_id, segment_ids, keep_padding_seconds.
- snap_to_beats: move existing cuts on one track onto nearby music beats with roll edits (nothing is removed; the duration is unchanged). Params: music_asset_id or analysis_id, track_id, max_shift_seconds, every_nth_beat, min_strength.
- jump_cuts: cut every pause between words (transcript word timings; silence analysis for untranscribed assets), keeping a short breath. Tighter than remove_silence. Params: min_pause_seconds, keep_pause_seconds.
- remove_repeated_takes: when a sentence is said again shortly after (false start, retake), cut the earlier attempt and what was said between, keeping the last take. Params: similarity, min_words, lookahead, max_gap_seconds. Needs transcribe_audio.
- highlights: score moments (sentences, shots or slices) and keep the best, in order, to reach target_seconds: a highlight reel or a short-form cut-down. Params: target_seconds, keywords, max_moment_seconds, moment_padding_seconds. Runs missing silence and scene analyses.
Each operation has timeline start/end, a reason, a confidence score, provenance (measured / heuristic / ai_interpretation) and its evidence. The plan records the project revision; it goes stale if the project changes.`,
      inputSchema: z.strictObject({
        strategy: z.enum(["remove_silence", "remove_words", "keep_segments", "snap_to_beats", "jump_cuts", "remove_repeated_takes", "highlights"]).default("remove_silence"),
        ...RemoveSilenceInput,
        ...RemoveWordsInput,
        ...KeepSegmentsInput,
        ...SnapToBeatsInput,
        ...JumpCutsInput,
        ...RepeatedTakesInput,
        ...HighlightsInput
      }),
      annotations: EDIT
    },
    async (args, ctx) =>
      respond(() => {
        if (args.strategy === "jump_cuts") return createJumpCutsPlan(args, ctx.mcpReq.signal);
        if (args.strategy === "remove_repeated_takes") return createRepeatedTakesPlan(args);
        if (args.strategy === "highlights") return createHighlightsPlan(args, ctx.mcpReq.signal);
        if (args.strategy === "remove_words") return createRemoveWordsPlan(args);
        if (args.strategy === "keep_segments") return createKeepSegmentsPlan(args);
        if (args.strategy === "snap_to_beats") return createSnapToBeatsPlan(args, ctx.mcpReq.signal);
        return createRemoveSilencePlan(args, ctx.mcpReq.signal);
      })
  );

  server.registerTool(
    "remove_fillers",
    {
      title: "Remove filler words (plan)",
      description: `Shortcut for create_edit_plan with strategy remove_words: propose cuts for "um", "uh" and similar hesitations (or the given words) found in transcripts. Returns a plan to review; nothing changes until apply_edit_plan. Needs transcribe_audio with keep_fillers true. Example: {project_id, words: ["um", "uh", "you know"]}.`,
      inputSchema: z.strictObject({ project_id: ProjectId, reference_track_id: RemoveSilenceInput.reference_track_id, ...RemoveWordsInput }),
      annotations: EDIT
    },
    async (args) => respond(() => createRemoveWordsPlan(args))
  );

  server.registerTool(
    "remove_silence",
    {
      title: "Remove silence (plan)",
      description: "Shortcut for create_edit_plan with strategy remove_silence. Returns a plan to review; apply it with apply_edit_plan. Example: tighten a talking-head recording -> {project_id, min_remove_seconds: 0.5, padding_seconds: 0.12}.",
      inputSchema: z.strictObject(RemoveSilenceInput),
      annotations: EDIT
    },
    async (args, ctx) => respond(() => createRemoveSilencePlan(args, ctx.mcpReq.signal))
  );

  server.registerTool(
    "synchronize_to_music",
    {
      title: "Synchronise cuts to music (plan)",
      description:
        "Shortcut for create_edit_plan with strategy snap_to_beats: propose moving the cuts of a track onto the beats of a music asset that is on the timeline. Beats are detected if needed. Returns a plan to review; nothing changes until apply_edit_plan. Example: {project_id, music_asset_id, max_shift_seconds: 0.3, every_nth_beat: 2}.",
      inputSchema: z.strictObject({ project_id: ProjectId, ...SnapToBeatsInput }),
      annotations: EDIT
    },
    async (args, ctx) => respond(() => createSnapToBeatsPlan(args, ctx.mcpReq.signal))
  );

  server.registerTool(
    "generate_highlights",
    {
      title: "Generate highlights / short cut-down (plan)",
      description:
        "Shortcut for create_edit_plan with strategy highlights: keep the best-scoring moments of the main footage, in order, to reach target_seconds (a highlight reel, or a short from a long recording). Returns the plan plus every moment's score and measured features so the choice can be checked. Nothing changes until apply_edit_plan (one undo reverts it). For a vertical short, also reframe (planned). Example: {project_id, target_seconds: 45, keywords: [\"pricing\", \"demo\"]}.",
      inputSchema: z.strictObject({
        project_id: ProjectId,
        reference_track_id: RemoveSilenceInput.reference_track_id,
        ...HighlightsInput,
        target_seconds: z.number().min(1).max(3600).describe("Length to cut down to"),
        noise_db: RemoveSilenceInput.noise_db,
        analyze_missing: z.boolean().default(true).describe("Run missing silence and scene analyses first")
      }),
      annotations: EDIT
    },
    async (args, ctx) => respond(() => createHighlightsPlan(args, ctx.mcpReq.signal))
  );

  server.registerTool(
    "generate_edit_alternatives",
    {
      title: "Generate alternative cut-downs (plans)",
      description:
        "Make several highlight plans of different lengths at once (e.g. 15, 30 and 60 s versions) and compare them. Each is a normal plan: preview_edit_plan any of them; to keep several, apply one, duplicate_project (the copy keeps that version), undo, and apply the next. Plans go stale once the project changes, so make all versions before applying. Example: {project_id, targets_seconds: [15, 30, 60], keywords: [\"launch\"]}.",
      inputSchema: z.strictObject({
        project_id: ProjectId,
        reference_track_id: RemoveSilenceInput.reference_track_id,
        targets_seconds: z.array(z.number().min(1).max(3600)).min(2).max(6).describe("One plan per target length"),
        keywords: HighlightsInput.keywords,
        max_moment_seconds: HighlightsInput.max_moment_seconds,
        moment_padding_seconds: HighlightsInput.moment_padding_seconds,
        noise_db: RemoveSilenceInput.noise_db,
        analyze_missing: z.boolean().default(true)
      }),
      annotations: EDIT
    },
    async (args, ctx) =>
      respond(async () => {
        const ran = args.analyze_missing ? await ensureAnalyses(args.project_id, args.reference_track_id, ["silence", "scenes"], args.noise_db, ctx.mcpReq.signal) : [];
        const versions = [];
        for (const target of [...new Set(args.targets_seconds)].sort((a, b) => a - b)) {
          const { plan, moments } = await highlightsPlan(args, target);
          versions.push({
            plan_id: plan.id,
            target_seconds: target,
            resulting_seconds: sec(plan.estimate.resultingDurationTicks),
            moments_kept: moments.filter((m) => m.selected).length,
            operations: plan.operations.length,
            summary: plan.summary,
            kept: moments.filter((m) => m.selected).slice(0, 20).map((m) => ({ start: sec(m.start), end: sec(m.end), score: m.score, ...(m.text ? { text: m.text.slice(0, 100) } : {}) }))
          });
        }
        return {
          data: {
            versions,
            ...(ran.length ? { analyses_run: ran } : {}),
            next_step: "preview_edit_plan {plan_id, render_preview: true} to watch a version. To keep several: apply_edit_plan, duplicate_project, undo, then apply the next (undo restores the revision the plans were made for)."
          }
        };
      })
  );

  server.registerTool(
    "suggest_broll",
    {
      title: "Suggest B-roll placements",
      description:
        "Find long shots without a cut on the main track and suggest where cut-away footage (B-roll) would help, with imported assets ranked by words of their file name that are said nearby (a lexical match, not visual understanding). Changes nothing except optional markers; place footage with add_clip on an upper video track. Runs a missing scene analysis. Example: {project_id, min_shot_seconds: 8, add_markers: true}.",
      inputSchema: z.strictObject({
        project_id: ProjectId,
        reference_track_id: RemoveSilenceInput.reference_track_id,
        min_shot_seconds: z.number().min(2).max(600).default(8).describe("Shots at least this long get a suggestion (one per this many seconds)"),
        cover_seconds: z.number().min(0.5).max(30).default(3).describe("Length of each suggested cut-away"),
        max_suggestions: z.number().int().min(1).max(100).default(12),
        add_markers: z.boolean().default(false).describe("Add a timeline marker at each suggestion"),
        analyze_missing: z.boolean().default(true).describe("Run a missing scene analysis first")
      }),
      annotations: EDIT
    },
    async (args, ctx) =>
      respond(async () => {
        const ran = args.analyze_missing ? await ensureAnalyses(args.project_id, args.reference_track_id, ["scenes"], -35, ctx.mcpReq.signal) : [];
        const project = await store.load(args.project_id);
        const suggestions = suggestBroll(project, await optionalTranscripts(args.project_id), await store.listAnalyses(args.project_id), {
          ...(args.reference_track_id ? { referenceTrackId: args.reference_track_id } : {}),
          minShotSeconds: args.min_shot_seconds,
          coverSeconds: args.cover_seconds,
          maxSuggestions: args.max_suggestions
        });
        let markers = 0;
        if (args.add_markers && suggestions.length) {
          await store.mutate(args.project_id, `Add ${suggestions.length} B-roll markers`, (draft, tools) => {
            for (const s of suggestions) {
              addMarker(draft, tools.ctx, { at: s.start, label: "B-roll?", color: "purple", note: `${s.reason} Cover ${sec(s.end - s.start)} s.${s.candidates[0]?.matchedTerms.length ? ` Try ${s.candidates[0].name}.` : ""}`.slice(0, 2000) });
              markers++;
            }
          });
        }
        return {
          data: {
            suggestions: suggestions.map((s) => ({
              start: sec(s.start),
              end: sec(s.end),
              shot: { start: sec(s.shotStart), end: sec(s.shotEnd) },
              reason: s.reason,
              ...(s.text ? { said_here: s.text } : {}),
              candidates: s.candidates.map((c) => ({ asset_id: c.assetId, name: c.name, matched_terms: c.matchedTerms, used_on_timeline: c.usedOnTimeline }))
            })),
            provenance: "heuristic",
            ...(project.assets.some((a) => a.media.hasVideo && !project.tracks.some((t) => t.clips.some((c) => c.assetId === a.id))) ? {} : { note: "No unused video or image assets: import B-roll footage with import_media to get candidates." }),
            ...(markers ? { markers_added: markers } : {}),
            ...(ran.length ? { analyses_run: ran } : {}),
            next_step: "add_clip {track_id of an upper video track, asset_id, start, duration} for each cut-away you want; keep the main track's audio."
          }
        };
      })
  );

  server.registerTool(
    "preview_edit_plan",
    {
      title: "Preview edit plan",
      description: "Show a plan's operations, estimate and whether it is stale. With render_preview, renders a low-resolution MP4 of the timeline as it would look after applying (selected) operations, without changing the project.",
      inputSchema: z.strictObject({
        project_id: ProjectId,
        plan_id: PlanId,
        operation_ids: z.array(z.string().max(64)).min(1).optional().describe("Preview only these operations"),
        render_preview: z.boolean().default(false),
        preview_height: z.number().int().min(144).max(1080).default(360),
        wait_seconds: WaitSeconds
      }),
      annotations: EDIT
    },
    async ({ project_id, plan_id, operation_ids, render_preview, preview_height, wait_seconds }, ctx) =>
      respond(async () => {
        const plan = await store.getPlan(project_id, plan_id);
        const project = await store.load(project_id);
        const view = planView(plan, project);
        if (!render_preview) return { data: view };
        if (view.stale) throw new StudioError("stale_plan", "The project changed since this plan was made.", "Create a new plan with create_edit_plan.");
        const checked = await preflightAssets(studio, project_id);
        const simulated = edit(checked, (draft, tools) => applyPlanOperations(draft, tools, plan, operation_ids));
        const output = await outputPath(studio, project, { kind: "renders", baseName: `${project.name}-plan-preview`, extension: "mp4" });
        const { proxies } = await usableProxies(simulated.project, preview_height);
        const job = jobs.submit(
          "render",
          `Preview plan ${plan.id}`,
          async (jctx) => {
            const result = await renderPreview(studio, { project: simulated.project, output, height: preview_height, proxies, signal: jctx.signal, onProgress: (f, m) => jctx.progress(f, m) });
            return { ...renderSummary(result), ...(result.chunks ? { chunks: { ...result.chunks, rendered: result.chunks.total - result.chunks.reused } } : {}) };
          },
          { projectId: project.id, params: { plan: plan.id, output } }
        );
        const record = await waitForJob(jobs, job.id, wait_seconds, ctx.mcpReq.signal);
        return {
          data: {
            ...view,
            preview: { ...jobView(record), output, resulting_duration_seconds: sec(projectDuration(simulated.project)), ...(simulated.warnings.length ? { warnings: simulated.warnings } : {}) }
          }
        };
      })
  );

  server.registerTool(
    "apply_edit_plan",
    {
      title: "Apply edit plan",
      description: "Apply a proposed plan (all operations, or only operation_ids) as one undoable edit. Refuses stale plans (project changed since the plan was made). Undo with undo.",
      inputSchema: z.strictObject({
        project_id: ProjectId,
        plan_id: PlanId,
        operation_ids: z.array(z.string().max(64)).min(1).optional().describe("Apply only these operations")
      }),
      annotations: EDIT
    },
    async ({ project_id, plan_id, operation_ids }) =>
      respond(async () => {
        const plan = await store.getPlan(project_id, plan_id);
        if (plan.status !== "proposed") throw new StudioError("conflict", `Plan ${plan_id} is ${plan.status}.`, "Create a new plan.");
        const out = await store.mutate(project_id, `Apply plan: ${plan.summary.slice(0, 80)}`, (draft, tools) => {
          if (!planIsCurrent(plan, draft)) {
            throw new StudioError("stale_plan", `The plan was made for revision ${plan.basedOnRevision}; the project is now at ${draft.revision} with different content.`, "Create a new plan with create_edit_plan, or undo back to the state the plan was made for.");
          }
          return applyPlanOperations(draft, tools, plan, operation_ids);
        });
        const applied: EditPlan = { ...plan, status: "applied", appliedAt: new Date().toISOString(), appliedRevision: out.project.revision };
        await store.savePlan(applied);
        return {
          data: {
            ...projectHeader(out.project),
            plan_id,
            operations_applied: out.result.applied,
            removed_seconds: sec(out.result.removedTicks),
            ...(out.warnings.length ? { warnings: out.warnings } : {}),
            next_step: "Check the result with get_timeline / render_frame / render_segment. undo reverts the whole plan."
          }
        };
      })
  );

  server.registerTool(
    "reject_edit_plan",
    {
      title: "Reject edit plan",
      description: "Mark a proposed plan as rejected so it is not applied by mistake.",
      inputSchema: z.strictObject({ project_id: ProjectId, plan_id: PlanId }),
      annotations: EDIT
    },
    async ({ project_id, plan_id }) =>
      respond(async () => {
        const plan = await store.getPlan(project_id, plan_id);
        if (plan.status !== "proposed") throw new StudioError("conflict", `Plan ${plan_id} is already ${plan.status}.`);
        await store.savePlan({ ...plan, status: "rejected" });
        return { data: { plan_id, status: "rejected" } };
      })
  );
};
