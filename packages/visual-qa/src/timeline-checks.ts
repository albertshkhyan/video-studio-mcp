import { type Asset, type Track, type VideoProject, TICKS_PER_SECOND, rationalToNumber } from "@video-studio/project-schema";
import { clipEnd, frameTicks, previousAdjacent, projectDuration, sourceOut } from "@video-studio/timeline";
import type { CheckResult, QaIssue } from "./types.js";

const s = (t: number) => Math.round((t / TICKS_PER_SECOND) * 1000) / 1000;
const span = (a: number, b: number) => ({ start: s(a), end: s(b) });

export interface TimelineCheckOptions {
  /** Shorter enabled video clips are reported (seconds). */
  shortClipSeconds: number;
  /** Upscaling factor above which a clip is reported as soft. */
  maxUpscale: number;
  /** Highest comfortable subtitle reading speed (characters per second). */
  maxReadingCps: number;
  minCueSeconds: number;
  maxCueSeconds: number;
}

export const DEFAULT_TIMELINE_OPTIONS: TimelineCheckOptions = { shortClipSeconds: 0.3, maxUpscale: 1.5, maxReadingCps: 20, minCueSeconds: 0.7, maxCueSeconds: 7 };

/** Merge [start, end) intervals. */
function union(intervals: Array<[number, number]>): Array<[number, number]> {
  const sorted = intervals.filter(([a, b]) => b > a).sort((x, y) => x[0] - y[0]);
  const out: Array<[number, number]> = [];
  for (const [a, b] of sorted) {
    const last = out.at(-1);
    if (last && a <= last[1]) last[1] = Math.max(last[1], b);
    else out.push([a, b]);
  }
  return out;
}

/** Display size of the video stream after its rotation tag. */
function sourceSize(asset: Asset): { w: number; h: number } | undefined {
  const v = asset.media.streams.find((x) => x.type === "video");
  if (!v?.width || !v.height) return undefined;
  const turned = Math.abs(Math.round(v.rotation ?? 0)) % 180 === 90;
  return turned ? { w: v.height, h: v.width } : { w: v.width, h: v.height };
}

