import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { StudioError, type StudioConfig, runProcess } from "@video-studio/core";
import type { Ffmpeg } from "@video-studio/media-engine";

export type PiperConfig = StudioConfig["engines"]["piper"];
export type PiperVoice = PiperConfig["voices"][number];

export interface VoiceInfo {
  id: string;
  model: string;
  available: boolean;
  license: string;
  attribution?: string;
  language?: string;
  sampleRate?: number;
  dataset?: string;
}

/** Configured voices, with details read from each model's .onnx.json when present. */
export async function listVoices(config: PiperConfig): Promise<VoiceInfo[]> {
  const out: VoiceInfo[] = [];
  for (const v of config.voices) {
    const info: VoiceInfo = { id: v.id, model: v.model, available: existsSync(v.model), license: v.license, ...(v.attribution ? { attribution: v.attribution } : {}), ...(v.language ? { language: v.language } : {}) };
    try {
      const meta = JSON.parse(await readFile(`${v.model}.json`, "utf8")) as { language?: { code?: string }; audio?: { sample_rate?: number }; dataset?: string };
      if (!info.language && meta.language?.code) info.language = meta.language.code;
      if (meta.audio?.sample_rate) info.sampleRate = meta.audio.sample_rate;
      if (meta.dataset) info.dataset = String(meta.dataset).slice(0, 128);
    } catch {
      // The voice config is optional for listing; Piper itself will report a missing one.
    }
    out.push(info);
  }
  return out;
}

export function requireVoice(config: PiperConfig, voiceId: string): PiperVoice {
  const voice = config.voices.find((v) => v.id === voiceId);
  if (!voice) {
    throw new StudioError(
      "not_found",
      `Voice "${voiceId}" is not configured.`,
      config.voices.length ? `Configured voices: ${config.voices.map((v) => v.id).join(", ")}.` : "Add voices (model path and licence) under engines.piper.voices in video-studio.config.json."
    );
  }
  if (!existsSync(voice.model)) throw new StudioError("not_found", `The model file of voice "${voiceId}" is missing: ${voice.model}.`);
  return voice;
}

/** Narration text goes to Piper on stdin as one line; control characters are removed. */
export function cleanNarrationText(text: string): string {
  const clean = text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim();
  if (!clean) throw new StudioError("invalid_input", "Narration text is empty.");
  if (clean.length > 5000) throw new StudioError("invalid_input", "A narration segment is limited to 5000 characters.", "Split the script into segments.");
  return clean;
}

export interface SynthesizeOptions {
  /** Speaking speed: 1 = the voice's natural pace (0.5–2). Applied without changing pitch. */
  speed?: number;
  /** Loudness of the produced clip (speech is typically -16 LUFS). */
  loudnessLufs?: number;
  sampleRate?: number;
  signal?: AbortSignal;
}

/**
 * Speak `text` with a configured Piper voice into a WAV file: Piper writes a
 * raw take, then FFmpeg adjusts the speed and normalises loudness.
 */
export async function synthesize(ffmpeg: Ffmpeg, config: PiperConfig, voiceId: string, text: string, output: string, options: SynthesizeOptions = {}): Promise<string> {
  const voice = requireVoice(config, voiceId);
  const line = cleanNarrationText(text);
  const speed = options.speed ?? 1;
  if (speed < 0.5 || speed > 2) throw new StudioError("invalid_input", "speed must be between 0.5 and 2.");
  const dir = await mkdtemp(path.join(tmpdir(), "vs-piper-"));
  try {
    const raw = path.join(dir, "raw.wav");
    await runProcess(config.path, ["--model", voice.model, "--output_file", raw], {
      input: `${line}\n`,
      timeoutMs: config.timeoutMs,
      ...(options.signal ? { signal: options.signal } : {}),
      missingHint: "Install Piper (https://github.com/OHF-Voice/piper1-gpl, e.g. pip install piper-tts) or set engines.piper.path in video-studio.config.json."
    });
    if (!existsSync(raw)) throw new StudioError("process_failed", "Piper finished without writing audio.");
    const filters = [
      ...(Math.abs(speed - 1) > 1e-3 ? [`atempo=${speed.toFixed(4)}`] : []),
      `loudnorm=I=${options.loudnessLufs ?? -16}:TP=-1.5:LRA=11`,
      `aresample=${options.sampleRate ?? 48000}`
    ];
    await ffmpeg.run(["-y", "-loglevel", "error", ...ffmpeg.inputArgs(raw), "-af", filters.join(","), "-ac", "1", "-c:a", "pcm_s16le", ffmpeg.outputArg(output)], {
      timeoutMs: ffmpeg.config.limits.frameTimeoutMs,
      ...(options.signal ? { signal: options.signal } : {})
    });
    return output;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
