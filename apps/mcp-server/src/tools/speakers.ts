import * as z from "zod/v4";
import { assignSpeakers, cleanText, speakerSummary } from "@video-studio/ai-analysis";
import { StudioError } from "@video-studio/core";
import type { AnalysisResult, Transcript } from "@video-studio/project-schema";
import { diarize } from "@video-studio/sherpa-onnx";
import { randomId, requireAsset } from "@video-studio/timeline";
import { engineStatus } from "../engines.js";
import type { Studio } from "../studio.js";
import { Seconds, WaitSeconds, jobView, respond, sec, ticks, waitForJob } from "../util.js";
import { ProjectId } from "./project.js";
import { EDIT, type ToolModule, requireOnline } from "./shared.js";

const AssetId = z.string().min(1).max(64).describe('Asset id, e.g. "asset_ab12cd34ef56"');
const AnalysisId = z.string().min(1).max(64).describe('A speakers analysis id, e.g. "analysis_ab12cd34ef56"');

/** Words this close to a turn (but outside it) still take its speaker. */
const REACH_SECONDS = 0.5;
/** A transcript is labelled only if the analysed range covers it (with this much slack). */
const RANGE_SLACK_SECONDS = 1;

const NOTE =
  "Speaker labels are a model's interpretation (provenance ai_interpretation): voices that sound alike can be merged and one voice can be split. Check a few turns before cutting by speaker. Labels say nothing about who the people are; name them with rename_speakers.";

/** Put a speakers analysis on a transcript; undefined if the analysis does not cover it. */
function labelTranscript(transcript: Transcript, analysis: AnalysisResult): { transcript: Transcript; splits: number; labelledWords: number; inferredWords: number } | undefined {
  const slack = ticks(RANGE_SLACK_SECONDS);
  const range = { start: Number(analysis.parameters.range_start ?? 0), end: Number(analysis.parameters.range_end ?? Number.MAX_SAFE_INTEGER) };
  if (transcript.range.start < range.start - slack || transcript.range.end > range.end + slack) return undefined;
  const turns = analysis.segments.map((s) => ({ start: s.start, end: s.end, speaker: s.label ?? "speaker", confidence: s.confidence }));
  const out = assignSpeakers(transcript.segments, turns, { reach: ticks(REACH_SECONDS), newId: () => randomId("seg") });
  return { transcript: { ...transcript, segments: out.segments, speakerAnalysisId: analysis.id }, splits: out.splits, labelledWords: out.labelledWords, inferredWords: out.inferredWords };
}

function summaryView(analysis: AnalysisResult) {
  return speakerSummary(analysis.segments.map((s) => ({ start: s.start, end: s.end, speaker: s.label ?? "speaker", confidence: s.confidence }))).map((s) => ({
    speaker: s.speaker,
    seconds: sec(s.total),
    turns: s.turns,
    first_at: sec(s.first),
    confidence: Math.round(s.confidence * 100) / 100
  }));
}

