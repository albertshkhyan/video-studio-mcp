import path from "node:path";
import * as z from "zod/v4";
import { StudioError, ensureDir, toStudioError } from "@video-studio/core";
import { buildAsset } from "@video-studio/media-engine";
import { requireVoice, synthesize } from "@video-studio/piper";
import type { Asset, Ticks, VideoProject } from "@video-studio/project-schema";
import { type EditTools, addClip, applyDucking, createTrack, randomId, requireTrack, sourceRangeToTimeline } from "@video-studio/timeline";
import { engineStatus } from "../engines.js";
import type { Studio } from "../studio.js";
import { ExpectedRevision, Seconds, WaitSeconds, checkRevision, jobView, respond, sec, slug, stamp, ticks, waitForJob } from "../util.js";
import { projectHeader } from "../views.js";
import { ProjectId } from "./project.js";
import { EDIT, READ_ONLY, type ToolModule } from "./shared.js";

const NARRATION_NOTE =
  "Narration is synthetic speech from locally configured Piper voice models only. Voice cloning or imitating a real person is not supported. Disclose synthetic voices where platforms require it.";

export const voiceTools: ToolModule = (server, studio) => {
  const { store, jobs, ffmpeg, config } = studio;

  server.registerTool(
    "list_voices",
    {
      title: "List narration voices",
      description: `Text-to-speech voices configured for Piper (optional engine), with language and the licence recorded for each voice model, and whether narration works on this machine. ${NARRATION_NOTE}`,
      inputSchema: z.strictObject({}),
      annotations: READ_ONLY
    },
    async () =>
      respond(async () => {
        const { narration } = await engineStatus(studio);
        return { data: { ...narration, note: NARRATION_NOTE } };
      })
  );

  server.registerTool(
    "generate_narration",
    {
      title: "Generate narration",
      description: `Speak script segments with a Piper voice, import the audio as assets (the voice licence is recorded on each) and place them on a narration audio track. Runs as a job.

Each segment starts at its own "at" (timeline seconds) or gap_seconds after the previous one (the first at start_at). speed changes pace without changing pitch; audio is normalised to loudness_lufs.
Then: apply_audio_ducking to lower music under the narration. ${NARRATION_NOTE}`,
      inputSchema: z.strictObject({
        project_id: ProjectId,
        voice_id: z.string().min(1).max(64).describe("From list_voices"),
        segments: z
          .array(z.strictObject({ text: z.string().min(1).max(5000), at: Seconds("Timeline start of this segment").optional() }))
          .min(1)
          .max(100)
          .describe("Script segments, in order"),
        speed: z.number().min(0.5).max(2).default(1),
        start_at: Seconds("Timeline start of the first segment without its own at").default(0),
        gap_seconds: z.number().min(0).max(30).default(0.4).describe("Pause between consecutive segments placed one after another"),
        loudness_lufs: z.number().min(-30).max(-10).default(-16),
        track_id: z.string().max(64).optional().describe("Audio track for the narration (default: a track named Narration, created if needed)"),
        place: z.boolean().default(true).describe("false: only import the audio, do not add clips"),
        mode: z.enum(["fail", "overwrite", "insert"]).default("fail").describe("What happens if a segment would overlap a clip on the track"),
        wait_seconds: WaitSeconds
      }),
      annotations: EDIT
    },
    async (args, ctx) =>
      respond(async () => {
        const status = (await engineStatus(studio)).narration;
        if (!status.binary_found) throw new StudioError("dependency_missing", `Narration is not available: ${status.reason}`, status.hint);
        const voice = requireVoice(config.engines.piper, args.voice_id);
        const project = await store.load(args.project_id);
        if (args.track_id) {
          const t = requireTrack(project, args.track_id);
          if (t.kind !== "audio") throw new StudioError("invalid_input", `Track "${t.name}" is not an audio track.`);
        }
        const job = jobs.submit(
          "media",
          `Narration (${voice.id}, ${args.segments.length} segment(s))`,
          async (jctx) => {
            const dir = await ensureDir(store.artifactDir(project.id, "audio"));
            const now = new Date().toISOString();
            const assets: Asset[] = [];
            for (const [i, seg] of args.segments.entries()) {
              jctx.progress(i / args.segments.length, `Speaking segment ${i + 1} of ${args.segments.length}`);
              const file = path.join(dir, `narration-${slug(voice.id)}-${stamp()}-${String(i + 1).padStart(3, "0")}-${randomId("f", 6).slice(2)}.wav`);
              await synthesize(ffmpeg, config.engines.piper, voice.id, seg.text, file, { speed: args.speed, loudnessLufs: args.loudness_lufs, signal: jctx.signal });
              assets.push(
                await buildAsset(
                  ffmpeg,
                  file,
                  {
                    id: randomId("asset"),
                    now,
                    name: `Narration ${i + 1}: ${seg.text.slice(0, 60)}`,
                    maxBytes: config.limits.maxImportBytes,
                    license: {
                      spdx: voice.license,
                      ...(voice.attribution ? { attribution: voice.attribution } : {}),
                      notes: `Synthetic speech generated locally with Piper voice "${voice.id}" (${path.basename(voice.model)}). The voice model licence applies.`
                    }
                  },
                  jctx.signal
                )
              );
            }
            jctx.progress(0.95, "Placing narration");
            // Import first, as its own edit, so the audio is kept even if placement is refused.
            await store.mutate(project.id, `Import narration (${assets.length} segment(s))`, (draft) => {
              draft.assets.push(...assets);
            });
            const place = (draft: VideoProject, tools: EditTools) => {
              if (!args.place) return { trackId: undefined, clips: [] as Array<{ clipId: string; assetId: string; start: Ticks; end: Ticks }> };
              const track = args.track_id
                ? requireTrack(draft, args.track_id)
                : draft.tracks.find((t) => t.kind === "audio" && t.name === "Narration") ?? createTrack(draft, tools.ctx, { kind: "audio", name: "Narration" });
              const clips: Array<{ clipId: string; assetId: string; start: Ticks; end: Ticks }> = [];
              let cursor = ticks(args.start_at);
              for (const [i, asset] of assets.entries()) {
                const at = args.segments[i]!.at;
                const start = at !== undefined ? ticks(at) : cursor;
                const clip = addClip(draft, tools, { trackId: track.id, assetId: asset.id, start, mode: args.mode, name: `Narration ${i + 1}` });
                clips.push({ clipId: clip.id, assetId: asset.id, start: clip.start, end: clip.start + clip.duration });
                cursor = clip.start + clip.duration + ticks(args.gap_seconds);
              }
              return { trackId: track.id, clips };
            };
            let out;
            try {
              out = await store.mutate(project.id, `Place narration (${assets.length} segment(s))`, place);
            } catch (error) {
              const e = toStudioError(error);
              throw new StudioError(
                e.code,
                `${e.message} The narration audio was imported as ${assets.map((a) => a.id).join(", ")} but not placed.`,
                "Place those assets with add_clip, or undo the import and retry with other times or mode overwrite/insert."
              );
            }
            return {
              ...projectHeader(out.project),
              voice: { id: voice.id, license: voice.license, ...(voice.attribution ? { attribution: voice.attribution } : {}) },
              ...(out.result.trackId ? { track_id: out.result.trackId } : {}),
              segments: assets.map((a, i) => ({
                asset_id: a.id,
                duration_seconds: sec(a.media.durationTicks),
                path: a.path,
                ...(out.result.clips[i] ? { clip_id: out.result.clips[i]!.clipId, start: sec(out.result.clips[i]!.start), end: sec(out.result.clips[i]!.end) } : {})
              })),
              ...(out.warnings.length ? { warnings: out.warnings } : {}),
              note: NARRATION_NOTE
            };
          },
          { projectId: project.id, params: { voice: voice.id, segments: args.segments.length } }
        );
        const record = await waitForJob(jobs, job.id, args.wait_seconds, ctx.mcpReq.signal);
        return { data: jobView(record) };
      })
  );

  server.registerTool(
    "apply_audio_ducking",
    {
      title: "Apply audio ducking",
      description: `Lower a track (usually music) while another track speaks, with volume keyframes (undoable, editable with add_keyframe).

trigger: "clips" ducks wherever the trigger track has enabled clips (e.g. a narration track); "speech" uses the transcripts of the trigger track's media so only spoken parts duck (run transcribe_audio first); "ranges" uses the given timeline ranges.
duck_db is the reduction while ducked (-12 dB is typical); attack/release are the fade times. Example: {track_id: <music>, trigger_track_id: <narration>, duck_db: -14}.`,
      inputSchema: z.strictObject({
        project_id: ProjectId,
        track_id: z.string().min(1).max(64).describe("Track to lower (music bed)"),
        trigger: z.enum(["clips", "speech", "ranges"]).default("clips"),
        trigger_track_id: z.string().max(64).optional().describe("Track whose clips/speech trigger ducking (clips/speech)"),
        ranges: z.array(z.strictObject({ start: Seconds("Start"), end: Seconds("End") })).max(2000).optional().describe("Timeline ranges (trigger ranges)"),
        duck_db: z.number().min(-40).max(-1).default(-12),
        attack_seconds: z.number().min(0).max(5).default(0.3),
        release_seconds: z.number().min(0).max(10).default(0.6),
        replace: z.boolean().default(false).describe("Replace existing volume keyframes on the ducked clips"),
        expected_revision: ExpectedRevision
      }),
      annotations: EDIT
    },
    async (args) =>
      respond(async () => {
        const transcripts = args.trigger === "speech" ? await studio.store.listTranscripts(args.project_id, { latestPerAsset: true }) : [];
        const out = await store.mutate(args.project_id, `Duck audio (${args.duck_db} dB)`, (draft, tools) => {
          checkRevision(draft, args.expected_revision);
          let ranges: Array<{ start: Ticks; end: Ticks }>;
          if (args.trigger === "ranges") {
            if (!args.ranges?.length) throw new StudioError("invalid_input", 'trigger "ranges" needs ranges.');
            ranges = args.ranges.map((r) => ({ start: ticks(r.start), end: ticks(r.end) }));
          } else {
            if (!args.trigger_track_id) throw new StudioError("invalid_input", `trigger "${args.trigger}" needs trigger_track_id.`);
            if (args.trigger_track_id === args.track_id) throw new StudioError("invalid_input", "A track cannot duck itself.");
            const trigger = requireTrack(draft, args.trigger_track_id);
            if (trigger.kind === "subtitle") throw new StudioError("invalid_input", "The trigger must be a video or audio track.");
            const audible = trigger.clips.filter((c) => c.enabled && c.audioEnabled !== false && c.volume > 0);
            if (args.trigger === "clips") {
              ranges = audible.map((c) => ({ start: c.start, end: c.start + c.duration }));
            } else {
              const onTrack = transcripts.filter((t) => audible.some((c) => c.assetId === t.assetId));
              if (onTrack.length === 0) throw new StudioError("not_found", `No transcript covers the media on track "${trigger.name}".`, "Run transcribe_audio on it, or use trigger \"clips\".");
              ranges = onTrack.flatMap((t) => t.segments.flatMap((s) => sourceRangeToTimeline(draft, t.assetId, s.start, s.end, { trackIds: [trigger.id] })));
            }
          }
          if (ranges.length === 0) throw new StudioError("not_found", "Nothing to duck under: the trigger has no audible material.");
          return applyDucking(draft, tools, args.track_id, ranges, {
            duckGain: Math.pow(10, args.duck_db / 20),
            attack: ticks(args.attack_seconds),
            release: ticks(args.release_seconds),
            replace: args.replace
          });
        });
        return {
          data: {
            ...projectHeader(out.project),
            track_id: args.track_id,
            ducked_ranges: out.result.duckedRanges,
            clips_changed: out.result.clipsChanged,
            gain_while_ducked: Math.round(Math.pow(10, args.duck_db / 20) * 1000) / 1000,
            ...(out.warnings.length ? { warnings: out.warnings } : {}),
            next_step: "Listen with render_segment. undo removes the ducking."
          }
        };
      })
  );
};
