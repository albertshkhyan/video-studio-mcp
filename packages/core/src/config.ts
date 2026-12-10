import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import * as z from "zod/v4";
import { StudioError } from "./errors.js";

/**
 * video-studio.config.json
 *
 * Looked up in this order (first found wins):
 *   1. $VIDEO_STUDIO_CONFIG
 *   2. <cwd>/video-studio.config.json
 *   3. ~/.config/video-studio/config.json
 * Environment variables then override individual fields (see ENV_OVERRIDES).
 */
/** A model file for an optional engine, with the licence you checked on its model card. */
const DiarizationModelSchema = z.strictObject({
  path: z.string().min(1),
  license: z.string().min(1).max(128).describe("SPDX id or LicenseRef-..."),
  attribution: z.string().max(1000).optional()
});

/** Licence names that rule out commercial use (CC BY-NC and similar). */
export const NON_COMMERCIAL_LICENSE = /(^|[^a-z])(nc|non[- ]?commercial)([^a-z]|$)/i;

export const ConfigFileSchema = z.strictObject({
  $schema: z.string().optional(),
  /** Where projects, analysis results, renders and caches are stored. */
  dataDir: z.string().optional(),
  /** Folders the server may read media from and write exports to. */
  allowedRoots: z.array(z.string()).default([]),
  ffmpegPath: z.string().default("ffmpeg"),
  ffprobePath: z.string().default("ffprobe"),
  /** "auto" uses VideoToolbox (or other hardware encoders) when present, else CPU. */
  hardwareAcceleration: z.enum(["auto", "off"]).default("auto"),
  limits: z
    .strictObject({
      probeTimeoutMs: z.number().int().min(1000).default(30_000),
      frameTimeoutMs: z.number().int().min(1000).default(120_000),
      analysisTimeoutMs: z.number().int().min(10_000).default(30 * 60_000),
      renderTimeoutMs: z.number().int().min(10_000).default(6 * 60 * 60_000),
      maxConcurrentRenders: z.number().int().min(1).max(16).default(1),
      maxConcurrentAnalyses: z.number().int().min(1).max(16).default(2),
      /** Imports, proxies, narration, packages. */
      maxConcurrentMediaJobs: z.number().int().min(1).max(16).default(2),
      /** FFmpeg -threads per process; 0 lets FFmpeg decide. */
      ffmpegThreads: z.number().int().min(0).max(128).default(0),
      maxImportBytes: z.number().int().min(1).default(500 * 1024 ** 3)
    })
    .default({
      probeTimeoutMs: 30_000,
      frameTimeoutMs: 120_000,
      analysisTimeoutMs: 30 * 60_000,
      renderTimeoutMs: 6 * 60 * 60_000,
      maxConcurrentRenders: 1,
      maxConcurrentAnalyses: 2,
      maxConcurrentMediaJobs: 2,
      ffmpegThreads: 0,
      maxImportBytes: 500 * 1024 ** 3
    }),
  preview: z
    .strictObject({
      /** Height of preview renders, thumbnails and analysis decodes. */
      maxHeight: z.number().int().min(144).max(2160).default(540),
      /** Size limit of the render cache (rendered frames and preview chunks) in MB; 0 turns caching off. */
      cacheMb: z.number().int().min(0).max(1_000_000).default(4096),
      /** Length of preview chunks; after an edit only the chunks that changed are rendered again. */
      chunkSeconds: z.number().min(1).max(120).default(10)
    })
    .default({ maxHeight: 540, cacheMb: 4096, chunkSeconds: 10 }),
  history: z.strictObject({ limit: z.number().int().min(1).max(1000).default(100) }).default({ limit: 100 }),
  /** The local studio (web dashboard). It only starts when asked (open_studio or `video-studio studio`). */
  studio: z
    .strictObject({
      /** Loopback port; 0 picks a free one each time. */
      port: z.number().int().min(0).max(65535).default(0),
      /** Built studio files (apps/studio/dist); found automatically in this repository. */
      staticDir: z.string().optional()
    })
    .default({ port: 0 }),
  logLevel: z.enum(["error", "warn", "info", "debug"]).default("info"),
  /** Optional external engines. Core editing never needs them. */
  engines: z
    .strictObject({
      whisper: z
        .strictObject({
          /** whisper.cpp command-line binary (whisper-cli). */
          path: z.string().default("whisper-cli"),
          /** ggml model file, e.g. ggml-base.en.bin or ggml-small.bin. Transcription is off without it. */
          model: z.string().optional(),
          /** Default spoken language: "auto" or a code such as "en". */
          language: z.string().max(16).default("auto"),
          threads: z.number().int().min(1).max(64).default(4),
          timeoutMs: z.number().int().min(10_000).default(2 * 60 * 60_000)
        })
        .default({ path: "whisper-cli", language: "auto", threads: 4, timeoutMs: 2 * 60 * 60_000 }),
      piper: z
        .strictObject({
          /** Piper text-to-speech binary. */
          path: z.string().default("piper"),
          /** Voice models (.onnx with its .onnx.json). Record each voice's licence here. */
          voices: z
            .array(
              z.strictObject({
                id: z.string().regex(/^[A-Za-z0-9_.-]{1,64}$/),
                model: z.string(),
                license: z.string().max(64).describe("SPDX id or LicenseRef-..."),
                attribution: z.string().max(1000).optional(),
                language: z.string().max(16).optional()
              })
            )
            .default([]),
          timeoutMs: z.number().int().min(10_000).default(30 * 60_000)
        })
        .default({ path: "piper", voices: [], timeoutMs: 30 * 60_000 }),
      tesseract: z
        .strictObject({
          /** Tesseract OCR binary (Apache-2.0), used by detect_text. */
          path: z.string().default("tesseract"),
          /** Tesseract language codes joined with "+", e.g. "eng" or "eng+deu". */
          languages: z.string().regex(/^[a-z_]{3,16}(\+[a-z_]{3,16})*$/i).default("eng"),
          timeoutMs: z.number().int().min(1000).default(60_000)
        })
        .default({ path: "tesseract", languages: "eng", timeoutMs: 60_000 }),
      diarization: z
        .strictObject({
          /** sherpa-onnx speaker diarization binary (Apache-2.0). */
          path: z.string().default("sherpa-onnx-offline-speaker-diarization"),
          /** Speaker segmentation model (.onnx, e.g. pyannote segmentation-3.0, MIT). Off without it. */
          segmentationModel: DiarizationModelSchema.optional(),
          /** Speaker embedding model (.onnx, e.g. a 3D-Speaker or WeSpeaker model). Off without it. */
          embeddingModel: DiarizationModelSchema.optional(),
          threads: z.number().int().min(1).max(16).default(2),
          timeoutMs: z.number().int().min(10_000).default(2 * 60 * 60_000)
        })
        .default({ path: "sherpa-onnx-offline-speaker-diarization", threads: 2, timeoutMs: 2 * 60 * 60_000 }),
      detection: z
        .strictObject({
          /** Folder whose node_modules holds onnxruntime-node (MIT). Default: <dataDir>/runtime, where npm run setup:detection installs it. */
          runtimeDir: z.string().optional(),
          /** Object detector: an official YOLOX ONNX export (Apache-2.0). detect_objects finds no objects without it. */
          objectModel: DiarizationModelSchema.optional(),
          /** Face detector: OpenCV Zoo YuNet face_detection_yunet_2023mar.onnx (MIT). detect_objects finds no faces without it. */
          faceModel: DiarizationModelSchema.optional(),
          threads: z.number().int().min(1).max(16).default(2)
        })
        .default({ threads: 2 }),
      ollama: z
        .strictObject({
          /** Off unless turned on: scene descriptions and subtitle translation talk to a local Ollama server. */
          enabled: z.boolean().default(false),
          /** Must be a loopback address: the server never sends frames or text off this machine. */
          url: z.string().max(200).default("http://127.0.0.1:11434"),
          /** Vision-capable model for describe_scenes. Record its licence (check the model card). */
          visionModel: z.strictObject({ name: z.string().min(1).max(128), license: z.string().min(1).max(128) }).optional(),
          /** Text model for translate_subtitles. */
          textModel: z.strictObject({ name: z.string().min(1).max(128), license: z.string().min(1).max(128) }).optional(),
          timeoutMs: z.number().int().min(5000).default(180_000)
        })
        .default({ enabled: false, url: "http://127.0.0.1:11434", timeoutMs: 180_000 })
    })
    .default({
      whisper: { path: "whisper-cli", language: "auto", threads: 4, timeoutMs: 2 * 60 * 60_000 },
      piper: { path: "piper", voices: [], timeoutMs: 30 * 60_000 },
      tesseract: { path: "tesseract", languages: "eng", timeoutMs: 60_000 },
      diarization: { path: "sherpa-onnx-offline-speaker-diarization", threads: 2, timeoutMs: 2 * 60 * 60_000 },
      detection: { threads: 2 },
      ollama: { enabled: false, url: "http://127.0.0.1:11434", timeoutMs: 180_000 }
    })
});
export type ConfigFile = z.infer<typeof ConfigFileSchema>;