export const speakerTools: ToolModule = (server, studio: Studio) => {
  const { store, jobs, ffmpeg, config } = studio;

  server.registerTool(
    "detect_speakers",
    {
      title: "Detect speakers (diarization)",
      description: `Find who speaks when in an asset's audio with the optional sherpa-onnx engine (local; a segmentation and a speaker-embedding model you configure). Runs as a job and stores a "speakers" analysis: turns with source times, a label per voice (speaker_00, speaker_01, ...) and a confidence. With label_transcripts (default) the asset's transcripts get a speaker on every word and segment, and segments are split where the speaker changes, so get_transcript, search_transcript (speaker filter), generate_subtitles (VTT voice tags, ASS names) and keep_segments plans can use them.

Give num_speakers when you know it; otherwise threshold decides (larger means fewer speakers). ${NOTE}
Example: {project_id, asset_id, num_speakers: 2}. Next: rename_speakers {analysis_id, names: {speaker_00: "Anna"}}.`,
      inputSchema: z.strictObject({
        project_id: ProjectId,
        asset_id: AssetId,
        num_speakers: z.number().int().min(1).max(20).optional().describe("Known number of speakers"),
        threshold: z.number().min(0.05).max(2).optional().describe("Clustering threshold when num_speakers is unknown (default 0.5; larger = fewer speakers)"),
        min_turn_seconds: z.number().min(0).max(5).default(0.3).describe("Shorter turns are dropped"),
        merge_gap_seconds: z.number().min(0).max(5).default(0.5).describe("Turns of one speaker closer than this are merged"),
        start: Seconds("Source range start").optional(),
        end: Seconds("Source range end").optional(),
        label_transcripts: z.boolean().default(true).describe("Put the speakers on this asset's transcripts"),
        wait_seconds: WaitSeconds
      }),
      annotations: EDIT
    },
    async (args, ctx) =>
      respond(async () => {
        if (args.num_speakers !== undefined && args.threshold !== undefined) throw new StudioError("invalid_input", "Give num_speakers or threshold, not both.");
        const status = (await engineStatus(studio)).diarization;
        if (!status.available) throw new StudioError("dependency_missing", `Speaker detection is not available: ${status.reason}`, status.hint);
        const project = await store.load(args.project_id);
        const asset = requireOnline(requireAsset(project, args.asset_id));
        if (!asset.media.hasAudio) throw new StudioError("unsupported", `"${asset.name}" has no audio.`);
        const start = args.start !== undefined ? ticks(args.start) : 0;
        const end = args.end !== undefined ? Math.min(ticks(args.end), asset.media.durationTicks) : asset.media.durationTicks;
        if (end <= start) throw new StudioError("invalid_input", "end must be after start, inside the asset.", `The asset is ${sec(asset.media.durationTicks)} s long.`);
        const job = jobs.submit(
          "analysis",
          `Detect speakers in ${asset.name}`,
          async (jctx) => {
            const result = await diarize(ffmpeg, config.engines.diarization, asset, {
              ...(args.num_speakers ? { numSpeakers: args.num_speakers } : {}),
              ...(args.threshold !== undefined ? { threshold: args.threshold } : {}),
              minTurnSeconds: args.min_turn_seconds,
              mergeGapSeconds: args.merge_gap_seconds,
              start,
              end,
              signal: jctx.signal,
              onProgress: (f) => jctx.progress(f * 0.95)
            });
            const models = status.models.map((m) => `${m.role}: ${m.file} (${m.license})`).join("; ");
            const analysis: AnalysisResult = {
              id: randomId("analysis"),
              projectId: project.id,
              assetId: asset.id,
              kind: "speakers",
              provenance: "ai_interpretation",
              createdAt: new Date().toISOString(),
              parameters: { ...result.parameters, range_start: start, range_end: end },
              tool: { name: "sherpa-onnx", version: `${result.engine.segmentation_model} + ${result.engine.embedding_model}`.slice(0, 200) },
              segments: result.turns.map((t) => ({ start: t.start, end: t.end, confidence: t.confidence, label: t.speaker })),
              summary: { speakers: new Set(result.turns.map((t) => t.speaker)).size, turns: result.turns.length, models: models.slice(0, 500), note: "Speaker turns from a model; labels are not identities." }
            };
            await store.saveAnalysis(analysis);
            const labelled: Array<Record<string, unknown>> = [];
            const skipped: Array<Record<string, unknown>> = [];
            if (args.label_transcripts && result.turns.length) {
              jctx.progress(0.96, "Labelling transcripts");
              for (const t of await store.listTranscripts(project.id, { assetId: asset.id })) {
                const out = labelTranscript(t, analysis);
                if (!out) {
                  skipped.push({ transcript_id: t.id, reason: "It covers audio outside the analysed range." });
                  continue;
                }
                await store.saveTranscript(out.transcript);
                labelled.push({ transcript_id: t.id, segments_split: out.splits, words_labelled: out.labelledWords, words_inferred: out.inferredWords });
              }
            }
            return {
              analysis_id: analysis.id,
              asset_id: asset.id,
              provenance: "ai_interpretation",
              range: { start: sec(start), end: sec(end) },
              speakers: summaryView(analysis),
              turns: result.turns.slice(0, 40).map((t) => ({ start: sec(t.start), end: sec(t.end), speaker: t.speaker, confidence: t.confidence })),
              ...(result.turns.length > 40 ? { turns_truncated: `Showing 40 of ${result.turns.length}; get_analysis ${analysis.id} for all.` } : {}),
              ...(result.turns.length === 0 ? { warning: "No speech turns were found. Check that the asset has speech, or lower min_turn_seconds." } : {}),
              ...(args.label_transcripts ? { transcripts_labelled: labelled, ...(skipped.length ? { transcripts_skipped: skipped } : {}) } : {}),
              models: status.models,
              note: NOTE,
              next_step: "Name the speakers with rename_speakers, then generate_subtitles (cues carry the names) or search_transcript with speaker."
            };
          },
          { projectId: project.id, params: { asset_id: asset.id, kind: "speakers" } }
        );
        return { data: jobView(await waitForJob(jobs, job.id, args.wait_seconds, ctx.mcpReq.signal)) };
      })
  );

  server.registerTool(
    "rename_speakers",
    {
      title: "Rename speakers",
      description: `Give the speakers of a speakers analysis names (or merge two labels into one name, when the engine split one person). The analysis and every transcript labelled from it are updated; existing caption tracks keep their old names until generate_subtitles is run again. Names are stored as untrusted text. Example: {analysis_id, names: {speaker_00: "Anna", speaker_01: "Ben", speaker_02: "Ben"}}.`,
      inputSchema: z.strictObject({
        project_id: ProjectId,
        analysis_id: AnalysisId,
        names: z
          .record(z.string().min(1).max(128), z.string().min(1).max(64))
          .refine((r) => Object.keys(r).length >= 1 && Object.keys(r).length <= 50, "Give between 1 and 50 names.")
          .describe("Current label -> new name")
      }),
      annotations: EDIT
    },
    async (args) =>
      respond(async () => {
        const analysis = await store.getAnalysis(args.project_id, args.analysis_id);
        if (analysis.kind !== "speakers") throw new StudioError("invalid_input", `Analysis ${analysis.id} is a ${analysis.kind} analysis, not speakers.`, "Use the analysis_id detect_speakers returned.");
        const labels = new Set(analysis.segments.map((s) => s.label ?? ""));
        const names = new Map<string, string>();
        for (const [from, to] of Object.entries(args.names)) {
          if (!labels.has(from)) throw new StudioError("not_found", `No speaker "${from}" in this analysis.`, `Speakers: ${[...labels].join(", ")}.`);
          const clean = cleanText(to, 64).replace(/\s+/g, " ");
          if (!clean) throw new StudioError("invalid_input", `The name for "${from}" is empty.`);
          names.set(from, clean);
        }
        const rename = (label: string | undefined) => (label !== undefined && names.has(label) ? names.get(label)! : label);
        const updated: AnalysisResult = { ...analysis, segments: analysis.segments.map((s) => ({ ...s, ...(s.label !== undefined ? { label: rename(s.label)! } : {}) })) };
        updated.summary = { ...analysis.summary, speakers: new Set(updated.segments.map((s) => s.label)).size };
        await store.saveAnalysis(updated);
        const transcripts: string[] = [];
        for (const t of await store.listTranscripts(args.project_id, { assetId: analysis.assetId })) {
          if (t.speakerAnalysisId !== analysis.id) continue;
          await store.saveTranscript({
            ...t,
            segments: t.segments.map((s) => {
              const speaker = rename(s.speaker);
              return { ...s, ...(speaker ? { speaker } : {}), words: s.words.map((w) => ({ ...w, ...(w.speaker ? { speaker: rename(w.speaker)! } : {}) })) };
            })
          });
          transcripts.push(t.id);
        }
        return {
          data: {
            analysis_id: analysis.id,
            renamed: Object.fromEntries(names),
            speakers: summaryView(updated),
            transcripts_updated: transcripts,
            next_step: "Run generate_subtitles again (with track_id to refill a caption track) so cues carry the new names."
          }
        };
      })
  );
};
