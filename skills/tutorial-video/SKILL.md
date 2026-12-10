---
name: tutorial-video
description: Create clear instructional and educational videos: learning goal, step structure, chapters, pacing for comprehension, on-screen emphasis and accurate captions. Use for how-to videos, courses, onboarding and explainers where the viewer must be able to follow and repeat the steps.
---

# Tutorial videos

A tutorial succeeds when the viewer can do the thing afterwards. Clarity beats energy.

## Rules

1. **State the outcome up front.** In the first 10–15 s, show the finished result and say what the viewer will be able to do. Mention prerequisites.
2. **One step, one segment.** Each step is a short segment with a clear start: a spoken cue ("Step 2: …"), an on-screen label, and a marker (`add_marker`) that becomes a chapter.
3. **Pace for doing, not watching.** Keep pauses where the viewer needs to look or think (after showing where a button is). Remove dead time where nothing happens: loading, typing mistakes, "umm". Use `remove_silence` and `remove_fillers` with moderate settings, not aggressive jump cuts.
4. **Show where to look.** Zoom into the relevant area (`animate_clip` with `zoom_in`, or a crop through `update_clip` `transform`) when the important element is small. Hold the zoom long enough to find the element.
5. **Say what you do, and do what you say.** Narration and action must match in time. Re-time with `synchronize_narration` to markers when the narration drifts.
6. **Accurate captions are part of the product.** Technical terms, commands and names must be spelt correctly. Run `generate_subtitles`, then correct them with `update_subtitles`. Use the `tutorial` caption preset (boxed, high contrast).
7. **Recap and next step.** End with a 10–20 s summary of the steps and where to go next.
8. **Chapters.** Use `generate_video_summary` for chapter suggestions, then adjust them by hand to the real step boundaries.

## Examples

**Software how-to from a raw screen recording.**
1. `transcribe_audio`, then `remove_fillers` and `remove_silence` with `min_remove_seconds: 1.0` (keep shorter thinking pauses).
2. `detect_frozen_frames` to find long static stretches (waiting, loading); speed them up with `set_clip_speed` 4x, or remove them.
3. `add_marker` at each step. Add zooms on small UI targets.
4. `generate_subtitles` with `preset: "tutorial"`. Fix terms with `update_subtitles` after `search_transcript` for likely misrecognitions.
5. Export with the `educational` preset, and `deliver_project` with SRT and VTT for the platform's caption upload.

## Anti-patterns

- A long intro before any instruction.
- Jump-cutting away the pauses viewers need to follow along.
- Cursor movements that are too fast to follow, or unexplained.
- Captions with misspelt commands or product names.
- Steps that differ from the narration (the narration says "click Save", the screen shows "Apply").
- Tiny UI text that is never zoomed.

## Validation criteria

- **measured:** there is a marker per step, and the number of markers matches the steps in the script or outline.
- **measured:** `run_quality_check` subtitle checks pass (timing, reading speed, overflow).
- **measured:** no frozen stretch longer than 5 s remains unless it is intended (`detect_frozen_frames` on the render through `run_quality_check` with `render: true`).
- **review:** you have read the caption text for technical terms. List the corrections made, or say that it was not reviewed.
- **review:** for each zoomed step, you have checked a rendered frame showing that the target element is visible and legible.
