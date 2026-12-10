---
name: screen-recording-editing
description: Edit screen recordings and app demos: cut dead time, speed through waits, zoom and crop for legibility, handle variable frame rate and sharp UI text, add a webcam inset and callouts. Use for product demos, bug reports, walkthroughs and Demo Pilot submissions.
---

# Screen recording editing

## Rules

1. **Inspect the recording.** Run `inspect_media` and note the resolution, frame rate and whether it is variable (screen recorders often produce variable frame rate). The renderer conforms to the project rate. Pick a project frame rate equal to the recording's nominal rate (30 or 60) to avoid judder.
2. **Find the dead time with measurements.** `detect_frozen_frames` finds waits, loading and idle screens. `detect_silence` finds pauses in narration. `detect_scenes` (with a low threshold) finds screen changes. `detect_text` makes the on-screen text searchable.
3. **Shorten waits, don't hide them.** A 20-second build becomes 2 s at `set_clip_speed` 10x, or a cut with a dissolve. The viewer should still see that time passed.
4. **Legibility first.** UI text must be readable on the target screen. For a 9:16 export from a 16:9 recording, crop to the active region per step instead of shrinking the whole screen. Don't upscale more than about 1.5x.
5. **Zoom deliberately.** Zoom in before the action happens and out after it ends (`animate_clip` with `zoom_in` and `zoom_out`, eased). Avoid zooming in on every click.
6. **Keep the cursor understandable.** Cut out erratic cursor wandering. Let the cursor rest on the target for a moment before the click.
7. **Encoding.** Sharp UI text needs a higher bitrate or quality than camera footage. Use the `product_demo` preset (higher quality). Avoid exporting text-heavy screens to GIF unless they are very short.
8. **Protect private data.** Before export, search for emails, tokens, customer names and notifications (`detect_text` with `search_video_content`). Crop it out, or hide it with `apply_effect` `mask` (`shape: "rectangle"`, `keep: "outside"`, positioned over the region), which leaves that area black or showing the track below. Split the clip first so the mask covers only the affected time.

## Examples

**60-minute raw demo to a 6-minute walkthrough.**
1. `detect_frozen_frames` with `min_duration: 3` lists the waits. Remove them or speed them up.
2. `transcribe_audio`, then a `remove_silence` plan; preview and apply it.
3. `detect_text`, then `search_video_content` with "@" and "token" to find sensitive text, and mask the hits (split, then a `mask` with `keep: "outside"`).
4. Zoom on the three key UI moments. Add a webcam inset at 0.25 scale in a corner.
5. Use `run_quality_check` with `render: true`, then the `product_demo` preset.

**Demo Pilot submission.** Use `build_demo_project` with the recording, interaction timestamps and narration script. It places markers at the interactions and syncs the narration. Check the result with `preview_project`, then `deliver_project`.

## Anti-patterns

- Constant zooming and panning that makes viewers seasick.
- Shrinking a 4K desktop to 1080×1920 so that the text is unreadable.
- Leaving notifications, personal email or API keys visible.
- Cutting the moment of the click so the result appears without a cause.
- Exporting at a low bitrate, which smears text with artefacts.

## Validation criteria

- **measured:** no frozen stretch longer than your limit (for example 3 s) remains unexplained (`run_quality_check` with `render: true`).
- **measured:** no `upscaling` warning above 1.5x, and the export frame rate matches the project (`validate_export`).
- **measured:** `search_video_content` for sensitive terms you agreed on returns no hits in kept ranges. Report the searches you ran.
- **review:** you have inspected rendered frames at each zoom and at the busiest screens for legibility at the target size.
