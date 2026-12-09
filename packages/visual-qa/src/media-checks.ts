import {
  type Ffmpeg,
  analyzeAudioQuality,
  buildAsset,
  contactSheet,
  detectBlackFrames,
  detectBlurryFrames,
  detectFrozenFrames,
  probeMedia,
  validateExport
} from "@video-studio/media-engine";
import { type VideoProject, TICKS_PER_SECOND, rationalToNumber } from "@video-studio/project-schema";
import { clipEnd, projectDuration } from "@video-studio/timeline";
import type { CheckResult, QaIssue } from "./types.js";

const sec = (t: number) => t / TICKS_PER_SECOND;
const r3 = (x: number) => Math.round(x * 1000) / 1000;

export interface MediaCheckOptions {
  /** Timeline time the file starts at (0 for a full export). */
  startsAt: number;
  /** Timeline seconds the file should cover (default: from startsAt to the end). */
  expectedDuration?: number;
  targetLufs: number;
  truePeakDb: number;
  /** Write a contact sheet of the file here, for a visual review by the agent or user. */
  contactSheetPath?: string;
  signal?: AbortSignal;
  onProgress?: (fraction: number, message: string) => void;
}

export interface MediaCheckResult extends CheckResult {
  contactSheet?: { path: string; times: number[] };
}

/** Timeline windows where black or a still picture is expected. */
export function expectedWindows(project: VideoProject): { black: Array<[number, number]>; still: Array<[number, number]> } {
  const black: Array<[number, number]> = [];
  const still: Array<[number, number]> = [];
  const total = projectDuration(project);
  const visible = project.tracks.filter((t) => t.kind === "video" && !t.hidden).flatMap((t) => t.clips.filter((c) => c.enabled));
  // Gaps with no picture are reported by the project checks already.
  const covered = visible.map((c) => [c.start, clipEnd(c)] as [number, number]).sort((a, b) => a[0] - b[0]);
  let cursor = 0;
  for (const [a, b] of [...covered, [total, total] as [number, number]]) {
    if (a > cursor) black.push([cursor, a]);
    cursor = Math.max(cursor, b);
  }
  for (const c of visible) {
    if (c.transitionIn?.type === "dip_to_black") black.push([c.start - c.transitionIn.durationTicks / 2, c.start + c.transitionIn.durationTicks / 2]);
    for (const e of c.effects.filter((x) => x.enabled)) {
      const d = Number(e.params.duration ?? 0.5) * TICKS_PER_SECOND;
      if (e.type === "fade_in") black.push([c.start, c.start + d]);
      if (e.type === "fade_out") black.push([clipEnd(c) - d, clipEnd(c)]);
    }
    const asset = project.assets.find((a) => a.id === c.assetId);
    if (asset?.kind === "image") still.push([c.start, clipEnd(c)]);
  }
  // Black is also a still picture, so it never counts as an unexpected freeze.
  return { black, still: [...still, ...black] };
}

/** Share of [a, b] covered by the windows. */
function coveredShare(a: number, b: number, windows: Array<[number, number]>): number {
  if (b <= a) return 1;
  let covered = 0;
  for (const [x, y] of windows) covered += Math.max(0, Math.min(b, y) - Math.max(a, x));
  return Math.min(1, covered / (b - a));
}

/**
 * Measure a rendered file (an export or a preview of the timeline): technical
 * validation, black, frozen and blurry stretches, audio quality and
 * audio/video stream lengths. Times are reported on the timeline.
 */
