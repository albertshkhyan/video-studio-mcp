import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { StudioError, type StudioConfig, runProcess } from "@video-studio/core";
import { type Ffmpeg, extractAudio } from "@video-studio/media-engine";
import { type Asset, type Ticks, type Transcript, type TranscriptSegment, type TranscriptWord, TICKS_PER_SECOND } from "@video-studio/project-schema";
import { randomId } from "@video-studio/timeline";
import * as z from "zod/v4";

export type WhisperConfig = StudioConfig["engines"]["whisper"];

/**
 * whisper.cpp tends to drop disfluencies. An initial prompt written with
 * fillers makes it keep "um", "uh" and similar, which filler removal needs.
 */
export const FILLER_PROMPT = "Umm, let me think like, hmm... Okay, here's what I'm, like, thinking. Uh, so, you know, I mean...";

const TokenSchema = z.object({
  text: z.string(),
  offsets: z.object({ from: z.number(), to: z.number() }),
  p: z.number().optional()
});
const OutputSchema = z.object({
  result: z.object({ language: z.string().optional() }).optional(),
  transcription: z.array(
    z.object({
      offsets: z.object({ from: z.number(), to: z.number() }),
      text: z.string(),
      tokens: z.array(TokenSchema).optional()
    })
  )
});
type WhisperOutput = z.infer<typeof OutputSchema>;

export interface TranscribeOptions {
  /** Spoken language ("auto" or a code such as "en"); defaults to the config. */
  language?: string;
  /** Keep filler words ("um", "uh") in the transcript. */
  keepFillers?: boolean;
  /** Extra context to bias spelling (names, product terms). Untrusted text is fine here: it only biases recognition. */
  prompt?: string;
  /** Source range to transcribe (default: the whole asset). */
  start?: Ticks;
  end?: Ticks;
  signal?: AbortSignal;
  onProgress?: (fraction: number) => void;
}

export type TranscriptDraft = Omit<Transcript, "id" | "projectId" | "createdAt">;

export function whisperAvailable(config: WhisperConfig): { ok: boolean; reason?: string } {
  if (!config.model) return { ok: false, reason: "No whisper model configured (engines.whisper.model or VIDEO_STUDIO_WHISPER_MODEL)." };
  return { ok: true };
}

const ms = (n: number): Ticks => Math.round((n / 1000) * TICKS_PER_SECOND);

