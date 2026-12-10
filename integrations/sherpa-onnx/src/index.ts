import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { StudioError, type StudioConfig, runProcess } from "@video-studio/core";
import { type Ffmpeg, extractAudio } from "@video-studio/media-engine";
import { type Asset, type Ticks, TICKS_PER_SECOND } from "@video-studio/project-schema";

/**
 * Speaker diarization ("who spoke when") with sherpa-onnx's
 * sherpa-onnx-offline-speaker-diarization (Apache-2.0), run as a separate
 * program on a 16 kHz mono WAV the server extracts. It needs two model files
 * the user chooses and licenses: a speaker segmentation model and a speaker
 * embedding model. The result is a model interpretation, not a measurement.
 */
export type DiarizationConfig = StudioConfig["engines"]["diarization"];

export interface DiarizedTurn {
  /** Source-media time. */
  start: Ticks;
  end: Ticks;
  /** Label from the engine, "speaker_00", "speaker_01", ... */
  speaker: string;
  /** Clustering confidence (0-1); 0.5 when the engine gives none. */
  confidence: number;
}

export interface DiarizeOptions {
  /** Known number of speakers; otherwise the engine decides with `threshold`. */
  numSpeakers?: number;
  /** Clustering distance threshold (default 0.5): larger means fewer speakers. */
  threshold?: number;
  /** Shortest turn kept, seconds (default 0.3). */
  minTurnSeconds?: number;
  /** Turns of one speaker closer than this are merged, seconds (default 0.5). */
  mergeGapSeconds?: number;
  start?: Ticks;
  end?: Ticks;
  signal?: AbortSignal;
  onProgress?: (fraction: number) => void;
}

export interface DiarizationResult {
  turns: DiarizedTurn[];
  engine: { name: string; segmentation_model: string; embedding_model: string };
  parameters: Record<string, number | string>;
}

export const MAX_TURNS = 100_000;
const LINE = /^\s*(\d+(?:\.\d+)?)\s+--\s+(\d+(?:\.\d+)?)\s+(speaker_\d{1,4})(?:\s+confidence=(\d+(?:\.\d+)?))?\s*$/;

export function diarizationAvailable(config: DiarizationConfig): { ok: boolean; reason?: string } {
  if (!config.segmentationModel) return { ok: false, reason: "No speaker segmentation model is configured (engines.diarization.segmentationModel)." };
  if (!config.embeddingModel) return { ok: false, reason: "No speaker embedding model is configured (engines.diarization.embeddingModel)." };
  return { ok: true };
}

/**
 * Read the engine's stdout: one "start -- end speaker_NN [confidence=x]" line
 * per turn (seconds from the start of the WAV). Every other line (the config
 * echo, "Started") is ignored; malformed or out-of-range lines are dropped.
 */
export function parseDiarization(stdout: string, offset: Ticks, length: Ticks): DiarizedTurn[] {
  const turns: DiarizedTurn[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    const m = LINE.exec(line);
    if (!m) continue;
    const start = offset + Math.round(Number(m[1]) * TICKS_PER_SECOND);
    const end = Math.min(offset + length, offset + Math.round(Number(m[2]) * TICKS_PER_SECOND));
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) continue;
    const confidence = m[4] === undefined ? 0.5 : Math.max(0, Math.min(1, Number(m[4])));
    turns.push({ start, end, speaker: m[3]!, confidence });
    if (turns.length >= MAX_TURNS) break;
  }
  return turns.sort((a, b) => a.start - b.start || a.end - b.end);
}

export async function diarize(ffmpeg: Ffmpeg, config: DiarizationConfig, asset: Asset, options: DiarizeOptions = {}): Promise<DiarizationResult> {
  const availability = diarizationAvailable(config);
  if (!availability.ok || !config.segmentationModel || !config.embeddingModel) {
    throw new StudioError(
      "dependency_missing",
      `Speaker detection is not configured: ${availability.reason}`,
      "Download sherpa-onnx (Apache-2.0) from github.com/k2-fsa/sherpa-onnx/releases, a segmentation model (sherpa-onnx-pyannote-segmentation-3-0, MIT) and a speaker embedding model, check their licences, and set engines.diarization in video-studio.config.json."
    );
  }
  if (!asset.media.hasAudio) throw new StudioError("unsupported", `"${asset.name}" has no audio.`);
  const start = options.start ?? 0;
  const end = options.end ?? asset.media.durationTicks;
  const parameters: Record<string, number | string> = {
    ...(options.numSpeakers ? { num_speakers: options.numSpeakers } : { threshold: options.threshold ?? 0.5 }),
    min_turn_seconds: options.minTurnSeconds ?? 0.3,
    merge_gap_seconds: options.mergeGapSeconds ?? 0.5
  };
  const dir = await mkdtemp(path.join(tmpdir(), "vs-diarize-"));
  try {
    const wav = path.join(dir, "audio.wav");
    await extractAudio(ffmpeg, asset, wav, { start, end, sampleRate: 16000, mono: true }, options.signal);
    options.onProgress?.(0.05);
    const args = [
      `--segmentation.pyannote-model=${config.segmentationModel.path}`,
      `--embedding.model=${config.embeddingModel.path}`,
      `--segmentation.num-threads=${config.threads}`,
      `--embedding.num-threads=${config.threads}`,
      options.numSpeakers ? `--clustering.num-clusters=${options.numSpeakers}` : `--clustering.cluster-threshold=${options.threshold ?? 0.5}`,
      "--clustering.compute-confidence=true",
      `--min-duration-on=${options.minTurnSeconds ?? 0.3}`,
      `--min-duration-off=${options.mergeGapSeconds ?? 0.5}`,
      "--print-args=false",
      wav
    ];
    const result = await runProcess(config.path, args, {
      timeoutMs: config.timeoutMs,
      ...(options.signal ? { signal: options.signal } : {}),
      maxStdoutBytes: 16 * 1024 * 1024,
      missingHint: "Download sherpa-onnx from github.com/k2-fsa/sherpa-onnx/releases (the archive's bin/ folder) or set engines.diarization.path in video-studio.config.json.",
      onStderrLine: (line) => {
        const m = /progress\s+(\d+(?:\.\d+)?)%/.exec(line);
        if (m) options.onProgress?.(0.05 + (Math.min(100, Number(m[1])) / 100) * 0.9);
      }
    });
    return {
      turns: parseDiarization(result.stdout, start, end - start),
      engine: { name: "sherpa-onnx", segmentation_model: path.basename(config.segmentationModel.path), embedding_model: path.basename(config.embeddingModel.path) },
      parameters
    };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
