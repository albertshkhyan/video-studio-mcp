import { statfs } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import * as z from "zod/v4";
import { NON_COMMERCIAL_LICENSE, type StudioError, describeConfig, toStudioError } from "@video-studio/core";
import { CONTAINER_RULES, EXPORT_PRESETS, type FfmpegCapabilities, codecSupport } from "@video-studio/media-engine";
import { EFFECT_CATALOG, PROJECT_SCHEMA_VERSION } from "@video-studio/project-schema";
import { CAPTION_PRESETS } from "@video-studio/subtitle-engine";
import { engineStatus, findExecutable } from "../engines.js";
import { type LicenseFlag, licenseFlags } from "../importing.js";
import type { Studio } from "../studio.js";
import { SERVER_NAME, SERVER_VERSION } from "../studio.js";
import { respond } from "../util.js";
import { READ_ONLY, type ToolModule } from "./shared.js";

/** Filters the core features rely on, grouped by feature. */
const CORE_FILTERS: Record<string, string[]> = {
  compositing: ["overlay", "scale", "pad", "fps", "trim", "setpts", "format", "color", "crop", "transpose", "hflip", "vflip"],
  audio_mixing: ["amix", "atrim", "asetpts", "adelay", "aresample", "aformat", "atempo", "volume", "afade", "apad"],
  transitions: ["fade"],
  loudness: ["loudnorm", "ebur128"],
  analysis: ["silencedetect", "blackdetect", "scdet", "freezedetect"],
  thumbnails: ["tile", "showwavespic"]
};

/** Features from the roadmap that are not implemented, stated plainly. */
const PLANNED = [
  { feature: "Narration script import from files, re-synthesising narration to fit a scene", engine: "Piper + edit planner", status: "planned" },
  { feature: "Embedding-based (semantic) search over frames; face-aware reframing", engine: "optional local models", status: "planned" },
  { feature: "Quality checks of the result by a vision model (subjective review)", engine: "optional local models", status: "planned" },
  { feature: "Continuous speed curves (time remapping) and keyframed masks", engine: "FFmpeg", status: "planned" },
  { feature: "Object tracking that copes with scale change, rotation and occlusion", engine: "optional OpenCV adapter", status: "planned" },
  { feature: "OpenColorIO colour management (ACES, camera log transforms)", engine: "OCIO (evaluated; no FFmpeg filter in common builds; see docs/color-management.md)", status: "planned" },
  { feature: "OpenTimelineIO nested stacks, image-sequence references and other editors' effects on import", engine: "OTIO", status: "planned" }
];

async function caps(studio: Studio): Promise<{ caps?: FfmpegCapabilities; error?: StudioError }> {
  try {
    return { caps: await studio.ffmpeg.capabilities() };
  } catch (error) {
    return { error: toStudioError(error) };
  }
}

