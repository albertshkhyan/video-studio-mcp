---
name: visual-composition
description: Frame and compose shots, overlays, picture-in-picture, reframes and titles so the subject reads clearly in every aspect ratio. Use when positioning, cropping, scaling or reframing video, placing graphics or text, or adapting 16:9 material to 9:16, 4:5 or 1:1.
---

# Visual composition

## Rules

1. **One subject per frame.** Decide what the eye should look at first, and make it the brightest, sharpest, largest or highest-contrast thing in the frame.
2. **Thirds and headroom.** Put eyes near the upper third line. Leave modest headroom (don't cut off the top of the head in a medium shot, and don't float the face in the middle). Leave looking room in the direction the subject faces or moves.
3. **Respect safe areas.** Keep titles and key graphics inside the title-safe area (5% from each edge). On vertical platforms, keep text out of the bottom ~15–20% and the right ~10%, where the app's buttons and descriptions sit.
4. **Reframe with intent.** `reframe_video` with `framing: auto` picks the window with the most detail and motion. Check it on faces and text. Use `motion: follow` only when the subject really moves within the shot. Static crops look calmer.
5. **Don't upscale past what the source can carry.** Keep scale under about 1.5x of the source resolution. `run_quality_check` flags `upscaling`. A 1080p source cropped to 9:16 already uses only 608 px of width.
6. **Picture-in-picture needs hierarchy.** The inset should be at least 25–30% of the frame width so it reads on a phone. Put it in a corner away from the main subject, with a margin of at least 3% of the width.
7. **Balance graphics against the subject.** Put lower thirds on the side opposite the subject's face. Titles shouldn't cross eyes or mouths.
8. **Keep the horizon level and lines steady.** A tilted horizon reads as a mistake unless it is clearly stylised.

## Examples

**Turn a 16:9 interview into a 9:16 Short.** Run `reframe_video` with `aspect: "9:16"`, `framing: "auto"`, `motion: "static"`. Open the returned crop map image and check that each shot keeps the speaker's face. For a shot where it picked a background screen instead, `update_clip` with `transform: { offset_x: … }` by hand. Then `render_frame` that shot.

**Screen-share with a webcam inset.** Put the screen on track 1 at full frame and the webcam on track 2. `update_clip` the webcam with `transform: { scale: 0.28, offset_x, offset_y }` so it sits bottom-right with a 3% margin. The offsets are measured from the canvas centre in pixels. Check that it covers nothing important on screen with `render_frame` at the busiest moments (`detect_scenes` cut points).

**Square social cut.** Use `reframe_video` with `aspect: "1:1"`. For text-heavy shots, prefer `framing: "center"` when the important text is centred, and check that no words are cut at the edges.

## Anti-patterns

- Burning captions into the bottom of a 9:16 video, where the platform UI hides them.
- A follow-crop that hunts back and forth on a static subject.
- Zooming 2–3x into a 1080p source "to make it vertical", which gives a soft, blocky picture.
- Placing an inset over the speaker's face or over the UI element being explained.
- Centring everything. Sometimes it's right, but by default it is static.

## Validation criteria

- **measured:** `run_quality_check` shows no `upscaling` warnings above 1.5x, and no `framing` or `subtitle_safe_area` warnings left unexplained.
- **measured:** reframed projects have the target canvas size in `get_timeline` (for example 1080×1920).
- **review:** you have inspected the crop map from `reframe_video` and the `render_frame` output at each shot change. List any shots that lose the subject.
- **review:** text and insets don't cover faces or the UI being explained, checked on rendered frames and not assumed.
