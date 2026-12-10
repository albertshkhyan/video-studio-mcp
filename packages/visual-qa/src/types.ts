export type Severity = "error" | "warning" | "info";

/**
 * One finding. `basis` says how it was established:
 * - project: read from the project itself (a gap is a gap);
 * - measured: measured on rendered media by FFmpeg;
 * - heuristic: a rule of thumb over project data or measurements (thresholds are conventions).
 */
export interface QaIssue {
  check: string;
  severity: Severity;
  basis: "project" | "measured" | "heuristic";
  message: string;
  suggestion?: string;
  /** Timeline seconds. */
  at?: { start: number; end: number };
  trackId?: string;
  clipId?: string;
  cueId?: string;
  assetId?: string;
  /** True when the finding is probably intended (e.g. black during a dip to black). */
  expected?: boolean;
}

export interface CheckResult {
  issues: QaIssue[];
  checksRun: string[];
  checksSkipped: Array<{ check: string; reason: string }>;
}

export const emptyResult = (): CheckResult => ({ issues: [], checksRun: [], checksSkipped: [] });

export function merge(...parts: CheckResult[]): CheckResult {
  return {
    issues: parts.flatMap((p) => p.issues),
    checksRun: parts.flatMap((p) => p.checksRun),
    checksSkipped: parts.flatMap((p) => p.checksSkipped)
  };
}
