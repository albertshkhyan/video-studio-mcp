#!/usr/bin/env node
/**
 * video-studio-mcp: a local-first MCP server for AI-driven video editing.
 *
 * stdout carries the MCP protocol; all logging goes to stderr.
 */
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { toStudioError } from "@video-studio/core";
import { createServerFactory } from "./server.js";
import { SERVER_VERSION, createStudio } from "./studio.js";

async function main(): Promise<void> {
  const studio = await createStudio();
  studio.logger.info("video-studio-mcp starting", {
    version: SERVER_VERSION,
    dataDir: studio.config.dataDir,
    allowedRoots: studio.config.allowedRoots,
    config: studio.config.source
  });
  serveStdio(createServerFactory(studio));

  let stopping = false;
  const shutdown = (reason: string) => {
    if (stopping) return;
    stopping = true;
    studio.logger.info(`${reason}; stopping.`);
    const active = () => studio.jobs.list({ limit: 500 }).filter((j) => j.status === "running" || j.status === "queued");
    for (const job of active()) studio.jobs.cancel(job.id);
    // Give cancelled jobs a moment to stop their processes and remove partial files.
    // Whatever is still running at exit is killed (see killRunningProcesses).
    const deadline = Date.now() + 4000;
    const waitThenExit = () => {
      if (active().length > 0 && Date.now() < deadline) {
        setTimeout(waitThenExit, 100);
        return;
      }
      void Promise.all([studio.jobs.flush(), studio.hub.flush()]).finally(() => process.exit(0));
    };
    waitThenExit();
    setTimeout(() => process.exit(0), 6000).unref();
  };
  process.on("SIGINT", () => shutdown("Received SIGINT"));
  process.on("SIGTERM", () => shutdown("Received SIGTERM"));
  // When the client closes our input (the MCP stdio way to end a session), jobs already
  // running finish, bounded by their own timeouts, so a render started with `--no-wait`
  // still produces its file and job record. Then the server exits.
  let draining = false;
  const drain = () => {
    if (draining || stopping) return;
    draining = true;
    studio.logger.info("Client closed the connection; exiting once running jobs end.");
    const check = () => {
      if (stopping) return;
      if (studio.jobs.list({ limit: 500 }).some((j) => j.status === "running" || j.status === "queued")) {
        setTimeout(check, 250);
        return;
      }
      void Promise.all([studio.jobs.flush(), studio.hub.flush()]).finally(() => process.exit(0));
    };
    check();
  };
  process.stdin.once("end", drain);
  process.stdin.once("close", drain);
}

main().catch((error: unknown) => {
  const e = toStudioError(error);
  process.stderr.write(`video-studio-mcp failed to start: ${e.message}${e.hint ? `\nHint: ${e.hint}` : ""}\n`);
  process.exit(1);
});