/** Width of a caption line in pixels, estimated from character count (sans-serif averages). */
export function estimateLineWidth(text: string, fontSize: number, opts: { uppercase: boolean; bold: boolean }): number {
  const per = (opts.uppercase ? 0.66 : 0.55) * (opts.bold ? 1.06 : 1);
  let units = 0;
  for (const ch of text) units += /[iljt.,:;'!|]/.test(ch) ? 0.5 : /[mwMW@]/.test(ch) ? 1.4 : ch === " " ? 0.55 : 1;
  return units * fontSize * per;
}

/** Break text into lines the way captions are laid out: explicit breaks first, then greedy wrapping at maxChars. */
export function wrapCaption(text: string, maxChars: number): string[] {
  const lines: string[] = [];
  for (const para of text.split(/\r?\n/)) {
    let line = "";
    for (const word of para.split(/\s+/).filter(Boolean)) {
      if (line && line.length + 1 + word.length > maxChars) {
        lines.push(line);
        line = word;
      } else line = line ? `${line} ${word}` : word;
    }
    if (line) lines.push(line);
  }
  return lines;
}

export function checkTimeline(project: VideoProject, options: Partial<TimelineCheckOptions> = {}): CheckResult {
  const o = { ...DEFAULT_TIMELINE_OPTIONS, ...options };
  const issues: QaIssue[] = [];
  const checksRun: string[] = [];
  const checksSkipped: CheckResult["checksSkipped"] = [];
  const assets = new Map(project.assets.map((a) => [a.id, a]));
  const frame = frameTicks(project);
  const total = projectDuration(project);
  const { width: W, height: H } = project.settings;
  const projectFps = rationalToNumber(project.settings.frameRate);
  const clipsOf = (kind: Track["kind"]) => project.tracks.filter((t) => t.kind === kind).flatMap((t) => t.clips.filter((c) => c.enabled).map((c) => ({ track: t, clip: c })));
  const videoClips = clipsOf("video");
  const audibleClips = [...clipsOf("audio"), ...videoClips].filter(({ track, clip }) => !track.muted && clip.audioEnabled && assets.get(clip.assetId)?.media.hasAudio);

  // --- Media
  checksRun.push("media_status");
  const used = new Set([...videoClips, ...clipsOf("audio")].map((x) => x.clip.assetId));
  for (const a of project.assets) {
    if (used.has(a.id) && a.status !== "online") {
      issues.push({ check: "media_status", severity: "error", basis: "project", assetId: a.id, message: `"${a.name}" is ${a.status}; the render will fail or use the wrong media.`, suggestion: "relink_asset, or remove its clips." });
    }
  }

  checksRun.push("empty_timeline");
  if (total === 0) {
    issues.push({ check: "empty_timeline", severity: "error", basis: "project", message: "The timeline is empty.", suggestion: "Add clips with add_clip." });
    return { issues, checksRun, checksSkipped };
  }

  // --- Picture gaps (black)
  const visible = videoClips.filter(({ track }) => !track.hidden);
  if (visible.length === 0) {
    checksSkipped.push({ check: "picture_gaps", reason: "No visible video clips (audio-only project)." });
  } else {
    checksRun.push("picture_gaps");
    const covered = union(visible.map(({ clip }) => [clip.start, clipEnd(clip)]));
    let cursor = 0;
    for (const [a, b] of [...covered, [total, total] as [number, number]]) {
      if (a - cursor >= frame) {
        issues.push({
          check: "picture_gaps",
          severity: "warning",
          basis: "project",
          at: span(cursor, a),
          message: `${s(a - cursor)} s with no picture (black) at ${s(cursor)}–${s(a)} s${a === total ? ", at the end of the timeline" : ""}.`,
          suggestion: "Close the gap (move_clip, ripple_delete) or cover it with a clip or title, unless the black is intended."
        });
      }
      cursor = Math.max(cursor, b);
    }
  }

  // --- Audio coverage gaps (only meaningful when some audio exists)
  if (audibleClips.length) {
    checksRun.push("audio_gaps");
    const covered = union(audibleClips.map(({ clip }) => [clip.start, clipEnd(clip)]));
    let cursor = 0;
    for (const [a, b] of [...covered, [total, total] as [number, number]]) {
      if (a - cursor >= TICKS_PER_SECOND) {
        issues.push({ check: "audio_gaps", severity: "info", basis: "project", at: span(cursor, a), message: `${s(a - cursor)} s with no audio clip at ${s(cursor)}–${s(a)} s (dead air).`, suggestion: "Intended pauses are fine; otherwise extend music or room tone under it." });
      }
      cursor = Math.max(cursor, b);
    }
  }

  // --- Clip-level checks
  checksRun.push("short_clips", "upscaling", "framing", "frame_rate", "speed_audio", "transitions", "gain");
  for (const { track, clip } of videoClips) {
    const asset = assets.get(clip.assetId);
    if (!asset) continue;
    if (clip.duration < o.shortClipSeconds * TICKS_PER_SECOND) {
      const frames = Math.round(clip.duration / frame);
      issues.push({
        check: "short_clips",
        severity: frames <= 2 ? "warning" : "info",
        basis: "heuristic",
        trackId: track.id,
        clipId: clip.id,
        at: span(clip.start, clipEnd(clip)),
        message: `Clip ${clip.id} is only ${frames} frame(s) long${frames <= 2 ? " (a flash frame, often left over from trimming)" : ""}.`,
        suggestion: "Remove it (ripple_delete) or extend it, unless it is a deliberate flash."
      });
    }
    const size = sourceSize(asset);
    if (size && asset.media.hasVideo) {
      const cw = Math.max(1, size.w - clip.transform.crop.left - clip.transform.crop.right);
      const ch = Math.max(1, size.h - clip.transform.crop.top - clip.transform.crop.bottom);
      const fit = clip.transform.fit;
      const base = fit === "contain" ? Math.min(W / cw, H / ch) : fit === "cover" ? Math.max(W / cw, H / ch) : fit === "stretch" ? Math.max(W / cw, H / ch) : 1;
      const factor = base * clip.transform.scale;
      if (factor > o.maxUpscale) {
        issues.push({
          check: "upscaling",
          severity: factor > 2.5 ? "warning" : "info",
          basis: "heuristic",
          trackId: track.id,
          clipId: clip.id,
          assetId: asset.id,
          message: `"${asset.name}" (${cw}x${ch}) is enlarged ${factor.toFixed(1)}x; it will look soft.`,
          suggestion: "Use a higher-resolution source, a smaller scale, or accept the softness."
        });
      }
      const lowest = project.tracks.find((t) => t.kind === "video" && !t.hidden && t.clips.some((c) => c.enabled));
      if (fit === "contain" && clip.transform.scale === 1 && track.id === lowest?.id) {
        const ratio = cw / ch / (W / H);
        if (Math.abs(ratio - 1) > 0.02) {
          issues.push({
            check: "framing",
            severity: "info",
            basis: "project",
            trackId: track.id,
            clipId: clip.id,
            at: span(clip.start, clipEnd(clip)),
            message: `"${asset.name}" is ${ratio > 1 ? "wider" : "taller"} than the ${W}x${H} canvas, so it shows with black ${ratio > 1 ? "bars above and below (letterbox)" : "bars at the sides (pillarbox)"}.`,
            suggestion: 'Set transform fit "cover" to fill the frame (crops the edges), or reframe_video for a new aspect ratio.'
          });
        }
      }
      const v = asset.media.streams.find((x) => x.type === "video");
      if (asset.kind === "video" && v?.frameRate) {
        const fps = rationalToNumber(v.frameRate);
        const speed = rationalToNumber(clip.speed);
        const effective = fps * speed;
        const multiple = effective / projectFps;
        if (v.variableFrameRate) {
          issues.push({ check: "frame_rate", severity: "warning", basis: "project", clipId: clip.id, assetId: asset.id, message: `"${asset.name}" has a variable frame rate (typical of phone and screen recordings); motion may stutter after conversion to ${projectFps} fps.`, suggestion: "Check motion with render_segment." });
        } else if (Math.abs(multiple - Math.round(multiple)) > 0.01 && Math.abs(1 / multiple - Math.round(1 / multiple)) > 0.01) {
          issues.push({ check: "frame_rate", severity: "info", basis: "project", clipId: clip.id, assetId: asset.id, message: `"${asset.name}" plays at ${effective.toFixed(3)} fps on a ${projectFps.toFixed(3)} fps timeline; frames are dropped or repeated unevenly (judder on smooth motion).`, suggestion: "Prefer sources at the project rate or an exact multiple." });
        }
      }
    }
    if (clip.transitionIn) {
      const prev = previousAdjacent(track, clip);
      const d = clip.transitionIn.durationTicks;
      if (prev && (d > clip.duration / 2 || d > prev.duration / 2)) {
        issues.push({ check: "transitions", severity: "warning", basis: "heuristic", trackId: track.id, clipId: clip.id, at: span(clip.start - d / 2, clip.start + d / 2), message: `The ${clip.transitionIn.type} into ${clip.id} (${s(d)} s) takes more than half of a neighbouring clip; the shot is barely seen on its own.`, suggestion: "Shorten the transition with add_transition." });
      }
    }
  }

  for (const { track, clip } of audibleClips) {
    const speed = rationalToNumber(clip.speed);
    if (speed > 2 || speed < 0.5) {
      issues.push({ check: "speed_audio", severity: "info", basis: "heuristic", trackId: track.id, clipId: clip.id, message: `Clip ${clip.id} plays at ${speed}x with its audio on; speech at that speed is hard to follow or sounds processed.`, suggestion: "Turn its audio off (update_clip audio_enabled false) and use music or narration." });
    }
    const gain = clip.volume * track.volume;
    if (gain > 2) {
      issues.push({ check: "gain", severity: "info", basis: "heuristic", trackId: track.id, clipId: clip.id, message: `Clip ${clip.id} is boosted ${(20 * Math.log10(gain)).toFixed(1)} dB (clip × track volume); peaks may clip.`, suggestion: "Measure with audio_quality_report (timeline: true); add a limiter if it clips." });
    }
  }

  // --- A/V sync between picture and separately placed audio of the same recording
  checksRun.push("av_sync");
  const audioTrackClips = clipsOf("audio").filter(({ track }) => !track.muted);
  for (const v of videoClips) {
    const asset = assets.get(v.clip.assetId);
    if (!asset?.media.hasAudio || !asset.media.hasVideo || v.track.hidden) continue;
    for (const a of audioTrackClips) {
      if (a.clip.assetId !== v.clip.assetId) continue;
      const overlapT = Math.min(clipEnd(v.clip), clipEnd(a.clip)) - Math.max(v.clip.start, a.clip.start);
      const overlapS = Math.min(sourceOut(v.clip), sourceOut(a.clip)) - Math.max(v.clip.sourceIn, a.clip.sourceIn);
      if (overlapT <= 0 || overlapS <= 0) continue;
      if (v.clip.audioEnabled) {
        issues.push({ check: "av_sync", severity: "warning", basis: "project", clipId: a.clip.id, at: span(Math.max(v.clip.start, a.clip.start), Math.min(clipEnd(v.clip), clipEnd(a.clip))), message: `The audio of "${asset.name}" plays twice: from video clip ${v.clip.id} and from audio clip ${a.clip.id} (doubled or echoing sound).`, suggestion: `Turn off the video clip's audio (update_clip ${v.clip.id} audio_enabled false) or remove one.` });
        continue;
      }
      if (rationalToNumber(v.clip.speed) !== rationalToNumber(a.clip.speed)) continue;
      const offset = (a.clip.start - a.clip.sourceIn / rationalToNumber(a.clip.speed)) - (v.clip.start - v.clip.sourceIn / rationalToNumber(v.clip.speed));
      if (Math.abs(offset) >= frame) {
        const ms = Math.round((offset / TICKS_PER_SECOND) * 1000);
        issues.push({
          check: "av_sync",
          severity: Math.abs(ms) > 45 ? "warning" : "info",
          basis: "project",
          clipId: a.clip.id,
          at: span(Math.max(v.clip.start, a.clip.start), Math.min(clipEnd(v.clip), clipEnd(a.clip))),
          message: `Audio clip ${a.clip.id} is ${Math.abs(ms)} ms ${ms > 0 ? "late" : "early"} against its own picture (clip ${v.clip.id}). Viewers notice lip-sync errors from about 45 ms early or 125 ms late.`,
          suggestion: `Move ${a.clip.id} by ${-ms / 1000} s (move_clip) or slip it, unless the offset is intended.`
        });
      }
    }
  }

  // --- Disabled / hidden / muted things that are easy to forget
  checksRun.push("disabled_items");
  const disabled = project.tracks.flatMap((t) => t.clips.filter((c) => !c.enabled).map((c) => c.id));
  if (disabled.length) issues.push({ check: "disabled_items", severity: "info", basis: "project", message: `${disabled.length} disabled clip(s) will not render: ${disabled.slice(0, 8).join(", ")}${disabled.length > 8 ? "…" : ""}.` });
  for (const t of project.tracks) {
    if ((t.hidden || t.muted) && (t.clips.length || t.cues.length)) {
      issues.push({ check: "disabled_items", severity: "info", basis: "project", trackId: t.id, message: `Track "${t.name}" is ${t.hidden ? "hidden" : "muted"} and will not ${t.hidden ? "show" : "be heard"}.` });
    }
  }

  // --- Subtitles
  const subs = project.tracks.filter((t) => t.kind === "subtitle" && t.cues.length);
  const contentEnd = Math.max(0, ...project.tracks.filter((t) => t.kind !== "subtitle").flatMap((t) => t.clips.filter((c) => c.enabled).map(clipEnd)));
  if (subs.length === 0) checksSkipped.push({ check: "subtitles", reason: "No subtitle cues." });
  else checksRun.push("subtitle_timing", "subtitle_reading_speed", "subtitle_overflow", "subtitle_safe_area");
  for (const t of subs) {
    const cues = [...t.cues].sort((a, b) => a.start - b.start);
    const style = t.captionStyle;
    cues.forEach((c, i) => {
      const dur = (c.end - c.start) / TICKS_PER_SECOND;
      const plain = c.text.replace(/\{[^}]*\}/g, "").trim();
      const next = cues[i + 1];
      if (next && next.start < c.end) {
        issues.push({ check: "subtitle_timing", severity: "warning", basis: "project", trackId: t.id, cueId: c.id, at: span(next.start, c.end), message: `Cues ${c.id} and ${next.id} overlap by ${s(c.end - next.start)} s; both show at once.`, suggestion: "Shorten the first cue (update_subtitles)." });
      }
      if (c.end > contentEnd + frame / 2) {
        issues.push({
          check: "subtitle_timing",
          severity: "warning",
          basis: "project",
          trackId: t.id,
          cueId: c.id,
          at: span(Math.max(c.start, contentEnd), c.end),
          message: `Cue ${c.id} runs past the end of the picture and sound (${s(contentEnd)} s), so the video continues on black just for the caption.`,
          suggestion: "End the cue at the last clip (update_subtitles) or extend the clips."
        });
      }
      if (dur < o.minCueSeconds && plain.length > 3) {
        issues.push({ check: "subtitle_timing", severity: "info", basis: "heuristic", trackId: t.id, cueId: c.id, at: span(c.start, c.end), message: `Cue ${c.id} is on screen for only ${dur.toFixed(2)} s.`, suggestion: "Merge it with a neighbour or extend it." });
      }
      if (dur > o.maxCueSeconds) {
        issues.push({ check: "subtitle_timing", severity: "info", basis: "heuristic", trackId: t.id, cueId: c.id, at: span(c.start, c.end), message: `Cue ${c.id} stays on screen for ${dur.toFixed(1)} s.`, suggestion: "Split long cues so text follows the speech." });
      }
      const cps = plain.replace(/\s+/g, " ").length / Math.max(dur, 0.01);
      if (plain.length > 10 && cps > o.maxReadingCps) {
        issues.push({ check: "subtitle_reading_speed", severity: cps > o.maxReadingCps * 1.4 ? "warning" : "info", basis: "heuristic", trackId: t.id, cueId: c.id, at: span(c.start, c.end), message: `Cue ${c.id} needs ${cps.toFixed(0)} characters per second to read (comfortable: up to ${o.maxReadingCps}).`, suggestion: "Shorten the text or give the cue more time." });
      }
      if (style) {
        const lines = wrapCaption(style.uppercase ? plain.toUpperCase() : plain, style.maxCharsPerLine);
        const safeWidth = Math.min(W - 2 * style.marginH, W * 0.9);
        const widest = Math.max(...lines.map((l) => estimateLineWidth(l, style.fontSize, style)));
        if (lines.length > style.maxLines) {
          issues.push({ check: "subtitle_overflow", severity: "warning", basis: "heuristic", trackId: t.id, cueId: c.id, at: span(c.start, c.end), message: `Cue ${c.id} needs ${lines.length} lines; the style allows ${style.maxLines}.`, suggestion: "Split the cue or shorten the text." });
        }
        if (widest > safeWidth) {
          issues.push({ check: "subtitle_overflow", severity: "warning", basis: "heuristic", trackId: t.id, cueId: c.id, at: span(c.start, c.end), message: `A line of cue ${c.id} is about ${Math.round(widest)} px wide; the safe width is ${Math.round(safeWidth)} px, so it may be cut off or wrap.`, suggestion: "Lower max_chars_per_line or font_size in apply_caption_style, or shorten the text." });
        }
        if (style.position !== "middle") {
          const blockHeight = lines.length * style.fontSize * 1.25;
          if (style.marginV < H * 0.05 || style.marginV + blockHeight > H * 0.95) {
            issues.push({ check: "subtitle_safe_area", severity: "info", basis: "heuristic", trackId: t.id, cueId: c.id, message: `Captions on "${t.name}" sit outside the title-safe area (5% from the edge).`, suggestion: "Increase margin_v in apply_caption_style." });
          }
          if (H > W && style.position === "bottom" && style.marginV < H * 0.15) {
            issues.push({ check: "subtitle_safe_area", severity: "info", basis: "heuristic", trackId: t.id, message: `Bottom captions on a vertical video sit in the area platform buttons and descriptions usually cover (bottom ~15%).`, suggestion: "Raise margin_v to about 20% of the height, or use the shorts/reels/tiktok caption preset." });
          }
        }
      }
    });
  }
  // One safe-area note per track is enough.
  const seen = new Set<string>();
  const deduped = issues.filter((i) => {
    if (i.check !== "subtitle_safe_area") return true;
    const key = `${i.trackId}:${i.message}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  return { issues: deduped, checksRun, checksSkipped };
}