export interface StudioConfig extends Omit<ConfigFile, "dataDir" | "allowedRoots" | "$schema"> {
  dataDir: string;
  /** Real paths of the allowed roots that exist. */
  allowedRoots: string[];
  /** Where the config came from, for diagnostics. */
  source: string;
  warnings: string[];
}

export const ENV_OVERRIDES = {
  VIDEO_STUDIO_CONFIG: "Path to a config file",
  VIDEO_STUDIO_ROOTS: `Allowed roots, separated by "${path.delimiter}"`,
  VIDEO_STUDIO_DATA_DIR: "Data directory",
  VIDEO_STUDIO_FFMPEG: "FFmpeg executable",
  VIDEO_STUDIO_FFPROBE: "FFprobe executable",
  VIDEO_STUDIO_HWACCEL: '"auto" or "off"',
  VIDEO_STUDIO_LOG_LEVEL: "error | warn | info | debug",
  VIDEO_STUDIO_STUDIO_PORT: "Loopback port for the studio dashboard (0 = any free port)",
  VIDEO_STUDIO_WHISPER: "whisper.cpp CLI binary",
  VIDEO_STUDIO_WHISPER_MODEL: "whisper.cpp ggml model file",
  VIDEO_STUDIO_PIPER: "Piper binary",
  VIDEO_STUDIO_TESSERACT: "Tesseract OCR binary",
  VIDEO_STUDIO_DIARIZATION: "sherpa-onnx speaker diarization binary"
} as const;

