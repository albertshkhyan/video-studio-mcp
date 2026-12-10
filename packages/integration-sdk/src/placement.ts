import type { ArtifactItem } from "./contracts.js";

/** Default track for each role when a placement names none. */
export function defaultTrackFor(role: ArtifactItem["role"]): string {
  switch (role) {
    case "broll":
    case "3d_render":
    case "animation":
    case "background":
      return "Video";
    case "title":
    case "lower_third":
      return "Titles";
    default:
      return "Graphics";
  }
}

/**
 * Timeline start (seconds) of a placement: its anchor (a time, a marker's
 * label, or a demo scene) plus offset. Returns a reason instead when the
 * anchor does not exist or the result is before the start.
 */
export function resolvePlacement(
  placement: NonNullable<ArtifactItem["placement"]>,
  context: { markers: ReadonlyArray<{ label: string; at: number }>; scenes?: ReadonlyMap<string, number> }
): { at: number } | { error: string } {
  let anchor = 0;
  if (placement.at !== undefined) anchor = placement.at;
  else if (placement.marker !== undefined) {
    const m = context.markers.find((x) => x.label === placement.marker);
    if (!m) return { error: `no marker labelled "${placement.marker}"` };
    anchor = m.at;
  } else if (placement.scene !== undefined) {
    const s = context.scenes?.get(placement.scene);
    if (s === undefined) return { error: context.scenes ? `no storyboard scene "${placement.scene}"` : "scene anchors only work in build_demo_project" };
    anchor = s;
  }
  const at = anchor + (placement.offset ?? 0);
  if (at < 0) return { error: `it would start ${(-at).toFixed(2)} s before the timeline` };
  return { at };
}
