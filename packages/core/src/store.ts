import { readdir, rm, stat } from "node:fs/promises";
import path from "node:path";
import {
  type AnalysisResult,
  type EditPlan,
  type ProjectSettings,
  type Transcript,
  type VideoProject,
  AnalysisResultSchema,
  EditPlanSchema,
  IdSchema,
  PROJECT_SCHEMA_VERSION,
  ProjectSettingsSchema,
  TranscriptSchema,
  VideoProjectSchema
} from "@video-studio/project-schema";
import {
  type EditContext,
  type EditOutcome,
  type EditTools,
  type HistoryState,
  defaultContext,
  describeHistory,
  edit,
  emptyHistory,
  randomId,
  recordEdit,
  redo,
  undo
} from "@video-studio/timeline";
import { StudioError } from "./errors.js";
import { ensureDir, readJson, writeJsonAtomic } from "./fsutil.js";

export interface ProjectSummary {
  id: string;
  name: string;
  revision: number;
  updatedAt: string;
  createdAt: string;
  assetCount: number;
  trackCount: number;
}

interface SnapshotRecord {
  id: string;
  label: string;
  createdAt: string;
  revision: number;
  project: VideoProject;
}

/**
 * Filesystem-backed project store.
 *
 *   <dataDir>/projects/<projectId>/
 *     project.json      canonical VideoProjectSpec (written atomically after every edit)
 *     history.json      undo/redo stacks
 *     snapshots/        named snapshots
 *     analysis/         analysis results (measured findings)
 *     plans/            edit plans
 *     renders/ frames/ thumbnails/   generated artifacts (never source media)
 *
 * Mutations on one project are serialized, so concurrent tool calls cannot
 * interleave writes.
 */
/** What changed on disk, for live views (the studio). Carries ids only, never content. */
export type StoreEvent =
  | { type: "project"; projectId: string; revision: number }
  | { type: "project_deleted"; projectId: string }
  | { type: "plan" | "analysis" | "transcript"; projectId: string; id: string };

export class ProjectStore {
  private readonly cache = new Map<string, VideoProject>();
  private readonly listeners = new Set<(event: StoreEvent) => void>();
  private readonly histories = new Map<string, HistoryState>();
  private readonly locks = new Map<string, Promise<unknown>>();

  constructor(
    readonly rootDir: string,
    private readonly historyLimit: number,
    private readonly ctx: EditContext = defaultContext
  ) {}

  /** Listen for changes; returns a function that stops listening. */
  onChange(listener: (event: StoreEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(event: StoreEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // A broken listener must not break an edit.
      }
    }
  }

  private checkId(id: string, label = "project_id"): string {
    if (!IdSchema.safeParse(id).success) throw new StudioError("invalid_input", `${label} "${id}" is not a valid id.`, "Use an id returned by list_projects.");
    return id;
  }

  projectDir(id: string): string {
    return path.join(this.rootDir, this.checkId(id));
  }

  artifactDir(id: string, kind: "renders" | "frames" | "thumbnails" | "waveforms" | "audio" | "subtitles" | "exports" | "proxies" | "media"): string {
    return path.join(this.projectDir(id), kind);
  }

  private async withLock<T>(id: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.locks.get(id) ?? Promise.resolve();
    const run = previous.catch(() => undefined).then(fn);
    this.locks.set(id, run.catch(() => undefined));
    return run;
  }

  async create(input: { name: string; settings: Partial<ProjectSettings> & Pick<ProjectSettings, "width" | "height" | "frameRate">; description?: string }): Promise<VideoProject> {
    const now = this.ctx.now();
    const project: VideoProject = VideoProjectSchema.parse({
      schemaVersion: PROJECT_SCHEMA_VERSION,
      id: this.ctx.newId("proj"),
      name: input.name,
      revision: 0,
      createdAt: now,
      updatedAt: now,
      settings: ProjectSettingsSchema.parse(input.settings),
      assets: [],
      tracks: [],
      markers: [],
      ...(input.description ? { description: input.description } : {})
    });
    await ensureDir(this.projectDir(project.id));
    await this.persist(project);
    this.histories.set(project.id, emptyHistory(this.historyLimit));
    await writeJsonAtomic(path.join(this.projectDir(project.id), "history.json"), this.histories.get(project.id));
    return project;
  }

