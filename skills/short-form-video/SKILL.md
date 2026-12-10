---
name: short-form-video
description: Make vertical short-form videos (YouTube Shorts, Instagram Reels, TikTok) from scratch or from long recordings: hook, reframing, pacing, captions, safe areas and platform export. Use for any 9:16 cut under about three minutes.
---

# Short-form video

## Rules

1. **Hook in the first 1–2 seconds.** Open on the most surprising statement, result or image. No intro, no logo, no "hey guys". The first frame should already be interesting with the sound off.
2. **One idea per video.** A short answers one question or shows one transformation. Cut everything else, and make a second short from it.
3. **Build for silent viewing.** Most viewers start muted. Burned-in captions are required (`generate_subtitles` with preset `shorts`, `reels` or `tiktok`, and `burn_in: true`). Use word highlighting for spoken content.
4. **Fill the vertical frame.** Use native 9:16, or `reframe_video` with `aspect: "9:16"`. Avoid a small 16:9 picture letterboxed in the middle.
5. **Keep the platform UI clear.** Keep text and faces out of the bottom ~15–20% and the right edge. The `reels` and `tiktok` caption presets already sit above that area; the `shorts` preset sits in the middle.
6. **Tight pacing.** Remove every pause that doesn't serve the content (`jump_cuts` with a small `keep_pause_seconds`). Change something visual every 2–4 s: a cut, a zoom (`animate_clip` with `zoom_in`, amount 0.08–0.15), a graphic.
7. **End on the payoff or a loop.** End right after the payoff. A last frame that flows back into the first encourages rewatching.
8. **Export with the platform preset.** Use `youtube_shorts`, `instagram_reels` or `tiktok` (1080×1920, H.264, −14 LUFS). Check each platform's current maximum length before cutting to a length.

## Examples

**A Short from a 20-minute talk.**
1. `transcribe_audio`, then `generate_highlights` with `target_seconds: 45` in a `duplicate_project` copy.
2. Reorder so the strongest line opens (`move_clip`), then `reframe_video` with `aspect: "9:16"`.
3. Run a `jump_cuts` plan with `keep_pause_seconds: 0.08`; preview it, then apply it.
4. `generate_subtitles` with `preset: "shorts"` and `burn_in: true`.
5. `run_quality_check`, then `render_video` with `preset: "youtube_shorts"`.

**One recording, three platforms.** Make the edit once. `duplicate_project` per platform, then `apply_caption_style` with that platform's preset (positions differ). Then `deliver_project` with the matching preset to get the video, subtitles and a thumbnail.

## Anti-patterns

- Starting with context ("In this video I will…").
- A landscape video centred in a vertical frame with blurred bars.
- Captions in the bottom 15% where the description covers them.
- Captions that are long sentences: keep 1–2 lines of at most about 16–18 characters each.
- Cutting a long video into equal 60-second pieces with no hook.
- Music louder than the voice.

## Validation criteria

- **measured:** the canvas is 1080×1920 and the duration is within the platform's current limit (`get_timeline`, `validate_export`).
- **measured:** `run_quality_check` has no `subtitle_safe_area`, `subtitle_overflow` or `subtitle_reading_speed` warnings left unexplained.
- **measured:** the export measures −14 LUFS ±1 and true peak ≤ −1 dBTP (`audio_quality_report` with `file_path`).
- **review:** you have inspected the first 2 seconds (`render_segment` for 0–2 s, or `render_frame` at 0 and 1 s) and can name the hook shown there.
- **review:** you have looked at frames with captions at the busiest moments, and nothing important is covered.
