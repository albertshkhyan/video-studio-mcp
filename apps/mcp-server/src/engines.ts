import { accessSync, constants, existsSync } from "node:fs";
import path from "node:path";
import { NON_COMMERCIAL_LICENSE } from "@video-studio/core";
import { locateRuntime } from "@video-studio/onnx-detect";
import { listVoices } from "@video-studio/piper";
import type { Studio } from "./studio.js";

/** Resolve a command the way the OS would (absolute path, or a search of PATH), without running it. */
export function findExecutable(command: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const runnable = (p: string) => {
    try {
      accessSync(p, constants.X_OK);
      return true;
    } catch {
      return false;
    }
  };
  if (command.includes("/") || command.includes("\\")) return runnable(command) ? command : undefined;
  const exts = process.platform === "win32" ? (env.PATHEXT ?? ".EXE;.CMD;.BAT").split(";") : [""];
  for (const dir of (env.PATH ?? "").split(path.delimiter)) {
    if (!dir) continue;
    for (const ext of exts) {
      const candidate = path.join(dir, command + ext);
      if (runnable(candidate)) return candidate;
    }
  }
  return undefined;
}

export interface EngineStatus {
  transcription: { engine: "whisper.cpp"; available: boolean; binary: string; binary_found: boolean; model?: string; model_found: boolean; language: string; reason?: string; hint?: string };
  narration: {
    engine: "piper";
    available: boolean;
    binary: string;
    binary_found: boolean;
    voices: Array<{ id: string; available: boolean; license: string; language?: string; attribution?: string }>;
    reason?: string;
    hint?: string;
  };
  diarization: {
    engine: "sherpa-onnx";
    available: boolean;
    binary: string;
    binary_found: boolean;
    models: Array<{ role: "segmentation" | "embedding"; file: string; found: boolean; license: string; attribution?: string; non_commercial?: true }>;
    reason?: string;
    hint?: string;
  };
  detection: {
    engine: "onnxruntime-node";
    available: boolean;
    /** What detect_objects can find here. */
    kinds: Array<"objects" | "faces">;
    runtime_found: boolean;
    runtime_dir: string | null;
    models: Array<{ role: "objects" | "faces"; file: string; found: boolean; license: string; attribution?: string; non_commercial?: true }>;
    reason?: string;
    hint?: string;
  };
}

/** What the optional speech engines can do on this machine. Nothing is executed. */
export async function engineStatus(studio: Studio): Promise<EngineStatus> {
  const { whisper, piper } = studio.config.engines;
  const whisperBin = findExecutable(whisper.path);
  const modelFound = Boolean(whisper.model && existsSync(whisper.model));
  const transcription: EngineStatus["transcription"] = {
    engine: "whisper.cpp",
    available: Boolean(whisperBin) && modelFound,
    binary: whisperBin ?? whisper.path,
    binary_found: Boolean(whisperBin),
    ...(whisper.model ? { model: path.basename(whisper.model) } : {}),
    model_found: modelFound,
    language: whisper.language
  };
  if (!whisperBin) {
    transcription.reason = `whisper.cpp (${whisper.path}) was not found.`;
    transcription.hint = "macOS: brew install whisper-cpp. Or set engines.whisper.path in video-studio.config.json.";
  } else if (!modelFound) {
    transcription.reason = whisper.model ? `The whisper model file is missing: ${whisper.model}.` : "No whisper model is configured.";
    transcription.hint = "Download a ggml model (e.g. ggml-base.en.bin or ggml-small.bin, MIT) and set engines.whisper.model in video-studio.config.json.";
  }

  const piperBin = findExecutable(piper.path);
  const voices = (await listVoices(piper)).map((v) => ({ id: v.id, available: v.available, license: v.license, ...(v.language ? { language: v.language } : {}), ...(v.attribution ? { attribution: v.attribution } : {}) }));
  const narration: EngineStatus["narration"] = {
    engine: "piper",
    available: Boolean(piperBin) && voices.some((v) => v.available),
    binary: piperBin ?? piper.path,
    binary_found: Boolean(piperBin),
    voices
  };
  if (!piperBin) {
    narration.reason = `Piper (${piper.path}) was not found.`;
    narration.hint = "Install Piper (pip install piper-tts, GPL-3.0, run as a separate program) or set engines.piper.path.";
  } else if (!narration.available) {
    narration.reason = "No Piper voice model is configured or found.";
    narration.hint = "Download a voice (.onnx + .onnx.json), check its licence on its model card, and add it under engines.piper.voices.";
  }
  const { diarization: d } = studio.config.engines;
  const diarizationBin = findExecutable(d.path);
  const models = (["segmentation", "embedding"] as const).flatMap((role) => {
    const m = role === "segmentation" ? d.segmentationModel : d.embeddingModel;
    return m
      ? [{ role, file: path.basename(m.path), found: existsSync(m.path), license: m.license, ...(m.attribution ? { attribution: m.attribution } : {}), ...(NON_COMMERCIAL_LICENSE.test(m.license) ? { non_commercial: true as const } : {}) }]
      : [];
  });
  const diarization: EngineStatus["diarization"] = {
    engine: "sherpa-onnx",
    available: Boolean(diarizationBin) && models.length === 2 && models.every((m) => m.found),
    binary: diarizationBin ?? d.path,
    binary_found: Boolean(diarizationBin),
    models
  };
  if (!diarizationBin) {
    diarization.reason = `sherpa-onnx (${d.path}) was not found.`;
    diarization.hint = "Download a sherpa-onnx release archive (Apache-2.0) from github.com/k2-fsa/sherpa-onnx/releases and set engines.diarization.path to its bin/sherpa-onnx-offline-speaker-diarization.";
  } else if (!diarization.available) {
    diarization.reason = models.length < 2 ? "The speaker segmentation and embedding models are not both configured." : "A configured diarization model file is missing.";
    diarization.hint =
      "Download sherpa-onnx-pyannote-segmentation-3-0 (MIT) and a speaker embedding model from the sherpa-onnx releases, check each model card's licence, and set engines.diarization.segmentationModel and embeddingModel ({path, license}).";
  }
  const det = studio.config.engines.detection;
  const runtimeFound = Boolean(locateRuntime(det.runtimeDir));
  const detModels = (["objects", "faces"] as const).flatMap((role) => {
    const m = role === "objects" ? det.objectModel : det.faceModel;
    return m
      ? [{ role, file: path.basename(m.path), found: existsSync(m.path), license: m.license, ...(m.attribution ? { attribution: m.attribution } : {}), ...(NON_COMMERCIAL_LICENSE.test(m.license) ? { non_commercial: true as const } : {}) }]
      : [];
  });
  const kinds = runtimeFound ? detModels.filter((m) => m.found).map((m) => m.role) : [];
  const detection: EngineStatus["detection"] = {
    engine: "onnxruntime-node",
    available: kinds.length > 0,
    kinds,
    runtime_found: runtimeFound,
    runtime_dir: det.runtimeDir ?? null,
    models: detModels
  };
  if (!runtimeFound) {
    detection.reason = "ONNX Runtime (onnxruntime-node) is not installed.";
    detection.hint = "Run npm run setup:detection: it installs onnxruntime-node (MIT) into the data folder and can download YOLOX-S (Apache-2.0) and YuNet (MIT), printing the config to add.";
  } else if (!detection.available) {
    detection.reason = detModels.length ? "A configured detection model file is missing." : "No detection model is configured.";
    detection.hint = "Set engines.detection.objectModel (a YOLOX ONNX export) and/or faceModel (YuNet) as {path, license}; npm run setup:detection can download both.";
  }
  return { transcription, narration, diarization, detection };
}
