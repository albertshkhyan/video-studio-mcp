#!/usr/bin/env node
// Generates small, synthetic, license-free media fixtures with FFmpeg's built-in
// sources (no downloaded footage). Output: fixtures/generated/.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const out = path.join(root, "fixtures", "generated");
mkdirSync(out, { recursive: true });
const ffmpeg = process.env.VIDEO_STUDIO_FFMPEG ?? "ffmpeg";
const force = process.argv.includes("--force");

function make(name, args) {
  const target = path.join(out, name);
  if (existsSync(target) && !force) return;
  const r = spawnSync(ffmpeg, ["-hide_banner", "-loglevel", "error", "-y", ...args, target], { stdio: "inherit" });
  if (r.status !== 0) {
    console.error(`failed to generate ${name}`);
    process.exit(1);
  }
  console.error(`generated ${name}`);
}

// 8 s talking-head stand-in: 1280x720@30, tone with silences at 2-4 s and 6-7.5 s,
// and a black stretch from 3 to 4 s.
make("talk.mp4", [
  "-f", "lavfi", "-i", "testsrc2=s=1280x720:r=30:d=3",
  "-f", "lavfi", "-i", "color=c=black:s=1280x720:r=30:d=1",
  "-f", "lavfi", "-i", "testsrc2=s=1280x720:r=30:d=4",
  "-f", "lavfi", "-i", "aevalsrc='if(between(t,2,4)+between(t,6,7.5),0,0.3*sin(2*PI*440*t))':s=48000:d=8:c=stereo",
  "-filter_complex", "[0:v][1:v][2:v]concat=n=3:v=1:a=0[v]",
  "-map", "[v]", "-map", "3:a",
  "-c:v", "libx264", "-preset", "veryfast", "-crf", "23", "-pix_fmt", "yuv420p", "-g", "30",
  "-c:a", "aac", "-b:a", "128k", "-shortest"
]);

// 6 s second camera at 25 fps (different rate on purpose) with a scene change at 3 s.
make("broll.mp4", [
  "-f", "lavfi", "-i", "smptebars=s=1280x720:r=25:d=3",
  "-f", "lavfi", "-i", "testsrc=s=1280x720:r=25:d=3",
  "-f", "lavfi", "-i", "sine=f=660:d=6:sample_rate=44100",
  "-filter_complex", "[0:v]trim=duration=3[a];[1:v]format=yuv420p[b];[a][b]concat=n=2:v=1:a=0[v]",
  "-map", "[v]", "-map", "2:a",
  "-c:v", "libx264", "-preset", "veryfast", "-crf", "23", "-pix_fmt", "yuv420p",
  "-c:a", "aac", "-b:a", "128k", "-shortest"
]);

// Still image and a music bed.
make("logo.png", ["-f", "lavfi", "-i", "color=c=0x3366ff:s=640x360:d=1", "-frames:v", "1"]);
make("music.wav", ["-f", "lavfi", "-i", "sine=f=220:d=12:sample_rate=48000", "-ac", "2"]);
