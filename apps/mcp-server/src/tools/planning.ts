import * as z from "zod/v4";
import { StudioError } from "@video-studio/core";
import { DEFAULT_FILLERS, applyPlanOperations, assetsNeedingSilenceAnalysis, planKeepSegments, planRemoveSilence, planRemoveWords, planSnapToBeats } from "@video-studio/edit-planner";
import type { AnalysisResult, EditPlan } from "@video-studio/project-schema";
import { edit, projectDuration } from "@video-studio/timeline";
import type { Studio } from "../studio.js";
import { WaitSeconds, jobView, respond, sec, waitForJob } from "../util.js";
import { planView, projectHeader } from "../views.js";
import { ProjectId } from "./project.js";
import { PREVIEW_SETTINGS, submitRender } from "./render.js";
import { EDIT, type ToolModule, outputPath, preflightAssets, runAnalysis } from "./shared.js";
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
        ...planView(plan, project.revision),
        ...(ran.length ? { analyses_run: ran } : {}),
        next_step:
          plan.operations.length === 0
            ? "Nothing to remove with these settings. Try a lower min_remove_seconds or a higher noise_db."
            : "Review the operations. preview_edit_plan can render a preview; apply_edit_plan applies all or selected operation_ids as one undoable edit."
      }
    };
  }

  function planned(plan: EditPlan, revision: number, extra: Record<string, unknown> = {}) {
    return {
      data: {
        ...planView(plan, revision),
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
    return planned(plan, project.revision);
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
    return planned(plan, project.revision);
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
        ...planView(plan, project.revision),
        beats: { analysis_id: analysis.id, asset_id: analysis.assetId, bpm, tempo_confidence: analysis.summary.tempoConfidence },
        ...(ran ? { analyses_run: [ran] } : {}),
        next_step:
          plan.operations.length === 0
            ? "No cut is within max_shift_seconds of a beat. Raise max_shift_seconds, or lower every_nth_beat / min_strength."
            : "Each operation moves one cut (roll edit: the clips on both sides trim and extend; the duration does not change). Review, preview_edit_plan with render_preview, then apply_edit_plan."
      }
    };
  }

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
Each operation has timeline start/end, a reason, a confidence score, provenance (measured / heuristic / ai_interpretation) and its evidence. The plan records the project revision; it goes stale if the project changes.
Planned strategies (not yet available): highlights, jump cuts, reframe to vertical.`,
      inputSchema: z.strictObject({
        strategy: z.enum(["remove_silence", "remove_words", "keep_segments", "snap_to_beats"]).default("remove_silence"),
        ...RemoveSilenceInput,
        ...RemoveWordsInput,
        ...KeepSegmentsInput,
        ...SnapToBeatsInput
      }),
      annotations: EDIT
    },
    async (args, ctx) =>
      respond(() => {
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
        const view = planView(plan, project.revision);
        if (!render_preview) return { data: view };
        if (view.stale) throw new StudioError("stale_plan", "The project changed since this plan was made.", "Create a new plan with create_edit_plan.");
        const checked = await preflightAssets(studio, project_id);
        const simulated = edit(checked, (draft, tools) => applyPlanOperations(draft, tools, plan, operation_ids));
        const output = await outputPath(studio, project, { kind: "renders", baseName: `${project.name}-plan-preview`, extension: "mp4" });
        const job = submitRender(studio, simulated.project, { output, settings: PREVIEW_SETTINGS, previewHeight: preview_height, label: `Preview plan ${plan.id}` });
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
          if (draft.revision !== plan.basedOnRevision) {
            throw new StudioError("stale_plan", `The plan was made for revision ${plan.basedOnRevision}; the project is now at ${draft.revision}.`, "Create a new plan with create_edit_plan.");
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
