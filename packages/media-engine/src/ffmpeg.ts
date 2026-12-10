import { type RunOptions, type RunResult, type StudioConfig, StudioError, runProcess } from "@video-studio/core";

export interface FfmpegCapabilities {
  ffmpegVersion: string;
  ffprobeVersion: string;
  /** Build licence flags. A --enable-gpl build makes the FFmpeg binary GPL. */
  license: { gpl: boolean; version3: boolean; nonfree: boolean; summary: string };
  encoders: Set<string>;
  filters: Set<string>;
  hwaccels: string[];
  hardwareEncoders: string[];
}

export interface InputOptions {
  /** Seek in the source before decoding (seconds string). */
  seek?: string;
  /** Read at most this long (seconds string). */
  duration?: string;
  /** Treat as a still image looped at `framerate`. */
  stillImage?: { framerate: string };
  /** Force a decoder, e.g. libvpx-vp9, whose output keeps VP9 alpha. */
  decoder?: string;
}

/**
 * Thin wrapper around the ffmpeg/ffprobe executables.
 *
 * Every input is opened as `file:<absolute path>` with a protocol whitelist
 * of file/pipe only, so a crafted path or playlist can never make FFmpeg
 * reach the network or other protocols.
 */
export class Ffmpeg {
  private capabilitiesPromise: Promise<FfmpegCapabilities> | undefined;

  constructor(readonly config: StudioConfig) {}

  run(args: readonly string[], options: Partial<RunOptions> & { timeoutMs: number }): Promise<RunResult> {
    return runProcess(this.config.ffmpegPath, ["-hide_banner", "-nostdin", ...args], options);
  }

  probeRaw(args: readonly string[], options?: Partial<RunOptions>): Promise<RunResult> {
    return runProcess(this.config.ffprobePath, ["-hide_banner", ...args], { timeoutMs: this.config.limits.probeTimeoutMs, ...options });
  }

  inputArgs(path: string, options: InputOptions = {}): string[] {
    const args = ["-protocol_whitelist", "file,pipe"];
    if (options.stillImage) {
      args.push("-f", "image2", "-pattern_type", "none", "-loop", "1", "-framerate", options.stillImage.framerate);
    } else if (options.seek && options.seek !== "0.000000") {
      args.push("-ss", options.seek);
    }
    if (options.duration) args.push("-t", options.duration);
    if (options.decoder) args.push("-c:v", options.decoder);
    args.push("-i", `file:${path}`);
    return args;
  }

  /** Output path argument; `file:` stops names like "pipe:1" being treated as protocols. */
  outputArg(path: string): string {
    return `file:${path}`;
  }

  capabilities(): Promise<FfmpegCapabilities> {
    this.capabilitiesPromise ??= this.detect().catch((error) => {
      this.capabilitiesPromise = undefined;
      throw error;
    });
    return this.capabilitiesPromise;
  }

  private async detect(): Promise<FfmpegCapabilities> {
    const timeoutMs = this.config.limits.probeTimeoutMs;
    const [version, probeVersion, buildconf, encoders, filters, hwaccels] = await Promise.all([
      this.run(["-version"], { timeoutMs }),
      runProcess(this.config.ffprobePath, ["-hide_banner", "-version"], { timeoutMs }),
      this.run(["-buildconf"], { timeoutMs }),
      this.run(["-encoders"], { timeoutMs }),
      this.run(["-filters"], { timeoutMs }),
      this.run(["-hwaccels"], { timeoutMs })
    ]);
    const firstLine = (s: string) => s.split(/\r?\n/)[0]?.trim() ?? "unknown";
    const conf = buildconf.stdout + buildconf.stderr;
    const gpl = conf.includes("--enable-gpl");
    const version3 = conf.includes("--enable-version3");
    const nonfree = conf.includes("--enable-nonfree");
    const encoderSet = new Set<string>();
    for (const line of encoders.stdout.split(/\r?\n/)) {
      const m = /^\s*[VAS][F.][S.][X.][B.][D.]\s+(\S+)/.exec(line);
      if (m) encoderSet.add(m[1]!);
    }
    const filterSet = new Set<string>();
    for (const line of filters.stdout.split(/\r?\n/)) {
      const m = /^\s*[T.][S.][C.]?\s+(\S+)\s+\S+->\S+/.exec(line) ?? /^\s*\S{2,3}\s+(\S+)\s+\S*->\S*/.exec(line);
      if (m) filterSet.add(m[1]!);
    }
    const hw = hwaccels.stdout
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith("Hardware acceleration methods"));
    const hardwareEncoders = [...encoderSet].filter((e) => /_(videotoolbox|nvenc|qsv|vaapi|amf|mf|v4l2m2m)$/.test(e));
    return {
      ffmpegVersion: firstLine(version.stdout),
      ffprobeVersion: firstLine(probeVersion.stdout),
      license: {
        gpl,
        version3,
        nonfree,
        summary: nonfree
          ? "nonfree: this FFmpeg build is not redistributable"
          : gpl
            ? version3
              ? "GPL-3.0-or-later (FFmpeg built with --enable-gpl --enable-version3)"
              : "GPL-2.0-or-later (FFmpeg built with --enable-gpl)"
            : version3
              ? "LGPL-3.0-or-later"
              : "LGPL-2.1-or-later"
      },
      encoders: encoderSet,
      filters: filterSet,
      hwaccels: hw,
      hardwareEncoders
    };
  }

  async requireFilters(names: readonly string[]): Promise<void> {
    const caps = await this.capabilities();
    const missing = names.filter((n) => !caps.filters.has(n));
    if (missing.length > 0) {
      throw new StudioError(
        "dependency_missing",
        `This FFmpeg build lacks the filter(s): ${missing.join(", ")}.`,
        "Install a fuller FFmpeg build (e.g. brew install ffmpeg) or set ffmpegPath in video-studio.config.json."
      );
    }
  }
}

/**
 * FFmpeg's built-in VP8/VP9 decoders drop the alpha that WebM stores beside
 * the picture; libvpx keeps it. Returns the decoder an asset needs, if any.
 */
export function alphaDecoder(asset: { media: { streams: ReadonlyArray<{ type: string; codec?: string | undefined; hasAlpha?: boolean | undefined; isAttachedPicture?: boolean | undefined }> } }): string | undefined {
  const v = asset.media.streams.find((s) => s.type === "video" && !s.isAttachedPicture);
  if (!v?.hasAlpha) return undefined;
  if (v.codec === "vp9") return "libvpx-vp9";
  if (v.codec === "vp8") return "libvpx";
  return undefined;
}
