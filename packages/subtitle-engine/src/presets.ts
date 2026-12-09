import { type CaptionStyle, CaptionStyleSchema } from "@video-studio/project-schema";

export interface CaptionPreset {
  id: string;
  name: string;
  description: string;
  /** Style at a 1080-pixel reference size; sizes are scaled to the project. */
  style: Partial<CaptionStyle>;
}

/**
 * Caption presets. Font sizes and margins are given for a 1080-pixel short
 * side and scaled to the project, so a preset looks the same at 720p and 4K.
 */
export const CAPTION_PRESETS: readonly CaptionPreset[] = [
  {
    id: "youtube",
    name: "YouTube",
    description: "Classic two-line subtitles at the bottom, white with a black outline.",
    style: { fontSize: 52, bold: true, outlineWidth: 3, position: "bottom", marginV: 70, maxCharsPerLine: 42, maxLines: 2, maxCueSeconds: 6 }
  },
  {
    id: "shorts",
    name: "Shorts / Reels / TikTok",
    description: "Big, short, uppercase captions in the middle of a vertical frame with the spoken word highlighted.",
    style: { fontSize: 84, bold: true, uppercase: true, outlineWidth: 6, shadow: 2, position: "middle", marginV: 0, maxCharsPerLine: 16, maxLines: 2, maxCueSeconds: 2.5, highlight: "word", highlightColor: "#ffd400" }
  },
  {
    id: "reels",
    name: "Instagram Reels",
    description: "Like shorts, placed in the lower third to stay clear of the Reels interface.",
    style: { fontSize: 76, bold: true, outlineWidth: 5, position: "bottom", marginV: 420, maxCharsPerLine: 18, maxLines: 2, maxCueSeconds: 2.5, highlight: "word", highlightColor: "#5ef2ff" }
  },
  {
    id: "tiktok",
    name: "TikTok",
    description: "Karaoke-style captions, above the caption/description area.",
    style: { fontSize: 78, bold: true, outlineWidth: 6, position: "bottom", marginV: 480, maxCharsPerLine: 18, maxLines: 2, maxCueSeconds: 2.5, highlight: "karaoke", highlightColor: "#fe2c55" }
  },
  {
    id: "tutorial",
    name: "Tutorial",
    description: "Readable captions on a translucent box so they stay legible over screen recordings.",
    style: { fontSize: 44, bold: false, outlineWidth: 10, background: "box", backgroundColor: "#000000", backgroundOpacity: 0.65, position: "bottom", marginV: 50, maxCharsPerLine: 48, maxLines: 2, maxCueSeconds: 6 }
  },
  {
    id: "documentary",
    name: "Documentary",
    description: "Restrained, smaller captions with a soft shadow.",
    style: { fontSize: 42, bold: false, outlineWidth: 1.5, shadow: 2, position: "bottom", marginV: 60, maxCharsPerLine: 42, maxLines: 2, maxCueSeconds: 7 }
  },
  {
    id: "product_demo",
    name: "Product demo",
    description: "Clean captions with highlighted spoken words on a dark box.",
    style: { fontSize: 48, bold: true, outlineWidth: 10, background: "box", backgroundColor: "#111111", backgroundOpacity: 0.75, position: "bottom", marginV: 60, maxCharsPerLine: 38, maxLines: 2, maxCueSeconds: 4, highlight: "word", highlightColor: "#4fa8ff" }
  }
];

export function getCaptionPreset(id: string): CaptionPreset | undefined {
  return CAPTION_PRESETS.find((p) => p.id === id);
}

/** Resolve a preset (plus overrides) to a full style scaled to the project's short side. */
export function captionStyleFor(presetId: string, project: { width: number; height: number }, overrides: Partial<CaptionStyle> = {}): CaptionStyle {
  const preset = getCaptionPreset(presetId);
  if (!preset) throw new Error(`Unknown caption preset "${presetId}". Use one of: ${CAPTION_PRESETS.map((p) => p.id).join(", ")}.`);
  const k = Math.min(project.width, project.height) / 1080;
  const s = preset.style;
  const scaled: Partial<CaptionStyle> = {
    ...s,
    ...(s.fontSize !== undefined ? { fontSize: Math.round(s.fontSize * k) } : {}),
    ...(s.outlineWidth !== undefined ? { outlineWidth: Math.round(s.outlineWidth * k * 10) / 10 } : {}),
    ...(s.shadow !== undefined ? { shadow: Math.round(s.shadow * k * 10) / 10 } : {}),
    ...(s.marginV !== undefined ? { marginV: Math.round(s.marginV * k) } : {}),
    marginH: Math.round((s.marginH ?? 80) * k)
  };
  return CaptionStyleSchema.parse({ ...scaled, ...overrides, preset: presetId });
}
