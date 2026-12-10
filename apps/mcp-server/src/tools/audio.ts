import { rm } from "node:fs/promises";
import * as z from "zod/v4";
import { StudioError } from "@video-studio/core";
import { type AudioQualityReport, type GainDecision, analyzeAudioQuality, dbToGain, gainToDb, loudnessGain, probeMedia, renderProject } from "@video-studio/media-engine";
import { type Clip, getEffectDefinition } from "@video-studio/project-schema";
import { applyEffect, findClip, projectDuration, requireAsset, requireClip, requireTrack, updateEffect } from "@video-studio/timeline";
import { type ClipLevel, audibleClips, measureClipLevels, trackLevel } from "../levels.js";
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

  server.registerTool(
    "normalize_audio",
    {
      title: "Normalize audio levels",
      description: `Measure the audio of clips (EBU R128 integrated loudness and true peak, on the original media) and set gain so they play at a loudness target, as one undoable edit. Nothing is rendered and no media changes.
mode "clips": each clip's volume brings that clip to the target (consistent dialogue across takes). mode "tracks": one track volume brings the whole track to the target and keeps the balance between its clips.
The gain never pushes the true peak above true_peak_db and never boosts by more than max_gain_db; the result says which limit applied. Clips shorter than 1 s, silent clips and offline media are left alone and listed. Volume keyframes (ducking, fades) still apply on top. dry_run: only report. For the export's overall loudness use render_video settings.loudness; to balance tracks against each other use mix_audio.`,
      inputSchema: z.strictObject({
        project_id: ProjectId,
        mode: z.enum(["clips", "tracks"]).default("clips"),
        track_ids: z.array(z.string().min(1).max(64)).min(1).max(64).optional().describe("Tracks to normalise (default: every unmuted video and audio track)"),
        clip_ids: z.array(z.string().min(1).max(64)).min(1).max(500).optional().describe("mode clips: only these clips"),
        target_lufs: z.number().min(-40).max(-5).default(-16).describe("-16 LUFS suits online video and podcasts, -23/-24 broadcast"),
        true_peak_db: z.number().min(-9).max(0).default(-1),
        max_gain_db: z.number().min(0).max(18).default(12),
        dry_run: z.boolean().default(false),
        expected_revision: ExpectedRevision,
        wait_seconds: WaitSeconds
      }),
      annotations: EDIT
    },
    async (args, ctx) =>
      respond(async () => {
        const project = await store.load(args.project_id);
        checkRevision(project, args.expected_revision);
        if (args.clip_ids && args.mode !== "clips") throw new StudioError("invalid_input", 'clip_ids only works with mode "clips".');
        const trackSet = args.track_ids ? new Set(args.track_ids) : undefined;
        for (const id of trackSet ?? []) {
          if (requireTrack(project, id).kind === "subtitle") throw new StudioError("invalid_input", `Track ${id} is a subtitle track.`);
        }
        let targets = audibleClips(project, trackSet);
        if (args.clip_ids) {
          for (const id of args.clip_ids) requireClip(project, id);
          const want = new Set(args.clip_ids);
          targets = audibleClips(project, new Set(project.tracks.map((t) => t.id))).filter((c) => want.has(c.clip.id));
        }
        if (targets.length === 0) throw new StudioError("not_found", "No audible clips to normalise.", "Check that the clips are enabled, have audio and are on unmuted tracks (or name the tracks).");
        const job = jobs.submit(
          "analysis",
          `Normalize audio (${targets.length} clip(s), ${args.target_lufs} LUFS)`,
          async (jctx) => {
            const levels = await measureClipLevels(studio, project, targets, { signal: jctx.signal, onProgress: (f, m) => jctx.progress(f * 0.9, m) });
            const skipped: Array<{ clip_id?: string; track_id?: string; reason: string }> = levels.flatMap((l) => (l.ok ? [] : [{ clip_id: l.clipId, reason: l.reason }]));
            const limits = { targetLufs: args.target_lufs, ceilingDbtp: args.true_peak_db, maxGainDb: args.max_gain_db };
            type Change = { id: string; trackId: string; from: number; to: number; measuredLufs: number; decision: GainDecision; fingerprint: string };
            const changes: Change[] = [];
            const tracks = new Map(project.tracks.map((t) => [t.id, t]));
            const clipKey = (c: Clip) => `${c.assetId}:${c.sourceIn}:${c.duration}:${c.speed.num}/${c.speed.den}`;
            if (args.mode === "clips") {
              const clips = new Map(targets.map((t) => [t.clip.id, t.clip]));
              for (const l of levels) {
                if (!l.ok) continue;
                const track = tracks.get(l.trackId)!;
                const clip = clips.get(l.clipId)!;
                const trackDb = gainToDb(track.volume);
                if (!Number.isFinite(trackDb)) {
                  skipped.push({ clip_id: l.clipId, reason: "its track volume is 0" });
                  continue;
                }
                const decision = loudnessGain({ ...limits, measuredLufs: l.lufs + trackDb, truePeakDbtp: l.peak === null ? null : l.peak + trackDb });
                changes.push({ id: clip.id, trackId: track.id, from: clip.volume, to: Math.min(8, dbToGain(decision.gainDb)), measuredLufs: l.lufs, decision, fingerprint: clipKey(clip) });
              }
            } else {
              for (const track of new Set(targets.map((t) => t.track))) {
                const level = trackLevel(track, levels, 0);
                if (level.lufs === null) {
                  skipped.push({ track_id: track.id, reason: "no clip on it could be measured" });
                  continue;
                }
                const decision = loudnessGain({ ...limits, measuredLufs: level.lufs, truePeakDbtp: level.peak });
                const fingerprint = track.clips.map(clipKey).join("|") + `|${track.clips.map((c) => c.volume).join(",")}`;
                changes.push({ id: track.id, trackId: track.id, from: track.volume, to: Math.min(8, dbToGain(decision.gainDb)), measuredLufs: level.lufs, decision, fingerprint });
              }
            }
            jctx.progress(0.95, "Setting levels");
            let header = projectHeader(project);
            const warnings: string[] = [];
            if (!args.dry_run && changes.length) {
              const out = await store.mutate(project.id, `Normalize audio to ${args.target_lufs} LUFS (${args.mode})`, (draft, tools) => {
                let applied = 0;
                for (const c of changes) {
                  if (args.mode === "clips") {
                    const found = findClip(draft, c.id);
                    if (!found || clipKey(found.clip) !== c.fingerprint) {
                      tools.warn(`Clip ${c.id} changed while it was measured; its level was not set.`);
                      continue;
                    }
                    found.clip.volume = c.to;
                  } else {
                    const track = draft.tracks.find((t) => t.id === c.id);
                    if (!track || track.clips.map(clipKey).join("|") + `|${track.clips.map((x) => x.volume).join(",")}` !== c.fingerprint) {
                      tools.warn(`Track ${c.id} changed while it was measured; its level was not set.`);
                      continue;
                    }
                    track.volume = c.to;
                  }
                  applied++;
                }
                if (applied === 0) throw new StudioError("conflict", "Everything changed while it was measured; nothing was set.", "Run normalize_audio again.");
              });
              header = projectHeader(out.project);
              warnings.push(...out.warnings);
            }
            const round = (x: number) => Math.round(x * 100) / 100;
            return {
              ...header,
              mode: args.mode,
              target_lufs: args.target_lufs,
              true_peak_db: args.true_peak_db,
              applied: !args.dry_run && changes.length > 0,
              [args.mode === "clips" ? "clips" : "tracks"]: changes.map((c) => ({
                [args.mode === "clips" ? "clip_id" : "track_id"]: c.id,
                ...(args.mode === "clips" ? { track_id: c.trackId } : {}),
                measured_lufs: round(c.measuredLufs),
                gain_db: c.decision.gainDb,
                volume: { from: round(c.from), to: round(c.to) },
                limited_by: c.decision.limitedBy,
                result_lufs: c.decision.resultLufs,
                result_true_peak_db: c.decision.resultPeakDbtp
              })),
              ...(skipped.length ? { skipped: skipped.slice(0, 100) } : {}),
              ...(warnings.length ? { warnings } : {}),
              provenance: "measured (EBU R128 via FFmpeg ebur128); results are predictions from the measured numbers, before volume keyframes",
              next_step: args.dry_run
                ? "Run again without dry_run to set these levels."
                : "Check the mix with audio_quality_report (timeline: true) and listen with render_segment; undo reverts."
            };
          },
          { projectId: project.id, params: { mode: args.mode, target_lufs: args.target_lufs, clips: targets.length } }
        );
        return { data: jobView(await waitForJob(jobs, job.id, args.wait_seconds, ctx.mcpReq.signal)) };
      })
  );

  server.registerTool(
    "mix_audio",
    {
      title: "Mix audio tracks",
      description: `Set the balance between tracks in one undoable edit: track level in dB, a measured loudness target per track, or a level relative to another track (e.g. music 12 LU under dialogue), plus mute and solo. Per track give at most one of gain_db, target_lufs or relative_to.
Targets are measured (EBU R128 on each clip's original media, clip volumes included, volume keyframes not) and capped so the track's true peak stays under true_peak_db; measuring runs as a job. Explicit gain_db, mute and solo apply at once.
The timeline mixes all audible tracks on render. For a mixdown file use render_video with preset audio_wav or audio_mp3 (settings.loudness sets the master loudness), and audio_quality_report with timeline: true to check it.
Example: {tracks: [{track_id: <dialogue>, target_lufs: -16}, {track_id: <music>, relative_to: {track_id: <dialogue>, offset_lu: -12}}]}.`,
      inputSchema: z.strictObject({
        project_id: ProjectId,
        tracks: z
          .array(
            z.strictObject({
              track_id: z.string().min(1).max(64),
              gain_db: z.number().min(-60).max(18).optional().describe("Track level in dB, 0 = unity"),
              target_lufs: z.number().min(-60).max(-5).optional().describe("Level so the track measures this loudness"),
              relative_to: z
                .strictObject({ track_id: z.string().min(1).max(64), offset_lu: z.number().min(-40).max(10) })
                .optional()
                .describe("Level this many LU from another track's loudness (after that track's own change)"),
              muted: z.boolean().optional(),
              solo: z.boolean().optional()
            })
          )
          .min(1)
          .max(64),
        true_peak_db: z.number().min(-9).max(0).default(-1),
        dry_run: z.boolean().default(false),
        expected_revision: ExpectedRevision,
        wait_seconds: WaitSeconds
      }),
      annotations: EDIT
    },
    async (args, ctx) =>
      respond(async () => {
        const project = await store.load(args.project_id);
        checkRevision(project, args.expected_revision);
        const byId = new Map(args.tracks.map((t) => [t.track_id, t]));
        if (byId.size !== args.tracks.length) throw new StudioError("invalid_input", "A track is listed twice.");
        for (const t of args.tracks) {
          const track = requireTrack(project, t.track_id);
          if (track.kind === "subtitle") throw new StudioError("invalid_input", `Track "${track.name}" is a subtitle track and has no audio.`);
          if ([t.gain_db, t.target_lufs, t.relative_to].filter((x) => x !== undefined).length > 1) {
            throw new StudioError("invalid_input", `Track "${track.name}": give only one of gain_db, target_lufs or relative_to.`);
          }
          if (t.relative_to) {
            if (t.relative_to.track_id === t.track_id) throw new StudioError("invalid_input", "A track cannot be relative to itself.");
            if (requireTrack(project, t.relative_to.track_id).kind === "subtitle") throw new StudioError("invalid_input", "relative_to must name a video or audio track.");
            if (byId.get(t.relative_to.track_id)?.relative_to) throw new StudioError("invalid_input", `Track "${track.name}" is relative to a track that is itself relative; point both at the same reference.`);
          }
        }
        const measured = new Set(args.tracks.flatMap((t) => (t.target_lufs !== undefined ? [t.track_id] : t.relative_to ? [t.track_id, t.relative_to.track_id] : [])));

        const plan = (levels: readonly ClipLevel[] | undefined) => {
          const gains = new Map<string, number>();
          const notes = new Map<string, { estimated_lufs: number | null; estimated_true_peak_db: number | null; limited_by?: string }>();
          const levelOf = (trackId: string, gainDb?: number) => trackLevel(project.tracks.find((t) => t.id === trackId)!, levels ?? [], gainDb);
          const decide = (t: (typeof args.tracks)[number], targetLufs: number) => {
            const level = levelOf(t.track_id, 0);
            if (level.lufs === null) throw new StudioError("not_found", `Nothing on track ${t.track_id} could be measured (no audible clips of 1 s or more).`);
            const d = loudnessGain({ measuredLufs: level.lufs, truePeakDbtp: level.peak, targetLufs, ceilingDbtp: args.true_peak_db, maxGainDb: 18 });
            gains.set(t.track_id, d.gainDb);
            notes.set(t.track_id, { estimated_lufs: d.resultLufs, estimated_true_peak_db: d.resultPeakDbtp, limited_by: d.limitedBy });
          };
          for (const t of args.tracks) {
            if (t.gain_db !== undefined) gains.set(t.track_id, t.gain_db);
            else if (t.target_lufs !== undefined) decide(t, t.target_lufs);
          }
          for (const t of args.tracks) {
            if (!t.relative_to) continue;
            const ref = levelOf(t.relative_to.track_id, gains.get(t.relative_to.track_id));
            if (ref.lufs === null) throw new StudioError("not_found", `Nothing on the reference track ${t.relative_to.track_id} could be measured.`);
            decide(t, ref.lufs + t.relative_to.offset_lu);
          }
          return { gains, notes };
        };

        const apply = async (levels: readonly ClipLevel[] | undefined) => {
          const { gains, notes } = plan(levels);
          const before = new Map(project.tracks.map((t) => [t.id, { volume: t.volume, muted: t.muted, solo: t.solo }]));
          let header = projectHeader(project);
          const warnings: string[] = [];
          let after = before;
          if (!args.dry_run) {
            const out = await store.mutate(project.id, `Mix audio (${args.tracks.length} track(s))`, (draft) => {
              for (const t of args.tracks) {
                const track = requireTrack(draft, t.track_id);
                const gain = gains.get(t.track_id);
                if (gain !== undefined) track.volume = Math.min(8, dbToGain(gain));
                if (t.muted !== undefined) track.muted = t.muted;
                if (t.solo !== undefined) track.solo = t.solo;
              }
            });
            header = projectHeader(out.project);
            warnings.push(...out.warnings);
            after = new Map(out.project.tracks.map((t) => [t.id, { volume: t.volume, muted: t.muted, solo: t.solo }]));
          }
          const db = (v: number) => (v > 0 ? Math.round(gainToDb(v) * 10) / 10 : "-inf");
          const soloed = [...after.values()].some((s) => s.solo);
          if (soloed) warnings.push("A track is soloed: only soloed tracks are heard until solo is turned off.");
          return {
            ...header,
            applied: !args.dry_run,
            tracks: args.tracks.map((t) => {
              const b = before.get(t.track_id)!;
              const a = args.dry_run ? { ...b, volume: gains.has(t.track_id) ? dbToGain(gains.get(t.track_id)!) : b.volume, muted: t.muted ?? b.muted, solo: t.solo ?? b.solo } : after.get(t.track_id)!;
              return {
                track_id: t.track_id,
                name: project.tracks.find((x) => x.id === t.track_id)!.name,
                level_db: { from: db(b.volume), to: db(a.volume) },
                muted: a.muted,
                solo: a.solo,
                ...(notes.get(t.track_id) ?? {})
              };
            }),
            ...(warnings.length ? { warnings } : {}),
            ...(measured.size ? { provenance: "measured (EBU R128); loudness after the change is an estimate from per-clip measurements, before volume keyframes" } : {}),
            next_step: args.dry_run
              ? "Run again without dry_run to set these levels."
              : "Check with audio_quality_report (timeline: true); export a mixdown with render_video preset audio_wav or audio_mp3; undo reverts."
          };
        };

        if (measured.size === 0) return { data: await apply(undefined) };
        const clips = audibleClips(project, measured);
        const job = jobs.submit(
          "analysis",
          `Mix audio (measuring ${measured.size} track(s))`,
          async (jctx) => apply(await measureClipLevels(studio, project, clips, { signal: jctx.signal, onProgress: (f, m) => jctx.progress(f * 0.9, m) })),
          { projectId: project.id, params: { tracks: args.tracks.length } }
        );
        return { data: jobView(await waitForJob(jobs, job.id, args.wait_seconds, ctx.mcpReq.signal)) };
      })
  );
};