/** Turn whisper.cpp tokens into words with source-time timestamps and confidence. */
export function parseWhisperOutput(raw: unknown, offset: Ticks): { language?: string; segments: TranscriptSegment[] } {
  const parsed: WhisperOutput = OutputSchema.parse(raw);
  const segments: TranscriptSegment[] = [];
  for (const seg of parsed.transcription) {
    const words: TranscriptWord[] = [];
    let current: { text: string; start: number; end: number; ps: number[] } | undefined;
    const push = () => {
      if (current && current.text.trim()) {
        const confidence = current.ps.length ? current.ps.reduce((a, b) => a + b, 0) / current.ps.length : 0.5;
        words.push({ start: offset + ms(current.start), end: offset + ms(Math.max(current.end, current.start)), text: current.text.trim().slice(0, 200), confidence: Math.max(0, Math.min(1, confidence)) });
      }
      current = undefined;
    };
    for (const token of seg.tokens ?? []) {
      if (/^\[_.*_?\]$/.test(token.text.trim()) || token.text.startsWith("[_")) continue;
      const startsWord = token.text.startsWith(" ") || !current;
      const isPunct = /^[\s]*[.,!?;:…"')\]]+$/.test(token.text);
      if (startsWord && !isPunct) {
        push();
        current = { text: token.text, start: token.offsets.from, end: token.offsets.to, ps: token.p !== undefined ? [token.p] : [] };
      } else if (current) {
        current.text += token.text;
        if (!isPunct) current.end = Math.max(current.end, token.offsets.to);
        if (!isPunct && token.p !== undefined) current.ps.push(token.p);
      }
    }
    push();
    const text = seg.text.trim();
    if (!text) continue;
    if (words.length === 0) {
      segments.push({ id: randomId("seg"), start: offset + ms(seg.offsets.from), end: offset + ms(Math.max(seg.offsets.to, seg.offsets.from)), text: text.slice(0, 5000), confidence: 0.5, words });
      continue;
    }
    for (const sentence of splitSentences(words)) {
      segments.push({
        id: randomId("seg"),
        start: sentence[0]!.start,
        end: sentence[sentence.length - 1]!.end,
        text: sentence.map((w) => w.text).join(" ").slice(0, 5000),
        confidence: sentence.reduce((a, w) => a + w.confidence, 0) / sentence.length,
        words: sentence
      });
    }
  }
  return { ...(parsed.result?.language ? { language: parsed.result.language } : {}), segments };
}

/** A pause at least this long ends a transcript segment even without punctuation. */
const SEGMENT_PAUSE = TICKS_PER_SECOND;

/**
 * whisper.cpp segments are decoding windows (up to 30 s). Split them into
 * sentences, and at long pauses, so segments are useful units for selection.
 */
export function splitSentences(words: readonly TranscriptWord[]): TranscriptWord[][] {
  const out: TranscriptWord[][] = [];
  let current: TranscriptWord[] = [];
  for (const [i, w] of words.entries()) {
    current.push(w);
    const next = words[i + 1];
    const sentenceEnd = /[.!?…]["')\]]*$/.test(w.text) && !/^(?:[A-Z]\.){1,3}$|^(?:e\.g|i\.e|etc|vs|mr|mrs|ms|dr)\.$/i.test(w.text);
    if (!next || sentenceEnd || next.start - w.end >= SEGMENT_PAUSE) {
      out.push(current);
      current = [];
    }
  }
  return out;
}

/**
 * Transcribe an asset's speech with whisper.cpp. Runs entirely locally; the
 * result is a model interpretation, not a measurement.
 */
export async function transcribe(ffmpeg: Ffmpeg, config: WhisperConfig, asset: Asset, options: TranscribeOptions = {}): Promise<TranscriptDraft> {
  const availability = whisperAvailable(config);
  if (!availability.ok || !config.model) {
    throw new StudioError(
      "dependency_missing",
      `Transcription is not configured: ${availability.reason}`,
      'Install whisper.cpp (macOS: brew install whisper-cpp), download a ggml model (e.g. ggml-base.en.bin or ggml-small.bin from huggingface.co/ggerganov/whisper.cpp) and set engines.whisper.model in video-studio.config.json.'
    );
  }
  if (!asset.media.hasAudio) throw new StudioError("unsupported", `"${asset.name}" has no audio to transcribe.`);
  const start = options.start ?? 0;
  const end = options.end ?? asset.media.durationTicks;
  const language = options.language ?? config.language;
  const prompt = [options.keepFillers ? FILLER_PROMPT : "", options.prompt ?? ""].filter(Boolean).join(" ").slice(0, 1000);

  const dir = await mkdtemp(path.join(tmpdir(), "vs-whisper-"));
  try {
    const wav = path.join(dir, "audio.wav");
    await extractAudio(ffmpeg, asset, wav, { start, end, sampleRate: 16000, mono: true }, options.signal);
    options.onProgress?.(0.05);
    const base = path.join(dir, "out");
    const args = ["-m", config.model, "-f", wav, "-ojf", "-of", base, "-np", "-pp", "-l", language, "-t", String(config.threads)];
    if (prompt) args.push("--prompt", prompt);
    await runProcess(config.path, args, {
      timeoutMs: config.timeoutMs,
      ...(options.signal ? { signal: options.signal } : {}),
      missingHint: "Install whisper.cpp (macOS: brew install whisper-cpp) or set engines.whisper.path in video-studio.config.json.",
      onStderrLine: (line) => {
        const m = /progress\s*=\s*(\d+)%/.exec(line);
        if (m) options.onProgress?.(0.05 + (Number(m[1]) / 100) * 0.9);
      }
    });
    let raw: unknown;
    try {
      raw = JSON.parse(await readFile(`${base}.json`, "utf8"));
    } catch {
      throw new StudioError("process_failed", "whisper.cpp did not produce a readable JSON transcript.");
    }
    const { language: detected, segments } = parseWhisperOutput(raw, start);
    return {
      schemaVersion: 1,
      assetId: asset.id,
      provenance: "ai_interpretation",
      language: detected ?? language,
      engine: { name: "whisper.cpp", model: path.basename(config.model) },
      parameters: { language, keepFillers: Boolean(options.keepFillers), ...(options.prompt ? { prompt: options.prompt.slice(0, 200) } : {}) },
      segments,
      range: { start, end }
    };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
