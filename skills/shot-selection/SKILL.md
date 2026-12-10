---
name: shot-selection
description: Choose the best takes and shots from raw footage using measured quality signals, transcripts and content search. Use when logging footage, picking between takes, finding B-roll, removing unusable shots, or building selects before an edit.
---

# Shot selection

Select before you edit. A selects reel, the best usable moment of each idea, makes every later step faster.

## Rules

1. **Measure technical quality first.** Use `detect_blurry_frames`, `detect_black_frames`, `detect_frozen_frames` and `audio_quality_report` to rule out what is unusable. These findings are measured. Trust them over impressions.
2. **Then judge performance and content.** Among usable takes, prefer clear delivery, a natural expression, a complete thought and a clean start and end. This is a judgement, so say that it is.
3. **The last good take usually wins.** For repeated lines, `remove_repeated_takes` keeps the last attempt, which is usually the most fluent. Override it when an earlier take is clearly better, and say why.
4. **Search, don't scrub.** Use `search_transcript` for what was said, `search_video_content` for what was shown (on-screen text with `detect_text`, descriptions with `describe_scenes`), `detect_objects` for where people, faces or things (80 COCO categories) appear, and `detect_scenes` for where shots change.
5. **Cover the cuts.** For every jump cut in talking-head material, find B-roll that matches what is being said (`suggest_broll` finds long uncut shots and ranks imported assets whose file names match the words spoken there).
6. **Variety of size and angle.** Next to each other, prefer shots that differ in size (wide, medium, close) or angle by at least 30°. Two similar shots joined together look like a jump.
7. **Keep provenance honest.** Highlight scores are heuristics built from measured features. Scene descriptions and speaker turns from local models are AI interpretations with confidence values. Treat both as leads, not facts.

## Examples

**Build selects from 40 minutes of interview.**
1. `transcribe_audio`, then `generate_video_summary` for chapters.
2. Use `suggest_cuts` with kinds repeated_takes and bad_frames to see what is unusable.
3. For each topic, `search_transcript` and mark the best answer with `add_marker` (label `Select: pricing`).
4. Put the selects in a duplicate project with `keep_segments` (`create_edit_plan`).

**Find B-roll for "the dashboard loads instantly".** Use `search_video_content` with query "dashboard" (on-screen text and scene descriptions), or `suggest_broll` with `add_markers: true` to see which long shots need cover. Check candidates with `generate_contact_sheet` on the asset before placing them.

**Pick the sharpest of three similar takes.** Run `detect_blurry_frames` on each asset's range and compare the share of blurry time. Then `extract_frames` at the key moment of the two best and look at them.

## Anti-patterns

- Choosing a take by its position in the file ("the first one").
- Using a blurry or frozen shot because it is the only one that matches the words, without flagging it.
- Stating that "the subject is smiling" from a vision model's description without looking at the frame.
- Cutting between two near-identical framings of the same person.
- B-roll that contradicts the narration (the wrong product, the wrong screen).

## Validation criteria

- **measured:** no selected range overlaps a detected black, frozen or blurry stretch unless you flag it as intended.
- **measured:** each selected speech range starts and ends at word boundaries (from transcript word timings) with no clipped words.
- **review:** for every take chosen over an alternative, you give a one-line reason in your summary.
- **review:** you have looked at B-roll placements (`render_frame` or a contact sheet) and checked that they match the spoken content.
