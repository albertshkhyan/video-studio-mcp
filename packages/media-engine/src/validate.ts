import { stat } from "node:fs/promises";
import { type Rational, type Ticks, TICKS_PER_SECOND, rationalToNumber, ticksToSeconds } from "@video-studio/project-schema";
import type { Ffmpeg } from "./ffmpeg.js";
import { probeMedia } from "./probe.js";

export interface ExportExpectations {
  durationTicks?: Ticks;
  width?: number;
  height?: number;
  frameRate?: Rational;
  videoCodec?: string;
  audio?: { sampleRate: number; channels: number } | false;
  container?: string;
  /** The video must carry an alpha channel. */
  alpha?: boolean;
}

export interface ValidationCheck {
  name: string;
  status: "pass" | "fail" | "warn";
  expected?: string | number;
  actual?: string | number;
  message?: string;
}

export interface ValidationReport {
  ok: boolean;
  file: string;
  checks: ValidationCheck[];
  summary: {
    durationSeconds: number;
    sizeBytes: number;
    formatName: string;
    video?: { codec: string; width?: number; height?: number; frameRate?: string; pixelFormat?: string; colorSpace?: string };
    audio?: { codec: string; sampleRate?: number; channels?: number };
  };
  /** Deterministic checks only. Visual quality is not judged here. */
  scope: "technical";
}

const CODEC_NAMES: Record<string, string[]> = {
  h264: ["h264"],
  hevc: ["hevc"],
  prores: ["prores"],
  vp9: ["vp9"],
  av1: ["av1"],
  gif: ["gif"],
  png: ["png"]
};

