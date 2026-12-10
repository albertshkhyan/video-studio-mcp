import type { CaptionStyle, CueWord, SubtitleCue, Ticks } from "@video-studio/project-schema";
import { TICKS_PER_SECOND } from "@video-studio/project-schema";

/** ASS colour: &HAABBGGRR, where alpha 00 is opaque. */
function assColor(hex: string, opacity = 1): string {
  const h = hex.replace("#", "");
  const alpha = Math.round((1 - Math.max(0, Math.min(1, opacity))) * 255);
  const pair = (n: number) => n.toString(16).toUpperCase().padStart(2, "0");
  return `&H${pair(alpha)}${h.slice(4, 6)}${h.slice(2, 4)}${h.slice(0, 2)}`.toUpperCase();
}

/** Inline colour override (no alpha): &HBBGGRR&. */
function inlineColor(hex: string): string {
  const h = hex.replace("#", "").toUpperCase();
  return `&H${h.slice(4, 6)}${h.slice(2, 4)}${h.slice(0, 2)}&`;
}

function assTime(ticks: Ticks): string {
  const cs = Math.max(0, Math.round((ticks / TICKS_PER_SECOND) * 100));
  const h = Math.floor(cs / 360000);
  const m = Math.floor(cs / 6000) % 60;
  const s = Math.floor(cs / 100) % 60;
  return `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}.${String(cs % 100).padStart(2, "0")}`;
}

/**
 * Cue text is untrusted. Braces would start override blocks and backslashes
 * escape sequences, so both are neutralised; control characters are dropped.
 */
/** The informational Name field of a Dialogue line: no field separators, override braces or line breaks. */
export function assName(speaker: string | undefined): string {
  return (speaker ?? "").replace(/[\u0000-\u001f\u007f,{}\\]/g, " ").replace(/\s+/g, " ").trim().slice(0, 64);
}

export function assText(text: string, uppercase = false): string {
  let out = text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "").replace(/\r\n?/g, "\n");
  out = out.replace(/\{/g, "(").replace(/\}/g, ")").replace(/\\/g, "/");
  if (uppercase) out = out.toLocaleUpperCase();
  return out
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .join("\\N");
}

const ALIGNMENT = { bottom: 2, middle: 5, top: 8 } as const;

function styleLine(name: string, s: CaptionStyle, primary: string, secondary: string): string {
  const box = s.background === "box";
  const outline = box ? assColor(s.backgroundColor, s.backgroundOpacity) : assColor(s.outlineColor);
  const back = box ? assColor(s.backgroundColor, s.backgroundOpacity) : assColor("#000000", 0.5);
  return [
    `Style: ${name}`,
    s.font.replace(/[,\r\n]/g, " "),
    Math.round(s.fontSize),
    primary,
    secondary,
    outline,
    back,
    s.bold ? -1 : 0,
    0,
    0,
    0,
    100,
    100,
    0,
    0,
    box ? 3 : 1,
    s.outlineWidth,
    s.shadow,
    ALIGNMENT[s.position],
    s.marginH,
    s.marginH,
    s.position === "middle" ? 0 : s.marginV,
    1
  ].join(",");
}

/** Rebuild a cue's text with one word coloured, keeping the cue's line breaks. */
function highlightWord(cue: SubtitleCue, words: readonly CueWord[], index: number, s: CaptionStyle): string {
  const lines = cue.text.split("\n").map((l) => l.trim().split(/\s+/).filter(Boolean));
  let i = 0;
  const color = inlineColor(s.highlightColor);
  return lines
    .map((line) =>
      line
        .map((w) => {
          const text = assText(w, s.uppercase);
          const marked = i === index && words[index] ? `{\\c${color}}${text}{\\r}` : text;
          i++;
          return marked;
        })
        .join(" ")
    )
    .join("\\N");
}

