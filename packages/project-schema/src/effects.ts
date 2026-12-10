/**
 * Effect and transition catalog.
 *
 * Every entry declares which renderers implement it, its parameters, its
 * resource needs and whether it can be previewed and exported. Entries with
 * status "planned" are listed so agents can see the roadmap, but applying one
 * is refused: the studio never substitutes an unrelated approximation.
 */

export type EffectCategory = "video" | "audio" | "transition";
export type RendererId = "ffmpeg";

export interface NumberParamSpec {
  name: string;
  type: "number";
  min: number;
  max: number;
  default: number;
  unit?: string;
  description: string;
}
export interface StringParamSpec {
  name: string;
  type: "color" | "path";
  default?: string;
  description: string;
}
export interface EnumParamSpec {
  name: string;
  type: "enum";
  options: readonly string[];
  default: string;
  description: string;
}
/**
 * A tone curve: 2–16 "x/y" points with x and y in 0..1 and x increasing,
 * e.g. "0/0 0.25/0.2 0.75/0.82 1/1". Empty means "leave this channel alone".
 */
export interface CurveParamSpec {
  name: string;
  type: "curve";
  default: string;
  description: string;
}
export type ParamSpec = NumberParamSpec | StringParamSpec | EnumParamSpec | CurveParamSpec;

export interface EffectDefinition {
  id: string;
  name: string;
  category: EffectCategory;
  description: string;
  status: "available" | "planned";
  renderers: RendererId[];
  params: ParamSpec[];
  requirements: {
    gpu: "none" | "optional" | "required";
    /** FFmpeg filters the build must provide. Checked at runtime by list_capabilities. */
    ffmpegFilters: string[];
  };
  performance: "light" | "moderate" | "heavy";
  preview: boolean;
  export: boolean;
  notes?: string;
}

const num = (name: string, min: number, max: number, def: number, description: string, unit?: string): NumberParamSpec => ({
  name,
  type: "number",
  min,
  max,
  default: def,
  description,
  ...(unit ? { unit } : {})
});

const choice = (name: string, options: readonly string[], def: string, description: string): EnumParamSpec => ({ name, type: "enum", options, default: def, description });
const curve = (name: string, description: string): CurveParamSpec => ({ name, type: "curve", default: "", description });

/** FFmpeg curves presets (vf_curves). */
export const CURVE_PRESETS = ["none", "color_negative", "cross_process", "darker", "increase_contrast", "lighter", "linear_contrast", "medium_contrast", "negative", "strong_contrast", "vintage"] as const;

const available = (
  def: Omit<EffectDefinition, "status" | "renderers" | "preview" | "export" | "requirements"> & {
    filters: string[];
    gpu?: EffectDefinition["requirements"]["gpu"];
  }
): EffectDefinition => {
  const { filters, gpu, ...rest } = def;
  return {
    ...rest,
    status: "available",
    renderers: ["ffmpeg"],
    preview: true,
    export: true,
    requirements: { gpu: gpu ?? "none", ffmpegFilters: filters }
  };
};

const planned = (id: string, name: string, category: EffectCategory, description: string, notes: string): EffectDefinition => ({
  id,
  name,
  category,
  description,
  status: "planned",
  renderers: [],
  params: [],
  requirements: { gpu: "none", ffmpegFilters: [] },
  performance: "moderate",
  preview: false,
  export: false,
  notes
});