export const systemTools: ToolModule = (server, studio) => {
  server.registerTool(
    "list_capabilities",
    {
      title: "List capabilities",
      description: `What this server can do on this machine: effects and transitions (with parameters, ranges and whether this FFmpeg build supports them), export presets, containers and codecs, hardware encoders, analysis kinds, speech engines (transcription, narration) and caption presets, and features that are planned but not available. Check it before promising a result.`,
      inputSchema: z.strictObject({
        section: z.enum(["all", "effects", "export", "analysis", "speech", "planned"]).default("all")
      }),
      annotations: READ_ONLY
    },
    async ({ section }) =>
      respond(async () => {
        const { caps: c, error } = await caps(studio);
        const effects = EFFECT_CATALOG.map((e) => {
          const missing = c ? e.requirements.ffmpegFilters.filter((f) => !c.filters.has(f)) : e.requirements.ffmpegFilters;
          return {
            id: e.id,
            name: e.name,
            category: e.category,
            status: e.status === "planned" ? "planned" : missing.length ? "unavailable_in_this_ffmpeg" : "available",
            ...(missing.length && e.status === "available" ? { missing_filters: missing } : {}),
            description: e.description,
            params: e.params,
            performance: e.performance,
            gpu: e.requirements.gpu,
            preview: e.preview,
            export: e.export,
            ...(e.notes ? { notes: e.notes } : {})
          };
        });
        const data: Record<string, unknown> = { server: { name: SERVER_NAME, version: SERVER_VERSION, project_schema_version: PROJECT_SCHEMA_VERSION } };
        if (error) data.ffmpeg_error = error.toJSON();
        if (section === "all" || section === "effects") data.effects = effects;
        if (section === "all" || section === "export") {
          data.export = {
            presets: EXPORT_PRESETS.map((p) => ({ id: p.id, name: p.name, description: p.description, canvas: p.canvas, settings: p.settings })),
            containers: CONTAINER_RULES,
            hardware_encoders: c?.hardwareEncoders ?? [],
            hardware_acceleration: studio.config.hardwareAcceleration,
            note: "Hardware encoding falls back to CPU automatically if it fails. Every export is validated with ffprobe."
          };
        }
        if (section === "all" || section === "analysis") {
          const detection = (await engineStatus(studio)).detection;
          data.analysis = {
            available: [
              { kind: "silence", tool: "detect_silence", provenance: "measured" },
              { kind: "black_frames", tool: "detect_black_frames", provenance: "measured" },
              { kind: "scenes", tool: "detect_scenes", provenance: "measured" },
              { kind: "frozen_frames", tool: "detect_frozen_frames", provenance: "measured" },
              { kind: "loudness", tool: "analyze_audio", provenance: "measured" },
              { kind: "blurry_frames", tool: "detect_blurry_frames", provenance: "measured", note: "Scores are measured; what counts as blurry is relative to the asset's sharp parts." },
              { kind: "beats", tool: "detect_beats", provenance: "measured", note: "Tempo and beat grid are estimates from the signal; check on music with tempo changes." },
              { kind: "on_screen_text", tool: "detect_text", provenance: "ai_interpretation", needs: "Tesseract (optional, Apache-2.0)" },
              { kind: "scene_descriptions", tool: "describe_scenes", provenance: "ai_interpretation", needs: "local Ollama with a vision model (optional, off by default)" },
              { kind: "motion_track", tool: "track_motion", provenance: "measured", note: "Template matching of a region; stops when the match gets weak. Check the track sheet." },
              { kind: "speakers", tool: "detect_speakers", provenance: "ai_interpretation", needs: "sherpa-onnx with a segmentation and a speaker-embedding model (optional, configured with their licences)", then: ["rename_speakers", "search_transcript speaker", "generate_subtitles (speaker per cue)"] },
              { kind: "objects", tool: "detect_objects", provenance: "ai_interpretation", needs: "ONNX Runtime and a YOLOX model (optional; npm run setup:detection)", what: "80 COCO categories with boxes at sampled frames", engine: detection },
              { kind: "faces", tool: "detect_objects", provenance: "ai_interpretation", needs: "ONNX Runtime and the YuNet face model (optional; npm run setup:detection)", what: "face boxes and five landmarks at sampled frames; never identities" }
            ],
            search: { tool: "search_video_content", over: ["transcripts", "on_screen_text", "scene_descriptions", "objects and faces"], method: "lexical (words), not semantic" },
            reframing: { tool: "reframe_video", aspects: ["9:16", "4:5", "1:1"], method: "a crop per shot from measured detail and motion, fixed or (motion: follow) panning within the shot; heuristic choice" },
            motion: {
              keyframes: { tool: "add_keyframe", properties: ["volume", "scale", "offset_x", "offset_y", "opacity"], interpolation: ["linear", "hold", "ease_in", "ease_out", "ease_in_out"] },
              presets: { tool: "animate_clip", motions: ["zoom_in", "zoom_out", "pan_left", "pan_right", "pan_up", "pan_down"] },
              speed_ramp: { tool: "speed_ramp", method: "constant-speed steps (2–24), not a continuous curve" },
              tracking: { tool: "track_motion", method: "normalised cross-correlation template matching; can drive another clip's position" }
            },
            interchange: {
              otio: { export: "export_timeline format otio", import: "import_timeline", schemas: "Timeline.1, Track.1, Clip.1, Gap.1, Transition.1, ExternalReference.1, LinearTimeWarp.1, Marker.2", lossless_round_trip: "via metadata.video_studio" },
              project_packages: { tools: ["export_project", "import_project"], format: "video_studio.package v1", contents: "project.json, analyses, transcripts, timeline.otio, optionally media" },
              image_sequences: { tool: "import_image_sequence", formats: ["png", "jpg", "tif", "exr", "dpx", "webp", "bmp", "tga"], storage: "converted once to lossless FFV1 .mkv in the project folder; alpha kept" },
              transparent_media: "ProRes 4444 and VP9 WebM with alpha are read with their transparency (VP8/VP9 through libvpx)",
              proxies: { tool: "generate_proxy", used_by: ["render_frame", "render_segment"], never_used_by: "render_video and measurements" }
            },
            integrations: {
              contracts: "docs/integrations.md; JSON Schemas in packages/integration-sdk/schemas",
              artifact_manifest: { tool: "import_artifacts", format: "video_studio.artifacts v1", producers: "motion-graphics-mcp, Blender, 2D animation tools, or by hand", records: "producer, item id, editable source project (never opened)" },
              demo_pilot: { tool: "build_demo_project", format: "demo_pilot.submission v1", narration: "spoken per scene with a configured Piper voice, scenes lengthened to fit; captions only without one" },
              delivery: { tool: "deliver_project", format: "video_studio.delivery v1", contents: ["video (validated)", "srt/vtt", "thumbnail", "otio", "asset manifest"] },
              external_servers_required: false,
              cli: "video-studio (apps/cli): the same tools from scripts"
            },
            studio: {
              tool: "open_studio",
              what: "a local visual editor (apps/studio) in the browser: media library, monitors, multi-track timeline, inspector, effects, mixer, subtitles, history, render queue and an assistant panel",
              how: "every edit is a call to these same tools; nothing is edited in the browser",
              requests: { tools: ["get_studio_requests", "respond_to_studio_request"], note: "instructions the user types in the studio's assistant panel" },
              access: "127.0.0.1 only, with a one-time token in the address"
            },
            quality: { tool: "run_quality_check", checks: "timeline (gaps, short clips, upscaling, framing, frame rate, speed, gain, transitions, A/V sync, subtitles) and rendered file (export validation, stream lengths, black, frozen and blurry frames, audio)", visual_review: "contact sheet for the agent; the server does not judge the frames" },
            reports: [
              { tool: "audio_quality_report", measures: "clipping, true peak, loudness, noise floor, DC offset, channel balance, silence, level consistency", provenance: "measured; issue thresholds heuristic" },
              { tool: "normalize_audio", measures: "EBU R128 integrated loudness and true peak per clip; sets clip or track gain to a target", provenance: "measured; the level after the change is a prediction" },
              { tool: "mix_audio", measures: "per-track loudness from clip measurements; sets track levels, mute and solo", provenance: "measured; track loudness is an estimate (energy average of clips)" },
              { tool: "analyze_colors", measures: "exposure, contrast, black/white points, saturation, colour cast", provenance: "measured; issue rules heuristic" }
            ],
            edit_plan_strategies: [
              { strategy: "remove_silence", needs: "silence analysis (run automatically)" },
              { strategy: "remove_words", needs: "transcribe_audio" },
              { strategy: "keep_segments", needs: "transcribe_audio" },
              { strategy: "snap_to_beats", needs: "music on the timeline (detect_beats runs automatically)" },
              { strategy: "jump_cuts", needs: "transcript word timings, or a silence analysis (run automatically)" },
              { strategy: "remove_repeated_takes", needs: "transcribe_audio" },
              { strategy: "highlights", needs: "silence and scene analyses (run automatically); a transcript and keywords sharpen it", tools: ["generate_highlights", "generate_edit_alternatives"] }
            ]
          };
        }
        if (section === "all" || section === "speech") {
          const engines = await engineStatus(studio);
          data.speech = {
            transcription: { ...engines.transcription, tools: ["transcribe_audio", "get_transcript", "search_transcript", "generate_subtitles", "remove_fillers"], provenance: "ai_interpretation" },
            narration: { ...engines.narration, tools: ["list_voices", "generate_narration", "synchronize_narration"] },
            diarization: { ...engines.diarization, tools: ["detect_speakers", "rename_speakers"], provenance: "ai_interpretation" },
            translation: { tool: "translate_subtitles", needs: "local Ollama with a text model (optional, off by default)", provenance: "ai_interpretation", models: "list_available_models" },
            captions: {
              presets: CAPTION_PRESETS.map((p) => ({ id: p.id, name: p.name, description: p.description })),
              burn_in: c ? (c.filters.has("ass") ? "available" : "unavailable: this FFmpeg has no libass 'ass' filter") : "unknown",
              exports: ["srt", "vtt", "ass", "json"]
            }
          };
        }
        if (section === "all" || section === "planned") data.planned = PLANNED;
        return { data };
      })
  );

  server.registerTool(
    "list_renderers",
    {
      title: "List renderers",
      description: "The rendering engines this server has and what each can write on this machine: FFmpeg (every export, segment, frame and preview), with its version, build licence, hardware encoders, the encoder each codec would use, containers and optional features (burned-in captions, loudness normalisation, transparency). Also says which renderers were evaluated but are not used.",
      inputSchema: z.strictObject({}),
      annotations: READ_ONLY
    },
    async () =>
      respond(async () => {
        const { caps: c, error } = await caps(studio);
        const melt = findExecutable("melt");
        const ffmpeg = c
          ? (() => {
              const support = codecSupport(c.encoders);
              return {
                id: "ffmpeg",
                status: "available",
                version: c.ffmpegVersion,
                build_license: c.license.summary,
                used_for: ["render_video", "render_segment", "render_frame", "preview_project", "render_before_after", "audio mixdowns"],
                hardware_acceleration: studio.config.hardwareAcceleration,
                hardware_encoders: c.hardwareEncoders,
                video_codecs: support.video,
                audio_codecs: support.audio,
                containers: Object.fromEntries(Object.entries(CONTAINER_RULES).map(([k, r]) => [k, { video: r.video, audio: r.audio, transparency: r.alpha }])),
                features: {
                  burned_in_captions: c.filters.has("ass"),
                  loudness_normalisation: c.filters.has("loudnorm"),
                  transparency: support.video.prores.available || support.video.vp9.available || support.video.png.available,
                  time_stretch_pitch_kept: c.filters.has("atempo")
                },
                notes: [
                  "The timeline compiles to one FFmpeg filter graph per render; previews use the same graph at a reduced height, so a preview shows what the export will contain.",
                  "Hardware encoders are used with hardware: auto and fall back to software; VideoToolbox has no constant-quality mode in FFmpeg, so a bitrate is derived from the quality setting."
                ]
              };
            })()
          : { id: "ffmpeg", status: "unavailable", error: error?.toJSON() };
        return {
          data: {
            renderers: [
              ffmpeg,
              {
                id: "mlt",
                status: "not used",
                installed: Boolean(melt),
                note: "Evaluated as a second renderer. The FFmpeg filter-graph renderer covers every timeline feature, so MLT adds no capability yet; a second renderer would read the same project format."
              }
            ],
            timeline_exchange: { tool: "export_timeline", formats: ["otio", "json", "srt", "vtt", "ass"], note: "Timelines and captions for other editors; not a renderer." }
          }
        };
      })
  );

  server.registerTool(
    "check_dependencies",
    {
      title: "Check dependencies",
      description: "Verify FFmpeg/FFprobe are installed and have the filters and encoders this server needs. Reports exactly what is missing and what it affects.",
      inputSchema: z.strictObject({}),
      annotations: READ_ONLY
    },
    async () =>
      respond(async () => {
        const { caps: c, error } = await caps(studio);
        if (!c) {
          return {
            data: {
              ok: false,
              ffmpeg: { path: studio.config.ffmpegPath, found: false, error: error?.toJSON() },
              hint: "Install FFmpeg (macOS: brew install ffmpeg) or set ffmpegPath / ffprobePath in video-studio.config.json."
            }
          };
        }
        const missingByFeature = Object.fromEntries(
          Object.entries(CORE_FILTERS)
            .map(([feature, filters]) => [feature, filters.filter((f) => !c.filters.has(f))] as const)
            .filter(([, m]) => m.length > 0)
        );
        const encoders = ["libx264", "libx265", "libvpx-vp9", "libsvtav1", "libopus", "libmp3lame", "aac", "prores_ks"];
        const optionalFilters = ["subtitles", "ass", "drawtext", "vidstab", "rubberband", "zscale", "lut3d", "deshake"];
        return {
          data: {
            ok: Object.keys(missingByFeature).length === 0,
            ffmpeg: { path: studio.config.ffmpegPath, version: c.ffmpegVersion, license: c.license.summary },
            ffprobe: { path: studio.config.ffprobePath, version: c.ffprobeVersion },
            missing_core_filters: missingByFeature,
            encoders: Object.fromEntries(encoders.map((e) => [e, c.encoders.has(e)])),
            hardware_encoders: c.hardwareEncoders,
            optional_filters: Object.fromEntries(optionalFilters.map((f) => [f, c.filters.has(f)])),
            optional_engines: await engineStatus(studio)
          }
        };
      })
  );

  server.registerTool(
    "get_system_resources",
    {
      title: "System resources",
      description: "CPU, memory, free disk space where projects and renders are stored, the configured job limits and the render cache. Check before large renders.",
      inputSchema: z.strictObject({}),
      annotations: READ_ONLY
    },
    async () =>
      respond(async () => {
        const cpus = os.cpus();
        let disk: Record<string, unknown> = {};
        try {
          const s = await statfs(studio.config.dataDir);
          disk = { path: studio.config.dataDir, free_bytes: s.bavail * s.bsize, total_bytes: s.blocks * s.bsize };
        } catch {
          disk = { path: studio.config.dataDir, error: "unavailable" };
        }
        const running = studio.jobs.list({ limit: 200 }).filter((j) => j.status === "running" || j.status === "queued");
        return {
          data: {
            platform: `${os.platform()} ${os.release()} (${os.arch()})`,
            cpu: { model: cpus[0]?.model ?? "unknown", cores: cpus.length, load_average: os.loadavg().map((n) => Math.round(n * 100) / 100) },
            memory: { total_bytes: os.totalmem(), free_bytes: os.freemem() },
            disk,
            node: process.version,
            jobs: { active: running.length, limits: { renders: studio.config.limits.maxConcurrentRenders, analyses: studio.config.limits.maxConcurrentAnalyses, media: studio.config.limits.maxConcurrentMediaJobs } },
            render_cache: studio.renderCache
              ? { ...(await studio.renderCache.usage()), limit_bytes: studio.renderCache.maxBytes, preview_chunk_seconds: studio.config.preview.chunkSeconds, holds: "rendered frames and preview chunks, by content; least recently used entries are removed past the limit" }
              : { enabled: false }
          }
        };
      })
  );

  server.registerTool(
    "get_license_report",
    {
      title: "Licence report",
      description: "Licences of this server, its runtime dependencies and the detected FFmpeg build, plus licence/attribution info recorded on a project's assets.",
      inputSchema: z.strictObject({ project_id: z.string().max(64).optional().describe("Also list the licences recorded for this project's media") }),
      annotations: READ_ONLY
    },
    async ({ project_id }) =>
      respond(async () => {
        const { caps: c } = await caps(studio);
        const data: Record<string, unknown> = {
          server: { name: SERVER_NAME, license: "Apache-2.0" },
          optional_engines: [
            { name: "whisper.cpp", license: "MIT", bundled: false, note: "Run as a separate program. Whisper ggml models are MIT (OpenAI Whisper weights)." },
            {
              name: "Piper",
              license: "GPL-3.0 (piper1-gpl) / MIT (archived rhasspy/piper)",
              bundled: false,
              note: "Run as a separate program, never linked. Each voice model has its own licence, recorded per voice in the config and on every narration asset."
            },
            {
              name: "sherpa-onnx",
              license: "Apache-2.0",
              bundled: false,
              note: "Speaker diarization, run as a separate program. The segmentation and embedding models have their own licences, recorded in the config and on every speakers analysis.",
              models: [studio.config.engines.diarization.segmentationModel, studio.config.engines.diarization.embeddingModel].filter((m) => m !== undefined).map((m) => ({ file: path.basename(m.path), license: m.license, ...(m.attribution ? { attribution: m.attribution } : {}) }))
            }
          ],
          runtime_dependencies: [
            { name: "@modelcontextprotocol/server", license: "Apache-2.0", bundled: true },
            { name: "@modelcontextprotocol/core", license: "Apache-2.0", bundled: true },
            { name: "@opentelemetry/api", license: "Apache-2.0", bundled: true },
            { name: "zod", license: "MIT", bundled: true }
          ],
          detection: {
            runtime: { name: "onnxruntime-node", license: "MIT", bundled: false, note: "Optional, installed separately (npm run setup:detection); loaded in-process only for detect_objects." },
            models: (["objectModel", "faceModel"] as const).flatMap((k) => {
              const m = studio.config.engines.detection[k];
              return m ? [{ role: k === "objectModel" ? "objects" : "faces", file: path.basename(m.path), license: m.license, ...(m.attribution ? { attribution: m.attribution } : {}), ...(NON_COMMERCIAL_LICENSE.test(m.license) ? { non_commercial: true } : {}) }] : [];
            })
          },
          external_tools: [
            {
              name: "FFmpeg",
              bundled: false,
              detected_build: c ? c.license.summary : "not detected",
              note: c?.license.gpl
                ? "This FFmpeg build is GPL (built with --enable-gpl). It is run as a separate program, not linked; redistributing that binary carries GPL obligations."
                : "LGPL build (or not detected). It is run as a separate program."
            }
          ],
          paid_services: "none required"
        };
        data.voices = studio.config.engines.piper.voices.map((v) => ({
          voice_id: v.id,
          license: v.license,
          ...(v.attribution ? { attribution: v.attribution } : {}),
          ...(NON_COMMERCIAL_LICENSE.test(v.license) ? { non_commercial: true } : {})
        }));
        if (project_id) {
          const project = await studio.store.load(project_id);
          const media = project.assets.map((a) => ({ asset_id: a.id, name: a.name, license: a.license ?? "not recorded", flags: licenseFlags(a.license) }));
          data.project_media = media;
          const count = (flag: LicenseFlag) => media.filter((m) => m.flags.includes(flag)).length;
          const summary = {
            assets: media.length,
            unknown: count("unknown"),
            non_commercial: count("non_commercial"),
            no_derivatives: count("no_derivatives"),
            share_alike: count("share_alike"),
            attribution_missing: count("attribution_missing")
          };
          data.project_summary = summary;
          const notes: string[] = [];
          if (summary.unknown) notes.push(`${summary.unknown} asset(s) have no licence (SPDX id) recorded: treat them as not cleared. Record it with set_asset_license.`);
          if (summary.non_commercial) notes.push(`${summary.non_commercial} asset(s) look non-commercial (NC): not usable in ads, product videos or monetised work.`);
          if (summary.no_derivatives) notes.push(`${summary.no_derivatives} asset(s) look no-derivatives (ND): cutting, grading or overlaying them may not be allowed.`);
          if (summary.share_alike) notes.push(`${summary.share_alike} asset(s) are share-alike (SA): check that the video may be released under the same licence.`);
          if (summary.attribution_missing) notes.push(`${summary.attribution_missing} CC BY asset(s) have no attribution line recorded.`);
          if (notes.length) data.project_note = notes.join(" ");
          data.disclaimer = "Flags are read from the recorded SPDX ids; they are a checklist, not legal advice.";
        }
        return { data };
      })
  );

  server.registerTool(
    "get_diagnostics",
    {
      title: "Diagnostics",
      description: "Server configuration (allowed folders, data folder, limits), config warnings, FFmpeg status and recent failed jobs. Start here when something does not work, e.g. a path is refused.",
      inputSchema: z.strictObject({}),
      annotations: READ_ONLY
    },
    async () =>
      respond(async () => {
        const { caps: c, error } = await caps(studio);
        const failed = studio.jobs
          .list({ limit: 100 })
          .filter((j) => j.status === "failed" || j.status === "interrupted")
          .slice(0, 10)
          .map((j) => ({ job_id: j.id, label: j.label, status: j.status, error: j.error, finished_at: j.finishedAt }));
        return {
          data: {
            server: { name: SERVER_NAME, version: SERVER_VERSION, started_at: studio.startedAt, node: process.version },
            config: describeConfig(studio.config),
            ffmpeg: c ? { ok: true, version: c.ffmpegVersion, license: c.license.summary, hardware_encoders: c.hardwareEncoders, libass: c.filters.has("ass") } : { ok: false, error: error?.toJSON() },
            speech_engines: await engineStatus(studio),
            jobs_interrupted_at_startup: studio.recoveredJobs,
            recent_failed_jobs: failed
          }
        };
      })
  );
};
