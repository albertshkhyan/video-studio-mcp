import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { StudioError } from "@video-studio/core";
import type { Ticks, Track, VideoProject } from "@video-studio/project-schema";
import { captionStyleFor, toAss, windowCues } from "@video-studio/subtitle-engine";
import type { Ffmpeg } from "./ffmpeg.js";

/** Subtitle tracks that a render draws into the picture. */
export function burnInTracks(project: VideoProject): Track[] {
  return project.tracks.filter((t) => t.kind === "subtitle" && t.burnIn && !t.hidden && t.cues.length > 0);
}

/** Where Homebrew puts the FFmpeg build that includes libass, if it is installed. */
export function libassFfmpegHint(): string {
  const candidates = ["/opt/homebrew/opt/ffmpeg-full/bin/ffmpeg", "/usr/local/opt/ffmpeg-full/bin/ffmpeg"];
  const found = candidates.find((c) => existsSync(c));
  return found
    ? `An FFmpeg with libass is installed at ${found}. Set "ffmpegPath": "${found}" and "ffprobePath": "${found.replace(/ffmpeg$/, "ffprobe")}" in video-studio.config.json and restart.`
    : "Install an FFmpeg build with libass (macOS: brew install ffmpeg-full) and point ffmpegPath/ffprobePath at it, or turn burn-in off and export SRT/VTT/ASS instead.";
}

/**
 * Write one ASS file per burned-in subtitle track, with times relative to the
 * render window, for the compiler's `ass` filter.
 */
export async function prepareBurnIn(ffmpeg: Ffmpeg, project: VideoProject, window: { start: Ticks; end: Ticks }): Promise<{ files: string[]; cleanup: () => Promise<void> }> {
  const tracks = burnInTracks(project);
  if (tracks.length === 0) return { files: [], cleanup: async () => undefined };
  const caps = await ffmpeg.capabilities();
  if (!caps.filters.has("ass")) {
    throw new StudioError("dependency_missing", `Burned-in captions need FFmpeg's libass "ass" filter, which ${ffmpeg.config.ffmpegPath} lacks.`, libassFfmpegHint());
  }
  const dir = await mkdtemp(path.join(tmpdir(), "vs-captions-"));
  const files: string[] = [];
  for (const [i, track] of tracks.entries()) {
    const style = track.captionStyle ?? captionStyleFor("youtube", project.settings);
    const cues = windowCues(track.cues, window.start, window.end);
    const file = path.join(dir, `track${i}.ass`);
    await writeFile(file, toAss(cues, style, { width: project.settings.width, height: project.settings.height, title: track.name }), "utf8");
    files.push(file);
  }
  return { files, cleanup: () => rm(dir, { recursive: true, force: true }) };
}
