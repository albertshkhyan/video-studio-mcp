---
name: caption-design
description: Create readable, accurate, well-timed captions and subtitles: line length, reading speed, segmentation, positioning, styling, highlighting, burn-in versus sidecar files, and translation. Use whenever a video gets captions, subtitles or animated word highlights.
---

# Caption design

## Rules

1. **Accuracy first.** Captions are text the viewer trusts. Transcribe (`transcribe_audio`), then fix names, terms and numbers with `update_subtitles`. Automatic transcripts are measured timings with model-generated words, so review the words.
2. **Line length.** At most 42 characters per line for 16:9 and about 16–18 for vertical formats, and at most 2 lines. The presets set `maxCharsPerLine` and `maxLines` to match.
3. **Reading speed.** Keep under about 17–20 characters per second for adults, and lower for children's content. `run_quality_check` flags cues above 20 cps as `subtitle_reading_speed`.
4. **Duration.** Each cue should be on screen for 0.7–7 s. Leave a small gap (2 frames or more) between consecutive cues so changes are visible.
5. **Break lines at sense boundaries.** Break after punctuation, or before conjunctions and prepositions. Never split an article from its noun or a name across lines. Keep the top line shorter when possible (a pyramid shape).
6. **Sync to speech.** A cue starts with the first word and ends shortly after the last (up to about 0.5 s). Captions follow the edit automatically when timeline edits ripple. Check after big restructures.
7. **Position and safe areas.** Bottom-centre for 16:9, inside title-safe. For vertical formats, sit above the platform UI (`reels` and `tiktok` presets) or in the middle (`shorts`). Move up when they would cover essential on-screen text.
8. **Contrast.** Use white or yellow text with an outline of 2 px or more, or a semi-opaque box (`tutorial` and `product_demo` presets), so captions read over any background. Aim for a 4.5:1 contrast ratio between text and its immediate background.
9. **Highlighting is for short-form emphasis.** Word highlighting or karaoke (`highlight: word` or `karaoke`) suits Shorts and Reels. For long-form and accessibility-first captions use plain styling.
10. **Sidecar files or burn-in.** Ship SRT or VTT files where the platform supports them: viewers can switch them off, and they are searchable and translatable. Burn in (`burn_in: true`) for social platforms where captions are part of the design. For accessibility, deliver both when possible.
11. **Speakers and sounds.** Identify speakers when it is not obvious who is talking (`detect_speakers`, then VTT and ASS carry speaker names). For accessibility captions, include important non-speech sounds in brackets ([music], [door slams]).

## Examples

**YouTube video.** `generate_subtitles` with `preset: "youtube"`, then correct the terms. `deliver_project` with `subtitles: ["srt", "vtt"]` for upload, without burn-in.

**Reel.** `generate_subtitles` with `preset: "reels"` and `burn_in: true`. Check the safe area with `run_quality_check`.

**Translated subtitles.** `translate_subtitles` with `target_language: "de"` creates a new track. Translations are AI output, so have a fluent speaker review them before publishing. German runs about 30% longer than English, so re-check the reading speed.

## Anti-patterns

- Three-line captions, or full sentences of 60+ characters on one line.
- Captions flashing faster than they can be read.
- Words split oddly ("the / meeting").
- White text with no outline over bright footage.
- Burned-in captions over on-screen text or faces.
- Shipping machine translation or transcription without review, and calling it final.

## Validation criteria

- **measured:** `run_quality_check` reports no `subtitle_timing`, `subtitle_overflow` or `subtitle_reading_speed` warnings (info-level notes explained).
- **measured:** `subtitle_safe_area` has no warnings for the target platform.
- **measured:** the sidecar files exist and are well formed (`deliver_project` output lists SRT and VTT).
- **review:** you have read every caption for names and terms; say how many corrections you made. Translations are marked unreviewed until a speaker of the language has read them.
- **review:** you have inspected burned-in captions on rendered frames over the brightest and busiest backgrounds.