  async load(id: string): Promise<VideoProject> {
    this.checkId(id);
    const cached = this.cache.get(id);
    if (cached) return cached;
    const file = path.join(this.projectDir(id), "project.json");
    let raw: unknown;
    try {
      raw = await readJson(file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        throw new StudioError("not_found", `Project ${id} not found.`, "Call list_projects to see available projects.");
      }
      throw new StudioError("io_error", `Project ${id} could not be read: ${(error as Error).message}`, "Restore a snapshot from the project's snapshots folder.");
    }
    const parsed = VideoProjectSchema.safeParse(raw);
    if (!parsed.success) {
      throw new StudioError("io_error", `Project ${id} failed validation: ${parsed.error.issues[0]?.message ?? "unknown"}`, "Restore a snapshot, or fix project.json by hand.");
    }
    this.cache.set(id, parsed.data);
    return parsed.data;
  }

  private async persist(project: VideoProject): Promise<void> {
    await writeJsonAtomic(path.join(this.projectDir(project.id), "project.json"), project);
    this.cache.set(project.id, project);
    this.emit({ type: "project", projectId: project.id, revision: project.revision });
  }

  private async history(id: string): Promise<HistoryState> {
    const cached = this.histories.get(id);
    if (cached) return cached;
    let state = emptyHistory(this.historyLimit);
    try {
      const raw = (await readJson(path.join(this.projectDir(id), "history.json"))) as HistoryState;
      if (Array.isArray(raw.undo) && Array.isArray(raw.redo)) state = { ...raw, limit: this.historyLimit };
    } catch {
      // Missing or corrupt history only loses undo, never the project.
    }
    this.histories.set(id, state);
    return state;
  }

  private async saveHistory(id: string, state: HistoryState): Promise<void> {
    this.histories.set(id, state);
    await writeJsonAtomic(path.join(this.projectDir(id), "history.json"), state);
  }

  /**
   * Apply an edit: runs `mutate` on a copy, validates the result against the
   * schema, records undo history and saves. Nothing is saved if it throws.
   */
  async mutate<T>(id: string, label: string, mutate: (draft: VideoProject, tools: EditTools) => T): Promise<EditOutcome<T>> {
    return this.withLock(id, async () => {
      const before = await this.load(id);
      const outcome = edit(before, mutate, this.ctx);
      const validated = VideoProjectSchema.safeParse(outcome.project);
      if (!validated.success) {
        const issue = validated.error.issues[0];
        throw new StudioError("invalid_input", `The edit would produce an invalid project: ${issue?.path.join(".")}: ${issue?.message}`);
      }
      const history = recordEdit(await this.history(id), before, label, this.ctx.now());
      await this.persist(validated.data);
      await this.saveHistory(id, history);
      return { ...outcome, project: validated.data };
    });
  }

  async undo(id: string): Promise<{ project: VideoProject; label: string } | undefined> {
    return this.withLock(id, async () => {
      const step = undo(await this.history(id), await this.load(id), this.ctx.now());
      if (!step) return undefined;
      await this.persist(step.project);
      await this.saveHistory(id, step.state);
      return { project: step.project, label: step.label };
    });
  }

  async redo(id: string): Promise<{ project: VideoProject; label: string } | undefined> {
    return this.withLock(id, async () => {
      const step = redo(await this.history(id), await this.load(id), this.ctx.now());
      if (!step) return undefined;
      await this.persist(step.project);
      await this.saveHistory(id, step.state);
      return { project: step.project, label: step.label };
    });
  }

  async historySummary(id: string): Promise<ReturnType<typeof describeHistory>> {
    return describeHistory(await this.history(id));
  }

