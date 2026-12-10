import { StudioError } from "@video-studio/core";
import {
  type AssetKind,
  type MediaInfo,
  type MediaStream,
  type Rational,
  MediaInfoSchema,
  parseRational,
  secondsToTicks
} from "@video-studio/project-schema";
import type { Ffmpeg } from "./ffmpeg.js";

interface RawStream {
  index?: number;
  codec_type?: string;
  codec_name?: string;
  profile?: string;
  width?: number;
  height?: number;
  pix_fmt?: string;
  avg_frame_rate?: string;
  r_frame_rate?: string;
  color_space?: string;
  color_primaries?: string;
  color_transfer?: string;
  color_range?: string;
  bits_per_raw_sample?: string;
  sample_rate?: string;
  channels?: number;
  channel_layout?: string;
  duration?: string;
  nb_frames?: string;
  tags?: Record<string, string>;
  disposition?: Record<string, number>;
  side_data_list?: Array<{ rotation?: number }>;
}

interface RawProbe {
  streams?: RawStream[];
  format?: { format_name?: string; duration?: string; size?: string; bit_rate?: string; tags?: Record<string, string> };
}

const IMAGE_FORMATS = /(^|,)(image2|png_pipe|jpeg_pipe|webp_pipe|bmp_pipe|tiff_pipe|svg_pipe|gif_pipe|jpegxl_pipe|qoi_pipe)(,|$)/;
const IMAGE_CODECS = new Set(["png", "mjpeg", "jpegls", "webp", "bmp", "tiff", "jpegxl", "qoi", "svg"]);
const ALPHA_PIX_FMT = /^(yuva|rgba|bgra|argb|abgr|gbrap|ya|pal8)/;

function rational(text: string | undefined): Rational | undefined {
  if (!text || text === "0/0") return undefined;
  return parseRational(text);
}

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

/** Inspect a media file with ffprobe. Never reads the whole file. */
export async function probeMedia(ffmpeg: Ffmpeg, path: string, signal?: AbortSignal): Promise<{ media: MediaInfo; kind: AssetKind }> {
  let result;
  try {
    result = await ffmpeg.probeRaw(
      ["-v", "error", "-protocol_whitelist", "file,pipe", "-print_format", "json", "-show_format", "-show_streams", `file:${path}`],
      signal ? { signal } : {}
    );
  } catch (error) {
    if (error instanceof StudioError && error.code === "process_failed") {
      throw new StudioError("unsupported", "FFprobe could not read this file; it is not a supported or intact media file.", "Check the file plays in a media player, or re-export it.", error.details);
    }
    throw error;
  }
  let raw: RawProbe;
  try {
    raw = JSON.parse(result.stdout) as RawProbe;
  } catch {
    throw new StudioError("unsupported", "FFprobe returned unreadable output for this file.");
  }
  const format = raw.format ?? {};
  const streams: MediaStream[] = (raw.streams ?? []).slice(0, 64).map((s, i) => {
    const type = (["video", "audio", "subtitle", "data", "attachment"] as const).find((t) => t === s.codec_type) ?? "unknown";
    const frameRate = rational(s.avg_frame_rate);
    const baseFrameRate = rational(s.r_frame_rate);
    const rotation = s.side_data_list?.find((d) => typeof d.rotation === "number")?.rotation;
    const stream: MediaStream = {
      index: s.index ?? i,
      type,
      codec: clip(s.codec_name ?? "unknown", 64),
      variableFrameRate: Boolean(frameRate && baseFrameRate && frameRate.num * baseFrameRate.den !== baseFrameRate.num * frameRate.den),
      // VP9/WebM keeps alpha in a side channel: the decoder reports yuv420p and the stream is tagged alpha_mode=1.
      hasAlpha: Boolean((s.pix_fmt && ALPHA_PIX_FMT.test(s.pix_fmt)) || s.tags?.alpha_mode === "1" || s.tags?.ALPHA_MODE === "1"),
      isAttachedPicture: s.disposition?.attached_pic === 1
    };
    if (s.profile) stream.profile = clip(s.profile, 64);
    if (s.width) stream.width = s.width;
    if (s.height) stream.height = s.height;
    if (s.pix_fmt) stream.pixelFormat = clip(s.pix_fmt, 64);
    if (type === "video" && frameRate) stream.frameRate = frameRate;
    if (type === "video" && baseFrameRate) stream.baseFrameRate = baseFrameRate;
    if (s.color_space) stream.colorSpace = clip(s.color_space, 32);
    if (s.color_primaries) stream.colorPrimaries = clip(s.color_primaries, 32);
    if (s.color_transfer) stream.colorTransfer = clip(s.color_transfer, 32);
    if (s.color_range) stream.colorRange = clip(s.color_range, 16);
    if (s.bits_per_raw_sample && Number(s.bits_per_raw_sample) > 0) stream.bitsPerSample = Number(s.bits_per_raw_sample);
    if (s.sample_rate) stream.sampleRate = Number(s.sample_rate);
    if (s.channels) stream.channels = s.channels;
    if (s.channel_layout) stream.channelLayout = clip(s.channel_layout, 64);
    if (s.duration && Number.isFinite(Number(s.duration))) stream.durationTicks = Math.max(0, secondsToTicks(Number(s.duration)));
    if (typeof rotation === "number") stream.rotation = rotation;
    if (s.tags?.language) stream.language = clip(s.tags.language, 16);
    return stream;
  });

  const pictures = streams.filter((s) => s.type === "video" && !s.isAttachedPicture);
  const hasAudio = streams.some((s) => s.type === "audio");
  const formatName = format.format_name ?? "unknown";
  const durationSeconds = Number(format.duration);
  const firstPicture = pictures[0];
  const isStillImage =
    pictures.length === 1 &&
    !hasAudio &&
    (IMAGE_FORMATS.test(formatName) || (firstPicture !== undefined && IMAGE_CODECS.has(firstPicture.codec) && (!Number.isFinite(durationSeconds) || durationSeconds <= 0.05)));

  const tags: Record<string, string> = {};
  for (const [k, v] of Object.entries(format.tags ?? {}).slice(0, 32)) tags[clip(k, 64)] = clip(String(v), 512);

  const media = MediaInfoSchema.parse({
    formatName: clip(formatName, 128),
    durationTicks: isStillImage || !Number.isFinite(durationSeconds) ? 0 : Math.max(0, secondsToTicks(durationSeconds)),
    sizeBytes: Number(format.size ?? 0) || 0,
    ...(format.bit_rate && Number.isFinite(Number(format.bit_rate)) ? { bitRate: Math.round(Number(format.bit_rate)) } : {}),
    streams,
    hasVideo: pictures.length > 0,
    hasAudio,
    isStillImage,
    tags
  });

  let kind: AssetKind;
  if (isStillImage) kind = "image";
  else if (pictures.length > 0) kind = "video";
  else if (hasAudio) kind = "audio";
  else throw new StudioError("unsupported", "The file has no video or audio streams the studio can use.");

  if (kind !== "image" && media.durationTicks === 0) {
    throw new StudioError("unsupported", "FFprobe could not determine the media duration.", "Remux the file (ffmpeg -i in -c copy out.mp4) and import the result.");
  }
  return { media, kind };
}