export const EFFECT_CATALOG: readonly EffectDefinition[] = [
  // ---- Video effects
  available({
    id: "fade_in",
    name: "Fade in",
    category: "video",
    description: "Fades the clip in from transparent (black on the bottom track) at its start.",
    params: [num("duration", 0.04, 30, 0.5, "Fade length", "s")],
    filters: ["fade"],
    performance: "light"
  }),
  available({
    id: "fade_out",
    name: "Fade out",
    category: "video",
    description: "Fades the clip out to transparent (black on the bottom track) at its end.",
    params: [num("duration", 0.04, 30, 0.5, "Fade length", "s")],
    filters: ["fade"],
    performance: "light"
  }),
  available({
    id: "color_adjust",
    name: "Color adjust",
    category: "video",
    description: "Brightness, contrast, saturation and gamma (FFmpeg eq).",
    params: [
      num("brightness", -1, 1, 0, "Added to luma; 0 leaves it unchanged"),
      num("contrast", 0, 3, 1, "Contrast multiplier"),
      num("saturation", 0, 3, 1, "Saturation multiplier; 0 is greyscale"),
      num("gamma", 0.1, 10, 1, "Gamma")
    ],
    filters: ["eq"],
    performance: "light"
  }),
  available({
    id: "color_temperature",
    name: "Color temperature",
    category: "video",
    description: "Warms or cools the image toward a target white point.",
    params: [num("temperature", 1000, 40000, 6500, "Target temperature", "K"), num("mix", 0, 1, 1, "Strength")],
    filters: ["colortemperature"],
    performance: "light"
  }),
  available({
    id: "exposure",
    name: "Exposure",
    category: "video",
    description: "Exposure correction in stops, plus black level (FFmpeg exposure, linear light).",
    params: [num("exposure", -3, 3, 0, "Exposure change", "stops"), num("black", -0.2, 0.2, 0, "Black level offset")],
    filters: ["exposure"],
    performance: "light"
  }),
  available({
    id: "curves",
    name: "Curves",
    category: "video",
    description: 'RGB tone curves: a preset and/or custom curves for master, red, green and blue, as "x/y" points in 0..1 (e.g. master "0/0 0.25/0.2 0.75/0.82 1/1" for an S-curve).',
    params: [
      choice("preset", CURVE_PRESETS, "none", "Starting curve preset"),
      curve("master", "Curve applied to all channels"),
      curve("red", "Red channel curve"),
      curve("green", "Green channel curve"),
      curve("blue", "Blue channel curve")
    ],
    filters: ["curves"],
    performance: "light"
  }),
  available({
    id: "color_balance",
    name: "Shadows / midtones / highlights",
    category: "video",
    description: "Shifts the colour of shadows, midtones and highlights separately (FFmpeg colorbalance). Positive values add that colour, negative values add its complement.",
    params: (["shadows", "midtones", "highlights"] as const).flatMap((zone) => (["red", "green", "blue"] as const).map((c) => num(`${zone}_${c}`, -1, 1, 0, `${c} in the ${zone}`))),
    filters: ["colorbalance"],
    performance: "light"
  }),
  available({
    id: "lift_gamma_gain",
    name: "Lift / gamma / gain",
    category: "video",
    description:
      "Colour-wheel style primary grade per channel: out = (gain × (in + lift × (1 − in)))^(1/gamma). Master values combine with the per-channel ones (lifts add, gammas and gains multiply).",
    params: [
      num("lift", -1, 1, 0, "Master lift (shadows)"),
      num("gamma", 0.1, 4, 1, "Master gamma (midtones; above 1 brightens)"),
      num("gain", 0, 4, 1, "Master gain (highlights)"),
      ...(["r", "g", "b"] as const).flatMap((c) => [num(`lift_${c}`, -1, 1, 0, `Lift, ${c}`), num(`gamma_${c}`, 0.1, 4, 1, `Gamma, ${c}`), num(`gain_${c}`, 0, 4, 1, `Gain, ${c}`)])
    ],
    filters: ["lutrgb"],
    performance: "light"
  }),
  available({
    id: "tonemap_sdr",
    name: "HDR to SDR tone mapping",
    category: "video",
    description: "Converts an HDR (PQ or HLG, BT.2020) clip to SDR BT.709 with a tone-mapping curve. Only for sources tagged as HDR.",
    params: [choice("algorithm", ["hable", "mobius", "reinhard", "clip"], "hable", "Tone-mapping curve"), num("desaturate", 0, 1, 0, "Desaturate highlights")],
    filters: ["zscale", "tonemap"],
    performance: "heavy",
    notes: "Needs an FFmpeg build with zimg (zscale), e.g. Homebrew ffmpeg-full."
  }),
  available({
    id: "black_and_white",
    name: "Black and white",
    category: "video",
    description: "Removes all color.",
    params: [],
    filters: ["hue"],
    performance: "light"
  }),
  available({
    id: "blur",
    name: "Gaussian blur",
    category: "video",
    description: "Blurs the clip.",
    params: [num("sigma", 0.1, 100, 6, "Blur radius (sigma)", "px")],
    filters: ["gblur"],
    performance: "moderate"
  }),
  available({
    id: "sharpen",
    name: "Sharpen",
    category: "video",
    description: "Unsharp-mask sharpening.",
    params: [num("amount", 0, 5, 1, "Sharpening strength")],
    filters: ["unsharp"],
    performance: "light"
  }),
  available({
    id: "vignette",
    name: "Vignette",
    category: "video",
    description: "Darkens the frame edges.",
    params: [num("angle", 0.1, 1.5, 0.63, "Lens angle; larger is stronger", "rad")],
    filters: ["vignette"],
    performance: "light"
  }),
  available({
    id: "film_grain",
    name: "Film grain",
    category: "video",
    description: "Adds temporal luma/chroma noise.",
    params: [num("strength", 1, 100, 12, "Noise strength")],
    filters: ["noise"],
    performance: "light"
  }),
  available({
    id: "chromatic_aberration",
    name: "Chromatic aberration",
    category: "video",
    description: "Shifts red and blue channels horizontally in opposite directions.",
    params: [num("shift", 1, 40, 4, "Channel shift", "px")],
    filters: ["rgbashift"],
    performance: "light"
  }),
  available({
    id: "chroma_key",
    name: "Chroma key",
    category: "video",
    description: "Makes a key color transparent so lower tracks show through.",
    params: [
      { name: "color", type: "color", default: "#00ff00", description: "Key color as #rrggbb" },
      num("similarity", 0.01, 1, 0.12, "How far from the key color still counts as key"),
      num("blend", 0, 1, 0.05, "Edge softness")
    ],
    filters: ["chromakey"],
    performance: "moderate"
  }),
  available({
    id: "denoise",
    name: "Video denoise",
    category: "video",
    description: "Spatio-temporal denoise (hqdn3d).",
    params: [num("strength", 0.5, 20, 4, "Luma spatial strength")],
    filters: ["hqdn3d"],
    performance: "moderate"
  }),
  available({
    id: "stabilize",
    name: "Stabilize (basic)",
    category: "video",
    description: "Single-pass motion smoothing with FFmpeg deshake.",
    params: [],
    filters: ["deshake"],
    performance: "heavy",
    notes: "Basic quality. A two-pass vid.stab adapter is planned for FFmpeg builds that include it."
  }),
  available({
    id: "lut",
    name: "3D LUT",
    category: "video",
    description: "Applies a .cube/.3dl LUT file. The file must be inside an allowed root.",
    params: [{ name: "file", type: "path", description: "Absolute path to the LUT file" }, num("intensity", 0, 1, 1, "Mix with the original")],
    filters: ["lut3d"],
    performance: "light"
  }),

  // ---- Audio effects
  available({
    id: "audio_fade_in",
    name: "Audio fade in",
    category: "audio",
    description: "Fades the clip's audio in at its start.",
    params: [num("duration", 0.01, 30, 0.3, "Fade length", "s")],
    filters: ["afade"],
    performance: "light"
  }),
  available({
    id: "audio_fade_out",
    name: "Audio fade out",
    category: "audio",
    description: "Fades the clip's audio out at its end.",
    params: [num("duration", 0.01, 30, 0.3, "Fade length", "s")],
    filters: ["afade"],
    performance: "light"
  }),
  available({
    id: "audio_denoise",
    name: "Audio denoise",
    category: "audio",
    description: "FFT noise reduction (afftdn).",
    params: [num("reduction", 1, 60, 12, "Noise reduction", "dB")],
    filters: ["afftdn"],
    performance: "moderate"
  }),
  available({
    id: "high_pass",
    name: "High-pass filter",
    category: "audio",
    description: "Removes rumble below a cutoff frequency.",
    params: [num("frequency", 20, 2000, 80, "Cutoff", "Hz")],
    filters: ["highpass"],
    performance: "light"
  }),
  available({
    id: "equalizer",
    name: "Equalizer",
    category: "audio",
    description: "Three-band EQ: low shelf, a parametric mid band and a high shelf. Bands at 0 dB are skipped.",
    params: [
      num("low_gain", -24, 24, 0, "Low-shelf gain", "dB"),
      num("low_frequency", 20, 500, 100, "Low-shelf frequency", "Hz"),
      num("mid_gain", -24, 24, 0, "Mid-band gain", "dB"),
      num("mid_frequency", 100, 10000, 1000, "Mid-band centre frequency", "Hz"),
      num("mid_q", 0.1, 10, 1, "Mid-band Q (higher is narrower)"),
      num("high_gain", -24, 24, 0, "High-shelf gain", "dB"),
      num("high_frequency", 1000, 20000, 8000, "High-shelf frequency", "Hz")
    ],
    filters: ["bass", "equalizer", "treble"],
    performance: "light"
  }),
  available({
    id: "low_pass",
    name: "Low-pass filter",
    category: "audio",
    description: "Removes hiss and harshness above a cutoff frequency.",
    params: [num("frequency", 200, 20000, 12000, "Cutoff", "Hz")],
    filters: ["lowpass"],
    performance: "light"
  }),
  available({
    id: "limiter",
    name: "Limiter",
    category: "audio",
    description: "Brick-wall peak limiter (alimiter) with auto-levelling off, so it only catches peaks above the ceiling.",
    params: [num("ceiling", -12, 0, -1, "Ceiling", "dBFS"), num("release", 1, 1000, 50, "Release", "ms")],
    filters: ["alimiter"],
    performance: "light"
  }),
  available({
    id: "voice_enhance",
    name: "Voice enhance",
    category: "audio",
    description:
      "Speech cleanup chain: rumble cut (80 Hz), noise reduction, mud cut (250 Hz), presence lift (3.5 kHz), de-essing, gentle compression and a -1 dBFS limiter. strength scales every stage.",
    params: [num("strength", 0, 1, 0.5, "Overall strength")],
    filters: ["highpass", "afftdn", "equalizer", "deesser", "acompressor", "alimiter"],
    performance: "moderate"
  }),
  available({
    id: "channels",
    name: "Channel routing",
    category: "audio",
    description: "Use only the left or right channel (e.g. a lavalier on one side), mix to mono, or swap left and right. Applied before the clip is fitted to the project's channel layout.",
    params: [choice("mode", ["left_only", "right_only", "mono_mix", "swap"], "mono_mix", "Routing")],
    filters: ["pan"],
    performance: "light"
  }),
  available({
    id: "pitch_shift",
    name: "Pitch shift",
    category: "audio",
    description: "Changes pitch without changing duration (Rubber Band).",
    params: [num("semitones", -12, 12, 0, "Pitch change", "semitones"), choice("formants", ["shifted", "preserved"], "shifted", "preserved keeps a voice's character")],
    filters: ["rubberband"],
    performance: "moderate",
    notes: "Needs an FFmpeg build with librubberband, e.g. Homebrew ffmpeg-full. Clip speed changes already keep pitch (atempo)."
  }),
  available({
    id: "compressor",
    name: "Compressor",
    category: "audio",
    description: "Reduces dynamic range (acompressor).",
    params: [
      num("threshold", -60, 0, -18, "Threshold", "dB"),
      num("ratio", 1, 20, 3, "Ratio"),
      num("makeup", 0, 24, 2, "Make-up gain", "dB")
    ],
    filters: ["acompressor"],
    performance: "light"
  }),

  // ---- Transitions
  available({
    id: "cross_dissolve",
    name: "Cross dissolve",
    category: "transition",
    description:
      "Blends the previous clip into this one. The previous clip must have enough unused source media after its out point (a handle).",
    params: [num("duration", 0.04, 10, 0.5, "Transition length", "s")],
    filters: ["fade", "overlay", "afade"],
    performance: "light"
  }),
  available({
    id: "dip_to_black",
    name: "Dip to black",
    category: "transition",
    description: "Fades the previous clip out to black and this clip in from black, half each.",
    params: [num("duration", 0.04, 10, 0.5, "Total transition length", "s")],
    filters: ["fade", "afade"],
    performance: "light"
  }),

  available({
    id: "dip_to_white",
    name: "Dip to white",
    category: "transition",
    description: "Fades the previous clip out to white and this clip in from white, half each.",
    params: [num("duration", 0.04, 10, 0.5, "Total transition length", "s")],
    filters: ["fade", "afade"],
    performance: "light"
  }),
  ...(["left", "right", "up", "down"] as const).map((dir) =>
    available({
      id: `wipe_${dir}`,
      name: `Wipe ${dir}`,
      category: "transition",
      description: `A straight edge moves ${dir} across the picture, revealing this clip over the previous one. Needs a source handle like a dissolve.`,
      params: [num("duration", 0.04, 10, 0.5, "Transition length", "s")],
      filters: ["xfade", "overlay"],
      performance: "light"
    })
  ),
  ...(["left", "right", "up", "down"] as const).map((dir) =>
    available({
      id: `slide_${dir}`,
      name: `Slide ${dir}`,
      category: "transition",
      description: `This clip slides in moving ${dir}, covering the previous clip, which stays still. Needs a source handle.`,
      params: [num("duration", 0.04, 10, 0.5, "Transition length", "s")],
      filters: ["xfade", "overlay"],
      performance: "light"
    })
  ),
  ...(["left", "right", "up", "down"] as const).map((dir) =>
    available({
      id: `push_${dir}`,
      name: `Push ${dir}`,
      category: "transition",
      description: `This clip pushes the previous one out of frame; both move ${dir} together (eased). Needs a source handle.`,
      params: [num("duration", 0.04, 10, 0.5, "Transition length", "s")],
      filters: ["overlay"],
      performance: "light"
    })
  ),
  available({
    id: "zoom",
    name: "Zoom through",
    category: "transition",
    description: "The previous clip zooms in (to 1.4x) while this clip zooms out from 1.4x to its own size and fades in. Needs a source handle.",
    params: [num("duration", 0.04, 10, 0.5, "Transition length", "s")],
    filters: ["scale", "fade", "overlay"],
    performance: "moderate"
  }),
  available({
    id: "circle_open",
    name: "Circle open",
    category: "transition",
    description: "This clip appears in a soft-edged circle growing from the centre. Needs a source handle.",
    params: [num("duration", 0.04, 10, 0.5, "Transition length", "s")],
    filters: ["xfade", "overlay"],
    performance: "light"
  }),
  available({
    id: "circle_close",
    name: "Circle close",
    category: "transition",
    description: "The previous clip shrinks into a soft-edged circle at the centre, revealing this clip around it. Needs a source handle.",
    params: [num("duration", 0.04, 10, 0.5, "Transition length", "s")],
    filters: ["xfade", "overlay"],
    performance: "light"
  }),
  available({
    id: "radial",
    name: "Radial wipe",
    category: "transition",
    description: "A clock-hand wipe around the centre reveals this clip. Needs a source handle.",
    params: [num("duration", 0.04, 10, 0.5, "Transition length", "s")],
    filters: ["xfade", "overlay"],
    performance: "light"
  }),

  // ---- Motion and masks (video)
  available({
    id: "mask",
    name: "Shape mask",
    category: "video",
    description:
      "Keeps the inside (or the outside) of a rectangle or ellipse of the clip's own picture, with a soft edge; the rest becomes transparent. Position and size are fractions of the clip's picture (0..1), so the mask stays put when the clip is scaled or moved.",
    params: [
      choice("shape", ["rectangle", "ellipse"], "rectangle", "Mask shape"),
      num("x", 0, 1, 0.25, "Left edge as a fraction of the picture width"),
      num("y", 0, 1, 0.25, "Top edge as a fraction of the picture height"),
      num("width", 0.01, 1, 0.5, "Width as a fraction of the picture width"),
      num("height", 0.01, 1, 0.5, "Height as a fraction of the picture height"),
      num("feather", 0, 0.5, 0.02, "Soft edge as a fraction of the picture's shorter side"),
      choice("keep", ["inside", "outside"], "inside", "Which part stays visible")
    ],
    filters: ["geq", "alphamerge", "alphaextract", "blend", "loop"],
    performance: "light",
    notes: "Masks are static. Combine with an offset keyframe on the clip to move picture and mask together."
  }),
  available({
    id: "camera_shake",
    name: "Camera shake",
    category: "video",
    description: "Synthetic handheld shake: the picture drifts by a few pixels in a smooth, irregular pattern (sum of sines, deterministic). With fill=zoom the picture is enlarged just enough to hide the moving edges.",
    params: [
      num("amplitude", 1, 120, 12, "Largest displacement", "px"),
      num("frequency", 0.2, 12, 2, "Main shake frequency", "Hz"),
      choice("fill", ["zoom", "none"], "zoom", "zoom enlarges the picture so no edge shows; none keeps its size")
    ],
    filters: ["overlay", "scale"],
    performance: "light"
  }),

  // ---- Planned: listed for discoverability, refused when applied
  planned("glitch", "Glitch", "video", "Digital glitch look.", "Planned."),
  planned("light_leaks", "Light leaks", "video", "Overlaid light-leak footage.", "Planned: requires licensed overlay assets."),
  planned("letterbox", "Letterbox", "video", "Cinematic bars.", "Planned (project-level)."),
  planned("background_replacement", "Background replacement", "video", "Segmentation-based background swap.", "Planned: optional MediaPipe/SAM 2 adapter.")
];

