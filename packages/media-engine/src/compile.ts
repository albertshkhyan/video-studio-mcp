import { StudioError } from "@video-studio/core";
import {
  type Asset,
  type Clip,
  type EffectInstance,
  type Keyframe,
  type Ticks,
  type Track,
  type VideoProject,
  TICKS_PER_SECOND,
  framesToTicks,
  getEffectDefinition,
  isDipTransition,
  scaleTicks,
  ticksToFfmpegTime
} from "@video-studio/project-schema";
import { clipEnd, fittedSize, isAnimated, sourceFrameSize, keyframeValueAt, nextAdjacent, projectDuration, propertyKeyframes, sourceDuration } from "@video-studio/timeline";
import { type Ffmpeg, alphaDecoder } from "./ffmpeg.js";

/**
 * Compiles a VideoProject (or a time range of it) into one FFmpeg command.
 *
 * Model:
 *  - A solid canvas of the project size and frame rate is the bottom layer.
 *  - Each visible clip becomes one input (seeked to its in-point, reading only
 *    what it needs), conformed to the project frame rate, transformed, given
 *    its effects in clip-local time, shifted to its timeline position and
 *    overlaid. Track order is bottom to top; later clips sit above earlier
 *    ones on the same track, which is what makes cross dissolves work.
 *  - Audio from every audible clip is resampled, effected, delayed to its
 *    timeline position (sample-accurate) and mixed without normalisation.
 *
 * Nothing is rendered to intermediate files.
 */

export interface CompileRange {
  start: Ticks;
  end: Ticks;
}

export interface CompileOptions {
  range?: CompileRange;
  video: boolean;
  audio: boolean;
  /** Scale the output down to this height (previews). */
  maxHeight?: number;
  /** Exact output size; the picture is fitted and padded, never distorted. */
  outputSize?: { width: number; height: number };
  /** Master loudness normalisation (single-pass loudnorm). */
  loudness?: { integratedLufs: number; truePeakDb: number; lra: number };
  /** ASS files (times relative to the range start) drawn over the composited picture. */
  burnIn?: string[];
  /** Start from a transparent canvas and keep the alpha channel to the output. */
  transparent?: boolean;
  /** Smaller stand-ins to decode instead of the originals (previews), by asset id. */
  proxies?: ReadonlyMap<string, { path: string; width: number; height: number }>;
}

export interface CompiledGraph {
  inputArgs: string[];
  filterComplex: string;
  videoLabel?: string;
  audioLabel?: string;
  duration: Ticks;
  outputWidth: number;
  outputHeight: number;
  inputCount: number;
  warnings: string[];
}

const t = ticksToFfmpegTime;
const MAX_INPUTS = 400;

function hexColor(hex: string): string {
  return `0x${hex.replace("#", "")}`;
}

