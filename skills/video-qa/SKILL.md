---
name: video-qa
description: Run quality assurance on a timeline or rendered file: deterministic technical checks, measured audio and picture defects, export validation, and honest visual review that separates what was measured, inferred and actually looked at. Use before any delivery, after automatic edits, and when asked "is this ready?".
---

# Video quality assurance

QA has three layers. Report them separately and never blur them:
1. **Project checks** (read from the timeline): gaps, short clips, missing media, caption timing.
2. **Measured checks** (from the rendered file): black, frozen and blurry stretches, loudness, true peak, clipping, stream lengths, A/V sync, codec and size.
3. **Review** (someone looked or listened): framing, story, colour, taste. Only claim it for frames that were actually inspected.

## Rules

1. **Check the timeline first, then render, then check the file.** Run `run_quality_check` (timeline), then `run_quality_check` with `render: true` (or `file_path` for an existing export), then `validate_export`.
2. **Use the export's settings.** Pass the delivery target's `target_lufs` and `true_peak_db` (−14 and −1 for social and web).
3. **Each issue has a basis.** Report each issue with its basis: `project`, `measured` or `heuristic`. Intended black (dips, fades) is marked as probably intended. Confirm it rather than fixing it blindly.
4. **Inspect representative frames.** Use the contact sheet from `run_quality_check`, plus `render_frame` at every flagged time and at every cut you changed. You may say "visually reviewed" only for those frames.
5. **Fix, then re-run.** After fixes, run the same checks again and compare the issue counts. Don't declare success from memory.
6. **Report clearly.** Give errors, then warnings, then info, each with its time and a suggested fix. Include what was not checked (for example, flash safety, or translations not reviewed).

## Checklist

| Area | Check | Tool |
|---|---|---|
| Media | No missing or changed assets | `inspect_project`, `run_quality_check` (`media_status`) |
| Picture | No unexpected black, frozen or blurry stretches | `run_quality_check` with `render: true` |
| Format | Resolution, frame rate, aspect, codec, colour tags | `validate_export` |
| Timeline | No gaps, slivers, broken transitions, disabled items | `run_quality_check` |
| Audio | Loudness and true peak on target, no clipping, no unintended silence | `audio_quality_report` with `file_path` |
| Sync | Stream lengths match, A/V offset in tolerance | `run_quality_check` (`av_sync`, `stream_lengths`) |
| Captions | Timing, reading speed, overflow, safe area | `run_quality_check` |
| Licensing | Every asset has a known licence that allows the use | `get_license_report` |

## Examples

**"Is this ready to publish?"**
1. `run_quality_check` with `render: true`, `target_lufs: -14`.
2. The result: 0 errors, 2 warnings (a `subtitle_reading_speed` cue at 01:12, `black_frames` at 03:40 marked as a dip, so intended), and a contact sheet.
3. Fix the cue with `update_subtitles` and re-run: 0 warnings.
4. Look at the contact sheet and at `render_frame` for the 6 manual cuts. Report: "Technical checks pass. I inspected 12 contact-sheet frames and 6 cut frames. Story and colour not reviewed beyond those frames."

## Anti-patterns

- "QA passed" after only timeline checks.
- "Looks good" with no frames inspected.
- Treating a heuristic (reading speed) as a hard failure, or a measured clipping finding as a matter of taste.
- Fixing intended dips to black because the black-frame check flagged them.
- Re-exporting without re-validating.

## Validation criteria

- **measured:** the final `run_quality_check` with `render: true` has zero errors. Each remaining warning is listed with a reason.
- **measured:** `validate_export` passes every check for the delivered file.
- **measured:** `audio_quality_report` on the delivered file is within ±1 LU of the target, true peak ≤ the ceiling.
- **review:** the report names which frames were inspected (contact sheet, specific timestamps) and states what was not reviewed.
