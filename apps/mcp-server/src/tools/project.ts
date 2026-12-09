import * as z from "zod/v4";
import { StudioError } from "@video-studio/core";
import { formatTimecode } from "@video-studio/project-schema";
import { projectDuration } from "@video-studio/timeline";
import { parseFrameRate, respond, sec } from "../util.js";
import { planView, projectHeader, projectSummary } from "../views.js";
import { DESTRUCTIVE, EDIT, READ_ONLY, type ToolModule, refreshAssetStatus } from "./shared.js";

const ProjectId = z.string().min(1).max(64).describe('Project id, e.g. "proj_ab12cd34ef56" (from list_projects or create_project)');

export const projectTools: ToolModule = (server, studio) => {
  const { store } = studio;

  server.registerTool(
    "create_project",
    {
      title: "Create project",
      description: `Create an empty video project (canvas size, frame rate, audio format). Projects are saved automatically after every edit; every edit can be undone.

Pick the canvas for the destination: 1920x1080 for YouTube, 1080x1920 for Shorts/Reels/TikTok, 3840x2160 for 4K.
Next steps: import_media, then create_track and add_clip.`,
      inputSchema: z.strictObject({
        name: z.string().min(1).max(256).describe("Project name"),
        width: z.number().int().min(16).max(8192).default(1920).describe("Canvas width in pixels (even)"),
        height: z.number().int().min(16).max(8192).default(1080).describe("Canvas height in pixels (even)"),
        frame_rate: z.union([z.number(), z.string().max(32)]).default(30).describe('Frame rate: 24, 25, 30, 29.97, 60 or a fraction like "30000/1001"'),
        sample_rate: z.number().int().min(8000).max(192000).default(48000).describe("Audio sample rate in Hz"),
        channels: z.union([z.literal(1), z.literal(2)]).default(2).describe("1 = mono, 2 = stereo"),
        background_color: z.string().regex(/^#[0-9a-fA-F]{6}$/).default("#000000").describe("Canvas colour where no clip is visible, #rrggbb"),
        description: z.string().max(4000).optional().describe("Optional notes about the project")
      }),
      annotations: EDIT
    },
    async (args) =>
      respond(async () => {
        if (args.width % 2 || args.height % 2) throw new StudioError("invalid_input", "Width and height must be even numbers (video encoders require it).");
        const project = await store.create({
          name: args.name,
          settings: { width: args.width, height: args.height, frameRate: parseFrameRate(args.frame_rate), sampleRate: args.sample_rate, channels: args.channels, backgroundColor: args.background_color },
          ...(args.description ? { description: args.description } : {})
        });
        return { data: { ...projectHeader(project), next_step: "import_media with absolute file paths, then create_track and add_clip." } };
      })
  );

  server.registerTool(
    "list_projects",
    {
      title: "List projects",
      description: "List saved projects, most recently changed first, with id, name, revision and counts.",
      inputSchema: z.strictObject({
        limit: z.number().int().min(1).max(200).default(50).describe("Maximum number of projects"),
        offset: z.number().int().min(0).default(0).describe("Projects to skip, for paging")
      }),
      annotations: READ_ONLY
    },
    async ({ limit, offset }) =>
      respond(async () => {
        const all = await store.list();
        const page = all.slice(offset, offset + limit);
        const hasMore = all.length > offset + page.length;
        return {
          data: {
            total: all.length,
            count: page.length,
            offset,
            projects: page.map((p) => ({ project_id: p.id, name: p.name, revision: p.revision, assets: p.assetCount, tracks: p.trackCount, updated_at: p.updatedAt })),
            has_more: hasMore,
            ...(hasMore ? { next_offset: offset + page.length } : {})
          }
        };
      })
  );

  server.registerTool(
    "open_project",
    {
      title: "Open project",
      description: "Load a project, re-check that every media file is still present and unchanged, and return its summary. Use it at the start of a session.",
      inputSchema: z.strictObject({ project_id: ProjectId }),
      annotations: EDIT
    },
    async ({ project_id }) =>
      respond(async () => {
        const { project, changed } = await refreshAssetStatus(studio, project_id);
        return {
          data: {
            ...projectSummary(project),
            ...(changed.length ? { asset_status_changes: changed, hint: "Relink missing or changed assets with relink_asset." } : {})
          }
        };
      })
  );

  server.registerTool(
    "inspect_project",
    {
      title: "Inspect project",
      description: "Summary of a project: settings, duration, assets (with online/missing status), tracks and their item counts. Use get_timeline for clip-level detail.",
      inputSchema: z.strictObject({ project_id: ProjectId }),
      annotations: READ_ONLY
    },
    async ({ project_id }) => respond(async () => ({ data: projectSummary(await store.load(project_id)) }))
  );

  server.registerTool(
    "save_project",
    {
      title: "Save snapshot",
      description: "Projects auto-save after every edit. This stores a named snapshot you can return to later with restore_snapshot (e.g. before a risky automatic edit).",
      inputSchema: z.strictObject({ project_id: ProjectId, label: z.string().min(1).max(200).describe('Snapshot name, e.g. "before silence removal"') }),
      annotations: EDIT
    },
    async ({ project_id, label }) =>
      respond(async () => {
        const snap = await store.snapshot(project_id, label);
        return { data: { project_id, snapshot_id: snap.id, label: snap.label, revision: snap.revision, created_at: snap.createdAt } };
      })
  );

  server.registerTool(
    "restore_snapshot",
    {
      title: "Restore snapshot",
      description: "Replace the timeline with a saved snapshot. This is itself an undoable edit, so nothing is lost.",
      inputSchema: z.strictObject({ project_id: ProjectId, snapshot_id: z.string().min(1).max(64).describe("Snapshot id from get_project_status") }),
      annotations: EDIT
    },
    async ({ project_id, snapshot_id }) => respond(async () => ({ data: { restored: snapshot_id, ...projectSummary(await store.restoreSnapshot(project_id, snapshot_id)) } }))
  );

  server.registerTool(
    "duplicate_project",
    {
      title: "Duplicate project",
      description: "Copy a project (timeline and asset references, not media files) under a new id. Useful for alternative cuts.",
      inputSchema: z.strictObject({ project_id: ProjectId, name: z.string().min(1).max(256).describe("Name of the copy") }),
      annotations: EDIT
    },
    async ({ project_id, name }) => respond(async () => ({ data: { source_project_id: project_id, ...projectHeader(await store.duplicate(project_id, name)) } }))
  );

  server.registerTool(
    "get_project_status",
    {
      title: "Project status",
      description: "Revision, undo/redo history, snapshots, stored analyses, edit plans in progress and recent jobs for a project.",
      inputSchema: z.strictObject({ project_id: ProjectId }),
      annotations: READ_ONLY
    },
    async ({ project_id }) =>
      respond(async () => {
        const project = await store.load(project_id);
        const [history, snapshots, analyses] = await Promise.all([store.historySummary(project_id), store.listSnapshots(project_id), store.listAnalyses(project_id)]);
        const jobs = studio.jobs.list({ projectId: project_id, limit: 10 });
        const duration = projectDuration(project);
        return {
          data: {
            project_id,
            name: project.name,
            revision: project.revision,
            duration_seconds: sec(duration),
            duration_timecode: formatTimecode(duration, project.settings.frameRate),
            history: { can_undo: history.canUndo, can_redo: history.canRedo, undo: history.undoLabels.slice(0, 10), redo: history.redoLabels.slice(0, 10) },
            snapshots: snapshots.slice(0, 20).map((s) => ({ snapshot_id: s.id, label: s.label, revision: s.revision, created_at: s.createdAt })),
            analyses: analyses.slice(0, 30).map((a) => ({ analysis_id: a.id, asset_id: a.assetId, kind: a.kind, segments: a.segments.length, created_at: a.createdAt })),
            jobs: jobs.map((j) => ({ job_id: j.id, kind: j.kind, label: j.label, status: j.status, created_at: j.createdAt }))
          }
        };
      })
  );

  server.registerTool(
    "delete_project",
    {
      title: "Delete project",
      description: "Permanently delete a project's data folder (timeline, history, snapshots, analyses, plans, and renders stored inside it). Source media files are never touched. Requires confirm: true. Prefer duplicate_project or snapshots when unsure.",
      inputSchema: z.strictObject({
        project_id: ProjectId,
        confirm: z.literal(true).describe("Must be true: the deletion cannot be undone")
      }),
      annotations: DESTRUCTIVE
    },
    async ({ project_id }) =>
      respond(async () => {
        const project = await store.load(project_id);
        await store.delete(project_id);
        return { data: { deleted: project_id, name: project.name, note: "Source media files were not touched." } };
      })
  );

  server.registerTool(
    "undo",
    {
      title: "Undo",
      description: "Undo the last edit of a project (including applied edit plans). Returns what was undone.",
      inputSchema: z.strictObject({ project_id: ProjectId }),
      annotations: EDIT
    },
    async ({ project_id }) =>
      respond(async () => {
        const step = await store.undo(project_id);
        if (!step) throw new StudioError("conflict", "Nothing to undo.", "get_project_status lists the history.");
        return { data: { undone: step.label, ...projectHeader(step.project) } };
      })
  );

  server.registerTool(
    "redo",
    {
      title: "Redo",
      description: "Redo the most recently undone edit.",
      inputSchema: z.strictObject({ project_id: ProjectId }),
      annotations: EDIT
    },
    async ({ project_id }) =>
      respond(async () => {
        const step = await store.redo(project_id);
        if (!step) throw new StudioError("conflict", "Nothing to redo.");
        return { data: { redone: step.label, ...projectHeader(step.project) } };
      })
  );

  // Plans are listed here too because agents look for them next to project state.
  server.registerTool(
    "list_edit_plans",
    {
      title: "List edit plans",
      description: "Edit plans stored for a project, newest first, with status (proposed/applied/rejected) and whether they are stale.",
      inputSchema: z.strictObject({ project_id: ProjectId }),
      annotations: READ_ONLY
    },
    async ({ project_id }) =>
      respond(async () => {
        const project = await store.load(project_id);
        const plans = await store.listPlans(project_id);
        return {
          data: {
            project_id,
            plans: plans.map((p) => {
              const v = planView(p, project.revision);
              return { plan_id: v.plan_id, strategy: v.strategy, status: v.status, stale: v.stale, summary: v.summary, estimate: v.estimate, operations: p.operations.length };
            })
          }
        };
      })
  );
};

export { ProjectId };