function filterPath(p: string): string {
  if (/['\\:;,[\]=\n\r]/.test(p)) {
    throw new StudioError("unsupported", `The path "${p}" contains characters FFmpeg filter arguments cannot carry safely (' \\ : ; , [ ] =).`, "Rename or copy the file to a simple path.");
  }
  return `'${p}'`;
}

function atempoChain(speed: number): string[] {
  const out: string[] = [];
  let remaining = speed;
  while (remaining < 0.5) {
    out.push("atempo=0.5");
    remaining /= 0.5;
  }
  while (remaining > 100) {
    out.push("atempo=100");
    remaining /= 100;
  }
  if (Math.abs(remaining - 1) > 1e-9) out.push(`atempo=${remaining.toFixed(6)}`);
  return out;
}

const fmt = (n: number) => n.toFixed(6);

/** Segment progress p (an expression in 0..1) shaped by an interpolation. */
function easeExpression(interpolation: Keyframe["interpolation"], p: string): string {
  switch (interpolation) {
    case "ease_in":
      return `pow(${p},2)`;
    case "ease_out":
      return `(1-pow(1-${p},2))`;
    case "ease_in_out":
      return `(pow(${p},2)*(3-2*${p}))`;
    default:
      return p;
  }
}

/**
 * Piecewise expression of a clip-local time variable (seconds) through
 * keyframes, with each keyframe's interpolation to the next one. Values are
 * multiplied by `base`.
 */
export function keyframeExpression(keyframes: readonly Keyframe[], base: number, variable = "t"): string | undefined {
  if (keyframes.length === 0) return undefined;
  const pts = [...keyframes].sort((a, b) => a.at - b.at).map((k) => ({ s: k.at / TICKS_PER_SECOND, v: k.value * base, interpolation: k.interpolation }));
  let expr = fmt(pts[pts.length - 1]!.v);
  for (let i = pts.length - 2; i >= 0; i--) {
    const a = pts[i]!;
    const b = pts[i + 1]!;
    const p = `((${variable}-${fmt(a.s)})/${fmt(b.s - a.s)})`;
    const seg = a.interpolation === "hold" || b.s === a.s ? fmt(a.v) : `${fmt(a.v)}+(${fmt(b.v - a.v)})*${easeExpression(a.interpolation, p)}`;
    expr = `if(lt(${variable},${fmt(b.s)}),${seg},${expr})`;
  }
  return `if(lt(${variable},${fmt(pts[0]!.s)}),${fmt(pts[0]!.v)},${expr})`;
}

const f4 = (n: number) => +n.toFixed(6);

/** lutrgb expression for out = (gain × (in + lift × (1 − in)))^(1/gamma), on 0..maxval. */
function lggExpression(lift: number, gamma: number, gain: number): string {
  if (Math.abs(lift) < 1e-6 && Math.abs(gamma - 1) < 1e-6 && Math.abs(gain - 1) < 1e-6) return "val";
  const linear = `${f4(gain)}*(val/maxval*${f4(1 - lift)}+${f4(lift)})`;
  const curved = Math.abs(gamma - 1) < 1e-6 ? `max(0\\,${linear})` : `pow(max(0\\,${linear})\\,${f4(1 / gamma)})`;
  return `clip(${curved}*maxval\\,0\\,maxval)`;
}

export function liftGammaGainFilter(p: Record<string, number | string>): string | undefined {
  const n = (k: string) => Number(p[k]);
  const parts = (["r", "g", "b"] as const).map((c) => `${c}='${lggExpression(n("lift") + n(`lift_${c}`), n("gamma") * n(`gamma_${c}`), n("gain") * n(`gain_${c}`))}'`);
  if (parts.every((x) => x.endsWith("='val'"))) return undefined;
  return `lutrgb=${parts.join(":")}`;
}

function curvesFilter(p: Record<string, number | string>): string | undefined {
  const parts: string[] = [];
  if (p.preset && p.preset !== "none") parts.push(`preset=${String(p.preset)}`);
  for (const ch of ["master", "red", "green", "blue"]) {
    const v = String(p[ch] ?? "");
    // Validated by normalizeCurve: digits, ".", "/" and single spaces only.
    if (v) {
      if (!/^[0-9./ ]+$/.test(v)) throw new StudioError("invalid_input", `Curve "${ch}" is malformed.`);
      parts.push(`${ch}='${v}'`);
    }
  }
  return parts.length ? `curves=${parts.join(":")}` : undefined;
}

function videoEffectFilters(effects: readonly EffectInstance[], clipSeconds: number, uid: string): { pre: string[]; alpha: string[] } {
  const pre: string[] = [];
  const alpha: string[] = [];
  for (const e of effects) {
    if (!e.enabled) continue;
    const p = e.params as Record<string, number | string>;
    const n = (k: string) => Number(p[k]);
    switch (e.type) {
      case "color_adjust":
        pre.push(`eq=brightness=${n("brightness")}:contrast=${n("contrast")}:saturation=${n("saturation")}:gamma=${n("gamma")}`);
        break;
      case "color_temperature":
        pre.push(`colortemperature=temperature=${n("temperature")}:mix=${n("mix")}`);
        break;
      case "black_and_white":
        pre.push("hue=s=0");
        break;
      case "exposure":
        pre.push(`exposure=exposure=${n("exposure")}:black=${n("black")}`);
        break;
      case "curves": {
        const f = curvesFilter(p);
        if (f) pre.push(f);
        break;
      }
      case "color_balance": {
        const keys: Array<[string, string]> = [];
        for (const [zone, z] of [["shadows", "s"], ["midtones", "m"], ["highlights", "h"]] as const) {
          for (const [c, k] of [["red", "r"], ["green", "g"], ["blue", "b"]] as const) {
            if (n(`${zone}_${c}`) !== 0) keys.push([`${k}${z}`, String(n(`${zone}_${c}`))]);
          }
        }
        if (keys.length) pre.push(`colorbalance=${keys.map(([k, v]) => `${k}=${v}`).join(":")}`);
        break;
      }
      case "lift_gamma_gain": {
        const f = liftGammaGainFilter(p);
        if (f) pre.push(f);
        break;
      }
      case "tonemap_sdr":
        pre.push(
          `zscale=t=linear:npl=100,format=gbrpf32le,zscale=p=bt709,tonemap=tonemap=${String(p.algorithm)}:desat=${n("desaturate")},zscale=t=bt709:m=bt709:r=tv,format=yuv420p`
        );
        break;
      case "blur":
        pre.push(`gblur=sigma=${n("sigma")}`);
        break;
      case "sharpen":
        pre.push(`unsharp=5:5:${n("amount")}`);
        break;
      case "vignette":
        pre.push(`vignette=angle=${n("angle")}`);
        break;
      case "film_grain":
        pre.push(`noise=alls=${Math.round(n("strength"))}:allf=t+u`);
        break;
      case "chromatic_aberration":
        pre.push(`rgbashift=rh=-${Math.round(n("shift"))}:bh=${Math.round(n("shift"))}`);
        break;
      case "denoise":
        pre.push(`hqdn3d=${n("strength")}`);
        break;
      case "stabilize":
        pre.push("deshake");
        break;
      case "lut": {
        const intensity = n("intensity");
        const lut = `lut3d=file=${filterPath(String(p.file))}`;
        if (intensity >= 0.999) pre.push(lut);
        else pre.push(`split[${uid}a][${uid}b];[${uid}b]${lut}[${uid}c];[${uid}a][${uid}c]blend=all_mode=normal:all_opacity=${intensity}`);
        break;
      }
      case "chroma_key":
        alpha.push(`chromakey=color=${hexColor(String(p.color))}:similarity=${n("similarity")}:blend=${n("blend")}`);
        break;
      case "fade_in":
        alpha.push(`fade=t=in:st=0:d=${Math.min(n("duration"), clipSeconds).toFixed(6)}:alpha=1`);
        break;
      case "fade_out": {
        const d = Math.min(n("duration"), clipSeconds);
        alpha.push(`fade=t=out:st=${(clipSeconds - d).toFixed(6)}:d=${d.toFixed(6)}:alpha=1`);
        break;
      }
      case "mask":
      case "camera_shake":
        break; // built into the layer graph, see compileProject
      default:
        if (getEffectDefinition(e.type)?.category === "video") {
          throw new StudioError("unsupported", `The FFmpeg renderer does not implement effect "${e.type}".`, "Remove the effect or pick another one.");
        }
    }
  }
  return { pre, alpha };
}

function audioEffectFilters(effects: readonly EffectInstance[], clipSeconds: number): string[] {
  const out: string[] = [];
  for (const e of effects) {
    if (!e.enabled) continue;
    const n = (k: string) => Number((e.params as Record<string, number | string>)[k]);
    switch (e.type) {
      case "audio_fade_in":
        out.push(`afade=t=in:st=0:d=${Math.min(n("duration"), clipSeconds).toFixed(6)}`);
        break;
      case "audio_fade_out": {
        const d = Math.min(n("duration"), clipSeconds);
        out.push(`afade=t=out:st=${(clipSeconds - d).toFixed(6)}:d=${d.toFixed(6)}`);
        break;
      }
      case "audio_denoise":
        out.push(`afftdn=nr=${n("reduction")}`);
        break;
      case "high_pass":
        out.push(`highpass=f=${n("frequency")}`);
        break;
      case "compressor":
        out.push(`acompressor=threshold=${n("threshold")}dB:ratio=${n("ratio")}:makeup=${Math.max(1, 10 ** (n("makeup") / 20)).toFixed(4)}`);
        break;
      case "equalizer":
        if (n("low_gain") !== 0) out.push(`bass=g=${n("low_gain")}:f=${n("low_frequency")}`);
        if (n("mid_gain") !== 0) out.push(`equalizer=f=${n("mid_frequency")}:t=q:w=${n("mid_q")}:g=${n("mid_gain")}`);
        if (n("high_gain") !== 0) out.push(`treble=g=${n("high_gain")}:f=${n("high_frequency")}`);
        break;
      case "low_pass":
        out.push(`lowpass=f=${n("frequency")}`);
        break;
      case "limiter":
        out.push(`alimiter=limit=${f4(10 ** (n("ceiling") / 20))}:attack=5:release=${n("release")}:level=0`);
        break;
      case "voice_enhance": {
        const k = n("strength");
        if (k <= 0) break;
        out.push(
          "highpass=f=80",
          `afftdn=nr=${f4(4 + 14 * k)}`,
          `equalizer=f=250:t=q:w=1:g=${f4(-3 * k)}`,
          `equalizer=f=3500:t=q:w=1.2:g=${f4(4 * k)}`,
          `deesser=i=${f4(0.1 + 0.4 * k)}`,
          `acompressor=threshold=${f4(-14 - 10 * k)}dB:ratio=${f4(1.5 + 2.5 * k)}:attack=10:release=150:makeup=${f4(10 ** ((2 + 4 * k) / 20))}`,
          `alimiter=limit=${f4(10 ** (-1 / 20))}:attack=5:release=50:level=0`
        );
        break;
      }
      case "pitch_shift": {
        const semis = n("semitones");
        if (semis !== 0) out.push(`rubberband=pitch=${f4(2 ** (semis / 12))}:formant=${String((e.params as Record<string, string>).formants)}`);
        break;
      }
      case "channels":
        break; // applied before the layout is fitted, see sourceChannelFilter
      default:
        if (getEffectDefinition(e.type)?.category === "audio") {
          throw new StudioError("unsupported", `The FFmpeg renderer does not implement audio effect "${e.type}".`);
        }
    }
  }
  return out;
}

/** Channel routing on the clip's own channels, before it is fitted to the project layout. */
function sourceChannelFilter(effects: readonly EffectInstance[], asset: Asset): string | undefined {
  const e = effects.find((x) => x.enabled && x.type === "channels");
  if (!e) return undefined;
  const channels = asset.media.streams.find((s) => s.type === "audio")?.channels ?? 2;
  const mode = String((e.params as Record<string, string>).mode);
  if (channels < 2 && mode !== "left_only" && mode !== "mono_mix") {
    throw new StudioError("unsupported", `"${asset.name}" has mono audio; channel mode "${mode}" needs two channels.`, "Remove the channels effect from this clip.");
  }
  switch (mode) {
    case "left_only":
      return "pan=mono|c0=c0";
    case "right_only":
      return "pan=mono|c0=c1";
    case "mono_mix":
      return "aformat=channel_layouts=mono";
    case "swap":
      return "pan=stereo|c0=c1|c1=c0";
    default:
      throw new StudioError("invalid_input", `Unknown channel mode "${mode}".`);
  }
}

/** Crop, flips, quarter turns and the fit to an exact size (see fittedSize). */
function baseFilters(clip: Clip, size: { width: number; height: number }, cropScale = 1): string[] {
  const tr = clip.transform;
  const out: string[] = [];
  // Crop is in source pixels; a proxy is smaller, so the crop shrinks with it.
  const [left, top, right, bottom] = [tr.crop.left, tr.crop.top, tr.crop.right, tr.crop.bottom].map((v) => Math.round(v * cropScale)) as [number, number, number, number];
  if (left || top || right || bottom) out.push(`crop=w=iw-${left + right}:h=ih-${top + bottom}:x=${left}:y=${top}`);
  if (tr.flipHorizontal) out.push("hflip");
  if (tr.flipVertical) out.push("vflip");
  if (tr.rotation === 90) out.push("transpose=1");
  else if (tr.rotation === 180) out.push("hflip,vflip");
  else if (tr.rotation === 270) out.push("transpose=2");
  out.push(`scale=w=${size.width}:h=${size.height}`, "setsar=1");
  return out;
}

/** xfade transitions used as an alpha reveal of the incoming clip over the previous one. */
const XFADE_REVEALS: Partial<Record<string, string>> = {
  wipe_left: "wipeleft",
  wipe_right: "wiperight",
  wipe_up: "wipeup",
  wipe_down: "wipedown",
  slide_left: "coverleft",
  slide_right: "coverright",
  slide_up: "coverup",
  slide_down: "coverdown",
  circle_open: "circleopen",
  circle_close: "circleclose",
  radial: "radial"
};

/** Zoom-through transition: the scale both clips reach at the cut. */
const ZOOM_PEAK = 0.4;

/** Soft-edged shape as a 0..255 geq expression over the frame (W, H, X, Y). */
function maskExpression(p: Record<string, number | string>): string {
  const n = (k: string) => Number(p[k]);
  const x0 = n("x");
  const y0 = n("y");
  const x1 = Math.min(1, x0 + n("width"));
  const y1 = Math.min(1, y0 + n("height"));
  const feather = `max(0.5,${fmt(n("feather"))}*min(W,H))`;
  let inside: string;
  if (p.shape === "ellipse") {
    const cx = `${fmt((x0 + x1) / 2)}*W`;
    const cy = `${fmt((y0 + y1) / 2)}*H`;
    const rx = `max(1,${fmt((x1 - x0) / 2)}*W)`;
    const ry = `max(1,${fmt((y1 - y0) / 2)}*H)`;
    inside = `(1-hypot((X-${cx})/${rx},(Y-${cy})/${ry}))*min(${rx},${ry})`;
  } else {
    inside = `min(min(X-${fmt(x0)}*W,${fmt(x1)}*W-X),min(Y-${fmt(y0)}*H,${fmt(y1)}*H-Y))`;
  }
  const v = `clip((${inside})/${feather},0,1)`;
  return p.keep === "outside" ? `255*(1-${v})` : `255*${v}`;
}

/** Smooth, irregular displacement in pixels (sum of two sines). */
function shakeExpression(amplitude: number, frequency: number, variable: string, axis: "x" | "y"): string {
  const [f1, p1, f2, p2] = axis === "x" ? [1, 0, 2.31, 1.7] : [1.13, 0.6, 2.77, 2.9];
  const w = 2 * Math.PI * frequency;
  return `${fmt(amplitude)}*(0.6*sin(${fmt(w * f1)}*${variable}+${p1})+0.4*sin(${fmt(w * f2)}*${variable}+${p2}))`;
}

/** Eased 0..1 progress of `variable` through [from, from + length]. */
function progress(variable: string, from: number, length: number): string {
  const p = `clip((${variable}-${fmt(from)})/${fmt(length)},0,1)`;
  return `(pow(${p},2)*(3-2*${p}))`;
}

interface Contribution {
  track: Track;
  trackIndex: number;
  clip: Clip;
  asset: Asset;
  /** Extra source read after the out-point for a cross dissolve into the next clip. */
  tailTicks: Ticks;
  inputIndex: number;
}

export function compileProject(project: VideoProject, options: CompileOptions, ffmpeg: Ffmpeg): CompiledGraph {
  const warnings: string[] = [];
  const { width, height, frameRate, sampleRate, channels, backgroundColor } = project.settings;
  const total = projectDuration(project);
  const range = options.range ?? { start: 0, end: total };
  if (range.end <= range.start) throw new StudioError("invalid_input", "The render range is empty.", "The timeline has no content, or the range end is before its start.");
  const fps = `${frameRate.num}/${frameRate.den}`;
  const assets = new Map(project.assets.map((a) => [a.id, a]));

  const audioTracks = project.tracks.filter((tr) => tr.kind !== "subtitle");
  const anySolo = audioTracks.some((tr) => tr.solo);

  // Collect clips that intersect the range (including a dissolve tail).
  const contributions: Contribution[] = [];
  project.tracks.forEach((track, trackIndex) => {
    if (track.kind === "subtitle") return;
    for (const clip of track.clips) {
      if (!clip.enabled) continue;
      const asset = assets.get(clip.assetId);
      if (!asset) throw new StudioError("not_found", `Clip ${clip.id} references missing asset ${clip.assetId}.`);
      if (asset.status !== "online") {
        throw new StudioError("conflict", `Asset "${asset.name}" is ${asset.status}; the render would be incomplete.`, "Relink it with relink_asset, or remove its clips.");
      }
      const next = nextAdjacent(track, clip);
      const tailTicks = next?.transitionIn && !isDipTransition(next.transitionIn.type) ? next.transitionIn.durationTicks : 0;
      const visibleEnd = clipEnd(clip) + tailTicks;
      if (clip.start >= range.end || visibleEnd <= range.start) continue;
      const wantsVideo = options.video && track.kind === "video" && !track.hidden && asset.media.hasVideo;
      const wantsAudio =
        options.audio && clip.audioEnabled && asset.media.hasAudio && !track.muted && (!anySolo || track.solo) && clip.volume > 0 && track.volume > 0;
      if (!wantsVideo && !wantsAudio) continue;
      contributions.push({ track, trackIndex, clip, asset, tailTicks, inputIndex: -1 });
    }
  });
  if (contributions.length > MAX_INPUTS) {
    throw new StudioError("unsupported", `The range uses ${contributions.length} clips; one render pass supports ${MAX_INPUTS}.`, "Render in shorter segments with render_segment.");
  }

  // Window origin: earliest included clip start, so every clip keeps clip-local time from 0.
  const origin = Math.min(range.start, ...contributions.map((c) => c.clip.start));
  const canvasDuration = range.end - origin;

  const inputArgs: string[] = [];
  contributions.forEach((c, i) => {
    c.inputIndex = i;
    const read = sourceDuration(c.clip) + scaleTicks(c.tailTicks, c.clip.speed);
    const file = options.proxies?.get(c.asset.id)?.path ?? c.asset.path;
    if (c.asset.kind === "image") {
      inputArgs.push(...ffmpeg.inputArgs(file, { stillImage: { framerate: fps }, duration: t(read + framesToTicks(1, frameRate)) }));
    } else {
      const proxy = options.proxies?.has(c.asset.id);
      const decoder = proxy ? undefined : alphaDecoder(c.asset);
      inputArgs.push(...ffmpeg.inputArgs(file, { seek: t(c.clip.sourceIn), duration: t(read), ...(decoder ? { decoder } : {}) }));
    }
  });

  const graph: string[] = [];
  let videoLabel: string | undefined;
  let audioLabel: string | undefined;
  const trimStart = t(range.start - origin);
  const trimEnd = t(range.end - origin);
  let outW = width;
  let outH = height;
  if (options.outputSize) {
    outW = options.outputSize.width;
    outH = options.outputSize.height;
  } else if (options.maxHeight && options.maxHeight < height) {
    outH = Math.max(2, Math.floor(options.maxHeight / 2) * 2);
    outW = Math.max(2, Math.round((width * outH) / height / 2) * 2);
  }

  if (options.video) {
    const canvasColor = options.transparent ? "black@0" : hexColor(backgroundColor);
    graph.push(`color=c=${canvasColor}:s=${width}x${height}:r=${fps}:d=${t(canvasDuration)},format=${options.transparent ? "yuva420p" : "yuv420p"},setsar=1[base0]`);
    let base = "base0";
    let layer = 0;
    const visual = contributions.filter((c) => c.track.kind === "video" && !c.track.hidden && c.asset.media.hasVideo && options.video);
    visual.sort((a, b) => a.trackIndex - b.trackIndex || a.clip.start - b.clip.start);
    const canvasSize = { width, height };
    const frameSeconds = frameRate.den / frameRate.num;
    for (const c of visual) {
      const { clip } = c;
      const L = `L${layer}`;
      const clipSeconds = clip.duration / TICKS_PER_SECOND;
      const visibleSeconds = (clip.duration + c.tailTicks) / TICKS_PER_SECOND;
      const startSeconds = (clip.start - origin) / TICKS_PER_SECOND;
      const incoming = clip.transitionIn;
      const inSeconds = incoming ? incoming.durationTicks / TICKS_PER_SECOND : 0;
      const outgoing = nextAdjacent(c.track, clip)?.transitionIn;
      const outSeconds = outgoing ? outgoing.durationTicks / TICKS_PER_SECOND : 0;
      const enabled = (type: string) => clip.effects.filter((e) => e.enabled && e.type === type);
      const shake = enabled("camera_shake")[0]?.params as Record<string, number | string> | undefined;

      // Size: animated scale multiplies the size fitted at scale 1.
      const scaleKeyed = isAnimated(clip, "scale");
      let baseScale = scaleKeyed ? 1 : clip.transform.scale;
      if (shake && shake.fill === "zoom") {
        const a = Number(shake.amplitude);
        baseScale *= Math.max((width + 2 * a) / width, (height + 2 * a) / height);
      }
      const size = fittedSize(clip, c.asset, canvasSize, baseScale);

      const statements: string[] = [];
      let chain: string[] = [];
      let cur = `${c.inputIndex}:v:0`;
      let step = 0;
      const flush = (): string => {
        const label = `${L}s${step++}`;
        statements.push(`[${cur}]${chain.length ? chain.join(",") : "null"}[${label}]`);
        chain = [];
        cur = label;
        return label;
      };

      chain.push(`setpts=(PTS-STARTPTS)*${clip.speed.den}/${clip.speed.num}`);
      chain.push(`fps=${fps}`);
      chain.push(`trim=end=${visibleSeconds.toFixed(6)}`);
      // The proxy is stored upright, so compare it with the displayed (rotated) source size.
      const proxy = options.proxies?.get(c.asset.id);
      const shown = sourceFrameSize(c.asset);
      chain.push(...baseFilters(clip, size, proxy && shown ? proxy.width / shown.width : 1));

      // Shape masks multiply into the alpha channel.
      const masks = enabled("mask");
      if (masks.length) {
        chain.push("format=yuva420p");
        const frames = Math.ceil(visibleSeconds / frameSeconds) + 2;
        masks.forEach((m, k) => {
          const src = flush();
          statements.push(`[${src}]split[${L}m${k}a][${L}m${k}b]`);
          statements.push(`[${L}m${k}b]alphaextract[${L}m${k}al]`);
          statements.push(
            `color=c=black:s=${size.width}x${size.height}:r=${fps}:d=${fmt(frameSeconds)},format=gray,geq=lum='${maskExpression(m.params as Record<string, number | string>)}',loop=loop=${frames}:size=1:start=0[${L}m${k}sh]`
          );
          statements.push(`[${L}m${k}al][${L}m${k}sh]blend=all_mode=multiply:shortest=1[${L}m${k}mul]`);
          statements.push(`[${L}m${k}a][${L}m${k}mul]alphamerge[${L}m${k}out]`);
          cur = `${L}m${k}out`;
        });
      }

      const fx = videoEffectFilters(clip.effects, clipSeconds, `lut${layer}`);
      chain.push(...fx.pre);
      // Dips: this clip fades up from the colour over the first half, the previous one down over its last half.
      if (incoming && isDipTransition(incoming.type)) {
        chain.push(`fade=t=in:st=0:d=${fmt(inSeconds / 2)}:color=${incoming.type === "dip_to_white" ? "white" : "black"}`);
      }
      if (outgoing && isDipTransition(outgoing.type)) {
        chain.push(`fade=t=out:st=${fmt(clipSeconds - outSeconds / 2)}:d=${fmt(outSeconds / 2)}:color=${outgoing.type === "dip_to_white" ? "white" : "black"}`);
      }
      chain.push("format=yuva420p");
      chain.push(...fx.alpha);

      if (incoming && (incoming.type === "cross_dissolve" || incoming.type === "zoom")) {
        chain.push(`fade=t=in:st=0:d=${fmt(inSeconds)}:alpha=1`);
      }
      const reveal = incoming ? XFADE_REVEALS[incoming.type] : undefined;
      if (incoming && reveal) {
        const src = flush();
        statements.push(`color=c=black@0:s=${size.width}x${size.height}:r=${fps}:d=${fmt(inSeconds + 2 * frameSeconds)},format=yuva420p[${L}clear]`);
        statements.push(`[${L}clear][${src}]xfade=transition=${reveal}:duration=${fmt(inSeconds)}:offset=0[${L}rev]`);
        cur = `${L}rev`;
      }

      // Animated scale: keyframes times zoom-through factors.
      const factors: string[] = [];
      if (scaleKeyed) factors.push(`(${keyframeExpression(propertyKeyframes(clip, "scale"), 1)!})`);
      if (incoming?.type === "zoom") factors.push(`if(lt(t,${fmt(inSeconds)}),1+${ZOOM_PEAK}*pow(1-t/${fmt(inSeconds)},2),1)`);
      if (outgoing?.type === "zoom" && c.tailTicks > 0) factors.push(`if(gt(t,${fmt(clipSeconds)}),1+${ZOOM_PEAK}*pow(min(1,(t-${fmt(clipSeconds)})/${fmt(outSeconds)}),2),1)`);
      if (factors.length) {
        const f = factors.join("*");
        chain.push(`scale=w='max(2,2*trunc(${size.width}*${f}/2))':h='max(2,2*trunc(${size.height}*${f}/2))':eval=frame`);
      }

      // Opacity: keyframes are sent frame by frame to a named colorchannelmixer.
      const opacityKeys = propertyKeyframes(clip, "opacity");
      if (opacityKeys.length) {
        const name = `colorchannelmixer@op${layer}`;
        const commands: string[] = [];
        let last = Number.NaN;
        const frames = Math.ceil(visibleSeconds / frameSeconds);
        for (let k = 0; k <= frames; k++) {
          const at = k * frameSeconds;
          const v = keyframeValueAt(opacityKeys, Math.round(at * TICKS_PER_SECOND))!;
          if (Math.abs(v - last) < 0.002) continue;
          last = v;
          commands.push(`${fmt(Math.max(0, at - frameSeconds / 4))} ${name} aa ${v.toFixed(4)}`);
        }
        const first = keyframeValueAt(opacityKeys, 0)!;
        if (commands.length > 1) chain.push(`sendcmd=c='${commands.join(";")}'`);
        chain.push(`${name}=aa=${first.toFixed(4)}`);
      } else if (clip.transform.opacity < 1) {
        chain.push(`colorchannelmixer=aa=${clip.transform.opacity}`);
      }
      chain.push(`setpts=PTS+${t(clip.start - origin)}/TB`);
      const label = flush();

      // Position: overlay evaluates x/y per frame on the canvas clock; tl is clip-local time.
      const tl = `(t-${fmt(startSeconds)})`;
      const offsetTerm = (property: "offset_x" | "offset_y", fallback: number): string =>
        isAnimated(clip, property) ? `(${keyframeExpression(propertyKeyframes(clip, property), 1, tl)!})` : `${Math.round(fallback)}`;
      const xs = [`(main_w-overlay_w)/2`, offsetTerm("offset_x", clip.transform.offsetX)];
      const ys = [`(main_h-overlay_h)/2`, offsetTerm("offset_y", clip.transform.offsetY)];
      if (shake) {
        xs.push(shakeExpression(Number(shake.amplitude), Number(shake.frequency), tl, "x"));
        ys.push(shakeExpression(Number(shake.amplitude), Number(shake.frequency), tl, "y"));
      }
      const push = (type: string | undefined, sign: 1 | -1, from: number, length: number) => {
        if (!type?.startsWith("push_")) return;
        const dir = type.slice(5);
        // Incoming (sign 1): from the far side to rest. Outgoing (sign -1): from rest out of frame.
        // FFmpeg's parser rejects "+-name", so negative terms are written as (0-...).
        const amount = (extent: string) => (sign === 1 ? `${extent}*(1-${progress(tl, from, length)})` : `0-${extent}*${progress(tl, from, length)}`);
        if (dir === "left") xs.push(amount("main_w"));
        else if (dir === "right") xs.push(`0-(${amount("main_w")})`);
        else if (dir === "up") ys.push(amount("main_h"));
        else ys.push(`0-(${amount("main_h")})`);
      };
      push(incoming?.type, 1, 0, inSeconds);
      if (c.tailTicks > 0) push(outgoing?.type, -1, clipSeconds, outSeconds);
      const nextBase = `base${layer + 1}`;
      statements.push(`[${base}][${label}]overlay=x='${xs.map((v) => `(${v})`).join("+")}':y='${ys.map((v) => `(${v})`).join("+")}':eof_action=pass:format=auto[${nextBase}]`);
      graph.push(...statements);
      base = nextBase;
      layer++;
    }
    const scale =
      outW === width && outH === height
        ? ""
        : `,scale=${outW}:${outH}:force_original_aspect_ratio=decrease:flags=${options.outputSize ? "lanczos" : "bicubic"},pad=${outW}:${outH}:(ow-iw)/2:(oh-ih)/2:color=${options.transparent ? "black@0" : hexColor(backgroundColor)}`;
    const captions = (options.burnIn ?? []).map((f) => `,ass=filename=${filterPath(f)}`).join("");
    graph.push(`[${base}]trim=start=${trimStart}:end=${trimEnd},setpts=PTS-STARTPTS${captions}${scale},format=${options.transparent ? "yuva420p" : "yuv420p"}[vout]`);
    videoLabel = "vout";
  }

  if (options.audio) {
    const layout = channels === 1 ? "mono" : "stereo";
    const audible = contributions.filter((c) => c.asset.media.hasAudio && c.clip.audioEnabled && !c.track.muted && (!anySolo || c.track.solo));
    const mixLabels: string[] = [];
    audible.forEach((c, i) => {
      const { clip } = c;
      const clipSeconds = clip.duration / TICKS_PER_SECOND;
      const visibleSeconds = (clip.duration + c.tailTicks) / TICKS_PER_SECOND;
      const speed = clip.speed.num / clip.speed.den;
      const routing = sourceChannelFilter(clip.effects, c.asset);
      const chain: string[] = ["asetpts=PTS-STARTPTS", ...(routing ? [routing] : []), ...atempoChain(speed)];
      chain.push(`aresample=${sampleRate}`, `aformat=sample_fmts=fltp:sample_rates=${sampleRate}:channel_layouts=${layout}`);
      chain.push(`asetpts=N/SR/TB`, `atrim=end=${visibleSeconds.toFixed(6)}`);
      const gain = clip.volume * c.track.volume;
      const kf = keyframeExpression(
        clip.keyframes.filter((k) => k.property === "volume"),
        gain
      );
      if (kf) chain.push(`volume='${kf}':eval=frame`);
      else if (Math.abs(gain - 1) > 1e-6) chain.push(`volume=${gain.toFixed(6)}`);
      chain.push(...audioEffectFilters(clip.effects, clipSeconds));
      if (clip.transitionIn) {
        const d = clip.transitionIn.durationTicks / TICKS_PER_SECOND / (isDipTransition(clip.transitionIn.type) ? 2 : 1);
        chain.push(`afade=t=in:st=0:d=${d.toFixed(6)}`);
      }
      const next = nextAdjacent(c.track, clip);
      if (next?.transitionIn && !isDipTransition(next.transitionIn.type)) {
        chain.push(`afade=t=out:st=${clipSeconds.toFixed(6)}:d=${(next.transitionIn.durationTicks / TICKS_PER_SECOND).toFixed(6)}`);
      } else if (next?.transitionIn) {
        const half = next.transitionIn.durationTicks / 2 / TICKS_PER_SECOND;
        chain.push(`afade=t=out:st=${(clipSeconds - half).toFixed(6)}:d=${half.toFixed(6)}`);
      }
      const delaySamples = Math.round(((clip.start - origin) / TICKS_PER_SECOND) * sampleRate);
      if (delaySamples > 0) chain.push(`adelay=delays=${delaySamples}S:all=1`);
      const label = `a${i}`;
      graph.push(`[${c.inputIndex}:a:0]${chain.join(",")}[${label}]`);
      mixLabels.push(label);
    });
    const canvas = t(canvasDuration);
    // Padding and silence are always given a length. An endless apad or anullsrc cut by a
    // later atrim intermittently leaves FFmpeg (seen with 9.0.2) spinning after the end.
    if (mixLabels.length === 0) {
      graph.push(`anullsrc=r=${sampleRate}:cl=${layout}:d=${canvas},atrim=end=${canvas}[amixed]`);
    } else if (mixLabels.length === 1) {
      graph.push(`[${mixLabels[0]}]apad=whole_dur=${canvas},atrim=end=${canvas}[amixed]`);
    } else {
      graph.push(`${mixLabels.map((l) => `[${l}]`).join("")}amix=inputs=${mixLabels.length}:normalize=0:dropout_transition=0:duration=longest,apad=whole_dur=${canvas},atrim=end=${canvas}[amixed]`);
    }
    const master: string[] = [`atrim=start=${trimStart}:end=${trimEnd}`, "asetpts=PTS-STARTPTS"];
    // Nothing audible: generated silence has no loudness, and loudnorm turns it into NaN.
    if (options.loudness && mixLabels.length > 0) {
      const { integratedLufs, truePeakDb, lra } = options.loudness;
      master.push(`loudnorm=I=${integratedLufs}:TP=${truePeakDb}:LRA=${lra}`, `aresample=${sampleRate}`);
    }
    master.push(`aformat=sample_rates=${sampleRate}:channel_layouts=${layout}`);
    graph.push(`[amixed]${master.join(",")}[aout]`);
    audioLabel = "aout";
  }

  return {
    inputArgs,
    filterComplex: graph.join(";\n"),
    ...(videoLabel ? { videoLabel } : {}),
    ...(audioLabel ? { audioLabel } : {}),
    duration: range.end - range.start,
    outputWidth: outW,
    outputHeight: outH,
    inputCount: contributions.length,
    warnings
  };
}
