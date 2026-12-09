import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { CallToolResult } from "@modelcontextprotocol/server";
import { type JobManager, type JobRecord, StudioError, toStudioError } from "@video-studio/core";
import { PlanError } from "@video-studio/edit-planner";
import {
  type Rational,
  type Ticks,
  type VideoProject,
  TICKS_PER_SECOND,
  parseRational,
  rationalFromNumber,
  rationalToNumber,
  secondsToTicks
} from "@video-studio/project-schema";
import * as z from "zod/v4";

/** Responses stay under this many characters; bigger data is offered as a resource or file. */
export const CHARACTER_LIMIT = 25_000;
const MAX_INLINE_IMAGE_BYTES = 1_500_000;

export interface ImageRef {
  path: string;
  mimeType?: string;
}

export interface Payload {
  data: Record<string, unknown>;
  /** Images to attach inline so the agent can actually look at frames. */
  images?: ImageRef[];
}

// ---------------------------------------------------------------------------
// Results and errors

function mimeFor(file: string): string {
  const ext = path.extname(file).toLowerCase();
  return ext === ".png" ? "image/png" : "image/jpeg";
}

export function errorResult(error: unknown): CallToolResult {
  const studio = error instanceof PlanError ? new StudioError("invalid_input", error.message, error.hint) : toStudioError(error);
  const body = studio.toJSON();
  const lines = [`Error (${body.code}): ${body.message}`];
  if (body.hint) lines.push(`Hint: ${body.hint}`);
  if (body.details) lines.push(`Details: ${JSON.stringify(body.details).slice(0, 2000)}`);
  return { isError: true, content: [{ type: "text", text: lines.join("\n") }] };
}

/**
 * Run a tool body and shape its result: structured data plus the same data as
 * JSON text, and optional inline images. Every failure becomes a tool error
 * with a code, a message and a hint the agent can act on.
 */
export async function respond(work: () => Promise<Payload>): Promise<CallToolResult> {
  let payload: Payload;
  try {
    payload = await work();
  } catch (error) {
    return errorResult(error);
  }
  let text = JSON.stringify(payload.data, null, 1);
  if (text.length > CHARACTER_LIMIT) text = JSON.stringify(payload.data);
  const content: CallToolResult["content"] = [{ type: "text", text }];
  const skipped: string[] = [];
  for (const image of payload.images ?? []) {
    try {
      const info = await stat(image.path);
      if (info.size > MAX_INLINE_IMAGE_BYTES) {
        skipped.push(`${image.path} (${Math.round(info.size / 1024)} KiB, too large to inline)`);
        continue;
      }
      content.push({ type: "image", data: (await readFile(image.path)).toString("base64"), mimeType: image.mimeType ?? mimeFor(image.path) });
    } catch {
      skipped.push(`${image.path} (unreadable)`);
    }
  }
  if (skipped.length) content.push({ type: "text", text: `Images not attached: ${skipped.join("; ")}. Open the files directly.` });
  return { content, structuredContent: payload.data };
}

// ---------------------------------------------------------------------------
// Time: agents speak seconds, the engine speaks integer ticks.

export const Seconds = (description: string) => z.number().min(0).max(7 * 24 * 3600).describe(`${description} (seconds)`);
export const SignedSeconds = (description: string) => z.number().min(-7 * 24 * 3600).max(7 * 24 * 3600).describe(`${description} (seconds, may be negative)`);

export const ticks = (seconds: number): Ticks => secondsToTicks(seconds);

/** A signed offset (e.g. slip/slide deltas) in ticks. */
export const signedTicks = (seconds: number): number => Math.round(seconds * TICKS_PER_SECOND);

/** Seconds rounded to the microsecond, for display. */
export const sec = (t: Ticks): number => Math.round((t / TICKS_PER_SECOND) * 1e6) / 1e6;

export function parseFrameRate(input: string | number): Rational {
  const r = typeof input === "number" ? rationalFromNumber(input) : parseRational(input.trim()) ?? (Number.isFinite(Number(input)) ? rationalFromNumber(Number(input)) : undefined);
  if (!r || r.num <= 0 || r.den <= 0) throw new StudioError("invalid_input", `Frame rate "${input}" is not valid.`, 'Use a number like 30 or 29.97, or a fraction like "30000/1001".');
  const fps = rationalToNumber(r);
  if (fps < 1 || fps > 240) throw new StudioError("invalid_input", `Frame rate ${fps} is outside 1..240.`);
  return r;
}

export const rateText = (r: Rational): string => (r.den === 1 ? String(r.num) : `${r.num}/${r.den} (${rationalToNumber(r).toFixed(3)})`);

// ---------------------------------------------------------------------------
// Misc

/** Source media of a project: render outputs may never overwrite these. */
export const protectedPaths = (project: VideoProject): ReadonlySet<string> => new Set(project.assets.map((a) => a.path));

export function slug(text: string): string {
  return (
    text
      .normalize("NFKD")
      .replace(/[^\w\s-]/g, "")
      .trim()
      .replace(/[\s_]+/g, "-")
      .toLowerCase()
      .slice(0, 48) || "project"
  );
}

export const stamp = (): string => new Date().toISOString().replace(/[-:]/g, "").replace(/\..+$/, "");

/** Throw a conflict when the caller's view of the project is out of date. */
export function checkRevision(project: VideoProject, expected: number | undefined): void {
  if (expected !== undefined && project.revision !== expected) {
    throw new StudioError(
      "conflict",
      `Project is at revision ${project.revision}, but the edit expected revision ${expected}.`,
      "Someone else changed the project. Call get_timeline, re-check, and retry with the new revision."
    );
  }
}

export const ExpectedRevision = z
  .number()
  .int()
  .min(0)
  .optional()
  .describe("Optional optimistic-lock guard: the edit fails if the project revision differs");

export const WaitSeconds = z
  .number()
  .min(0)
  .max(55)
  .default(45)
  .describe("Seconds to wait for the job to finish before returning its job_id. 0 returns immediately; poll get_render_status");

/** Wait up to `seconds` for a job; returns its record either way. */
export async function waitForJob(jobs: JobManager, id: string, seconds: number, signal?: AbortSignal): Promise<JobRecord> {
  if (seconds > 0) {
    const timer = sleep(seconds * 1000, undefined, signal ? { signal } : {}).catch(() => undefined);
    await Promise.race([jobs.wait(id), timer]);
  }
  return jobs.require(id);
}

export function jobView(job: JobRecord): Record<string, unknown> {
  return {
    job_id: job.id,
    kind: job.kind,
    label: job.label,
    status: job.status,
    progress: job.progress === null ? null : Math.round(job.progress * 1000) / 10,
    ...(job.message ? { message: job.message } : {}),
    ...(job.projectId ? { project_id: job.projectId } : {}),
    created_at: job.createdAt,
    ...(job.startedAt ? { started_at: job.startedAt } : {}),
    ...(job.finishedAt ? { finished_at: job.finishedAt } : {}),
    ...(job.error ? { error: job.error } : {}),
    ...(job.result !== undefined ? { result: job.result } : {}),
    ...(job.status === "queued" || job.status === "running" ? { next_step: `Call get_render_status with job_id "${job.id}" to follow progress.` } : {})
  };
}
