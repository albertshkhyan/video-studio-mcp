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
export type ParamSpec = NumberParamSpec | StringParamSpec;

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

  // ---- Planned: listed for discoverability, refused when applied
  planned("wipe", "Wipe", "transition", "Directional wipe between clips.", "Planned: needs xfade-based transition rendering."),
  planned("slide", "Slide", "transition", "Slides the next clip over the previous one.", "Planned."),
  planned("zoom_transition", "Zoom transition", "transition", "Zoom-through between clips.", "Planned."),
  planned("glitch", "Glitch", "video", "Digital glitch look.", "Planned."),
  planned("light_leaks", "Light leaks", "video", "Overlaid light-leak footage.", "Planned: requires licensed overlay assets."),
  planned("camera_shake", "Camera shake", "video", "Synthetic handheld shake.", "Planned."),
  planned("letterbox", "Letterbox", "video", "Cinematic bars.", "Planned (project-level)."),
  planned("speed_ramp", "Speed ramp", "video", "Variable speed over a clip.", "Planned: use split_clip plus set_clip_speed meanwhile."),
  planned("background_replacement", "Background replacement", "video", "Segmentation-based background swap.", "Planned: optional MediaPipe/SAM 2 adapter."),
  planned("motion_tracking", "Motion tracking", "video", "Track a point or object.", "Planned: optional OpenCV adapter.")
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