/** Karaoke text: each word fills in with the highlight colour as it is spoken. */
function karaokeText(cue: SubtitleCue, words: readonly CueWord[], s: CaptionStyle): string {
  const lines = cue.text.split("\n").map((l) => l.trim().split(/\s+/).filter(Boolean));
  const cs = (ticks: number) => Math.max(0, Math.round((ticks / TICKS_PER_SECOND) * 100));
  let i = 0;
  let cursor = cue.start;
  const out: string[] = [];
  for (const line of lines) {
    const parts: string[] = [];
    for (const w of line) {
      const word = words[i];
      const next = words[i + 1];
      let prefix = "";
      if (word) {
        const lead = cs(word.start - cursor);
        if (lead > 0) prefix += `{\\k${lead}}`;
        const until = next ? next.start : cue.end;
        prefix += `{\\kf${Math.max(1, cs(until - word.start))}}`;
        cursor = until;
      }
      parts.push(`${prefix}${assText(w, s.uppercase)}`);
      i++;
    }
    out.push(parts.join(" "));
  }
  return out.join("\\N");
}

/** Do the cue's words match its text word for word (needed for highlighting)? */
function wordsAlign(cue: SubtitleCue): cue is SubtitleCue & { words: CueWord[] } {
  if (!cue.words?.length) return false;
  const count = cue.text.split(/\s+/).filter(Boolean).length;
  return count === cue.words.length;
}

/**
 * Write cues as an ASS script sized to the project, so libass draws them at
 * the same place and scale in every render.
 */
export function toAss(cues: readonly SubtitleCue[], style: CaptionStyle, canvas: { width: number; height: number; title?: string }): string {
  const header = [
    "[Script Info]",
    `Title: ${(canvas.title ?? "video-studio captions").replace(/[\r\n]/g, " ")}`,
    "ScriptType: v4.00+",
    `PlayResX: ${canvas.width}`,
    `PlayResY: ${canvas.height}`,
    "WrapStyle: 2",
    "ScaledBorderAndShadow: yes",
    "YCbCr Matrix: TV.709",
    "",
    "[V4+ Styles]",
    "Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding",
    styleLine("Default", style, assColor(style.primaryColor), assColor(style.highlightColor)),
    // Karaoke fills from SecondaryColour (not yet spoken) to PrimaryColour (spoken).
    styleLine("Karaoke", style, assColor(style.highlightColor), assColor(style.primaryColor)),
    "",
    "[Events]",
    "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text"
  ];
  const events: string[] = [];
  let name = "";
  const dialogue = (start: Ticks, end: Ticks, styleName: string, text: string) => {
    if (end > start && text) events.push(`Dialogue: 0,${assTime(start)},${assTime(end)},${styleName},${name},0,0,0,,${text}`);
  };
  for (const cue of [...cues].sort((a, b) => a.start - b.start)) {
    if (cue.end <= cue.start || !cue.text.trim()) continue;
    name = assName(cue.speaker);
    if (style.highlight === "karaoke" && wordsAlign(cue)) {
      dialogue(cue.start, cue.end, "Karaoke", karaokeText(cue, cue.words, style));
    } else if (style.highlight === "word" && wordsAlign(cue)) {
      const words = cue.words;
      if (words[0]!.start > cue.start) dialogue(cue.start, words[0]!.start, "Default", assText(cue.text, style.uppercase));
      words.forEach((w, i) => {
        const end = i + 1 < words.length ? Math.max(w.end, words[i + 1]!.start) : cue.end;
        dialogue(Math.max(cue.start, w.start), Math.min(cue.end, end), "Default", highlightWord(cue, words, i, style));
      });
    } else {
      dialogue(cue.start, cue.end, "Default", assText(cue.text, style.uppercase));
    }
  }
  return `${header.join("\n")}\n${events.join("\n")}\n`;
}

/** Shift cues so `origin` becomes 0 and keep only those inside [origin, end). */
export function windowCues(cues: readonly SubtitleCue[], origin: Ticks, end: Ticks): SubtitleCue[] {
  return cues
    .filter((c) => c.end > origin && c.start < end)
    .map((c) => ({
      ...c,
      start: Math.max(0, c.start - origin),
      end: Math.min(end, c.end) - origin,
      ...(c.words ? { words: c.words.map((w) => ({ ...w, start: Math.max(0, w.start - origin), end: Math.max(0, w.end - origin) })) } : {})
    }));
}
