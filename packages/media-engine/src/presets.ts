/** png: a numbered PNG sequence written into a folder. */
export type Container = "mp4" | "mov" | "mkv" | "webm" | "wav" | "mp3" | "gif" | "png";
export type VideoCodec = "h264" | "hevc" | "prores" | "vp9" | "av1" | "gif" | "png";
/** none: no audio stream. */
export type AudioCodec = "aac" | "opus" | "pcm_s16le" | "mp3" | "none";

/** Frame rates a GIF can hold exactly (its frame delays are whole hundredths of a second). */
export const GIF_FRAME_RATES = [10, 12.5, 20, 25, 50] as const;

export interface ExportSettings {
  container: Container;
  videoCodec?: VideoCodec;
  audioCodec: AudioCodec;
  /** Output size; defaults to the project size. */
  width?: number;
  height?: number;
  /** Constant-quality target 0 (best) .. 51 for x264/x265; mapped for other encoders. */
  quality: number;
  /** Optional video bitrate cap in kbit/s. */
  videoBitrateKbps?: number;
  audioBitrateKbps: number;
  /** Master loudness normalisation; omit to keep levels untouched. */
  loudness?: { integratedLufs: number; truePeakDb: number; lra: number };
  /** "auto": hardware encoder when available, with automatic CPU fallback. */
  hardware: "auto" | "off";
  /** Keep transparency: the canvas starts transparent (ProRes 4444, VP9 with alpha, PNG). */
  alpha?: boolean;
  /** Output frame rate for GIF (one of GIF_FRAME_RATES); other formats use the project rate. */
  frameRate?: number;
  /** GIF palette size, 2–256. */
  colors?: number;
}

export interface ExportPreset {
  id: string;
  name: string;
  description: string;
  /** Recommended project canvas; the preset does not reframe content by itself. */
  canvas: { width: number; height: number; aspect: string };
  settings: ExportSettings;
}

const social = { integratedLufs: -14, truePeakDb: -1, lra: 11 };

