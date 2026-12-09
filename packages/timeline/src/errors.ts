export type TimelineErrorCode =
  | "not_found"
  | "invalid_argument"
  | "overlap"
  | "locked"
  | "out_of_bounds"
  | "incompatible"
  | "conflict";

/** An editing operation that cannot be applied. `hint` says how to recover. */
export class TimelineError extends Error {
  constructor(
    readonly code: TimelineErrorCode,
    message: string,
    readonly hint?: string
  ) {
    super(message);
    this.name = "TimelineError";
  }
}
