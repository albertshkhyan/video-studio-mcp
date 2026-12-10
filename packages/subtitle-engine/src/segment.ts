import { type CaptionStyle, type CueWord, type Ticks, TICKS_PER_SECOND } from "@video-studio/project-schema";

export interface CueDraft {
  start: Ticks;
  end: Ticks;
  /** Lines joined with "\n". */
  text: string;
  words: CueWord[];
  /** Set when every word of the cue has the same speaker. */
  speaker?: string;
}

export interface SegmentOptions {
  /** A pause at least this long starts a new caption. */
  pauseSeconds?: number;
  /** Shortest time a caption stays on screen. */
  minCueSeconds?: number;
  /** Gap left between consecutive captions. */
  gapSeconds?: number;
}

/** Wrap words into at most `maxLines` lines of `maxChars`; undefined if they do not fit. */
export function wrapWords(words: readonly string[], maxChars: number, maxLines: number): string[] | undefined {
  const lines: string[] = [];
  let line = "";
  for (const w of words) {
    const candidate = line ? `${line} ${w}` : w;
    if (candidate.length <= maxChars || !line) {
      line = candidate;
    } else {
      lines.push(line);
      line = w;
    }
  }
  if (line) lines.push(line);
  if (lines.length > maxLines || lines.some((l) => l.length > maxChars && l.includes(" "))) return undefined;
  if (lines.length === 2) {
    // Balance two lines so the bottom one is not a lone word.
    const all = words.join(" ");
    let best = lines;
    let bestDiff = Math.abs(lines[0]!.length - lines[1]!.length);
    for (let i = 1; i < words.length; i++) {
      const a = words.slice(0, i).join(" ");
      const b = words.slice(i).join(" ");
      if (a.length > maxChars || b.length > maxChars) continue;
      const diff = Math.abs(a.length - b.length);
      if (diff < bestDiff || (diff === bestDiff && a.length >= b.length)) {
        best = [a, b];
        bestDiff = diff;
      }
    }
    if (best.join(" ") === all) return best;
  }
  return lines;
}

const SENTENCE_END = /[.!?…]["')\]]*$/;
const CLAUSE_END = /[,;:]["')\]]*$/;

/**
 * Group timed words (timeline time) into readable captions using the style's
 * line length, line count and maximum duration. Breaks prefer sentence ends,
 * then pauses, then clause ends.
 */
export function wordsToCues(words: readonly CueWord[], style: Pick<CaptionStyle, "maxCharsPerLine" | "maxLines" | "maxCueSeconds">, options: SegmentOptions = {}): CueDraft[] {
  const pause = (options.pauseSeconds ?? 0.6) * TICKS_PER_SECOND;
  const minCue = (options.minCueSeconds ?? 0.8) * TICKS_PER_SECOND;
  const gap = (options.gapSeconds ?? 0.04) * TICKS_PER_SECOND;
  const maxCue = style.maxCueSeconds * TICKS_PER_SECOND;
  const capacity = style.maxCharsPerLine * style.maxLines;
  const clean = words.map((w) => ({ ...w, text: w.text.trim() })).filter((w) => w.text && w.end >= w.start);

  const groups: CueWord[][] = [];
  let current: CueWord[] = [];
  const flush = () => {
    if (current.length) groups.push(current);
    current = [];
  };
  for (const word of clean) {
    if (current.length) {
      const prev = current[current.length - 1]!;
      const fits = wrapWords([...current, word].map((w) => w.text), style.maxCharsPerLine, style.maxLines) !== undefined;
      const tooLong = word.end - current[0]!.start > maxCue;
      const paused = word.start - prev.end >= pause;
      const chars = current.map((w) => w.text).join(" ").length;
      const sentenceDone = SENTENCE_END.test(prev.text);
      const clauseDone = CLAUSE_END.test(prev.text) && chars >= capacity * 0.6;
      const speakerChanged = (word.speaker ?? "") !== (prev.speaker ?? "");
      if (!fits || tooLong || paused || sentenceDone || clauseDone || speakerChanged) flush();
    }
    current.push(word);
  }
  flush();

  const cues: CueDraft[] = groups.map((g) => ({
    start: g[0]!.start,
    end: g[g.length - 1]!.end,
    text: (wrapWords(g.map((w) => w.text), style.maxCharsPerLine, style.maxLines) ?? [g.map((w) => w.text).join(" ")]).join("\n"),
    words: g,
    ...(g[0]!.speaker ? { speaker: g[0]!.speaker } : {})
  }));
  // Keep each caption readable for a minimum time without overlapping the next one.
  for (let i = 0; i < cues.length; i++) {
    const cue = cues[i]!;
    const next = cues[i + 1];
    const limit = next ? next.start - gap : Number.MAX_SAFE_INTEGER;
    if (cue.end - cue.start < minCue) cue.end = Math.max(cue.end, Math.min(cue.start + minCue, limit));
    if (cue.end <= cue.start) cue.end = cue.start + 1;
  }
  return cues;
}
