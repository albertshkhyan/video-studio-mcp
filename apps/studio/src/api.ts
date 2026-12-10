/**
 * The studio talks to the server through three things only: tool calls (the same
 * tools an agent uses), a stream of change events, and read-only media files.
 */

export interface ToolError {
  code: string;
  message: string;
  hint?: string;
}

export class ToolFailure extends Error {
  constructor(
    readonly tool: string,
    readonly error: ToolError
  ) {
    super(error.message);
  }
}

export class SignedOut extends Error {}

async function request(path: string, init?: RequestInit): Promise<Response> {
  const res = await fetch(path, { credentials: "same-origin", ...init });
  if (res.status === 401) throw new SignedOut("Not signed in.");
  return res;
}

/** Call a server tool. Resolves with its data, or throws ToolFailure with the tool's own error. */
export async function callTool<T = unknown>(tool: string, args: Record<string, unknown> = {}, signal?: AbortSignal): Promise<T> {
  const res = await request(`/api/tools/${tool}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(args), ...(signal ? { signal } : {}) });
  const body = (await res.json()) as { ok: boolean; data?: T; error?: ToolError };
  if (!res.ok && !body.error) throw new ToolFailure(tool, { code: "process_failed", message: `HTTP ${res.status}` });
  if (!body.ok) throw new ToolFailure(tool, body.error ?? { code: "process_failed", message: "The tool failed." });
  return body.data as T;
}

export async function getJson<T>(path: string): Promise<T> {
  const res = await request(path);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return (await res.json()) as T;
}

export async function postJson<T>(path: string, body: unknown): Promise<T> {
  const res = await request(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const data = (await res.json()) as T & { error?: ToolError };
  if (!res.ok) throw new ToolFailure(path, data.error ?? { code: "process_failed", message: `HTTP ${res.status}` });
  return data;
}

/** URL of a file the server produced or a source file inside the allowed folders. */
export function fileUrl(path: string): string {
  return `/api/file?path=${encodeURIComponent(path)}`;
}

export type ServerEvent =
  | { type: "store"; data: { type: string; projectId: string; revision?: number; id?: string } }
  | { type: "job"; data: { job_id: string; kind: string; label: string; status: string; progress: number | null; message?: string; project_id?: string } }
  | { type: "activity"; data: unknown }
  | { type: "request"; data: unknown };

/** Subscribe to server changes. EventSource reconnects by itself after a drop. */
export function subscribe(onEvent: (event: ServerEvent) => void, onState: (connected: boolean) => void): () => void {
  const source = new EventSource("/api/events");
  const handler = (type: ServerEvent["type"]) => (e: MessageEvent<string>) => {
    try {
      onEvent({ type, data: JSON.parse(e.data) } as ServerEvent);
    } catch {
      // Ignore a malformed event.
    }
  };
  source.addEventListener("hello", () => onState(true));
  for (const type of ["store", "job", "activity", "request"] as const) source.addEventListener(type, handler(type) as EventListener);
  source.onerror = () => onState(false);
  return () => source.close();
}
