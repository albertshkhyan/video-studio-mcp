import type { CheckResult, QaIssue, Severity } from "./types.js";

export interface QaReport {
  projectId: string;
  projectName: string;
  revision: number;
  createdAt: string;
  /** fail: errors found. review: warnings to look at. technical_pass: no errors or warnings in the checks that ran. */
  verdict: "fail" | "review" | "technical_pass";
  counts: Record<Severity, number>;
  checksRun: string[];
  checksSkipped: Array<{ check: string; reason: string }>;
  issues: QaIssue[];
  renderedFile?: string;
  visualReview: {
    performedByServer: false;
    frames?: { path: string; times: number[] };
    note: string;
  };
}

const ORDER: Record<Severity, number> = { error: 0, warning: 1, info: 2 };

export function buildReport(input: { projectId: string; projectName: string; revision: number; result: CheckResult; renderedFile?: string; frames?: { path: string; times: number[] }; now?: string }): QaReport {
  const issues = [...input.result.issues].sort((a, b) => ORDER[a.severity] - ORDER[b.severity] || (a.at?.start ?? -1) - (b.at?.start ?? -1));
  const counts = { error: 0, warning: 0, info: 0 } as Record<Severity, number>;
  for (const i of issues) counts[i.severity]++;
  return {
    projectId: input.projectId,
    projectName: input.projectName,
    revision: input.revision,
    createdAt: input.now ?? new Date().toISOString(),
    verdict: counts.error ? "fail" : counts.warning ? "review" : "technical_pass",
    counts,
    checksRun: [...new Set(input.result.checksRun)],
    checksSkipped: input.result.checksSkipped,
    issues,
    ...(input.renderedFile ? { renderedFile: input.renderedFile } : {}),
    visualReview: {
      performedByServer: false,
      ...(input.frames ? { frames: input.frames } : {}),
      note: input.frames
        ? "The server did not judge how the video looks. The contact sheet is for a person or a vision-capable agent to inspect; report only what was actually seen."
        : "No frames were rendered, so nothing about the look of the video was checked. Render a preview (render: true) or inspect frames with render_frame."
    }
  };
}

const fmt = (x: number) => {
  const m = Math.floor(x / 60);
  return `${m}:${(x - m * 60).toFixed(2).padStart(5, "0")}`;
};

/** Human-readable report. Text from the project (names, cues) is quoted, never interpreted. */
export function reportToMarkdown(r: QaReport): string {
  const lines: string[] = [];
  const verdict = { fail: "FAIL: errors to fix", review: "REVIEW: warnings to check", technical_pass: "Technical checks passed" }[r.verdict];
  lines.push(`# Quality report: ${r.projectName.replace(/[#*_`[\]<>]/g, "")}`, "");
  lines.push(`- Project: \`${r.projectId}\`, revision ${r.revision}`, `- Created: ${r.createdAt}`, `- Verdict: **${verdict}** (${r.counts.error} errors, ${r.counts.warning} warnings, ${r.counts.info} notes)`);
  if (r.renderedFile) lines.push(`- Rendered file checked: \`${r.renderedFile}\``);
  lines.push("");
  for (const sev of ["error", "warning", "info"] as const) {
    const list = r.issues.filter((i) => i.severity === sev);
    if (!list.length) continue;
    lines.push(`## ${sev === "error" ? "Errors" : sev === "warning" ? "Warnings" : "Notes"}`, "");
    for (const i of list) {
      const when = i.at ? ` [${fmt(i.at.start)}–${fmt(i.at.end)}]` : "";
      lines.push(`- **${i.check}**${when} (${i.basis}${i.expected ? ", probably intended" : ""}): ${i.message}${i.suggestion ? `\n  - Fix: ${i.suggestion}` : ""}`);
    }
    lines.push("");
  }
  lines.push("## Coverage", "", `Checks run: ${r.checksRun.join(", ")}.`);
  if (r.checksSkipped.length) lines.push("", "Not run:", ...r.checksSkipped.map((c) => `- ${c.check}: ${c.reason}`));
  lines.push("", "## Visual review", "", r.visualReview.note);
  if (r.visualReview.frames) lines.push("", `Contact sheet: \`${r.visualReview.frames.path}\` (frames at ${r.visualReview.frames.times.map(fmt).join(", ")}).`);
  lines.push("", "_basis: project = read from the project; measured = measured on rendered media; heuristic = rule-of-thumb threshold._", "");
  return lines.join("\n");
}
