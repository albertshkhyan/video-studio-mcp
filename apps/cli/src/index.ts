#!/usr/bin/env node
/**
 * video-studio: a command line over the video-studio-mcp tools.
 *
 * It starts the MCP server as a child process and calls its tools, so every
 * rule (allowed folders, validation, undo, licences) is the server's own and
 * nothing is reimplemented here. Results are JSON on stdout; progress goes to
 * stderr. Background jobs are waited for, and Ctrl-C cancels them.
 */
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport, getDefaultEnvironment } from "@modelcontextprotocol/client/stdio";

export const CLI_VERSION = "0.6.0";

const USAGE = `video-studio ${CLI_VERSION}: run video-studio-mcp tools from scripts.

Usage:
  video-studio tools                              List tools
  video-studio describe <tool>                    Show a tool's description and input schema
  video-studio call <tool> [json | @file.json]    Call any tool with JSON arguments
  video-studio projects                           List projects
  video-studio render <project_id> [--preset p] [--out file] [--start s] [--end s]
  video-studio deliver <project_id> <folder> [--preset p]
  video-studio demo <submission.json> [--deliver folder] [--preset p]
  video-studio artifacts <project_id> <manifest.json>
  video-studio import-otio <file.otio> [--name n]
  video-studio export-otio <project_id> [--out file]
  video-studio studio [--project id]              Open the visual editor; runs until Ctrl-C

Options:
  --server <path>   Server entry point (default: the installed video-studio-mcp)
  --quiet           No progress on stderr
  --no-wait         Return as soon as a job is queued

Configuration is the server's: video-studio.config.json in the current folder,
or VIDEO_STUDIO_* environment variables. Exit codes: 0 done, 1 tool or job
failed, 2 usage error, 130 cancelled.`;

class UsageError extends Error {}

interface Options {
  server?: string | undefined;
  quiet: boolean;
  wait: boolean;
}

type ToolResult = { data: Record<string, unknown>; isError: boolean; text: string };

function serverEntry(explicit?: string): string {
  if (explicit) return path.resolve(explicit);
  const require = createRequire(import.meta.url);
  return require.resolve("video-studio-mcp");
}

export class StudioCli {
  private client = new Client({ name: "video-studio-cli", version: CLI_VERSION });
  private activeJob: string | undefined;

  constructor(private readonly options: Options) {}

  async connect(): Promise<void> {
    await this.client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [serverEntry(this.options.server)],
        env: {
          ...getDefaultEnvironment(),
          // The server's start-up lines are noise here; an explicit level still wins.
          VIDEO_STUDIO_LOG_LEVEL: "warn",
          ...Object.fromEntries(Object.entries(process.env).filter(([k, v]) => k.startsWith("VIDEO_STUDIO_") && v !== undefined) as [string, string][])
        },
        cwd: process.cwd(),
        stderr: "inherit"
      })
    );
  }

  close(): Promise<void> {
    return this.client.close();
  }

  log(message: string): void {
    if (!this.options.quiet) process.stderr.write(`${message}\n`);
  }

  async call(name: string, args: Record<string, unknown> = {}): Promise<ToolResult> {
    const res = await this.client.callTool({ name, arguments: args });
    const content = (res.content ?? []) as Array<{ type: string; text?: string }>;
    const text = content.filter((c) => c.type === "text").map((c) => c.text ?? "").join("\n");
    return { data: (res.structuredContent as Record<string, unknown>) ?? {}, isError: Boolean(res.isError), text };
  }

  /** Call a tool; if it started a job, wait for the job to end (unless --no-wait). */
  async run(name: string, args: Record<string, unknown> = {}): Promise<ToolResult> {
    const first = await this.call(name, args);
    if (first.isError || !this.options.wait) return first;
    let record = first.data;
    const jobId = typeof record.job_id === "string" ? record.job_id : undefined;
    if (!jobId) return first;
    this.activeJob = jobId;
    let last = "";
    while (record.status === "queued" || record.status === "running") {
      const line = `${record.label ?? jobId}: ${record.status}${typeof record.progress === "number" ? ` ${Math.round(record.progress)}%` : ""}${record.message ? ` (${record.message})` : ""}`;
      if (line !== last) this.log(line);
      last = line;
      const next = await this.call("get_render_status", { job_id: jobId, wait_seconds: 20 });
      if (next.isError) return next;
      record = next.data;
    }
    this.activeJob = undefined;
    return { data: record, isError: record.status !== "succeeded", text: JSON.stringify(record) };
  }

  async cancelActive(): Promise<void> {
    if (this.activeJob) await this.call("cancel_render", { job_id: this.activeJob }).catch(() => undefined);
  }

  async listTools(): Promise<Array<{ name: string; title?: string; description?: string; inputSchema: unknown }>> {
    const out: Array<{ name: string; title?: string; description?: string; inputSchema: unknown }> = [];
    let cursor: string | undefined;
    do {
      const page = await this.client.listTools(cursor ? { cursor } : {});
      out.push(...(page.tools as typeof out));
      cursor = page.nextCursor;
    } while (cursor);
    return out;
  }
}

