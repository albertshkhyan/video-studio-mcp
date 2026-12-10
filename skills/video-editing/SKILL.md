---
name: video-editing
description: Professional non-linear editing with video-studio-mcp. Use when assembling, cutting, tightening or revising any edit: rough cut to fine cut, ripple and trim decisions, transitions, undo-safe workflow, and checking work before export.
---

# Professional video editing

The base workflow every other video skill builds on. It turns footage into a timeline that someone can review, revise and export, without ever touching the source files.

## Rules

1. **Look before you cut.** Run `inspect_media` on every import, and `detect_scenes`, `detect_silence` or `transcribe_audio` before you decide where cuts go. Don't guess timings from file names or memory.
2. **Rough cut first, then fine cut.** Get the order and the story right with whole clips (`add_clip`). Trim (`trim_clip`, `ripple_delete`) once the structure holds. Polish (transitions, grade, mix) comes last, because changes to the structure throw it away.
3. **Cut for a reason.** Every cut should do one of these: remove dead time, change the information, change the angle, or land on a beat. If you can't name the reason, leave the shot alone.
4. **Prefer the plain cut.** Most cuts should be straight cuts. Use a `cross_dissolve` for a passage of time or a change of place, and dips (`dip_to_black`) for chapter breaks. A transition can't rescue a bad cut.
5. **Keep sync.** Use `ripple_delete` and `trim_clip` with ripple when you remove time, so that later clips, captions and markers move together. After a structural change, re-check `get_timeline` for gaps.
6. **Plan big automatic changes.** Use `suggest_cuts`, then `create_edit_plan`, then `preview_edit_plan`, then `apply_edit_plan`. Don't make many individual removals by hand when a plan can show all of them first.
7. **Work with revisions.** Pass `expected_revision` on edits when another agent or the studio UI may be editing too. Use `undo` or `restore_snapshot` rather than trying to rebuild a lost state by hand.
8. **Check often and cheaply.** Use `render_frame` to check a single moment and `render_segment` or `preview_project` to check a passage. Previews are cached in chunks, so a re-check after a small edit is fast. Save `render_video` for the end.
9. **Mark what you see.** Put `add_marker` at problems, beats and chapter points while reviewing, so later passes (captions, narration, music sync) have anchors.

## Examples

**Tighten a 6-minute talk to about 4 minutes.**
1. `transcribe_audio`, then `suggest_cuts` with the kinds pauses, fillers and repeated_takes. Read the totals: is about 2 minutes really removable?
2. `create_edit_plan` with strategy `remove_repeated_takes`, then `preview_edit_plan` and watch the joins. Then `apply_edit_plan`.
3. `create_edit_plan` with strategy `jump_cuts`, preview it, then apply it.
4. Use `get_timeline` to check the duration. If it is still long, `search_transcript` for tangents and `ripple_delete` them by hand.

**Replace a shaky shot.** Use `detect_blurry_frames` on the asset. Then `search_video_content` or `describe_scenes` to find an alternative. Move the clip with `move_clip`, or remove it with `remove_clip` and put the new one in its place with `add_clip`. Finally, `render_frame` at the cut on both sides.

**Revert an experiment.** `undo` steps back one edit at a time. `restore_snapshot` returns to a named point. `duplicate_project` before a risky restructure keeps the original edit intact.

## Anti-patterns

- Cutting by fixed intervals ("a cut every 3 seconds") with no regard for content.
- Adding a transition to every cut. Mixing many transition types in one piece.
- Cutting mid-word or mid-gesture. Leave about 2–4 frames of breath on speech cuts unless you are deliberately making jump cuts.
- Rendering the whole video to check one cut.
- Applying an automatic plan without previewing it, or applying it again after the timeline changed (a stale plan is refused, so re-create it).
- Leaving one-frame gaps or slivers. `run_quality_check` reports them as `picture_gaps` and `short_clips`.
- Editing the source media, or exporting over a source file.

## Validation criteria

- **measured:** `run_quality_check` reports no errors. Any `picture_gaps`, `audio_gaps`, `short_clips` or `transitions` warnings have been explained or fixed.
- **measured:** the timeline duration from `get_timeline` is within the target length.
- **measured:** there are no `missing` or `changed` assets in `inspect_project`.
- **review:** you have rendered and looked at the frames on both sides of every cut you made by hand. If you didn't look, say so.
- **review:** you have watched `preview_project`, or the segments around every automatic edit, from start to end.