/** Loopback hosts an optional AI server may live on. */
export function isLoopbackUrl(value: string): boolean {
  try {
    const u = new URL(value);
    if (u.protocol !== "http:" && u.protocol !== "https:") return false;
    if (u.username || u.password) return false;
    return u.hostname === "localhost" || u.hostname === "[::1]" || u.hostname === "::1" || /^127(\.\d{1,3}){3}$/.test(u.hostname);
  } catch {
    return false;
  }
}

function expandHome(p: string): string {
  if (p === "~") return homedir();
  if (p.startsWith("~/")) return path.join(homedir(), p.slice(2));
  return p;
}

function resolveFrom(base: string, p: string): string {
  const expanded = expandHome(p);
  return path.isAbsolute(expanded) ? path.normalize(expanded) : path.resolve(base, expanded);
}

export interface LoadConfigOptions {
  env?: NodeJS.ProcessEnv;
  cwd?: string;
}

export function loadConfig(options: LoadConfigOptions = {}): StudioConfig {
  const env = options.env ?? process.env;
  const cwd = options.cwd ?? process.cwd();
  const candidates = [
    env.VIDEO_STUDIO_CONFIG ? resolveFrom(cwd, env.VIDEO_STUDIO_CONFIG) : undefined,
    path.join(cwd, "video-studio.config.json"),
    path.join(homedir(), ".config", "video-studio", "config.json")
  ].filter((p): p is string => Boolean(p));

  let raw: unknown = {};
  let source = "defaults";
  let baseDir = cwd;
  for (const candidate of candidates) {
    if (!existsSync(candidate)) {
      if (candidate === candidates[0] && env.VIDEO_STUDIO_CONFIG) {
        throw new StudioError("not_found", `VIDEO_STUDIO_CONFIG points to a missing file: ${candidate}`);
      }
      continue;
    }
    try {
      raw = JSON.parse(readFileSync(candidate, "utf8"));
    } catch (error) {
      throw new StudioError("invalid_input", `Config file ${candidate} is not valid JSON: ${(error as Error).message}`);
    }
    source = candidate;
    baseDir = path.dirname(candidate);
    break;
  }

  const parsed = ConfigFileSchema.safeParse(raw);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ");
    throw new StudioError("invalid_input", `Invalid config in ${source}: ${issues}`, "See video-studio.config.example.json.");
  }
  const file = parsed.data;
  const warnings: string[] = [];

  let roots = file.allowedRoots.map((r) => resolveFrom(baseDir, r));
  if (env.VIDEO_STUDIO_ROOTS) {
    roots = env.VIDEO_STUDIO_ROOTS.split(path.delimiter).filter(Boolean).map((r) => resolveFrom(cwd, r));
  }
  if (roots.length === 0) {
    roots = [cwd];
    warnings.push(`No allowedRoots configured; only ${cwd} is accessible. Set VIDEO_STUDIO_ROOTS or allowedRoots in video-studio.config.json.`);
  }
  const realRoots: string[] = [];
  for (const root of roots) {
    try {
      if (!statSync(root).isDirectory()) throw new Error("not a directory");
      const real = realpathSync(root);
      if (real === path.parse(real).root) {
        warnings.push(`Ignored allowed root "${root}": the filesystem root is too broad.`);
        continue;
      }
      realRoots.push(real);
    } catch {
      warnings.push(`Ignored allowed root "${root}": it does not exist or is not a folder.`);
    }
  }

  const dataDir = resolveFrom(cwd, env.VIDEO_STUDIO_DATA_DIR ?? (file.dataDir ? resolveFrom(baseDir, file.dataDir) : path.join(homedir(), ".video-studio")));
  const hw = env.VIDEO_STUDIO_HWACCEL;
  const level = env.VIDEO_STUDIO_LOG_LEVEL;

  const whisper = file.engines.whisper;
  const piper = file.engines.piper;
  const whisperModel = env.VIDEO_STUDIO_WHISPER_MODEL ? resolveFrom(cwd, env.VIDEO_STUDIO_WHISPER_MODEL) : whisper.model ? resolveFrom(baseDir, whisper.model) : undefined;
  if (whisperModel && !existsSync(whisperModel)) warnings.push(`Whisper model not found: ${whisperModel}. Transcription is disabled.`);
  const voices = piper.voices.map((v) => ({ ...v, model: resolveFrom(baseDir, v.model) }));
  for (const v of voices) if (!existsSync(v.model)) warnings.push(`Piper voice "${v.id}" model not found: ${v.model}.`);
  const binary = (p: string) => (p.includes("/") || p.includes("\\") ? resolveFrom(baseDir, p) : p);
  const diarizationFile = file.engines.diarization;
  const model = (m: typeof diarizationFile.segmentationModel, what: string) => {
    if (!m) return undefined;
    const resolved = { ...m, path: resolveFrom(baseDir, m.path) };
    if (!existsSync(resolved.path)) warnings.push(`Diarization ${what} model not found: ${resolved.path}. Speaker detection is disabled.`);
    if (NON_COMMERCIAL_LICENSE.test(m.license)) warnings.push(`The diarization ${what} model's licence "${m.license}" looks non-commercial; speaker labels made with it may not be usable in commercial work.`);
    return resolved;
  };
  const segmentationModel = model(diarizationFile.segmentationModel, "segmentation");
  const embeddingModel = model(diarizationFile.embeddingModel, "embedding");
  const detectionFile = file.engines.detection;
  const detectionModel = (m: typeof detectionFile.objectModel, what: string) => {
    if (!m) return undefined;
    const resolved = { ...m, path: resolveFrom(baseDir, m.path) };
    if (!existsSync(resolved.path)) warnings.push(`The ${what} detection model was not found: ${resolved.path}.`);
    if (NON_COMMERCIAL_LICENSE.test(m.license)) warnings.push(`The ${what} detection model's licence "${m.license}" looks non-commercial; detections made with it may not be usable in commercial work.`);
    return resolved;
  };
  const objectModel = detectionModel(detectionFile.objectModel, "object");
  const faceModel = detectionModel(detectionFile.faceModel, "face");
  const ollama = { ...file.engines.ollama };
  if (ollama.enabled && !isLoopbackUrl(ollama.url)) {
    warnings.push(`engines.ollama.url must be a loopback address (http://127.0.0.1:11434); "${ollama.url}" was refused and Ollama is disabled.`);
    ollama.enabled = false;
  }

  return {
    engines: {
      whisper: { ...whisper, path: env.VIDEO_STUDIO_WHISPER ?? binary(whisper.path), ...(whisperModel ? { model: whisperModel } : {}) },
      piper: { ...piper, path: env.VIDEO_STUDIO_PIPER ?? binary(piper.path), voices },
      tesseract: { ...file.engines.tesseract, path: env.VIDEO_STUDIO_TESSERACT ?? binary(file.engines.tesseract.path) },
      diarization: {
        path: env.VIDEO_STUDIO_DIARIZATION ?? binary(diarizationFile.path),
        threads: diarizationFile.threads,
        timeoutMs: diarizationFile.timeoutMs,
        ...(segmentationModel ? { segmentationModel } : {}),
        ...(embeddingModel ? { embeddingModel } : {})
      },
      detection: {
        runtimeDir: detectionFile.runtimeDir ? resolveFrom(baseDir, detectionFile.runtimeDir) : path.join(dataDir, "runtime"),
        threads: detectionFile.threads,
        ...(objectModel ? { objectModel } : {}),
        ...(faceModel ? { faceModel } : {})
      },
      ollama
    },
    dataDir,
    allowedRoots: [...new Set(realRoots)],
    ffmpegPath: env.VIDEO_STUDIO_FFMPEG ?? file.ffmpegPath,
    ffprobePath: env.VIDEO_STUDIO_FFPROBE ?? file.ffprobePath,
    hardwareAcceleration: hw === "off" || hw === "auto" ? hw : file.hardwareAcceleration,
    limits: file.limits,
    preview: file.preview,
    history: file.history,
    studio: {
      port: studioPort(env.VIDEO_STUDIO_STUDIO_PORT, file.studio.port, warnings),
      ...(file.studio.staticDir ? { staticDir: resolveFrom(baseDir, file.studio.staticDir) } : {})
    },
    logLevel: level === "error" || level === "warn" || level === "info" || level === "debug" ? level : file.logLevel,
    source,
    warnings
  };
}