export const EXPORT_PRESETS: readonly ExportPreset[] = [
  {
    id: "youtube_1080p",
    name: "YouTube 1080p",
    description: "H.264/AAC MP4, -14 LUFS, fast start.",
    canvas: { width: 1920, height: 1080, aspect: "16:9" },
    settings: { container: "mp4", videoCodec: "h264", audioCodec: "aac", quality: 18, audioBitrateKbps: 320, loudness: social, hardware: "auto" }
  },
  {
    id: "youtube_4k",
    name: "YouTube 4K",
    description: "HEVC/AAC MP4 at 3840x2160.",
    canvas: { width: 3840, height: 2160, aspect: "16:9" },
    settings: { container: "mp4", videoCodec: "hevc", audioCodec: "aac", quality: 20, audioBitrateKbps: 320, loudness: social, hardware: "auto" }
  },
  {
    id: "youtube_shorts",
    name: "YouTube Shorts",
    description: "Vertical 1080x1920 H.264/AAC.",
    canvas: { width: 1080, height: 1920, aspect: "9:16" },
    settings: { container: "mp4", videoCodec: "h264", audioCodec: "aac", quality: 18, audioBitrateKbps: 256, loudness: social, hardware: "auto" }
  },
  {
    id: "instagram_reels",
    name: "Instagram Reels",
    description: "Vertical 1080x1920 H.264/AAC, bitrate-capped for upload.",
    canvas: { width: 1080, height: 1920, aspect: "9:16" },
    settings: { container: "mp4", videoCodec: "h264", audioCodec: "aac", quality: 19, videoBitrateKbps: 12000, audioBitrateKbps: 256, loudness: social, hardware: "auto" }
  },
  {
    id: "tiktok",
    name: "TikTok",
    description: "Vertical 1080x1920 H.264/AAC.",
    canvas: { width: 1080, height: 1920, aspect: "9:16" },
    settings: { container: "mp4", videoCodec: "h264", audioCodec: "aac", quality: 19, videoBitrateKbps: 12000, audioBitrateKbps: 256, loudness: social, hardware: "auto" }
  },
  {
    id: "linkedin",
    name: "LinkedIn",
    description: "1080p H.264/AAC, bitrate-capped.",
    canvas: { width: 1920, height: 1080, aspect: "16:9" },
    settings: { container: "mp4", videoCodec: "h264", audioCodec: "aac", quality: 20, videoBitrateKbps: 10000, audioBitrateKbps: 192, loudness: social, hardware: "auto" }
  },
  {
    id: "product_demo",
    name: "Product demo",
    description: "Sharp UI text: low CRF H.264, -16 LUFS.",
    canvas: { width: 1920, height: 1080, aspect: "16:9" },
    settings: { container: "mp4", videoCodec: "h264", audioCodec: "aac", quality: 16, audioBitrateKbps: 192, loudness: { integratedLufs: -16, truePeakDb: -1.5, lra: 11 }, hardware: "auto" }
  },
  {
    id: "cinematic_trailer",
    name: "Cinematic trailer",
    description: "High-quality HEVC, wide loudness range.",
    canvas: { width: 3840, height: 1608, aspect: "2.39:1" },
    settings: { container: "mp4", videoCodec: "hevc", audioCodec: "aac", quality: 18, audioBitrateKbps: 320, loudness: { integratedLufs: -16, truePeakDb: -1, lra: 18 }, hardware: "auto" }
  },
  {
    id: "educational",
    name: "Educational",
    description: "Speech-optimised 1080p H.264, -16 LUFS.",
    canvas: { width: 1920, height: 1080, aspect: "16:9" },
    settings: { container: "mp4", videoCodec: "h264", audioCodec: "aac", quality: 20, audioBitrateKbps: 160, loudness: { integratedLufs: -16, truePeakDb: -1.5, lra: 9 }, hardware: "auto" }
  },
  {
    id: "portfolio",
    name: "Portfolio showcase",
    description: "High-quality H.264 for web portfolios.",
    canvas: { width: 1920, height: 1080, aspect: "16:9" },
    settings: { container: "mp4", videoCodec: "h264", audioCodec: "aac", quality: 17, audioBitrateKbps: 256, hardware: "auto" }
  },
  {
    id: "master_prores",
    name: "ProRes 422 HQ master",
    description: "Edit-friendly mezzanine MOV with PCM audio.",
    canvas: { width: 1920, height: 1080, aspect: "16:9" },
    settings: { container: "mov", videoCodec: "prores", audioCodec: "pcm_s16le", quality: 10, audioBitrateKbps: 1536, hardware: "off" }
  },
  {
    id: "web_vp9",
    name: "WebM VP9",
    description: "Open-codec WebM for the web.",
    canvas: { width: 1920, height: 1080, aspect: "16:9" },
    settings: { container: "webm", videoCodec: "vp9", audioCodec: "opus", quality: 32, audioBitrateKbps: 160, hardware: "off" }
  },
  {
    id: "transparent_prores",
    name: "ProRes 4444 with alpha",
    description: "MOV with a transparent background (titles, lower thirds, overlays for other editors). Uncovered canvas is transparent.",
    canvas: { width: 1920, height: 1080, aspect: "16:9" },
    settings: { container: "mov", videoCodec: "prores", audioCodec: "pcm_s16le", quality: 10, audioBitrateKbps: 1536, hardware: "off", alpha: true }
  },
  {
    id: "transparent_webm",
    name: "WebM VP9 with alpha",
    description: "WebM with a transparent background, for web overlays.",
    canvas: { width: 1920, height: 1080, aspect: "16:9" },
    settings: { container: "webm", videoCodec: "vp9", audioCodec: "opus", quality: 30, audioBitrateKbps: 128, hardware: "off", alpha: true }
  },
  {
    id: "png_sequence",
    name: "PNG sequence",
    description: "One PNG per frame in a folder (frame_000001.png…), with transparency where the canvas is uncovered. No audio.",
    canvas: { width: 1920, height: 1080, aspect: "16:9" },
    settings: { container: "png", videoCodec: "png", audioCodec: "none", quality: 0, audioBitrateKbps: 0, hardware: "off", alpha: true }
  },
  {
    id: "gif",
    name: "Animated GIF",
    description: "Looping GIF, 480 px wide by default, 20 fps, optimised 256-colour palette. No audio. Keep it short: GIFs get large fast.",
    canvas: { width: 480, height: 270, aspect: "any" },
    settings: { container: "gif", videoCodec: "gif", audioCodec: "none", quality: 0, audioBitrateKbps: 0, hardware: "off", frameRate: 20, colors: 256 }
  },
  {
    id: "audio_wav",
    name: "WAV (audio only)",
    description: "16-bit PCM WAV of the mix.",
    canvas: { width: 1920, height: 1080, aspect: "16:9" },
    settings: { container: "wav", audioCodec: "pcm_s16le", quality: 0, audioBitrateKbps: 1536, hardware: "off" }
  },
  {
    id: "audio_mp3",
    name: "MP3 (audio only)",
    description: "320 kbit/s MP3 of the mix.",
    canvas: { width: 1920, height: 1080, aspect: "16:9" },
    settings: { container: "mp3", audioCodec: "mp3", quality: 0, audioBitrateKbps: 320, hardware: "off" }
  }
];

