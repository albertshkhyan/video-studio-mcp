import { StudioError, type StudioConfig, isLoopbackUrl } from "@video-studio/core";

export type OllamaConfig = StudioConfig["engines"]["ollama"];
export type OllamaRole = "vision" | "text";

/** Largest response body read from the server. */
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;

export interface OllamaStatus {
  enabled: boolean;
  url: string;
  reachable: boolean;
  version?: string;
  /** Configured models and whether the server has them. */
  models: Array<{ role: OllamaRole; name: string; license: string; installed: boolean }>;
  reason?: string;
  hint?: string;
}

function modelFor(config: OllamaConfig, role: OllamaRole) {
  return role === "vision" ? config.visionModel : config.textModel;
}

/** Throws unless Ollama is turned on, on loopback, and has a model configured for the role. */
export function requireOllama(config: OllamaConfig, role: OllamaRole): { name: string; license: string } {
  if (!config.enabled) {
    throw new StudioError(
      "dependency_missing",
      "The optional Ollama adapter is off.",
      `Install Ollama (MIT), pull a ${role === "vision" ? "vision-capable " : ""}model whose licence suits you, then set engines.ollama {enabled: true, ${role}Model: {name, license}} in video-studio.config.json.`
    );
  }
  if (!isLoopbackUrl(config.url)) throw new StudioError("forbidden_path", "engines.ollama.url must be a loopback address.");
  const model = modelFor(config, role);
  if (!model) throw new StudioError("dependency_missing", `No ${role} model is configured for Ollama.`, `Set engines.ollama.${role}Model {name, license}.`);
  return model;
}

async function request(config: OllamaConfig, pathname: string, init: { method: "GET" | "POST"; body?: unknown; timeoutMs: number; signal?: AbortSignal }): Promise<unknown> {
  if (!isLoopbackUrl(config.url)) throw new StudioError("forbidden_path", "engines.ollama.url must be a loopback address.");
  const url = new URL(pathname, config.url.endsWith("/") ? config.url : `${config.url}/`);
  const timeout = AbortSignal.timeout(init.timeoutMs);
  const signal = init.signal ? AbortSignal.any([init.signal, timeout]) : timeout;
  let res: Response;
  try {
    res = await fetch(url, {
      method: init.method,
      headers: init.body === undefined ? {} : { "content-type": "application/json" },
      ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
      redirect: "error",
      signal
    });
  } catch (error) {
    if (init.signal?.aborted) throw new StudioError("cancelled", "Cancelled.");
    if (timeout.aborted) throw new StudioError("timeout", `Ollama did not answer within ${Math.round(init.timeoutMs / 1000)} s.`, "Raise engines.ollama.timeoutMs or use a smaller model.");
    throw new StudioError("dependency_missing", `Ollama is not reachable at ${url.origin}: ${(error as Error).message}`, "Start it with `ollama serve`.");
  }
  const reader = res.body?.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  if (reader) {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_RESPONSE_BYTES) {
        await reader.cancel();
        throw new StudioError("process_failed", "Ollama's answer was too large.");
      }
      chunks.push(value);
    }
  }
  const text = Buffer.concat(chunks).toString("utf8");
  if (!res.ok) {
    let message = text.slice(0, 300);
    try {
      message = String((JSON.parse(text) as { error?: unknown }).error ?? message);
    } catch {
      // keep the raw text
    }
    throw new StudioError(res.status === 404 ? "not_found" : "process_failed", `Ollama error ${res.status}: ${message}`, res.status === 404 ? "Pull the model with `ollama pull <name>`." : undefined);
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new StudioError("process_failed", "Ollama returned something that is not JSON.");
  }
}

/** What Ollama offers. Contacts the local server only when the adapter is enabled. */
export async function ollamaStatus(config: OllamaConfig): Promise<OllamaStatus> {
  const configured = (["vision", "text"] as const).flatMap((role) => {
    const m = modelFor(config, role);
    return m ? [{ role, name: m.name, license: m.license, installed: false }] : [];
  });
  const status: OllamaStatus = { enabled: config.enabled, url: config.url, reachable: false, models: configured };
  if (!config.enabled) {
    status.reason = "Off (default). Scene descriptions and subtitle translation need it.";
    status.hint = "Set engines.ollama.enabled true with a loopback url and visionModel / textModel {name, license}.";
    return status;
  }
  try {
    const version = (await request(config, "api/version", { method: "GET", timeoutMs: 5000 })) as { version?: string };
    const tags = (await request(config, "api/tags", { method: "GET", timeoutMs: 5000 })) as { models?: Array<{ name?: string }> };
    const names = new Set((tags.models ?? []).map((m) => m.name ?? ""));
    status.reachable = true;
    if (version.version) status.version = version.version;
    for (const m of status.models) m.installed = names.has(m.name) || names.has(`${m.name}:latest`);
    const missing = status.models.filter((m) => !m.installed);
    if (missing.length) {
      status.reason = `Not pulled: ${missing.map((m) => m.name).join(", ")}.`;
      status.hint = `ollama pull ${missing[0]!.name}`;
    }
  } catch (error) {
    status.reason = (error as Error).message;
    status.hint = "Start Ollama with `ollama serve`.";
  }
  return status;
}

