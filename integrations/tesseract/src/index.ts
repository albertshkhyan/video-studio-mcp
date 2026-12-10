import { StudioError, type StudioConfig, runProcess } from "@video-studio/core";

export type TesseractConfig = StudioConfig["engines"]["tesseract"];

export interface OcrLine {
  /** Recognised text (untrusted). */
  text: string;
  /** Mean word confidence, 0-100. */
  confidence: number;
  /** Bounding box in image pixels. */
  box: { left: number; top: number; width: number; height: number };
}

export interface OcrResult {
  lines: OcrLine[];
  /** Lines joined with newlines. */
  text: string;
  /** Mean confidence of the kept lines, 0-100 (0 when nothing was read). */
  confidence: number;
}

/**
 * Parse Tesseract's TSV output (level, page, block, paragraph, line, word,
 * left, top, width, height, conf, text) into lines.
 */
export function parseTsv(tsv: string, minWordConfidence = 0): OcrResult {
  const lines = new Map<string, { words: string[]; confs: number[]; l: number; t: number; r: number; b: number }>();
  for (const row of tsv.split("\n").slice(1)) {
    const cols = row.split("\t");
    if (cols.length < 12 || cols[0] !== "5") continue;
    const conf = Number(cols[10]);
    const text = cols.slice(11).join("\t").trim();
    if (!text || !Number.isFinite(conf) || conf < minWordConfidence) continue;
    const key = `${cols[1]}.${cols[2]}.${cols[3]}.${cols[4]}`;
    const [left, top, width, height] = cols.slice(6, 10).map(Number) as [number, number, number, number];
    const line = lines.get(key) ?? { words: [], confs: [], l: left, t: top, r: left + width, b: top + height };
    line.words.push(text);
    line.confs.push(conf);
    line.l = Math.min(line.l, left);
    line.t = Math.min(line.t, top);
    line.r = Math.max(line.r, left + width);
    line.b = Math.max(line.b, top + height);
    lines.set(key, line);
  }
  const out: OcrLine[] = [...lines.values()].map((l) => ({
    text: l.words.join(" ").slice(0, 500),
    confidence: l.confs.reduce((a, c) => a + c, 0) / l.confs.length,
    box: { left: l.l, top: l.t, width: l.r - l.l, height: l.b - l.t }
  }));
  return {
    lines: out,
    text: out.map((l) => l.text).join("\n"),
    confidence: out.length ? out.reduce((a, l) => a + l.confidence, 0) / out.length : 0
  };
}

/** Read the text in one image file. Runs Tesseract as a separate program with a minimal environment. */
export async function recognizeText(config: TesseractConfig, image: string, options: { signal?: AbortSignal; minWordConfidence?: number } = {}): Promise<OcrResult> {
  const result = await runProcess(config.path, [image, "stdout", "-l", config.languages, "--psm", "11", "tsv"], {
    timeoutMs: config.timeoutMs,
    ...(options.signal ? { signal: options.signal } : {}),
    maxStdoutBytes: 4 * 1024 * 1024,
    missingHint: "Install Tesseract (macOS: brew install tesseract; Apache-2.0) or set engines.tesseract.path."
  });
  return parseTsv(result.stdout, options.minWordConfidence ?? 0);
}

/** Version line of the configured binary, or an error explaining what is missing. */
export async function tesseractVersion(config: TesseractConfig): Promise<string> {
  try {
    const r = await runProcess(config.path, ["--version"], { timeoutMs: 10_000 });
    return (r.stdout || r.stderr).split("\n")[0]!.trim();
  } catch (error) {
    throw new StudioError("dependency_missing", `Tesseract (${config.path}) is not available: ${(error as Error).message}`, "macOS: brew install tesseract.");
  }
}
