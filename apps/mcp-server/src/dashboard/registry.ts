import type { CallToolResult } from "@modelcontextprotocol/server";
import { toStudioError } from "@video-studio/core";
import * as z from "zod/v4";
import type { Studio } from "../studio.js";
import type { ToolHost, ToolModule } from "../tools/shared.js";
import { type StudioHub, type ToolSource, summarizeArgs } from "./hub.js";

type Handler = (args: unknown, ctx: { mcpReq: { signal: AbortSignal } }) => Promise<CallToolResult> | CallToolResult;

interface ToolConfig {
  title?: string;
  description?: string;
  inputSchema?: z.ZodType;
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean };
}

interface ToolEntry {
  name: string;
  config: ToolConfig;
  handler: Handler;
}

export interface ToolCallOutcome {
  ok: boolean;
  data?: unknown;
  error?: { code: string; message: string; hint?: string };
}

/** Turn the text of a tool error ("Error (code): message\nHint: ...") back into fields. */
export function parseToolError(result: CallToolResult): { code: string; message: string; hint?: string } {
  const text = result.content.map((c) => (c.type === "text" ? c.text : "")).join("\n");
  const head = /^Error \(([a-z_]+)\): (.*)$/m.exec(text);
  const hint = /^Hint: (.*)$/m.exec(text);
  return { code: head?.[1] ?? "process_failed", message: head?.[2] ?? (text || "The tool failed."), ...(hint?.[1] ? { hint: hint[1] } : {}) };
}

function projectOf(args: unknown): string | undefined {
  const id = (args as { project_id?: unknown } | undefined)?.project_id;
  return typeof id === "string" ? id : undefined;
}

/**
 * Record a finished tool call in the activity log. Used for the agent's calls (through
 * the MCP server) and the studio's (through the registry), so both appear in one log.
 */
export function recordCall(hub: StudioHub, source: ToolSource, tool: string, args: unknown, started: number, result: CallToolResult | undefined, thrown?: unknown): void {
  const error = thrown !== undefined ? toStudioError(thrown).toJSON() : result?.isError ? parseToolError(result) : undefined;
  const projectId = projectOf(args);
  hub.record({
    source,
    tool,
    ok: !error,
    duration_ms: Date.now() - started,
    ...(projectId ? { project_id: projectId } : {}),
    args: (summarizeArgs(args ?? {}) as Record<string, unknown>) ?? {},
    ...(error ? { error: { code: error.code, message: error.message } } : {})
  });
}

/** A ToolHost for the MCP server that logs every call in the hub's activity log. */
export function instrumented(server: ToolHost, hub: StudioHub): ToolHost {
  return {
    registerTool: ((name: string, config: unknown, handler: Handler) =>
      (server.registerTool as unknown as (n: string, c: unknown, h: Handler) => unknown)(name, config, async (args, ctx) => {
        const started = Date.now();
        try {
          const result = await handler(args, ctx);
          recordCall(hub, "agent", name, args, started, result);
          return result;
        } catch (error) {
          recordCall(hub, "agent", name, args, started, undefined, error);
          throw error;
        }
      })) as unknown as ToolHost["registerTool"]
  };
}

/**
 * The same tool handlers the MCP server registers, callable in-process by the studio.
 * Arguments go through each tool's own Zod schema, so the studio has no editing logic
 * of its own and cannot do anything an agent could not.
 */
export class ToolRegistry {
  private readonly tools = new Map<string, ToolEntry>();

  constructor(
    studio: Studio,
    modules: readonly ToolModule[],
    private readonly hub: StudioHub
  ) {
    const host = {
      registerTool: ((name: string, config: ToolConfig, handler: Handler) => {
        this.tools.set(name, { name, config, handler });
        return undefined;
      }) as unknown as ToolHost["registerTool"]
    };
    for (const module of modules) module(host, studio);
  }

  has(name: string): boolean {
    return this.tools.has(name);
  }

  list(): Array<{ name: string; title?: string; description?: string; read_only: boolean; destructive: boolean }> {
    return [...this.tools.values()].map((t) => ({
      name: t.name,
      ...(t.config.title ? { title: t.config.title } : {}),
      ...(t.config.description ? { description: t.config.description } : {}),
      read_only: t.config.annotations?.readOnlyHint === true,
      destructive: t.config.annotations?.destructiveHint === true
    }));
  }

  async call(name: string, args: unknown, options: { signal?: AbortSignal; source?: ToolSource } = {}): Promise<ToolCallOutcome> {
    const started = Date.now();
    const tool = this.tools.get(name);
    if (!tool) return { ok: false, error: { code: "not_found", message: `Unknown tool "${name}".` } };
    const schema = tool.config.inputSchema ?? z.strictObject({});
    const parsed = await schema.safeParseAsync(args ?? {});
    if (!parsed.success) {
      const message = parsed.error.issues.slice(0, 5).map((i) => `${i.path.join(".") || "(input)"}: ${i.message}`).join("; ");
      const error = { code: "invalid_input", message: `Invalid arguments for ${name}: ${message}` };
      this.hub.record({ source: options.source ?? "studio", tool: name, ok: false, duration_ms: Date.now() - started, args: (summarizeArgs(args ?? {}) as Record<string, unknown>) ?? {}, error });
      return { ok: false, error };
    }
    const signal = options.signal ?? new AbortController().signal;
    let result: CallToolResult;
    try {
      result = await tool.handler(parsed.data, { mcpReq: { signal } });
    } catch (thrown) {
      recordCall(this.hub, options.source ?? "studio", name, parsed.data, started, undefined, thrown);
      const e = toStudioError(thrown).toJSON();
      return { ok: false, error: { code: e.code, message: e.message, ...(e.hint ? { hint: e.hint } : {}) } };
    }
    recordCall(this.hub, options.source ?? "studio", name, parsed.data, started, result);
    if (result.isError) return { ok: false, error: parseToolError(result) };
    return { ok: true, data: result.structuredContent ?? null };
  }
}