  async list(): Promise<ProjectSummary[]> {
    await ensureDir(this.rootDir);
    const out: ProjectSummary[] = [];
    for (const name of await readdir(this.rootDir)) {
      if (!IdSchema.safeParse(name).success) continue;
      try {
        const p = await this.load(name);
        out.push({ id: p.id, name: p.name, revision: p.revision, updatedAt: p.updatedAt, createdAt: p.createdAt, assetCount: p.assets.length, trackCount: p.tracks.length });
      } catch {
        // Skip unreadable projects; inspect_project reports the error for a specific id.
      }
    }
    return out.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  async snapshot(id: string, label: string): Promise<{ id: string; label: string; createdAt: string; revision: number }> {
    const project = await this.load(id);
    const record: SnapshotRecord = { id: randomId("snap"), label, createdAt: this.ctx.now(), revision: project.revision, project };
    await writeJsonAtomic(path.join(this.projectDir(id), "snapshots", `${record.id}.json`), record);
    return { id: record.id, label, createdAt: record.createdAt, revision: record.revision };
  }

  async listSnapshots(id: string): Promise<Array<{ id: string; label: string; createdAt: string; revision: number }>> {
    const dir = path.join(this.projectDir(id), "snapshots");
    try {
      const files = (await readdir(dir)).filter((f) => f.endsWith(".json"));
      const out = [];
      for (const f of files) {
        const r = (await readJson(path.join(dir, f))) as SnapshotRecord;
        out.push({ id: r.id, label: r.label, createdAt: r.createdAt, revision: r.revision });
      }
      return out.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    } catch {
      return [];
    }
  }

  /** Restore a snapshot as a new, undoable edit. */
  async restoreSnapshot(id: string, snapshotId: string): Promise<VideoProject> {
    this.checkId(snapshotId, "snapshot_id");
    let record: SnapshotRecord;
    try {
      record = (await readJson(path.join(this.projectDir(id), "snapshots", `${snapshotId}.json`))) as SnapshotRecord;
    } catch {
      throw new StudioError("not_found", `Snapshot ${snapshotId} not found.`, "Call get_project_status to list snapshots.");
    }
    const restored = VideoProjectSchema.parse(record.project);
    const outcome = await this.mutate(id, `Restore snapshot "${record.label}"`, (draft) => {
      Object.assign(draft, { ...structuredClone(restored), id: draft.id, revision: draft.revision, createdAt: draft.createdAt });
    });
    return outcome.project;
  }

  async duplicate(id: string, name: string): Promise<VideoProject> {
    const source = await this.load(id);
    const now = this.ctx.now();
    const copy: VideoProject = { ...structuredClone(source), id: this.ctx.newId("proj"), name, revision: 0, createdAt: now, updatedAt: now };
    await ensureDir(this.projectDir(copy.id));
    await this.persist(copy);
    await this.saveHistory(copy.id, emptyHistory(this.historyLimit));
    return copy;
  }

  async delete(id: string): Promise<void> {
    const dir = this.projectDir(id);
    await stat(dir).catch(() => {
      throw new StudioError("not_found", `Project ${id} not found.`);
    });
    await rm(dir, { recursive: true, force: true });
    this.cache.delete(id);
    this.histories.delete(id);
    this.emit({ type: "project_deleted", projectId: id });
  }

  // ---- analysis results and edit plans -----------------------------------

  async saveAnalysis(result: AnalysisResult): Promise<void> {
    const valid = AnalysisResultSchema.parse(result);
    await writeJsonAtomic(path.join(this.projectDir(valid.projectId), "analysis", `${valid.id}.json`), valid);
    this.emit({ type: "analysis", projectId: valid.projectId, id: valid.id });
  }

  async getAnalysis(projectId: string, analysisId: string): Promise<AnalysisResult> {
    this.checkId(analysisId, "analysis_id");
    try {
      return AnalysisResultSchema.parse(await readJson(path.join(this.projectDir(projectId), "analysis", `${analysisId}.json`)));
    } catch {
      throw new StudioError("not_found", `Analysis ${analysisId} not found in project ${projectId}.`);
    }
  }

  async listAnalyses(projectId: string, filter: { assetId?: string; kind?: AnalysisResult["kind"] } = {}): Promise<AnalysisResult[]> {
    const dir = path.join(this.projectDir(projectId), "analysis");
    let files: string[];
    try {
      files = (await readdir(dir)).filter((f) => f.endsWith(".json"));
    } catch {
      return [];
    }
    const out: AnalysisResult[] = [];
    for (const f of files) {
      const parsed = AnalysisResultSchema.safeParse(await readJson(path.join(dir, f)).catch(() => undefined));
      if (!parsed.success) continue;
      if (filter.assetId && parsed.data.assetId !== filter.assetId) continue;
      if (filter.kind && parsed.data.kind !== filter.kind) continue;
      out.push(parsed.data);
    }
    return out.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  async savePlan(plan: EditPlan): Promise<void> {
    const valid = EditPlanSchema.parse(plan);
    await writeJsonAtomic(path.join(this.projectDir(valid.projectId), "plans", `${valid.id}.json`), valid);
    this.emit({ type: "plan", projectId: valid.projectId, id: valid.id });
  }

  // ---- transcripts (speech recognised by a model: ai_interpretation) -----

  async saveTranscript(transcript: Transcript): Promise<void> {
    const valid = TranscriptSchema.parse(transcript);
    await writeJsonAtomic(path.join(this.projectDir(valid.projectId), "transcripts", `${valid.id}.json`), valid);
    this.emit({ type: "transcript", projectId: valid.projectId, id: valid.id });
  }

  async getTranscript(projectId: string, transcriptId: string): Promise<Transcript> {
    this.checkId(transcriptId, "transcript_id");
    try {
      return TranscriptSchema.parse(await readJson(path.join(this.projectDir(projectId), "transcripts", `${transcriptId}.json`)));
    } catch {
      throw new StudioError("not_found", `Transcript ${transcriptId} not found in project ${projectId}.`, "Create one with transcribe_audio.");
    }
  }

  /** Newest first; with `latestPerAsset`, only the newest transcript of each asset. */
  async listTranscripts(projectId: string, filter: { assetId?: string; latestPerAsset?: boolean } = {}): Promise<Transcript[]> {
    const dir = path.join(this.projectDir(projectId), "transcripts");
    let files: string[];
    try {
      files = (await readdir(dir)).filter((f) => f.endsWith(".json"));
    } catch {
      return [];
    }
    const out: Transcript[] = [];
    for (const f of files) {
      const parsed = TranscriptSchema.safeParse(await readJson(path.join(dir, f)).catch(() => undefined));
      if (parsed.success && (!filter.assetId || parsed.data.assetId === filter.assetId)) out.push(parsed.data);
    }
    out.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    if (!filter.latestPerAsset) return out;
    const seen = new Set<string>();
    return out.filter((t) => (seen.has(t.assetId) ? false : (seen.add(t.assetId), true)));
  }

  async listPlans(projectId: string): Promise<EditPlan[]> {
    const dir = path.join(this.projectDir(projectId), "plans");
    let files: string[];
    try {
      files = (await readdir(dir)).filter((f) => f.endsWith(".json"));
    } catch {
      return [];
    }
    const out: EditPlan[] = [];
    for (const f of files) {
      const parsed = EditPlanSchema.safeParse(await readJson(path.join(dir, f)).catch(() => undefined));
      if (parsed.success) out.push(parsed.data);
    }
    return out.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  async getPlan(projectId: string, planId: string): Promise<EditPlan> {
    this.checkId(planId, "plan_id");
    try {
      return EditPlanSchema.parse(await readJson(path.join(this.projectDir(projectId), "plans", `${planId}.json`)));
    } catch {
      throw new StudioError("not_found", `Edit plan ${planId} not found in project ${projectId}.`, "Create one with create_edit_plan.");
    }
  }
}