const byId = new Map(EFFECT_CATALOG.map((e) => [e.id, e]));

export function getEffectDefinition(id: string): EffectDefinition | undefined {
  return byId.get(id);
}

export class EffectValidationError extends Error {
  constructor(message: string, readonly hint: string) {
    super(message);
    this.name = "EffectValidationError";
  }
}

/** Validate params against the catalog and fill defaults. Throws EffectValidationError. */
export function normalizeEffectParams(
  id: string,
  params: Record<string, number | string | boolean>,
  allowedCategories: EffectCategory[]
): Record<string, number | string> {
  const def = byId.get(id);
  if (!def) {
    throw new EffectValidationError(`Unknown effect "${id}".`, "Call list_capabilities to see effect ids.");
  }
  if (!allowedCategories.includes(def.category)) {
    throw new EffectValidationError(
      `"${id}" is a ${def.category} effect and cannot be used here.`,
      def.category === "transition" ? "Use add_transition for transitions." : "Use apply_effect for clip effects."
    );
  }
  if (def.status !== "available") {
    throw new EffectValidationError(`"${id}" is planned but not implemented yet. ${def.notes ?? ""}`.trim(), "Pick an available effect from list_capabilities.");
  }
  const known = new Set(def.params.map((p) => p.name));
  for (const key of Object.keys(params)) {
    if (!known.has(key)) {
      throw new EffectValidationError(
        `"${id}" has no parameter "${key}".`,
        `Valid parameters: ${def.params.map((p) => p.name).join(", ") || "(none)"}.`
      );
    }
  }
  const out: Record<string, number | string> = {};
  for (const spec of def.params) {
    const raw = params[spec.name];
    if (spec.type === "number") {
      const value = raw === undefined ? spec.default : raw;
      if (typeof value !== "number" || !Number.isFinite(value)) {
        throw new EffectValidationError(`"${spec.name}" must be a number.`, `Range ${spec.min}..${spec.max}.`);
      }
      if (value < spec.min || value > spec.max) {
        throw new EffectValidationError(`"${spec.name}" = ${value} is out of range.`, `Use a value between ${spec.min} and ${spec.max}${spec.unit ? ` ${spec.unit}` : ""}.`);
      }
      out[spec.name] = value;
    } else if (spec.type === "enum") {
      const value = raw === undefined ? spec.default : raw;
      if (typeof value !== "string" || !spec.options.includes(value)) {
        throw new EffectValidationError(`"${spec.name}" must be one of: ${spec.options.join(", ")}.`, spec.description);
      }
      out[spec.name] = value;
    } else if (spec.type === "curve") {
      const value = raw === undefined ? spec.default : raw;
      if (typeof value !== "string") throw new EffectValidationError(`"${spec.name}" must be a string of x/y points.`, spec.description);
      out[spec.name] = normalizeCurve(spec.name, value);
    } else {
      const value = raw === undefined ? spec.default : raw;
      if (typeof value !== "string" || value.length === 0) {
        throw new EffectValidationError(`"${spec.name}" is required.`, spec.description);
      }
      if (spec.type === "color" && !/^#[0-9a-fA-F]{6}$/.test(value)) {
        throw new EffectValidationError(`"${spec.name}" must look like #00ff00.`, spec.description);
      }
      out[spec.name] = value;
    }
  }
  return out;
}