function jsonArgument(text: string | undefined): Record<string, unknown> {
  if (text === undefined) return {};
  const raw = text.startsWith("@") ? readFileSync(text.slice(1), "utf8") : text;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch (error) {
    throw new UsageError(`Arguments are not valid JSON: ${(error as Error).message}`);
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new UsageError("Arguments must be a JSON object.");
  return value as Record<string, unknown>;
}

const abs = (p: string) => path.resolve(p);

function need(positionals: string[], count: number, usage: string): string[] {
  if (positionals.length < count) throw new UsageError(`Usage: video-studio ${usage}`);
  return positionals;
}

export async function main(argv: string[]): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        server: { type: "string" },
        quiet: { type: "boolean", default: false },
        "no-wait": { type: "boolean", default: false },
        preset: { type: "string" },
        out: { type: "string" },
        start: { type: "string" },
        end: { type: "string" },
        name: { type: "string" },
        deliver: { type: "string" },
        project: { type: "string" },
        help: { type: "boolean", short: "h", default: false },
        version: { type: "boolean", short: "v", default: false }
      }
    });
  } catch (error) {
    process.stderr.write(`${(error as Error).message}\n\n${USAGE}\n`);
    return 2;
  }
  const { values, positionals } = parsed;
  if (values.version) {
    process.stdout.write(`${CLI_VERSION}\n`);
    return 0;
  }
  const [command, ...rest] = positionals;
  if (values.help || !command) {
    process.stdout.write(`${USAGE}\n`);
    return values.help ? 0 : 2;
  }

  const COMMANDS = ["tools", "describe", "call", "projects", "render", "deliver", "demo", "artifacts", "import-otio", "export-otio", "studio"];
  if (!COMMANDS.includes(command)) {
    process.stderr.write(`Unknown command "${command}".\n\n${USAGE}\n`);
    return 2;
  }
  const cli = new StudioCli({ server: values.server, quiet: values.quiet, wait: !values["no-wait"] });
  const print = (r: ToolResult): number => {
    if (r.isError) {
      process.stderr.write(`${r.text || JSON.stringify(r.data, null, 2)}\n`);
      return 1;
    }
    process.stdout.write(`${JSON.stringify(r.data, null, 2)}\n`);
    return 0;
  };
  let interrupted = false;
  let stopWaiting: (() => void) | undefined;
  const onSignal = () => {
    if (stopWaiting) return stopWaiting();
    interrupted = true;
    cli.log("Cancelling...");
    void cli.cancelActive().finally(() => cli.close().finally(() => process.exit(130)));
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);

  try {
    await cli.connect();
    const num = (v: string | undefined, label: string) => {
      if (v === undefined) return undefined;
      const n = Number(v);
      if (!Number.isFinite(n)) throw new UsageError(`${label} must be a number of seconds.`);
      return n;
    };
    switch (command) {
      case "tools": {
        for (const t of await cli.listTools()) process.stdout.write(`${t.name.padEnd(28)} ${t.title ?? ""}\n`);
        return 0;
      }
      case "describe": {
        const [tool] = need(rest, 1, "describe <tool>");
        const t = (await cli.listTools()).find((x) => x.name === tool);
        if (!t) throw new UsageError(`No tool named "${tool}". Run video-studio tools.`);
        process.stdout.write(`${JSON.stringify({ name: t.name, title: t.title, description: t.description, input_schema: t.inputSchema }, null, 2)}\n`);
        return 0;
      }
      case "call": {
        const [tool, json] = need(rest, 1, "call <tool> [json | @file.json]");
        return print(await cli.run(tool!, jsonArgument(json)));
      }
      case "projects":
        return print(await cli.run("list_projects"));
      case "render": {
        const [project] = need(rest, 1, "render <project_id> [--preset p] [--out file] [--start s] [--end s]");
        const start = num(values.start, "--start");
        const end = num(values.end, "--end");
        return print(
          await cli.run("render_video", {
            project_id: project,
            ...(values.preset ? { preset: values.preset } : {}),
            ...(values.out ? { output_path: abs(values.out) } : {}),
            ...(start !== undefined ? { start } : {}),
            ...(end !== undefined ? { end } : {})
          })
        );
      }
      case "deliver": {
        const [project, folder] = need(rest, 2, "deliver <project_id> <folder> [--preset p]");
        return print(await cli.run("deliver_project", { project_id: project, output_folder: abs(folder!), ...(values.preset ? { preset: values.preset } : {}) }));
      }
      case "demo": {
        const [submission] = need(rest, 1, "demo <submission.json> [--deliver folder] [--preset p]");
        const built = await cli.run("build_demo_project", { submission_path: abs(submission!), ...(values.name ? { name: values.name } : {}) });
        if (built.isError || !values.deliver) return print(built);
        const result = built.data.result as Record<string, unknown> | undefined;
        const projectId = result?.project_id;
        if (typeof projectId !== "string") return print({ ...built, isError: true });
        cli.log(`Built project ${projectId}; delivering...`);
        return print(await cli.run("deliver_project", { project_id: projectId, output_folder: abs(values.deliver), ...(values.preset ? { preset: values.preset } : {}) }));
      }
      case "artifacts": {
        const [project, manifest] = need(rest, 2, "artifacts <project_id> <manifest.json>");
        return print(await cli.run("import_artifacts", { project_id: project, manifest_path: abs(manifest!) }));
      }
      case "import-otio": {
        const [file] = need(rest, 1, "import-otio <file.otio> [--name n]");
        return print(await cli.run("import_timeline", { path: abs(file!), ...(values.name ? { name: values.name } : {}) }));
      }
      case "export-otio": {
        const [project] = need(rest, 1, "export-otio <project_id> [--out file]");
        return print(await cli.run("export_timeline", { project_id: project, format: "otio", ...(values.out ? { output_path: abs(values.out) } : {}) }));
      }
      case "studio": {
        const opened = await cli.call("open_studio", values.project ? { project_id: values.project } : {});
        if (opened.isError) return print(opened);
        process.stdout.write(`${String(opened.data.url)}\n`);
        if (opened.data.built === false && opened.data.note) cli.log(String(opened.data.note));
        cli.log("Open the address above in a browser on this computer; it carries a private token. Press Ctrl-C to stop the studio.");
        await new Promise<void>((resolve) => {
          stopWaiting = resolve;
        });
        cli.log("Stopping the studio.");
        return 0;
      }
      default:
        throw new UsageError(`Unknown command "${command}".\n\n${USAGE}`);
    }
  } catch (error) {
    if (interrupted) return 130;
    if (error instanceof UsageError) {
      process.stderr.write(`${error.message}\n`);
      return 2;
    }
    process.stderr.write(`${(error as Error).message}\n`);
    return 1;
  } finally {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    await cli.close().catch(() => undefined);
  }
}

const invoked = process.argv[1] ? path.resolve(process.argv[1]) : "";
if (invoked && (invoked === fileURLToPath(import.meta.url) || path.basename(invoked) === "video-studio")) {
  main(process.argv.slice(2)).then((code) => process.exit(code));
}
