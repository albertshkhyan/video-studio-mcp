import { spawn, type ChildProcess } from "node:child_process";
import { StudioError } from "./errors.js";

/** Children still running, so none outlives this process. */
const live = new Set<ChildProcess>();
let exitHookInstalled = false;

/** Number of subprocesses started by runProcess that have not exited yet. */
export function runningProcessCount(): number {
  return live.size;
}

/**
 * SIGKILL every subprocess still running. Runs on process exit, because a child that
 * ignores SIGTERM (FFmpeg stuck inside a filter graph) would otherwise be orphaned.
 */
export function killRunningProcesses(): number {
  let n = 0;
  for (const child of live) {
    try {
      if (child.kill("SIGKILL")) n++;
    } catch {
      // Already gone.
    }
  }
  live.clear();
  return n;
}

function track(child: ChildProcess): void {
  if (!exitHookInstalled) {
    exitHookInstalled = true;
    process.once("exit", killRunningProcesses);
  }
  live.add(child);
  child.once("close", () => live.delete(child));
  child.once("error", () => live.delete(child));
}

export interface RunOptions {
  timeoutMs: number;
  signal?: AbortSignal;
  /** Called for every complete stdout line (e.g. FFmpeg -progress output). */
  onStdoutLine?: (line: string) => void;
  onStderrLine?: (line: string) => void;
  /** Max stdout bytes kept in the result (default 32 MiB). */
  maxStdoutBytes?: number;
  /** Max trailing stderr bytes kept (default 256 KiB). */
  maxStderrBytes?: number;
  /** Exit codes treated as success (default [0]). */
  okCodes?: number[];
  /** Text written to the child's stdin (stdin is closed otherwise). */
  input?: string;
  /** Hint shown when the executable is not found. */
  missingHint?: string;
  /**
   * Receive stdout as raw bytes (e.g. PCM samples) instead of text. stdout is
   * then not collected in the result and onStdoutLine is not called.
   */
  onStdoutData?: (chunk: Buffer) => void;
  /** Extra environment variables for the child (added to the minimal environment). */
  env?: Record<string, string>;
}

export interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
  durationMs: number;
}

/**
 * Minimal environment for media subprocesses: no API keys or tokens from the
 * server's environment reach FFmpeg.
 */
function childEnv(): NodeJS.ProcessEnv {
  const keep = ["PATH", "HOME", "TMPDIR", "TEMP", "TMP", "LANG", "LC_ALL", "SystemRoot", "windir"];
  const env: NodeJS.ProcessEnv = {};
  for (const key of keep) if (process.env[key] !== undefined) env[key] = process.env[key];
  env.AV_LOG_FORCE_NOCOLOR = "1";
  return env;
}

function lineSplitter(onLine: ((line: string) => void) | undefined) {
  let buffer = "";
  return {
    push(chunk: string) {
      if (!onLine) return;
      buffer += chunk;
      let idx: number;
      while ((idx = buffer.search(/\r?\n|\r/)) >= 0) {
        const line = buffer.slice(0, idx);
        const sepLength = buffer[idx] === "\r" && buffer[idx + 1] === "\n" ? 2 : 1;
        buffer = buffer.slice(idx + sepLength);
        if (line.length > 0) onLine(line);
      }
    },
    flush() {
      if (onLine && buffer.length > 0) onLine(buffer);
      buffer = "";
    }
  };
}

/**
 * Run an executable with an argument array. Never uses a shell, so arguments
 * cannot inject commands. Enforces a timeout and honours cancellation.
 */
