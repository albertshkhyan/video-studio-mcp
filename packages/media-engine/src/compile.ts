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
  scaleTicks,
  ticksToFfmpegTime
} from "@video-studio/project-schema";
import { clipEnd, nextAdjacent, projectDuration, sourceDuration } from "@video-studio/timeline";
import type { Ffmpeg } from "./ffmpeg.js";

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

/** Piecewise-linear expression of clip-local time `t` (seconds). */
function keyframeExpression(keyframes: readonly Keyframe[], base: number): string | undefined {
  if (keyframes.length === 0) return undefined;
  const pts = [...keyframes].sort((a, b) => a.at - b.at).map((k) => ({ s: k.at / TICKS_PER_SECOND, v: k.value * base, hold: k.interpolation === "hold" }));
  const fmt = (n: number) => n.toFixed(6);
  let expr = fmt(pts[pts.length - 1]!.v);
  for (let i = pts.length - 2; i >= 0; i--) {
    const a = pts[i]!;
    const b = pts[i + 1]!;
    const seg = a.hold || b.s === a.s ? fmt(a.v) : `${fmt(a.v)}+(${fmt(b.v - a.v)})*(t-${fmt(a.s)})/${fmt(b.s - a.s)}`;
    expr = `if(lt(t,${fmt(b.s)}),${seg},${expr})`;
  }
  return `if(lt(t,${fmt(pts[0]!.s)}),${fmt(pts[0]!.v)},${expr})`;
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

function transformFilters(clip: Clip, asset: Asset, width: number, height: number): string[] {
  const tr = clip.transform;
  const out: string[] = [];
  const { left, top, right, bottom } = tr.crop;
  if (left || top || right || bottom) out.push(`crop=w=iw-${left + right}:h=ih-${top + bottom}:x=${left}:y=${top}`);
  if (tr.flipHorizontal) out.push("hflip");
  if (tr.flipVertical) out.push("vflip");
  if (tr.rotation === 90) out.push("transpose=1");
  else if (tr.rotation === 180) out.push("hflip,vflip");
  else if (tr.rotation === 270) out.push("transpose=2");
  const w = Math.max(2, Math.round(width * tr.scale));
  const h = Math.max(2, Math.round(height * tr.scale));
  switch (tr.fit) {
    case "contain":
      out.push(`scale=w=${w}:h=${h}:force_original_aspect_ratio=decrease:force_divisible_by=2`);
      break;
    case "cover":
      out.push(`scale=w=${w}:h=${h}:force_original_aspect_ratio=increase:force_divisible_by=2`);
      break;
    case "stretch":
      out.push(`scale=w=${w}:h=${h}`);
      break;
    case "none":
      if (tr.scale !== 1) out.push(`scale=w=trunc(iw*${tr.scale}/2)*2:h=trunc(ih*${tr.scale}/2)*2`);
      break;
  }
  void asset;
  out.push("setsar=1");
  return out;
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
      const tailTicks = next?.transitionIn?.type === "cross_dissolve" ? next.transitionIn.durationTicks : 0;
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
    if (c.asset.kind === "image") {
      inputArgs.push(...ffmpeg.inputArgs(c.asset.path, { stillImage: { framerate: fps }, duration: t(read + framesToTicks(1, frameRate)) }));
    } else {
      inputArgs.push(...ffmpeg.inputArgs(c.asset.path, { seek: t(c.clip.sourceIn), duration: t(read) }));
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
    graph.push(`color=c=${hexColor(backgroundColor)}:s=${width}x${height}:r=${fps}:d=${t(canvasDuration)},format=yuv420p,setsar=1[base0]`);
    let base = "base0";
    let layer = 0;
    const visual = contributions.filter((c) => c.track.kind === "video" && !c.track.hidden && c.asset.media.hasVideo && options.video);
    visual.sort((a, b) => a.trackIndex - b.trackIndex || a.clip.start - b.clip.start);
    for (const c of visual) {
      const { clip } = c;
      const clipSeconds = clip.duration / TICKS_PER_SECOND;
      const visibleSeconds = (clip.duration + c.tailTicks) / TICKS_PER_SECOND;
      const chain: string[] = [];
      chain.push(`setpts=(PTS-STARTPTS)*${clip.speed.den}/${clip.speed.num}`);
      chain.push(`fps=${fps}`);
      chain.push(`trim=end=${visibleSeconds.toFixed(6)}`);
      chain.push(...transformFilters(clip, c.asset, width, height));
      const fx = videoEffectFilters(clip.effects, clipSeconds, `lut${layer}`);
      chain.push(...fx.pre);
      // Dip to black: this clip fades up from black over the first half.
      if (clip.transitionIn?.type === "dip_to_black") {
        const half = clip.transitionIn.durationTicks / 2 / TICKS_PER_SECOND;
        chain.push(`fade=t=in:st=0:d=${half.toFixed(6)}`);
      }
      const next = nextAdjacent(c.track, clip);
      if (next?.transitionIn?.type === "dip_to_black") {
        const half = next.transitionIn.durationTicks / 2 / TICKS_PER_SECOND;
        chain.push(`fade=t=out:st=${(clipSeconds - half).toFixed(6)}:d=${half.toFixed(6)}`);
      }
      chain.push("format=yuva420p");
      chain.push(...fx.alpha);
      if (clip.transitionIn?.type === "cross_dissolve") {
        chain.push(`fade=t=in:st=0:d=${(clip.transitionIn.durationTicks / TICKS_PER_SECOND).toFixed(6)}:alpha=1`);
      }
      if (clip.transform.opacity < 1) chain.push(`colorchannelmixer=aa=${clip.transform.opacity}`);
      chain.push(`setpts=PTS+${t(clip.start - origin)}/TB`);
      const label = `v${layer}`;
      graph.push(`[${c.inputIndex}:v:0]${chain.join(",")}[${label}]`);
      const x = `(main_w-overlay_w)/2+${Math.round(clip.transform.offsetX)}`;
      const y = `(main_h-overlay_h)/2+${Math.round(clip.transform.offsetY)}`;
      const nextBase = `base${layer + 1}`;
      graph.push(`[${base}][${label}]overlay=x=${x}:y=${y}:eof_action=pass:format=auto[${nextBase}]`);
      base = nextBase;
      layer++;
    }
    const scale =
      outW === width && outH === height
        ? ""
        : `,scale=${outW}:${outH}:force_original_aspect_ratio=decrease:flags=${options.outputSize ? "lanczos" : "bicubic"},pad=${outW}:${outH}:(ow-iw)/2:(oh-ih)/2:color=${hexColor(backgroundColor)}`;
    const captions = (options.burnIn ?? []).map((f) => `,ass=filename=${filterPath(f)}`).join("");
    graph.push(`[${base}]trim=start=${trimStart}:end=${trimEnd},setpts=PTS-STARTPTS${captions}${scale},format=yuv420p[vout]`);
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
        const d = clip.transitionIn.durationTicks / TICKS_PER_SECOND / (clip.transitionIn.type === "dip_to_black" ? 2 : 1);
        chain.push(`afade=t=in:st=0:d=${d.toFixed(6)}`);
      }
      const next = nextAdjacent(c.track, clip);
      if (next?.transitionIn?.type === "cross_dissolve") {
        chain.push(`afade=t=out:st=${clipSeconds.toFixed(6)}:d=${(next.transitionIn.durationTicks / TICKS_PER_SECOND).toFixed(6)}`);
      } else if (next?.transitionIn?.type === "dip_to_black") {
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
    if (mixLabels.length === 0) {
      graph.push(`anullsrc=r=${sampleRate}:cl=${layout},atrim=end=${canvas}[amixed]`);
    } else if (mixLabels.length === 1) {
      graph.push(`[${mixLabels[0]}]apad,atrim=end=${canvas}[amixed]`);
    } else {
      graph.push(`${mixLabels.map((l) => `[${l}]`).join("")}amix=inputs=${mixLabels.length}:normalize=0:dropout_transition=0:duration=longest,apad,atrim=end=${canvas}[amixed]`);
    }
    const master: string[] = [`atrim=start=${trimStart}:end=${trimEnd}`, "asetpts=PTS-STARTPTS"];
    if (options.loudness) {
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
