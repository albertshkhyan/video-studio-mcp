import * as z from "zod/v4";
import { StudioError } from "@video-studio/core";
import { applyPlanOperations, assetsNeedingSilenceAnalysis, planRemoveSilence } from "@video-studio/edit-planner";
import type { EditPlan } from "@video-studio/project-schema";
import { edit, projectDuration } from "@video-studio/timeline";
import type { Studio } from "../studio.js";
import { WaitSeconds, jobView, respond, sec, waitForJob } from "../util.js";
import { planView, projectHeader } from "../views.js";
import { ProjectId } from "./project.js";
import { PREVIEW_SETTINGS, submitRender } from "./render.js";
import { EDIT, type ToolModule, outputPath, preflightAssets, runAnalysis } from "./shared.js";

const PlanId = z.string().min(1).max(64).describe('Edit plan id, e.g. "plan_ab12cd34ef56"');

const RemoveSilenceInput = {
  project_id: ProjectId,
  reference_track_id: z.string().max(64).optional().describe("Track whose audio decides what is silent (default: the first unlocked track with audible clips)"),
  min_remove_seconds: z.number().min(0.1).max(60).default(0.6).describe("Only cut pauses at least this long (after padding)"),
  padding_seconds: z.number().min(0).max(2).default(0.15).describe("Silence kept around speech so words are not clipped"),
  noise_db: z.number().min(-90).max(-10).default(-35).describe("Silence threshold used when an analysis has to be run (dBFS)"),
  analyze_missing: z.boolean().default(true).describe("Run silence detection for assets that have none yet")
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

  server.registerTool(
    "create_edit_plan",
    {
      title: "Create edit plan",
      description: `Propose an automatic edit as an inspectable plan. Nothing on the timeline changes until apply_edit_plan.

Strategies:
- remove_silence: cut pauses from the reference track's audio across all unlocked tracks (keeps them in sync). Uses stored silence analyses and runs missing ones.
Each operation has timeline start/end, a reason, a confidence score and its evidence (the measured analysis segment). The plan records the project revision; it goes stale if the project changes.
Planned strategies (not yet available): highlights, jump cuts, beat sync, reframe to vertical, transcript-based selection.`,
      inputSchema: z.strictObject({ strategy: z.enum(["remove_silence"]).default("remove_silence"), ...RemoveSilenceInput }),
      annotations: EDIT
    },
    async (args, ctx) => respond(() => createRemoveSilencePlan(args, ctx.mcpReq.signal))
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
