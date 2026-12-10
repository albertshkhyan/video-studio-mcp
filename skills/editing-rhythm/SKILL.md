---
name: editing-rhythm
description: Control pacing, shot length and cut timing, including cutting to music beats, jump-cut cadence and breathing room. Use when a cut feels slow or rushed, when syncing to music, when tightening talking-head pacing, or when setting the tempo of a montage.
---

# Editing rhythm

Rhythm is the pattern of shot lengths and where the cuts fall. Viewers feel it before they notice it.

## Rules

1. **Vary shot length with intent.** A run of equal lengths feels mechanical. Shorten shots towards a climax and lengthen them after it. As a starting point, give an action shot 1–3 s, a talking point 3–8 s, and an establishing or emotional hold 4–8 s.
2. **Cut on the beat, or just before it.** For music, cut on downbeats (bar starts) for structure and on off-beats for energy. `synchronize_to_music` snaps cuts to `detect_beats` results. Use `snap_to_beats` plans to review the snapping first.
3. **Don't cut on every beat.** Every 2 or 4 beats usually reads better. Reserve cutting on every beat for peaks.
4. **Cut on action.** Cutting during a movement (a hand reaching, a head turning) hides the cut. Cutting before a movement starts or after it ends shows the cut.
5. **Talking heads: tighten pauses, keep breaths.** `jump_cuts` removes word gaps but leaves a short breath (`keep_pause_seconds`, 0.12 s by default). Remove pauses longer than about 0.4–0.7 s for energetic content and about 1 s for reflective content. Keep longer pauses before an important line; they act as emphasis.
6. **Change the rhythm when the content changes.** A new section deserves a new tempo: a longer hold, a music change, a dip.
7. **Give the audience time to read.** On-screen text needs about 1 s plus 0.25 s per word on screen (more for numbers and technical terms).
8. **Speed changes need motivation.** `set_clip_speed` 1.5–2x for process or travel; `speed_ramp` into slow motion for one key moment, not for every shot.

## Examples

**Montage to a 120 BPM track.** `detect_beats` on the music asset (≈0.5 s per beat). Lay the clips roughly, then `synchronize_to_music` with `every_nth_beat: 2` for the verses and `every_nth_beat: 1` for the chorus. Run it per range, or use a `snap_to_beats` plan to review first. Preview with `render_segment`.

**Talking head that drags.** `create_edit_plan` with `jump_cuts`, then `preview_edit_plan`. If the result feels breathless, re-plan with a larger `keep_pause_seconds` (0.2–0.3) To keep the pause before the key line, pass `apply_edit_plan` the `operation_ids` of every operation except that one.

**Product reveal.** Three quick detail shots (0.8 s each), then a 4 s hero hold. `speed_ramp` with `to_speed: 0.5` and `length: 1` slows the hero shot as the product turns.

## Anti-patterns

- Cutting on every beat for the whole piece.
- Equal shot lengths throughout.
- Removing every pause so that sentences run into each other.
- Speed-ramping every shot.
- Cuts landing a few frames after the beat, which feels late. Snapping to beats, or 1–2 frames before them, feels right.
- Text that leaves the screen before it can be read twice.

## Validation criteria

- **measured:** with music, planned cut points lie within one frame of a detected beat (`detect_beats` against the cut times in `get_timeline`).
- **measured:** the shot-length distribution is not flat. In a montage, the shortest and longest shots differ by at least 2x.
- **measured:** no kept speech gap longer than your chosen limit remains (check `suggest_cuts` pauses after the edit).
- **measured:** on-screen text and captions pass `subtitle_reading_speed` in `run_quality_check`.
- **review:** you have watched the passage at full speed (`render_segment`) and noted whether any cut feels early or late.
