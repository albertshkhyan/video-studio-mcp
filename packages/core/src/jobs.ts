import { readdir } from "node:fs/promises";
import path from "node:path";
import { randomId } from "@video-studio/timeline";
import { StudioError, toStudioError } from "./errors.js";
import { ensureDir, readJson, writeJsonAtomic } from "./fsutil.js";

export type JobStatus = "queued" | "running" | "succeeded" | "failed" | "cancelled" | "interrupted";
export type JobKind = "render" | "analysis" | "media";

export interface JobRecord {
  id: string;
  kind: JobKind;
  label: string;
  projectId?: string;
  status: JobStatus;
  /** 0..1, or null when progress cannot be measured. */
  progress: number | null;
  message?: string;
  createdAt: string;
  startedAt?: string;
  finishedAt?: string;
  params?: Record<string, unknown>;
  result?: unknown;
  error?: { code: string; message: string; hint?: string; details?: Record<string, unknown> };
}

export interface JobContext {
  signal: AbortSignal;
  progress(fraction: number | null, message?: string): void;
}

type Runner = (ctx: JobContext) => Promise<unknown>;

interface Pending {
  record: JobRecord;
  run: Runner;
}

const TERMINAL: ReadonlySet<JobStatus> = new Set(["succeeded", "failed", "cancelled", "interrupted"]);

/**
 * Background jobs with per-kind concurrency limits. Every state change is
 * written to disk, so after a crash or restart jobs that were running are
 * reported as "interrupted" instead of silently disappearing.
 */
export class JobManager {
  private readonly jobs = new Map<string, JobRecord>();
  private readonly controllers = new Map<string, AbortController>();
  private readonly queues = new Map<JobKind, Pending[]>();
  private readonly running = new Map<JobKind, number>();
  private readonly waiters = new Map<string, Array<(r: JobRecord) => void>>();
  private readonly lastPersist = new Map<string, number>();
  private readonly lastEmit = new Map<string, number>();
  private readonly listeners = new Set<(record: JobRecord) => void>();

  constructor(
    private readonly dir: string,
    private readonly limits: Record<JobKind, number>
  ) {}

  async init(): Promise<{ recovered: number }> {
    await ensureDir(this.dir);
    let recovered = 0;
    for (const name of await readdir(this.dir)) {
      if (!name.endsWith(".json")) continue;
      try {
        const record = (await readJson(path.join(this.dir, name))) as JobRecord;
        if (record.status === "running" || record.status === "queued") {
          record.status = "interrupted";
          record.finishedAt = new Date().toISOString();
          record.message = "The server stopped while this job was active. Start it again.";
          await this.persist(record, true);
          recovered++;
        }
        this.jobs.set(record.id, record);
      } catch {
        // A corrupt job file must not stop the server.
      }
    }
    return { recovered };
  }

  submit(kind: JobKind, label: string, run: Runner, meta: { projectId?: string; params?: Record<string, unknown> } = {}): JobRecord {
    const record: JobRecord = {
      id: randomId("job"),
      kind,
      label,
      status: "queued",
      progress: 0,
      createdAt: new Date().toISOString(),
      ...(meta.projectId ? { projectId: meta.projectId } : {}),
      ...(meta.params ? { params: meta.params } : {})
    };
    this.jobs.set(record.id, record);
    const queue = this.queues.get(kind) ?? [];
    queue.push({ record, run });
    this.queues.set(kind, queue);
    void this.persist(record, true);
    this.pump(kind);
    return { ...record };
  }