export interface StructuredChat {
  model: string;
  system?: string;
  prompt: string;
  /** Base64-encoded images (PNG or JPEG) for vision models. */
  images?: string[];
  /** JSON schema the answer must follow. */
  schema: Record<string, unknown>;
  signal?: AbortSignal;
  /** Cap on generated tokens. */
  maxTokens?: number;
}

/** "description (string), objects (array of string), shot_type (one of: a, b)" from a flat object schema. */
function describeKeys(schema: Record<string, unknown>): string {
  const props = (schema.properties ?? {}) as Record<string, { type?: string; enum?: unknown[]; items?: { type?: string; properties?: object } }>;
  return Object.entries(props)
    .map(([k, v]) => {
      if (v.enum) return `${k} (one of: ${v.enum.join(", ")})`;
      if (v.type === "array") return `${k} (array of ${v.items?.properties ? `objects with ${Object.keys(v.items.properties).join(", ")}` : (v.items?.type ?? "values")})`;
      return `${k} (${v.type ?? "value"})`;
    })
    .join(", ");
}

/** Some models answer with the schema itself, values placed under "properties": take those values. */
function unwrapSchemaEcho(value: unknown, schema: Record<string, unknown>): unknown {
  if (!value || typeof value !== "object") return value;
  const v = value as Record<string, unknown>;
  const required = (schema.required as string[] | undefined) ?? [];
  if (required.length && required.every((k) => !(k in v)) && v.properties && typeof v.properties === "object") {
    const inner = v.properties as Record<string, unknown>;
    if (required.every((k) => k in inner)) return inner;
  }
  return value;
}

/** Pull the first JSON object out of a reply that may wrap it in prose or code fences. */
export function extractJson(content: string): unknown {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/.exec(content);
  const body = fenced ? fenced[1]! : content;
  const start = body.indexOf("{");
  const end = body.lastIndexOf("}");
  if (start < 0 || end <= start) throw new Error("no JSON object");
  return JSON.parse(body.slice(start, end + 1));
}

/**
 * One non-streaming chat call with a JSON answer, deterministic sampling and
 * thinking off. Prefers schema-constrained output; for models where the
 * server does not offer it (HTTP 501), falls back to JSON mode, then to the
 * schema spelled out in the prompt. Returns the parsed JSON; the caller
 * validates it either way.
 */
export async function chatJson(config: OllamaConfig, chat: StructuredChat): Promise<unknown> {
  const keys = describeKeys(chat.schema);
  const attempts: Array<{ format: unknown; prompt: string }> = [
    { format: chat.schema, prompt: chat.prompt },
    { format: "json", prompt: `${chat.prompt}\n\nAnswer with one JSON object with these keys: ${keys}.` },
    { format: undefined, prompt: `${chat.prompt}\n\nAnswer with only one JSON object (no other text) with these keys: ${keys}.` }
  ];
  let lastError: unknown;
  for (const attempt of attempts) {
    const body = {
      model: chat.model,
      stream: false,
      think: false,
      ...(attempt.format !== undefined ? { format: attempt.format } : {}),
      options: { temperature: 0, num_predict: chat.maxTokens ?? 512 },
      messages: [
        ...(chat.system ? [{ role: "system", content: chat.system }] : []),
        { role: "user", content: attempt.prompt, ...(chat.images?.length ? { images: chat.images } : {}) }
      ]
    };
    let res: { message?: { content?: unknown } };
    try {
      res = (await request(config, "api/chat", { method: "POST", body, timeoutMs: config.timeoutMs, ...(chat.signal ? { signal: chat.signal } : {}) })) as { message?: { content?: unknown } };
    } catch (error) {
      if (error instanceof StudioError && /error 501/.test(error.message)) {
        lastError = error;
        continue;
      }
      throw error;
    }
    const content = typeof res.message?.content === "string" ? res.message.content : "";
    try {
      return unwrapSchemaEcho(extractJson(content), chat.schema);
    } catch {
      throw new StudioError("process_failed", `The model's answer was not valid JSON: ${content.slice(0, 200)}`, "Try another model, or a larger one.");
    }
  }
  throw lastError instanceof Error ? lastError : new StudioError("process_failed", "The model could not produce JSON.");
}
