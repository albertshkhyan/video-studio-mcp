import { rm, writeFile } from "node:fs/promises";
import * as z from "zod/v4";
import { StudioError } from "@video-studio/core";
import { renderProject } from "@video-studio/media-engine";
import type { VideoProject } from "@video-studio/project-schema";
import { projectDuration } from "@video-studio/timeline";
import { type CheckResult, type QaReport, buildReport, checkRenderedFile, checkTimeline, merge, reportToMarkdown } from "@video-studio/visual-qa";
import type { Studio } from "../studio.js";
import { Seconds, WaitSeconds, jobView, respond, waitForJob } from "../util.js";
import { ProjectId } from "./project.js";
import { PREVIEW_SETTINGS } from "./render.js";
import { EDIT, type ToolModule, outputPath, preflightAssets, refreshAssetStatus } from "./shared.js";

const MAX_LISTED = 80;

/** The report as a tool result: issues in snake_case, capped, with the saved file paths. */
function reportView(r: QaReport, files: { json: string; markdown: string }): Record<string, unknown> {
  return {
    project_id: r.projectId,
    revision: r.revision,
    verdict: r.verdict,
    counts: r.counts,
    issues: r.issues.slice(0, MAX_LISTED).map((i) => ({
      check: i.check,
      severity: i.severity,
      basis: i.basis,
      message: i.message,
      ...(i.suggestion ? { suggestion: i.suggestion } : {}),
      ...(i.at ? { at: i.at } : {}),
      ...(i.trackId ? { track_id: i.trackId } : {}),
      ...(i.clipId ? { clip_id: i.clipId } : {}),
      ...(i.cueId ? { cue_id: i.cueId } : {}),
      ...(i.assetId ? { asset_id: i.assetId } : {}),
      ...(i.expected ? { probably_intended: true } : {})
    })),
    ...(r.issues.length > MAX_LISTED ? { issues_truncated: `Showing ${MAX_LISTED} of ${r.issues.length}; all are in ${files.json}.` } : {}),
    checks_run: r.checksRun,
    checks_skipped: r.checksSkipped,
    ...(r.renderedFile ? { rendered_file: r.renderedFile } : {}),
    visual_review: { performed_by_server: false, ...(r.visualReview.frames ? { contact_sheet: r.visualReview.frames } : {}), note: r.visualReview.note },
    report_files: files,
    basis_legend: "project = read from the project; measured = measured on rendered media; heuristic = rule-of-thumb threshold."
  };
}

export const qaTools: ToolModule = (server, studio: Studio) => {
  const { jobs, ffmpeg, guard } = studio;

  async function save(project: VideoProject, report: QaReport) {
    const json = await outputPath(studio, project, { kind: "exports", baseName: `${project.name}-qa`, extension: "json" });
    const markdown = json.replace(/\.json$/, ".md");
    await writeFile(json, `${JSON.stringify(report, null, 1)}\n`);
    await writeFile(markdown, reportToMarkdown(report));
    return { json, markdown };
  }

  server.registerTool(
    "run_quality_check",
    {
      title: "Run quality check",
      description: `Check an edit for technical problems and write a report (JSON and Markdown).

Always (from the project, instant): missing media, black gaps, dead air, flash frames, upscaled or letterboxed clips, frame-rate conversion, doubled or out-of-sync audio of the same recording, over-long transitions, boosted gain, forgotten disabled/hidden/muted items, subtitle overlaps, timing, reading speed, overflow past the safe width or line limit, and safe-area placement.
With file_path (an export) or render: true (renders the timeline at full size with fast settings first), also measured on the rendered media: ffprobe validation, audio/video stream lengths, black, frozen and blurry stretches (marked "probably intended" where they match a gap, fade, dip to black or still image), clipping, true peak, loudness against the target, noise, silences, plus a contact sheet for visual review.

Each issue says its basis: project, measured or heuristic. The server never judges how the video looks: when a contact sheet is returned, look at it and report only what you see. A "technical_pass" verdict is not a creative sign-off.`,
      inputSchema: z.strictObject({
        project_id: ProjectId,
        file_path: z.string().max(4096).optional().describe("A rendered file of this project to measure (inside the allowed folders)"),
        render: z.boolean().default(false).describe("Render the timeline first and measure that"),
        starts_at: Seconds("With file_path: timeline time the file starts at").default(0),
        target_lufs: z.number().min(-40).max(-5).default(-14),
        true_peak_db: z.number().min(-9).max(0).default(-1),
        contact_sheet: z.boolean().default(true).describe("Return a 4x3 contact sheet of the rendered media"),
        wait_seconds: WaitSeconds
      }),
      annotations: EDIT
    },
    async (args, ctx) =>
      respond(async () => {
        if (args.file_path && args.render) throw new StudioError("invalid_input", "Give file_path or render: true, not both.");
        const { project } = await refreshAssetStatus(studio, args.project_id);
        const timeline = checkTimeline(project);
        if (!args.file_path && !args.render) {
          const report = buildReport({ projectId: project.id, projectName: project.name, revision: project.revision, result: timeline });
          return { data: { ...reportView(report, await save(project, report)), next_step: "For measured checks on the picture and sound, run again with render: true or file_path of an export." } };
        }
        let file: string;
        let temporary = false;
        if (args.file_path) {
          file = await guard.readableFile(args.file_path, "File to check");
        } else {
          await preflightAssets(studio, args.project_id);
          if (projectDuration(project) === 0) throw new StudioError("invalid_input", "The timeline is empty.");
          file = await outputPath(studio, project, { kind: "renders", baseName: `${project.name}-qa-render`, extension: "mp4" });
          temporary = true;
        }
        const sheet = args.contact_sheet ? await outputPath(studio, project, { kind: "frames", baseName: `${project.name}-qa-sheet`, extension: "jpg" }) : undefined;
        const job = jobs.submit(
          "render",
          `Quality check of ${project.name}`,
          async (jctx) => {
            try {
              if (temporary) {
                await renderProject(ffmpeg, {
                  project,
                  output: file,
                  settings: studio.config.hardwareAcceleration === "off" ? { ...PREVIEW_SETTINGS, hardware: "off" } : PREVIEW_SETTINGS,
                  signal: jctx.signal,
                  onProgress: (f) => jctx.progress(f * 0.5, "Rendering the timeline")
                });
              }
              const base = temporary ? 0.5 : 0;
              const media = await checkRenderedFile(ffmpeg, project, file, {
                startsAt: temporary ? 0 : args.starts_at,
                targetLufs: args.target_lufs,
                truePeakDb: args.true_peak_db,
                ...(sheet ? { contactSheetPath: sheet } : {}),
                signal: jctx.signal,
                onProgress: (f, m) => jctx.progress(base + f * (1 - base), m)
              });
              const result: CheckResult = merge(timeline, media);
              const report = buildReport({
                projectId: project.id,
                projectName: project.name,
                revision: project.revision,
                result,
                ...(temporary ? {} : { renderedFile: file }),
                ...(media.contactSheet ? { frames: media.contactSheet } : {})
              });
              return reportView(report, await save(project, report));
            } finally {
              if (temporary) await rm(file, { force: true });
            }
          },
          { projectId: project.id, params: { revision: project.revision, render: args.render, file: args.file_path ?? null } }
        );
        const record = await waitForJob(jobs, job.id, args.wait_seconds, ctx.mcpReq.signal);
        const sheetPath = (record.result as { visual_review?: { contact_sheet?: { path: string } } } | undefined)?.visual_review?.contact_sheet?.path;
        return { data: jobView(record), ...(sheetPath ? { images: [{ path: sheetPath }] } : {}) };
      })
  );
};