export function runProcess(command: string, args: readonly string[], options: RunOptions): Promise<RunResult> {
  const started = Date.now();
  const maxStdout = options.maxStdoutBytes ?? 32 * 1024 * 1024;
  const maxStderr = options.maxStderrBytes ?? 256 * 1024;
  const okCodes = options.okCodes ?? [0];

  return new Promise<RunResult>((resolve, reject) => {
    if (options.signal?.aborted) {
      reject(new StudioError("cancelled", "Cancelled before it started."));
      return;
    }
    let child;
    try {
      child = spawn(command, args, {
        shell: false,
        stdio: [options.input !== undefined ? "pipe" : "ignore", "pipe", "pipe"],
        env: { ...childEnv(), ...options.env },
        windowsHide: true
      });
    } catch (error) {
      reject(new StudioError("dependency_missing", `Could not start ${command}: ${(error as Error).message}`));
      return;
    }
    track(child);

    let stdout = "";
    let stdoutTruncated = false;
    let stderr = "";
    let settled = false;
    let killedFor: "timeout" | "cancelled" | undefined;
    let sinkError: unknown;
    const outLines = lineSplitter(options.onStdoutLine);
    const errLines = lineSplitter(options.onStderrLine);

    if (options.input !== undefined && child.stdin) {
      child.stdin.on("error", () => {
        // The child may exit before reading everything; its exit code reports the problem.
      });
      child.stdin.end(options.input, "utf8");
    }
    const childOut = child.stdout;
    const childErr = child.stderr;
    if (!childOut || !childErr) {
      child.kill("SIGKILL");
      reject(new StudioError("process_failed", `Could not open pipes to ${command}.`));
      return;
    }
    childErr.setEncoding("utf8");
    if (options.onStdoutData) {
      const sink = options.onStdoutData;
      childOut.on("data", (chunk: Buffer) => {
        try {
          sink(chunk);
        } catch (error) {
          kill("cancelled");
          sinkError = error;
        }
      });
    } else {
      childOut.setEncoding("utf8");
      childOut.on("data", (chunk: string) => {
        outLines.push(chunk);
        if (stdout.length + chunk.length <= maxStdout) stdout += chunk;
        else stdoutTruncated = true;
      });
    }
    childErr.on("data", (chunk: string) => {
      errLines.push(chunk);
      stderr += chunk;
      if (stderr.length > maxStderr) stderr = stderr.slice(stderr.length - maxStderr);
    });

    const kill = (reason: "timeout" | "cancelled") => {
      if (killedFor || settled) return;
      killedFor = reason;
      child.kill("SIGTERM");
      setTimeout(() => {
        if (!settled) child.kill("SIGKILL");
      }, 3000).unref();
    };
    const timer = setTimeout(() => kill("timeout"), options.timeoutMs);
    timer.unref();
    const onAbort = () => kill("cancelled");
    options.signal?.addEventListener("abort", onAbort, { once: true });

    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
      fn();
    };

    child.on("error", (error: NodeJS.ErrnoException) => {
      finish(() =>
        reject(
          error.code === "ENOENT"
            ? new StudioError("dependency_missing", `${command} was not found.`, options.missingHint ?? "Install it (macOS: brew install ffmpeg) or set ffmpegPath/ffprobePath in video-studio.config.json.")
            : new StudioError("process_failed", `${command} failed to start: ${error.message}`)
        )
      );
    });

    child.on("close", (code, signal) => {
      outLines.flush();
      errLines.flush();
      finish(() => {
        const durationMs = Date.now() - started;
        if (killedFor === "timeout") {
          reject(new StudioError("timeout", `${command} did not finish within ${Math.round(options.timeoutMs / 1000)} s and was stopped.`, "Raise the matching limit in video-studio.config.json, or work on a shorter range."));
          return;
        }
        if (sinkError) {
          reject(sinkError);
          return;
        }
        if (killedFor === "cancelled") {
          reject(new StudioError("cancelled", "The operation was cancelled."));
          return;
        }
        const exit = code ?? -1;
        if (!okCodes.includes(exit)) {
          const tail = stderr.trim().split(/\r?\n/).slice(-12).join("\n");
          reject(
            new StudioError("process_failed", `${command} exited with ${signal ? `signal ${signal}` : `code ${exit}`}.`, "See details.stderr for the tool's own message.", {
              stderr: tail
            })
          );
          return;
        }
        if (stdoutTruncated) stdout += "\n[truncated]";
        resolve({ code: exit, stdout, stderr, durationMs });
      });
    });
  });
}
