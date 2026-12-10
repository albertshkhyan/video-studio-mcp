import type { DemoScene, DemoSubmission } from "./contracts.js";

/**
 * Turns a Demo Pilot submission into a timed plan: scenes in order, how long
 * each lasts once its narration fits, interaction and feature markers, and
 * captions. Pure: media lengths and narration lengths are passed in.
 */

/** Words per second a viewer reads comfortably, used when there is no voice. */
export const READING_CHARS_PER_SECOND = 15;
/** Narration starts this long after its scene does. */
export const NARRATION_LEAD = 0.25;
const MAX_CAPTION_CHARS = 84;

export interface PlannedScene {
  index: number;
  id: string;
  featureId?: string;
  start: number;
  duration: number;
  source: { kind: "recording"; recordingId: string; in: number; out: number } | { kind: "screenshot"; screenshotId: string };
  /** Seconds the last recorded frame is held after `out` so the narration fits. */
  hold: number;
  title?: string;
  narration?: string;
  /** Timeline time the narration starts, and its length (voice or reading estimate). */
  narrationAt?: number;
  narrationSeconds?: number;
  transition: DemoScene["transition"];
}

export interface DemoPlan {
  scenes: PlannedScene[];
  duration: number;
  markers: { at: number; label: string; note?: string }[];
  captions: { start: number; end: number; text: string }[];
  warnings: string[];
}

export interface DemoMedia {
  /** Length of each recording in seconds. */
  recordings: ReadonlyMap<string, number>;
  screenshots: ReadonlySet<string>;
}

/** Scenes from the storyboard, or from features, or each recording whole. */
export function demoScenes(s: DemoSubmission, media: DemoMedia, warnings: string[]): DemoScene[] {
  if (s.storyboard?.length) return s.storyboard;
  const fromFeatures = s.features.flatMap((f): DemoScene[] =>
    f.recording_id && f.start !== undefined && f.end !== undefined && f.end > f.start
      ? [{ id: f.id, feature_id: f.id, source: { recording_id: f.recording_id, start: f.start, end: f.end }, title: f.title, transition: "cut" }]
      : []
  );
  if (fromFeatures.length) return fromFeatures;
  warnings.push("No storyboard and no feature ranges: every recording is used whole, then every screenshot.");
  return [
    ...s.recordings.map((r): DemoScene => ({ id: r.id, source: { recording_id: r.id, start: 0, end: media.recordings.get(r.id) ?? 0 }, ...(r.label ? { title: r.label } : {}), transition: "cut" })),
    ...s.screenshots.map((sh): DemoScene => ({ id: sh.id, source: { screenshot_id: sh.id, duration: 4 }, ...(sh.caption ? { title: sh.caption } : {}), transition: "cut" }))
  ];
}

export function readingSeconds(text: string): number {
  return Math.max(1.5, text.trim().length / READING_CHARS_PER_SECOND);
}

/** Sentences, with long ones broken at word boundaries, for captions. */
export function captionChunks(text: string, max = MAX_CAPTION_CHARS): string[] {
  const sentences = text
    .replace(/\s+/g, " ")
    .trim()
    .split(/(?<=[.!?…])\s+/)
    .filter(Boolean);
  const out: string[] = [];
  for (const sentence of sentences) {
    if (sentence.length <= max) {
      out.push(sentence);
      continue;
    }
    let line = "";
    for (const word of sentence.split(" ")) {
      if (line && line.length + 1 + word.length > max) {
        out.push(line);
        line = word;
      } else line = line ? `${line} ${word}` : word;
    }
    if (line) out.push(line);
  }
  return out;
}

/** Spread chunks over [start, end] in proportion to their length. */
function timeChunks(chunks: string[], start: number, end: number): { start: number; end: number; text: string }[] {
  const total = chunks.reduce((n, c) => n + c.length, 0) || 1;
  let t = start;
  return chunks.map((text) => {
    const d = ((end - start) * text.length) / total;
    const cue = { start: t, end: t + d, text };
    t += d;
    return cue;
  });
}

const round = (v: number) => Math.round(v * 1000) / 1000;

/**
 * @param narrationSeconds Length of the spoken narration per scene index,
 *   when a voice made it; otherwise the reading time of the text is used.
 */
