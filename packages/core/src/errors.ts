import { TimelineError } from "@video-studio/timeline";

export type StudioErrorCode =
  | "invalid_input"
  | "not_found"
  | "forbidden_path"
  | "dependency_missing"
  | "process_failed"
  | "timeout"
  | "cancelled"
  | "conflict"
  | "unsupported"
  | "io_error"
  | "stale_plan"
  | "locked"
  | "overlap"
  | "out_of_bounds";

/**
 * An error the agent can act on: `message` says what went wrong, `hint` says
 * what to do next. Never include secrets or file contents in either.
 */
export class StudioError extends Error {
  constructor(
    readonly code: StudioErrorCode,
    message: string,
    readonly hint?: string,
    readonly details?: Record<string, unknown>
  ) {
    super(message);
    this.name = "StudioError";
  }

  toJSON(): { code: StudioErrorCode; message: string; hint?: string; details?: Record<string, unknown> } {
    return {
      code: this.code,
      message: this.message,
      ...(this.hint ? { hint: this.hint } : {}),
      ...(this.details ? { details: this.details } : {})
    };
  }
}

const TIMELINE_CODES: Record<TimelineError["code"], StudioErrorCode> = {
  not_found: "not_found",
  invalid_argument: "invalid_input",
  overlap: "overlap",
  locked: "locked",
  out_of_bounds: "out_of_bounds",
  incompatible: "invalid_input",
  conflict: "conflict"
};

export function toStudioError(error: unknown): StudioError {
  if (error instanceof StudioError) return error;
  if (error instanceof TimelineError) return new StudioError(TIMELINE_CODES[error.code], error.message, error.hint);
  if (error instanceof Error && "code" in error && typeof (error as NodeJS.ErrnoException).code === "string") {
    const errno = error as NodeJS.ErrnoException;
    if (errno.code === "ENOENT") return new StudioError("not_found", "File or folder not found.", "Check the path; it must be absolute and exist.");
    if (errno.code === "EACCES" || errno.code === "EPERM") return new StudioError("io_error", "Permission denied by the operating system.");
    if (errno.code === "ENOSPC") return new StudioError("io_error", "The disk is full.", "Free space or point dataDir at another volume.");
  }
  const message = error instanceof Error ? error.message : String(error);
  return new StudioError("io_error", `Unexpected error: ${message.slice(0, 500)}`);
}