export function getPreset(id: string): ExportPreset | undefined {
  return EXPORT_PRESETS.find((p) => p.id === id);
}

/** Which video/audio codecs each container accepts in this engine. */
export const CONTAINER_RULES: Record<Container, { video: VideoCodec[]; audio: AudioCodec[]; extension: string; alpha: VideoCodec[] }> = {
  mp4: { video: ["h264", "hevc", "av1"], audio: ["aac", "mp3", "none"], extension: "mp4", alpha: [] },
  mov: { video: ["h264", "hevc", "prores"], audio: ["aac", "pcm_s16le", "none"], extension: "mov", alpha: ["prores"] },
  mkv: { video: ["h264", "hevc", "vp9", "av1", "prores"], audio: ["aac", "opus", "pcm_s16le", "mp3", "none"], extension: "mkv", alpha: ["prores", "vp9"] },
  webm: { video: ["vp9", "av1"], audio: ["opus", "none"], extension: "webm", alpha: ["vp9"] },
  wav: { video: [], audio: ["pcm_s16le"], extension: "wav", alpha: [] },
  mp3: { video: [], audio: ["mp3"], extension: "mp3", alpha: [] },
  gif: { video: ["gif"], audio: ["none"], extension: "gif", alpha: [] },
  /** A folder of numbered PNG files. */
  png: { video: ["png"], audio: ["none"], extension: "", alpha: ["png"] }
};

/** Encoders the renderer uses per codec: hardware (VideoToolbox) first when allowed, then software. */
export const VIDEO_CODEC_ENCODERS: Record<VideoCodec, { software: string; hardware?: string }> = {
  h264: { software: "libx264", hardware: "h264_videotoolbox" },
  hevc: { software: "libx265", hardware: "hevc_videotoolbox" },
  prores: { software: "prores_ks", hardware: "prores_videotoolbox" },
  vp9: { software: "libvpx-vp9" },
  av1: { software: "libsvtav1" },
  gif: { software: "gif" },
  png: { software: "png" }
};

export const AUDIO_CODEC_ENCODERS: Record<Exclude<AudioCodec, "none">, string> = { aac: "aac", opus: "libopus", mp3: "libmp3lame", pcm_s16le: "pcm_s16le" };

/** Which codecs this FFmpeg build can write, and with which encoder. */
export function codecSupport(encoders: ReadonlySet<string>): {
  video: Record<VideoCodec, { available: boolean; software: string | null; hardware: string | null }>;
  audio: Record<Exclude<AudioCodec, "none">, { available: boolean; encoder: string | null }>;
} {
  const video = Object.fromEntries(
    Object.entries(VIDEO_CODEC_ENCODERS).map(([codec, e]) => {
      const software = encoders.has(e.software) ? e.software : null;
      const hardware = e.hardware && encoders.has(e.hardware) ? e.hardware : null;
      return [codec, { available: Boolean(software || hardware), software, hardware }];
    })
  ) as Record<VideoCodec, { available: boolean; software: string | null; hardware: string | null }>;
  const audio = Object.fromEntries(
    Object.entries(AUDIO_CODEC_ENCODERS).map(([codec, name]) => [codec, { available: encoders.has(name), encoder: encoders.has(name) ? name : null }])
  ) as Record<Exclude<AudioCodec, "none">, { available: boolean; encoder: string | null }>;
  return { video, audio };
}