/** Probe an exported file and compare it with what the render asked for. */
export async function validateExport(ffmpeg: Ffmpeg, file: string, expect: ExportExpectations): Promise<ValidationReport> {
  const checks: ValidationCheck[] = [];
  const size = (await stat(file)).size;
  checks.push({ name: "file_not_empty", status: size > 0 ? "pass" : "fail", actual: size });
  const { media } = await probeMedia(ffmpeg, file);
  const video = media.streams.find((s) => s.type === "video" && !s.isAttachedPicture);
  const audio = media.streams.find((s) => s.type === "audio");
  const actualSeconds = ticksToSeconds(media.durationTicks);

  if (expect.durationTicks !== undefined) {
    const expected = ticksToSeconds(expect.durationTicks);
    const fps = expect.frameRate ? rationalToNumber(expect.frameRate) : 25;
    const tolerance = Math.max(2 / fps, expected * 0.005, 0.05);
    const diff = Math.abs(actualSeconds - expected);
    checks.push({
      name: "duration",
      status: diff <= tolerance ? "pass" : "fail",
      expected: Number(expected.toFixed(3)),
      actual: Number(actualSeconds.toFixed(3)),
      ...(diff > tolerance ? { message: `Off by ${diff.toFixed(3)} s (tolerance ${tolerance.toFixed(3)} s).` } : {})
    });
  }
  if (expect.width !== undefined || expect.videoCodec) {
    if (!video) checks.push({ name: "video_stream", status: "fail", message: "No video stream in the output." });
    else {
      checks.push({ name: "video_stream", status: "pass", actual: video.codec });
      if (expect.videoCodec) {
        const ok = (CODEC_NAMES[expect.videoCodec] ?? [expect.videoCodec]).includes(video.codec);
        checks.push({ name: "video_codec", status: ok ? "pass" : "fail", expected: expect.videoCodec, actual: video.codec });
      }
      if (expect.width !== undefined && expect.height !== undefined) {
        const ok = video.width === expect.width && video.height === expect.height;
        checks.push({ name: "resolution", status: ok ? "pass" : "fail", expected: `${expect.width}x${expect.height}`, actual: `${video.width}x${video.height}` });
        const expectedAspect = expect.width / expect.height;
        const actualAspect = (video.width ?? 1) / (video.height ?? 1);
        checks.push({ name: "aspect_ratio", status: Math.abs(expectedAspect - actualAspect) < 0.01 ? "pass" : "fail", expected: expectedAspect.toFixed(4), actual: actualAspect.toFixed(4) });
      }
      if (expect.frameRate) {
        const want = rationalToNumber(expect.frameRate);
        const got = video.frameRate ? rationalToNumber(video.frameRate) : 0;
        checks.push({ name: "frame_rate", status: Math.abs(want - got) < 0.01 ? "pass" : "fail", expected: want.toFixed(3), actual: got.toFixed(3) });
        checks.push({ name: "constant_frame_rate", status: video.variableFrameRate ? "warn" : "pass", ...(video.variableFrameRate ? { message: "avg and base frame rates differ" } : {}) });
      }
      if (expect.alpha) {
        const fmt = video.pixelFormat ?? "";
        const ok = video.hasAlpha || /^(yuva|rgba|bgra|argb|abgr|gbrap|ya)/.test(fmt);
        checks.push({ name: "alpha_channel", status: ok ? "pass" : "fail", actual: fmt || "unknown", ...(ok ? {} : { message: "The output has no alpha channel." }) });
      }
      if (expect.container === "gif" || expect.videoCodec === "png") {
        // Palette and PNG outputs carry no colour tags.
      } else if (video.colorSpace || video.colorPrimaries) {
        checks.push({ name: "color_tags", status: video.colorPrimaries === "bt709" || video.colorSpace === "bt709" ? "pass" : "warn", actual: `${video.colorSpace ?? "?"}/${video.colorPrimaries ?? "?"}/${video.colorTransfer ?? "?"}` });
      } else {
        checks.push({ name: "color_tags", status: "warn", message: "No color metadata tagged; players will guess." });
      }
    }
  }
  if (expect.audio) {
    if (!audio) checks.push({ name: "audio_stream", status: "fail", message: "No audio stream in the output." });
    else {
      checks.push({ name: "audio_stream", status: "pass", actual: audio.codec });
      checks.push({ name: "audio_sample_rate", status: audio.sampleRate === expect.audio.sampleRate ? "pass" : "fail", expected: expect.audio.sampleRate, actual: audio.sampleRate ?? 0 });
      checks.push({ name: "audio_channels", status: audio.channels === expect.audio.channels ? "pass" : "fail", expected: expect.audio.channels, actual: audio.channels ?? 0 });
      if (video?.durationTicks && audio.durationTicks) {
        const drift = Math.abs(video.durationTicks - audio.durationTicks) / TICKS_PER_SECOND;
        checks.push({ name: "av_length_match", status: drift < 0.1 ? "pass" : "warn", actual: Number(drift.toFixed(3)), ...(drift >= 0.1 ? { message: `Audio and video stream lengths differ by ${drift.toFixed(3)} s.` } : {}) });
      }
    }
  }

  return {
    ok: checks.every((c) => c.status !== "fail"),
    file,
    checks,
    summary: {
      durationSeconds: Number(actualSeconds.toFixed(3)),
      sizeBytes: size,
      formatName: media.formatName,
      ...(video
        ? {
            video: {
              codec: video.codec,
              ...(video.width ? { width: video.width } : {}),
              ...(video.height ? { height: video.height } : {}),
              ...(video.frameRate ? { frameRate: `${video.frameRate.num}/${video.frameRate.den}` } : {}),
              ...(video.pixelFormat ? { pixelFormat: video.pixelFormat } : {}),
              ...(video.colorSpace ? { colorSpace: video.colorSpace } : {})
            }
          }
        : {}),
      ...(audio ? { audio: { codec: audio.codec, ...(audio.sampleRate ? { sampleRate: audio.sampleRate } : {}), ...(audio.channels ? { channels: audio.channels } : {}) } } : {})
    },
    scope: "technical"
  };
}