export function planDemo(s: DemoSubmission, media: DemoMedia, narrationSeconds: ReadonlyMap<number, number> = new Map()): DemoPlan {
  const warnings: string[] = [];
  const scenes: PlannedScene[] = [];
  const padding = s.narration?.padding ?? 0.4;
  let cursor = 0;
  for (const [index, scene] of demoScenes(s, media, warnings).entries()) {
    const id = scene.id ?? `scene_${index + 1}`;
    let source: PlannedScene["source"];
    let length: number;
    if ("recording_id" in scene.source) {
      const full = media.recordings.get(scene.source.recording_id);
      if (full === undefined) {
        warnings.push(`Scene ${id}: recording "${scene.source.recording_id}" is not in the submission; skipped.`);
        continue;
      }
      if (scene.source.start >= full) {
        warnings.push(`Scene ${id}: starts at ${scene.source.start} s but the recording is ${round(full)} s long; skipped.`);
        continue;
      }
      const out = Math.min(scene.source.end, full);
      if (out < scene.source.end) warnings.push(`Scene ${id}: ends past the recording (${round(full)} s); cut at its end.`);
      source = { kind: "recording", recordingId: scene.source.recording_id, in: scene.source.start, out };
      length = out - scene.source.start;
    } else {
      if (!media.screenshots.has(scene.source.screenshot_id)) {
        warnings.push(`Scene ${id}: screenshot "${scene.source.screenshot_id}" is not in the submission; skipped.`);
        continue;
      }
      source = { kind: "screenshot", screenshotId: scene.source.screenshot_id };
      length = scene.source.duration;
    }
    const text = scene.narration?.trim();
    let hold = 0;
    let duration = length;
    let narrationSecs: number | undefined;
    if (text) {
      narrationSecs = narrationSeconds.get(index) ?? readingSeconds(text);
      const needed = NARRATION_LEAD + narrationSecs + padding;
      if (needed > length) {
        if (source.kind === "screenshot") duration = needed;
        else {
          hold = needed - length;
          duration = needed;
        }
      }
    }
    scenes.push({
      index,
      id,
      ...(scene.feature_id ? { featureId: scene.feature_id } : {}),
      start: round(cursor),
      duration: round(duration),
      source,
      hold: round(hold),
      ...(scene.title ? { title: scene.title } : {}),
      ...(text ? { narration: text, narrationAt: round(cursor + NARRATION_LEAD), narrationSeconds: round(narrationSecs!) } : {}),
      transition: index === 0 ? "cut" : scene.transition
    });
    cursor += duration;
  }
  if (!scenes.length) warnings.push("No usable scene: the demo is empty.");

  // Markers: features at their first scene, interactions where their recording time is shown.
  const markers: DemoPlan["markers"] = [];
  const features = new Map(s.features.map((f) => [f.id, f]));
  const seen = new Set<string>();
  for (const sc of scenes) {
    if (sc.featureId && !seen.has(sc.featureId)) {
      seen.add(sc.featureId);
      const f = features.get(sc.featureId);
      if (f) markers.push({ at: sc.start, label: `Feature: ${f.title}`.slice(0, 256), ...(f.description ? { note: f.description.slice(0, 2000) } : {}) });
      else warnings.push(`Scene ${sc.id}: feature "${sc.featureId}" is not in the submission.`);
    }
  }
  for (const i of s.interactions) {
    for (const sc of scenes) {
      if (sc.source.kind === "recording" && sc.source.recordingId === i.recording_id && i.at >= sc.source.in && i.at < sc.source.out) {
        markers.push({ at: round(sc.start + i.at - sc.source.in), label: `${i.kind.replace("_", " ")}${i.label ? `: ${i.label}` : ""}`.slice(0, 256) });
      }
    }
  }
  markers.sort((a, b) => a.at - b.at);
  if (markers.length > 1000) {
    warnings.push(`${markers.length} markers; only the first 1000 were kept.`);
    markers.length = 1000;
  }

  // Captions: narration where it is spoken (or would be read); titles where nothing is said.
  const captions: DemoPlan["captions"] = [];
  if (s.output.captions) {
    for (const sc of scenes) {
      if (sc.narration && sc.narrationAt !== undefined && sc.narrationSeconds !== undefined) {
        for (const cue of timeChunks(captionChunks(sc.narration), sc.narrationAt, sc.narrationAt + sc.narrationSeconds)) captions.push({ start: round(cue.start), end: round(cue.end), text: cue.text });
      } else if (sc.title) {
        captions.push({ start: sc.start, end: round(sc.start + Math.min(3, sc.duration)), text: sc.title.slice(0, 200) });
      }
    }
  }
  return { scenes, duration: round(cursor), markers, captions, warnings };
}
