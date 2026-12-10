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

// 12 s drum loop at 128 BPM (beat period 0.46875 s, first beat at 0): decaying
// 55 Hz kick on the beat, noise hat on the off-beat. For beat detection.
make("beat.wav", [
  "-f", "lavfi", "-i",
  "aevalsrc='0.8*sin(2*PI*55*t)*exp(-25*mod(t,0.46875))+0.12*(2*random(0)-1)*exp(-90*mod(t+0.234375,0.46875))':s=48000:d=12:c=stereo"
]);

// 6 s voice stand-in for the audio QA report: tone over a noise floor (about
// -45 dBFS) with a noise-only pause at 1.5-2.5 s, a clipped burst at 3-4 s
// (amplitude 1.4 saturates in 16-bit PCM), digital silence 4.5-6 s.
make("clipped.wav", [
  "-f", "lavfi", "-i",
  "aevalsrc='if(lt(t,4.5),if(between(t,1.5,2.5),0,if(between(t,3,4),1.4,0.25))*sin(2*PI*330*t)+0.01*(2*random(0)-1),0)':s=48000:d=6",
  "-c:a", "pcm_s16le"
]);

// 3 s shot with a flat (log-like: low contrast, muted) and warm look, for
// colour analysis and correction.
make("cast.mp4", [
  "-f", "lavfi", "-i", "testsrc2=s=1280x720:r=30:d=3",
  "-vf", "eq=contrast=0.5:brightness=0.05:saturation=0.45,colorbalance=rs=0.15:rm=0.22:bm=-0.22:bh=-0.15,format=yuv420p",
  "-c:v", "libx264", "-preset", "veryfast", "-crf", "20", "-g", "30"
]);

// 4 s shot that goes out of focus from 1.5 to 3 s, for blur detection.
// 6 s wide shot with the subject off-centre: a moving patch on the left for 3 s,
// then (after a cut to a darker background) on the right. For reframing.
make("wide.mp4", [
  "-f", "lavfi", "-i", "color=c=0x808080:s=1280x720:r=30:d=3",
  "-f", "lavfi", "-i", "color=c=0x203050:s=1280x720:r=30:d=3",
  "-f", "lavfi", "-i", "testsrc2=s=200x200:r=30:d=6",
  "-f", "lavfi", "-i", "sine=f=550:d=6:sample_rate=48000",
  "-filter_complex",
  "[2:v]split[s1][s2];[s2]trim=start=3,setpts=PTS-STARTPTS[s2b];" +
    "[0:v][s1]overlay=x=150:y='260+150*sin(2*PI*t)':shortest=1[a];" +
    "[1:v][s2b]overlay=x=930:y='260+150*sin(2*PI*t)':shortest=1[b];" +
    "[a][b]concat=n=2:v=1:a=0,format=yuv420p[v]",
  "-map", "[v]", "-map", "3:a",
  "-c:v", "libx264", "-preset", "veryfast", "-crf", "20", "-g", "30",
  "-c:a", "aac", "-b:a", "128k", "-shortest"
]);

// 6 s, one shot: a 160x120 colour-bar patch travels from the left to the right
// edge on a textured background. For motion tracking and following reframes.
make("moving.mp4", [
  "-f", "lavfi", "-i", "color=c=0x606060:s=1280x720:r=30:d=6",
  "-f", "lavfi", "-i", "smptebars=s=160x120:r=30:d=6",
  "-filter_complex",
  "[0:v]noise=alls=12:allf=p,format=yuv420p[bg];" +
    "[bg][1:v]overlay=x='60+170*t':y='300+60*sin(PI*t/3)':shortest=1,format=yuv420p[v]",
  "-map", "[v]",
  "-c:v", "libx264", "-preset", "veryfast", "-crf", "20", "-g", "30"
]);

make("soft.mp4", [
  "-f", "lavfi", "-i", "testsrc2=s=1280x720:r=30:d=4",
  "-vf", "gblur=sigma=5:enable='between(t,1.5,3)',format=yuv420p",
  "-c:v", "libx264", "-preset", "veryfast", "-crf", "20", "-g", "30"
]);
