import { rm } from "node:fs/promises";
import * as z from "zod/v4";
import { StudioError } from "@video-studio/core";
import { type AudioQualityReport, analyzeAudioQuality, probeMedia, renderProject } from "@video-studio/media-engine";
import { getEffectDefinition } from "@video-studio/project-schema";
import { applyEffect, projectDuration, requireAsset, requireClip, updateEffect } from "@video-studio/timeline";
import { ExpectedRevision, Seconds, WaitSeconds, checkRevision, jobView, respond, sec, ticks, waitForJob } from "../util.js";
import { projectHeader } from "../views.js";
import { ProjectId } from "./project.js";
import { EDIT, type ToolModule, outputPath, preflightAssets, requireOnline } from "./shared.js";

interface QaSource {
  label: string;
  path: string;
  sampleRate: number;
  channels: number;
  /** Where the analysed audio starts, in the time base the report uses. */
  offsetSeconds: number;
  timeBase: string;
  start?: number;
  duration?: number;
  cleanup?: () => Promise<void>;
}

function shift(report: AudioQualityReport, offset: number): AudioQualityReport {
  if (offset === 0) return report;
  const r = (x: number) => Math.round((x + offset) * 100) / 100;
  return { ...report, issues: report.issues.map((i) => (i.at ? { ...i, at: i.at.map((s) => ({ start: r(s.start), end: r(s.end) })) } : i)) };
}