function studioPort(value: string | undefined, fallback: number, warnings: string[]): number {
  if (value === undefined) return fallback;
  const n = Number(value);
  if (Number.isInteger(n) && n >= 0 && n <= 65535) return n;
  warnings.push(`VIDEO_STUDIO_STUDIO_PORT "${value}" is not a port number; using ${fallback}.`);
  return fallback;
}

/** Config with secrets-free, path-only fields, safe to show to agents. */
export function describeConfig(config: StudioConfig): Record<string, unknown> {
  return {
    source: config.source,
    dataDir: config.dataDir,
    allowedRoots: config.allowedRoots,
    ffmpegPath: config.ffmpegPath,
    ffprobePath: config.ffprobePath,
    hardwareAcceleration: config.hardwareAcceleration,
    limits: config.limits,
    preview: config.preview,
    history: config.history,
    studio: { port: config.studio.port },
    logLevel: config.logLevel,
    engines: {
      whisper: { path: config.engines.whisper.path, model: config.engines.whisper.model ?? null, language: config.engines.whisper.language },
      piper: { path: config.engines.piper.path, voices: config.engines.piper.voices.map((v) => ({ id: v.id, license: v.license, language: v.language })) },
      tesseract: { path: config.engines.tesseract.path, languages: config.engines.tesseract.languages },
      diarization: {
        path: config.engines.diarization.path,
        segmentationModel: config.engines.diarization.segmentationModel ?? null,
        embeddingModel: config.engines.diarization.embeddingModel ?? null
      },
      detection: {
        runtimeDir: config.engines.detection.runtimeDir ?? null,
        objectModel: config.engines.detection.objectModel ?? null,
        faceModel: config.engines.detection.faceModel ?? null
      },
      ollama: {
        enabled: config.engines.ollama.enabled,
        url: config.engines.ollama.url,
        visionModel: config.engines.ollama.visionModel ?? null,
        textModel: config.engines.ollama.textModel ?? null
      }
    },
    warnings: config.warnings
  };
}