/** Validate and canonicalise a curve string ("x/y x/y ..."); returns "" for an empty curve. */
export function normalizeCurve(name: string, value: string): string {
  const text = value.trim();
  if (!text) return "";
  const points = text.split(/\s+/).map((pt) => {
    const m = /^(\d*\.?\d+)\/(\d*\.?\d+)$/.exec(pt);
    if (!m) throw new EffectValidationError(`Curve "${name}" has a malformed point "${pt.slice(0, 20)}".`, 'Write points as x/y with values in 0..1, e.g. "0/0 0.5/0.6 1/1".');
    return [Number(m[1]), Number(m[2])] as const;
  });
  if (points.length < 2 || points.length > 16) throw new EffectValidationError(`Curve "${name}" needs 2 to 16 points.`, 'e.g. "0/0 0.5/0.6 1/1".');
  for (const [i, [x, y]] of points.entries()) {
    if (x > 1 || y > 1) throw new EffectValidationError(`Curve "${name}" point ${i + 1} is outside 0..1.`, "x and y must be between 0 and 1.");
    if (i > 0 && x <= points[i - 1]![0]) throw new EffectValidationError(`Curve "${name}" x values must increase.`, 'e.g. "0/0 0.5/0.6 1/1".');
  }
  return points.map(([x, y]) => `${+x.toFixed(4)}/${+y.toFixed(4)}`).join(" ");
}