export const audioTools: ToolModule = (server, studio) => {
  const { store, jobs, ffmpeg, guard } = studio;

  server.registerTool(
    "audio_quality_report",
    {
      title: "Audio quality report",
      description: `Measure the audio of an asset, the timeline mix, or a rendered file and list problems: clipping (sample runs at full scale), true peak over the limit, integrated loudness off target, high noise floor, DC offset, one-sided or unbalanced channels, long silences, inconsistent level (loudness range) and sections much louder or quieter than the rest.

Source: asset_id (optionally source_start/source_end), timeline: true (the edited mix, rendered to a temporary WAV), or file_path (e.g. an export).
The numbers are measurements (EBU R128 via FFmpeg ebur128, sample statistics on decoded PCM); the issue thresholds are conventions, adjustable with the targets. Typical targets: -14 LUFS / -1 dBTP for YouTube and social, -16 LUFS for podcasts, -23 LUFS / -1 dBTP for EBU broadcast.`,
      inputSchema: z.strictObject({
        project_id: ProjectId,
        asset_id: z.string().max(64).optional().describe("Analyse this asset's audio"),
        source_start: Seconds("With asset_id: start in source seconds").optional(),
        source_end: Seconds("With asset_id: end in source seconds").optional(),
        timeline: z.boolean().default(false).describe("Analyse the timeline's audio mix"),
        start: Seconds("With timeline: range start (timeline seconds)").optional(),
        end: Seconds("With timeline: range end (timeline seconds)").optional(),
        file_path: z.string().max(4096).optional().describe("Analyse a media file inside the allowed folders"),
        target_lufs: z.number().min(-40).max(-5).default(-14).describe("Integrated loudness target"),
        true_peak_db: z.number().min(-9).max(0).default(-1).describe("Highest allowed true peak (dBTP)"),
        silence_db: z.number().min(-90).max(-20).default(-50).describe("Level below which audio counts as silence"),
        min_silence_seconds: z.number().min(0.2).max(60).default(2).describe("Report silences at least this long"),
        wait_seconds: WaitSeconds
      }),
      annotations: EDIT
    },
    async (args, ctx) =>
      respond(async () => {
        const chosen = [args.asset_id !== undefined, args.timeline, args.file_path !== undefined].filter(Boolean).length;
        if (chosen !== 1) throw new StudioError("invalid_input", "Choose exactly one source: asset_id, timeline: true or file_path.");
        const project = await store.load(args.project_id);
        let source: QaSource;
        if (args.asset_id) {
          const asset = requireOnline(requireAsset(project, args.asset_id));
          if (!asset.media.hasAudio) throw new StudioError("unsupported", `"${asset.name}" has no audio.`);
          const stream = asset.media.streams.find((s) => s.type === "audio");
          const start = args.source_start ?? 0;
          if (args.source_end !== undefined && args.source_end <= start) throw new StudioError("invalid_input", "source_end must be after source_start.");
          source = {
            label: asset.name,
            path: asset.path,
            sampleRate: stream?.sampleRate ?? 48000,
            channels: stream?.channels ?? 2,
            offsetSeconds: start,
            timeBase: "source seconds of the asset",
            ...(start > 0 ? { start } : {}),
            ...(args.source_end !== undefined ? { duration: args.source_end - start } : {})
          };
        } else if (args.file_path) {
          const real = await guard.readableFile(args.file_path, "Audio file");
          const { media } = await probeMedia(ffmpeg, real, ctx.mcpReq.signal);
          const stream = media.streams.find((s) => s.type === "audio");
          if (!stream) throw new StudioError("unsupported", "The file has no audio stream.");
          source = { label: real, path: real, sampleRate: stream.sampleRate ?? 48000, channels: stream.channels ?? 2, offsetSeconds: 0, timeBase: "seconds of the file" };
        } else {
          const checked = await preflightAssets(studio, args.project_id);
          const total = projectDuration(checked);
          if (total === 0) throw new StudioError("invalid_input", "The timeline is empty.");
          const start = args.start ?? 0;
          const end = args.end ?? sec(total);
          if (end <= start) throw new StudioError("invalid_input", "end must be after start.");
          const wav = await outputPath(studio, checked, { kind: "audio", baseName: `${checked.name}-qa-mix`, extension: "wav" });
          source = {
            label: `timeline mix of ${checked.name} (revision ${checked.revision})`,
            path: wav,
            sampleRate: checked.settings.sampleRate,
            channels: 2,
            offsetSeconds: start,
            timeBase: "timeline seconds",
            cleanup: () => rm(wav, { force: true })
          };
          const mixStart = ticks(start);
          const mixEnd = ticks(end);
          const job = jobs.submit(
            "analysis",
            `Audio QA of ${source.label}`,
            async (jctx) => {
              try {
                await renderProject(ffmpeg, {
                  project: checked,
                  output: wav,
                  settings: { container: "wav", audioCodec: "pcm_s16le", quality: 0, audioBitrateKbps: 1536, hardware: "off" },
                  range: { start: mixStart, end: mixEnd },
                  signal: jctx.signal,
                  onProgress: (f) => jctx.progress(f * 0.4, "Mixing the timeline audio")
                });
                return await runReport(source, jctx.signal, (f) => jctx.progress(0.4 + f * 0.6, "Measuring"));
              } finally {
                await source.cleanup?.();
              }
            },
            { projectId: args.project_id, params: { source: "timeline", start, end } }
          );
          return { data: jobView(await waitForJob(jobs, job.id, args.wait_seconds, ctx.mcpReq.signal)) };
        }
        const fixed = source;
        const job = jobs.submit("analysis", `Audio QA of ${fixed.label}`, (jctx) => runReport(fixed, jctx.signal, (f) => jctx.progress(f, "Measuring")), {
          projectId: args.project_id,
          params: { source: args.asset_id ? "asset" : "file", ...(args.asset_id ? { assetId: args.asset_id } : {}) }
        });
        return { data: jobView(await waitForJob(jobs, job.id, args.wait_seconds, ctx.mcpReq.signal)) };

        async function runReport(s: QaSource, signal: AbortSignal, onProgress: (f: number) => void): Promise<Record<string, unknown>> {
          const report = shift(
            await analyzeAudioQuality(
              ffmpeg,
              s.path,
              {
                sampleRate: s.sampleRate,
                channels: s.channels,
                ...(s.start !== undefined ? { start: ticks(s.start) } : {}),
                ...(s.duration !== undefined ? { duration: ticks(s.duration) } : {}),
                targetLufs: args.target_lufs,
                truePeakDb: args.true_peak_db,
                silenceDb: args.silence_db,
                minSilenceSeconds: args.min_silence_seconds
              },
              { signal, onProgress }
            ),
            s.offsetSeconds
          );
          const errors = report.issues.filter((i) => i.severity === "error").length;
          const warnings = report.issues.filter((i) => i.severity === "warning").length;
          return {
            source: s.label,
            times_are: s.timeBase,
            duration_seconds: Math.round(report.durationSeconds * 100) / 100,
            verdict: errors ? "problems" : warnings ? "check" : "ok",
            targets: { integrated_lufs: args.target_lufs, true_peak_dbtp: args.true_peak_db },
            measured: report.measured,
            notes: {
              noiseFloorDbfs: "Median level in pauses (runs of 0.3 s or more at least 15 dB below the typical level, digital silence excluded). Without such pauses noiseFloorReliable is false, the value is just the quietest 10% of the content, and no noise issue is raised.",
              samplePeakDbfs: "Per channel. Clipping counts runs of 3+ samples at full scale; a peak at 0 dBFS alone is not clipping."
            },
            issues: report.issues,
            provenance: "measured: FFmpeg ebur128 loudness and PCM sample statistics. Issue thresholds are conventions (heuristic). This is a technical check, not a listening test."
          };
        }
      })
  );

  server.registerTool(
    "enhance_audio",
    {
      title: "Enhance voice audio",
      description: `Clean up speech on a clip in one undoable edit: high-pass rumble filter, FFT noise reduction, presence EQ, de-essing, compression and a peak limiter (the voice_enhance effect). strength 0–1 scales all of it. If the clip already has voice_enhance, it is updated instead of added twice.
For music or effects use apply_effect with equalizer, compressor, limiter, high_pass or audio_denoise. Check the result by listening (render_segment) and with audio_quality_report.`,
      inputSchema: z.strictObject({
        project_id: ProjectId,
        clip_id: z.string().min(1).max(64),
        strength: z.number().min(0).max(1).default(0.5).describe("0 = gentle, 1 = strong"),
        expected_revision: ExpectedRevision
      }),
      annotations: EDIT
    },
    async ({ project_id, clip_id, strength, expected_revision }) =>
      respond(async () => {
        const caps = await ffmpeg.capabilities();
        const needed = (getEffectDefinition("voice_enhance")?.requirements.ffmpegFilters ?? []).filter((f) => !caps.filters.has(f));
        if (needed.length) throw new StudioError("dependency_missing", `This FFmpeg build lacks ${needed.join(", ")}.`, "Install a full FFmpeg build.");
        const out = await store.mutate(project_id, "Enhance voice", (draft, tools) => {
          checkRevision(draft, expected_revision);
          const { clip } = requireClip(draft, clip_id);
          const asset = draft.assets.find((a) => a.id === clip.assetId);
          if (!asset?.media.hasAudio) throw new StudioError("unsupported", `Clip ${clip_id} has no audio.`);
          const existing = clip.effects.find((e) => e.type === "voice_enhance");
          return existing ? { effect: updateEffect(draft, clip_id, existing.id, { params: { strength }, enabled: true }), updated: true } : { effect: applyEffect(draft, tools.ctx, clip_id, "voice_enhance", { strength }), updated: false };
        });
        return {
          data: {
            ...projectHeader(out.project),
            clip_id,
            effect_id: out.result.effect.id,
            action: out.result.updated ? "updated existing voice_enhance" : "added voice_enhance",
            params: out.result.effect.params,
            next_step: "Listen with render_segment, and compare audio_quality_report before and after (asset vs timeline)."
          }
        };
      })
  );
};
