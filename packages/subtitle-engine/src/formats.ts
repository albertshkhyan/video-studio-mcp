import type { SubtitleCue, Ticks } from "@video-studio/project-schema";
import { TICKS_PER_SECOND, secondsToTicks } from "@video-studio/project-schema";

function stamp(ticks: Ticks, sep: "," | "."): string {
  const totalMs = Math.round((ticks / TICKS_PER_SECOND) * 1000);
  const ms = totalMs % 1000;
  const s = Math.floor(totalMs / 1000);
  const pad = (n: number, w = 2) => String(n).padStart(w, "0");
  return `${pad(Math.floor(s / 3600))}:${pad(Math.floor(s / 60) % 60)}:${pad(s % 60)}${sep}${pad(ms, 3)}`;
}

/** Cue text is untrusted: strip control characters and markup-like tags. */
function cleanText(text: string, format: "srt" | "vtt"): string {
  let out = text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "").replace(/\r\n?/g, "\n");
  out = out.replace(/\n{2,}/g, "\n");
  if (format === "vtt") out = out.replace(/-->/g, "→").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  return out.trim();
}

export function toSrt(cues: readonly SubtitleCue[]): string {
  return (
    cues
      .filter((c) => c.end > c.start && c.text.trim())
      .map((c, i) => `${i + 1}\n${stamp(c.start, ",")} --> ${stamp(c.end, ",")}\n${cleanText(c.text, "srt")}\n`)
      .join("\n") + (cues.length ? "" : "")
  );
}

export function toVtt(cues: readonly SubtitleCue[]): string {
  const body = cues
    .filter((c) => c.end > c.start && c.text.trim())
    .map((c) => `${stamp(c.start, ".")} --> ${stamp(c.end, ".")}\n${c.speaker ? `<v ${cleanText(c.speaker, "vtt")}>` : ""}${cleanText(c.text, "vtt")}\n`)
    .join("\n");
  return `WEBVTT\n\n${body}`;
}

/** Parse SRT or WebVTT text into cue fields (times in ticks). */
export function parseSubtitles(text: string): Array<{ start: Ticks; end: Ticks; text: string }> {
  const cues: Array<{ start: Ticks; end: Ticks; text: string }> = [];
  const blocks = text.replace(/\r\n?/g, "\n").split(/\n{2,}/);
  const time = /(?:(\d+):)?(\d{1,2}):(\d{2})[.,](\d{1,3})\s*-->\s*(?:(\d+):)?(\d{1,2}):(\d{2})[.,](\d{1,3})/;
  for (const block of blocks) {
    const lines = block.split("\n");
    const idx = lines.findIndex((l) => time.test(l));
    if (idx < 0) continue;
    const m = time.exec(lines[idx]!)!;
    const toSeconds = (h: string | undefined, mi: string, s: string, ms: string) => Number(h ?? 0) * 3600 + Number(mi) * 60 + Number(s) + Number(ms.padEnd(3, "0")) / 1000;
    const start = secondsToTicks(toSeconds(m[1], m[2]!, m[3]!, m[4]!));
    const end = secondsToTicks(toSeconds(m[5], m[6]!, m[7]!, m[8]!));
    const body = lines.slice(idx + 1).join("\n").replace(/<[^>]+>/g, "").trim();
    if (end > start && body) cues.push({ start, end, text: body.slice(0, 2000) });
  }
  return cues;
}