  /** Listen for job changes (queued, started, progress, finished); returns a function that stops listening. */
  onChange(listener: (record: JobRecord) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(record: JobRecord): void {
    for (const listener of this.listeners) {
      try {
        listener({ ...record });
      } catch {
        // A broken listener must not break a job.
      }
    }
  }

  get(id: string): JobRecord | undefined {
    const record = this.jobs.get(id);
    return record ? { ...record } : undefined;
  }

  require(id: string): JobRecord {
    const record = this.get(id);
    if (!record) throw new StudioError("not_found", `Job ${id} not found.`, "Call get_render_status without job_id to list recent jobs.");
    return record;
  }

  list(filter: { projectId?: string; kind?: JobKind; limit?: number } = {}): JobRecord[] {
    return [...this.jobs.values()]
      .filter((j) => (!filter.projectId || j.projectId === filter.projectId) && (!filter.kind || j.kind === filter.kind))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .slice(0, filter.limit ?? 50)
      .map((j) => ({ ...j }));
  }

  cancel(id: string): JobRecord {
    const record = this.jobs.get(id);
    if (!record) throw new StudioError("not_found", `Job ${id} not found.`);
    if (TERMINAL.has(record.status)) return { ...record };
    if (record.status === "queued") {
      for (const queue of this.queues.values()) {
        const idx = queue.findIndex((p) => p.record.id === id);
        if (idx >= 0) queue.splice(idx, 1);
      }
      this.finish(record, "cancelled", { message: "Cancelled before it started." });
    } else {
      this.controllers.get(id)?.abort();
    }
    return { ...record };
  }

  /** Resolve when the job reaches a terminal state. */
  wait(id: string): Promise<JobRecord> {
    const record = this.require(id);
    if (TERMINAL.has(record.status)) return Promise.resolve(record);
    return new Promise((resolve) => {
      const list = this.waiters.get(id) ?? [];
      list.push(resolve);
      this.waiters.set(id, list);
    });
  }

  private pump(kind: JobKind): void {
    const queue = this.queues.get(kind) ?? [];
    while ((this.running.get(kind) ?? 0) < this.limits[kind] && queue.length > 0) {
      const next = queue.shift()!;
      this.running.set(kind, (this.running.get(kind) ?? 0) + 1);
      void this.execute(next).finally(() => {
        this.running.set(kind, (this.running.get(kind) ?? 1) - 1);
        this.pump(kind);
      });
    }
  }

  private async execute({ record, run }: Pending): Promise<void> {
    const controller = new AbortController();
    this.controllers.set(record.id, controller);
    record.status = "running";
    record.startedAt = new Date().toISOString();
    await this.persist(record, true);
    try {
      const result = await run({
        signal: controller.signal,
        progress: (fraction, message) => {
          record.progress = fraction === null ? null : Math.max(0, Math.min(1, fraction));
          if (message) record.message = message;
          void this.persist(record, false);
        }
      });
      this.finish(record, "succeeded", { result, progress: 1 });
    } catch (error) {
      const studio = toStudioError(error);
      this.finish(record, studio.code === "cancelled" ? "cancelled" : "failed", { error: studio.toJSON(), message: studio.message });
    } finally {
      this.controllers.delete(record.id);
    }
  }

  private finish(record: JobRecord, status: JobStatus, extra: Partial<JobRecord>): void {
    Object.assign(record, extra, { status, finishedAt: new Date().toISOString() });
    void this.persist(record, true);
    for (const resolve of this.waiters.get(record.id) ?? []) resolve({ ...record });
    this.waiters.delete(record.id);
  }

  private readonly writeChains = new Map<string, Promise<void>>();

  /** Writes for one job are serialized so an older state never lands last. */
  private persist(record: JobRecord, force: boolean): Promise<void> {
    const now = Date.now();
    // Listeners hear progress up to four times a second; the file is written at most once a second.
    if (force || now - (this.lastEmit.get(record.id) ?? 0) >= 250) {
      this.lastEmit.set(record.id, now);
      this.emit(record);
    }
    if (!force && now - (this.lastPersist.get(record.id) ?? 0) < 1000) return Promise.resolve();
    this.lastPersist.set(record.id, now);
    const snapshot = JSON.parse(JSON.stringify(record)) as JobRecord;
    const previous = this.writeChains.get(record.id) ?? Promise.resolve();
    const next = previous
      .then(() => writeJsonAtomic(path.join(this.dir, `${record.id}.json`), snapshot))
      .catch(() => {
        // Persistence is best effort; the in-memory record stays authoritative.
      });
    this.writeChains.set(record.id, next);
    return next;
  }

  /** Wait for pending job-file writes (used by tests and shutdown). */
  async flush(): Promise<void> {
    await Promise.all(this.writeChains.values());
  }
}
