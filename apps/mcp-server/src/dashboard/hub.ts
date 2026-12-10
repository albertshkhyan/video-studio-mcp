import path from "node:path";
import { StudioError, readJson, writeJsonAtomic } from "@video-studio/core";
import { randomId } from "@video-studio/timeline";

/** Who called a tool: the agent over MCP, or a person in the studio. */
export type ToolSource = "agent" | "studio";

export interface ActivityEntry {
  id: string;
  at: string;
  source: ToolSource;
  tool: string;
  ok: boolean;
  duration_ms: number;
  project_id?: string;
  /** Arguments, shortened for display. */
  args: Record<string, unknown>;
  error?: { code: string; message: string };
}

export type RequestStatus = "pending" | "seen" | "in_progress" | "done" | "declined";

/** A message a person typed into the studio for the agent. */
export interface StudioRequest {
  id: string;
  created_at: string;
  project_id?: string;
  text: string;
  status: RequestStatus;
  reply?: string;
  updated_at: string;
}

export type HubEvent = { type: "activity"; entry: ActivityEntry } | { type: "request"; request: StudioRequest };

/** Kept per source, so the studio's own preview calls never push the agent's calls out. */
const ACTIVITY_LIMIT = 300;
const REQUEST_LIMIT = 200;
export const REQUEST_TEXT_LIMIT = 4000;

/** Shorten arguments for the activity log: long strings, big arrays and deep objects are cut. */
export function summarizeArgs(value: unknown, depth = 0): unknown {
  if (typeof value === "string") return value.length > 160 ? `${value.slice(0, 157)}...` : value;
  if (typeof value !== "object" || value === null) return value;
  if (depth >= 2) return Array.isArray(value) ? `[${value.length} items]` : "{...}";
  if (Array.isArray(value)) {
    const head = value.slice(0, 5).map((v) => summarizeArgs(v, depth + 1));
    return value.length > 5 ? [...head, `... ${value.length - 5} more`] : head;
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value).slice(0, 24)) out[k] = summarizeArgs(v, depth + 1);
  return out;
}

/**
 * State shared by the agent's MCP connections and the studio: the log of tool
 * calls and the inbox of requests from the studio to the agent.
 */
export class StudioHub {
  private readonly activity: Record<ToolSource, Array<{ seq: number; entry: ActivityEntry }>> = { agent: [], studio: [] };
  private seq = 0;
  private requests: StudioRequest[] = [];
  private readonly listeners = new Set<(event: HubEvent) => void>();
  private readonly file: string;
  private loaded = false;
  private writes: Promise<void> = Promise.resolve();

  constructor(dataDir: string) {
    this.file = path.join(dataDir, "studio", "requests.json");
  }

  on(listener: (event: HubEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(event: HubEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // Listeners are views; they must not break tool calls.
      }
    }
  }

  record(entry: Omit<ActivityEntry, "id" | "at">): void {
    const full: ActivityEntry = { id: randomId("act"), at: new Date().toISOString(), ...entry };
    const ring = this.activity[full.source];
    ring.push({ seq: ++this.seq, entry: full });
    if (ring.length > ACTIVITY_LIMIT) ring.splice(0, ring.length - ACTIVITY_LIMIT);
    this.emit({ type: "activity", entry: full });
  }

  /** Newest first: up to `limit` calls from each source (or from one), merged in call order. */
  recentActivity(limit = 100, source?: ToolSource): ActivityEntry[] {
    const sources: ToolSource[] = source ? [source] : ["agent", "studio"];
    return sources
      .flatMap((s) => this.activity[s].slice(-limit))
      .sort((a, b) => b.seq - a.seq)
      .map((x) => x.entry);
  }

  private async load(): Promise<void> {
    if (this.loaded) return;
    this.loaded = true;
    try {
      const raw = (await readJson(this.file)) as unknown;
      if (Array.isArray(raw)) {
        this.requests = raw.filter((r): r is StudioRequest => typeof r === "object" && r !== null && typeof (r as StudioRequest).id === "string" && typeof (r as StudioRequest).text === "string").slice(-REQUEST_LIMIT);
      }
    } catch {
      // No inbox yet.
    }
  }

  private save(): Promise<void> {
    const snapshot = JSON.parse(JSON.stringify(this.requests)) as StudioRequest[];
    this.writes = this.writes.then(() => writeJsonAtomic(this.file, snapshot)).catch(() => undefined);
    return this.writes;
  }

  async addRequest(text: string, projectId?: string): Promise<StudioRequest> {
    await this.load();
    const clean = text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "").trim();
    if (!clean) throw new StudioError("invalid_input", "The request is empty.");
    if (clean.length > REQUEST_TEXT_LIMIT) throw new StudioError("invalid_input", `The request is longer than ${REQUEST_TEXT_LIMIT} characters.`);
    const now = new Date().toISOString();
    const request: StudioRequest = { id: randomId("req"), created_at: now, updated_at: now, text: clean, status: "pending", ...(projectId ? { project_id: projectId } : {}) };
    this.requests.push(request);
    if (this.requests.length > REQUEST_LIMIT) this.requests.splice(0, this.requests.length - REQUEST_LIMIT);
    await this.save();
    this.emit({ type: "request", request: { ...request } });
    return { ...request };
  }

  async listRequests(filter: { projectId?: string; open?: boolean } = {}): Promise<StudioRequest[]> {
    await this.load();
    return this.requests
      .filter((r) => (!filter.projectId || !r.project_id || r.project_id === filter.projectId) && (!filter.open || r.status === "pending" || r.status === "seen" || r.status === "in_progress"))
      .map((r) => ({ ...r }))
      .reverse();
  }

  async updateRequest(id: string, change: { status: RequestStatus; reply?: string }): Promise<StudioRequest> {
    await this.load();
    const request = this.requests.find((r) => r.id === id);
    if (!request) throw new StudioError("not_found", `Request ${id} not found.`, "Call get_studio_requests to list them.");
    request.status = change.status;
    if (change.reply !== undefined) request.reply = change.reply.slice(0, REQUEST_TEXT_LIMIT);
    request.updated_at = new Date().toISOString();
    await this.save();
    this.emit({ type: "request", request: { ...request } });
    return { ...request };
  }

  /** Wait for pending inbox writes (tests and shutdown). */
  flush(): Promise<void> {
    return this.writes;
  }
}