export async function checkRenderedFile(ffmpeg: Ffmpeg, project: VideoProject, file: string, options: MediaCheckOptions): Promise<MediaCheckResult> {
  const issues: QaIssue[] = [];
  const checksRun: string[] = [];
  const checksSkipped: CheckResult["checksSkipped"] = [];
  const progress = options.onProgress ?? (() => undefined);
  const signalOpt = options.signal ? { signal: options.signal } : {};
  const offset = options.startsAt;
  const toTimeline = (t: number) => r3(t + offset);
  const timelineTicks = (t: number) => (t + offset) * TICKS_PER_SECOND;
  const expected = expectedWindows(project);

  progress(0.02, "Probing");
  const { media } = await probeMedia(ffmpeg, file, options.signal);
  const timelineHasAudio = project.tracks.some((t) => t.kind !== "subtitle" && !t.muted && t.clips.some((c) => c.enabled && c.audioEnabled && project.assets.find((a) => a.id === c.assetId)?.media.hasAudio));
  const duration = options.expectedDuration ?? Math.max(0, sec(projectDuration(project)) - offset);

  checksRun.push("export_validation");
  const report = await validateExport(ffmpeg, file, {
    durationTicks: Math.round(duration * TICKS_PER_SECOND),
    width: project.settings.width,
    height: project.settings.height,
    frameRate: project.settings.frameRate,
    audio: timelineHasAudio ? { sampleRate: project.settings.sampleRate, channels: project.settings.channels } : false
  });
  for (const c of report.checks.filter((x) => x.status !== "pass")) {
    issues.push({
      check: "export_validation",
      severity: c.status === "fail" ? "error" : "warning",
      basis: "measured",
      message: `${c.name}: ${c.message ?? `expected ${c.expected}, got ${c.actual}`}`,
      ...(c.name === "width" || c.name === "height" ? { suggestion: "Render with the project's size, or change the project size." } : {})
    });
  }

  checksRun.push("stream_lengths");
  const v = media.streams.find((s) => s.type === "video");
  const a = media.streams.find((s) => s.type === "audio");
  if (v?.durationTicks && a?.durationTicks) {
    const diff = sec(a.durationTicks - v.durationTicks);
    const frame = 1 / rationalToNumber(project.settings.frameRate);
    if (Math.abs(diff) > Math.max(0.05, frame * 1.5)) {
      issues.push({
        check: "stream_lengths",
        severity: "warning",
        basis: "measured",
        message: `The audio stream is ${Math.abs(diff).toFixed(3)} s ${diff > 0 ? "longer" : "shorter"} than the video stream; players may freeze the last frame or cut the audio.`,
        suggestion: "Re-render; if it persists, report it with get_diagnostics."
      });
    }
  }

  if (media.hasVideo) {
    const asset = await buildAsset(ffmpeg, file, { id: "asset_qacheck01", now: new Date().toISOString(), maxBytes: Number.MAX_SAFE_INTEGER });
    progress(0.1, "Black frames");
    checksRun.push("black_frames");
    const black = await detectBlackFrames(ffmpeg, asset, { minDurationSeconds: 0.5, pixelThreshold: 0.1, pictureThreshold: 0.98 }, signalOpt);
    for (const seg of black.segments) {
      const [s, e] = [sec(seg.start), sec(seg.end)];
      const intended = coveredShare(timelineTicks(s), timelineTicks(e), expected.black) > 0.8;
      issues.push({
        check: "black_frames",
        severity: intended ? "info" : "warning",
        basis: "measured",
        at: { start: toTimeline(s), end: toTimeline(e) },
        ...(intended ? { expected: true } : {}),
        message: `Black picture for ${(e - s).toFixed(2)} s${intended ? " (matches a gap, fade or dip to black in the edit)" : ""}.`,
        ...(intended ? {} : { suggestion: "Check the source at that point (render_frame): a black stretch in the footage, or a clip with zero opacity." })
      });
    }
    progress(0.3, "Frozen frames");
    checksRun.push("frozen_frames");
    const frozen = await detectFrozenFrames(ffmpeg, asset, { noiseDb: -60, minDurationSeconds: 2 }, signalOpt);
    for (const seg of frozen.segments) {
      const [s, e] = [sec(seg.start), sec(seg.end)];
      const intended = coveredShare(timelineTicks(s), timelineTicks(e), expected.still) > 0.8;
      issues.push({
        check: "frozen_frames",
        severity: intended ? "info" : "warning",
        basis: "measured",
        at: { start: toTimeline(s), end: toTimeline(e) },
        ...(intended ? { expected: true } : {}),
        message: `The picture does not change for ${(e - s).toFixed(1)} s${intended ? " (a still image, black or a gap in the edit)" : ""}.`,
        ...(intended ? {} : { suggestion: "A stuck recording or a long static screen: consider cutting it (create_edit_plan) or covering it with B-roll." })
      });
    }
    progress(0.5, "Blurry frames");
    checksRun.push("blurry_frames");
    const blurry = await detectBlurryFrames(ffmpeg, asset, { ratio: 1.3, floor: 6, minDurationSeconds: 1 }, signalOpt);
    for (const seg of blurry.segments) {
      const [s, e] = [sec(seg.start), sec(seg.end)];
      issues.push({
        check: "blurry_frames",
        severity: "info",
        basis: "measured",
        at: { start: toTimeline(s), end: toTimeline(e) },
        message: `Noticeably softer than the rest of the video for ${(e - s).toFixed(1)} s (blur score ${seg.value}, baseline ${blurry.summary.baselineScore}).`,
        suggestion: "Look at it: focus problems and motion blur look alike to the measurement, and soft looks can be intended."
      });
    }
    if (options.contactSheetPath) {
      progress(0.65, "Contact sheet");
      const sheet = await contactSheet(ffmpeg, asset, options.contactSheetPath, { columns: 4, rows: 3, tileHeight: 180 }, options.signal);
      checksRun.push("contact_sheet");
      progress(0.7, "Audio");
      return { ...(await audio()), contactSheet: { path: sheet.output, times: sheet.times.map(toTimeline) } };
    }
  } else {
    checksSkipped.push({ check: "picture", reason: "The file has no video stream." });
  }
  progress(0.7, "Audio");
  return audio();

  async function audio(): Promise<MediaCheckResult> {
    if (!a) {
      if (timelineHasAudio) issues.push({ check: "audio_quality", severity: "error", basis: "measured", message: "The timeline has audio but the file has no audio stream." });
      else checksSkipped.push({ check: "audio_quality", reason: "No audio in the timeline or the file." });
      return { issues, checksRun, checksSkipped };
    }
    checksRun.push("audio_quality");
    const qa = await analyzeAudioQuality(
      ffmpeg,
      file,
      { sampleRate: a.sampleRate ?? 48000, channels: a.channels ?? 2, targetLufs: options.targetLufs, truePeakDb: options.truePeakDb, silenceDb: -50, minSilenceSeconds: 2 },
      { ...signalOpt, onProgress: (f) => progress(0.7 + f * 0.3, "Audio") }
    );
    for (const i of qa.issues) {
      issues.push({
        check: `audio_${i.kind}`,
        severity: i.severity,
        basis: i.kind === "loudness" || i.kind === "true_peak" || i.kind === "clipping" || i.kind === "dc_offset" ? "measured" : "heuristic",
        message: i.message,
        ...(i.suggestion ? { suggestion: i.suggestion } : {}),
        ...(i.at?.[0] ? { at: { start: toTimeline(i.at[0].start), end: toTimeline(i.at.at(-1)!.end) } } : {})
      });
    }
    return { issues, checksRun, checksSkipped };
  }
}
