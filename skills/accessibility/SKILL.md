---
name: accessibility
description: Make videos usable by people who are deaf or hard of hearing, blind or low-vision, photosensitive, or who process information differently: captions, transcripts, audio description, flash safety, contrast, readable text and clear audio. Use for any video intended for the public, education, government or enterprise.
---

# Accessible video

Reference points: WCAG 2.2 success criteria 1.2.2 Captions (prerecorded, Level A), 1.2.3 Audio description or media alternative (A), 1.2.5 Audio description (AA), 1.4.3 Contrast (AA), and 2.3.1 Three flashes or below threshold (A). Check which level the organisation commits to.

## Rules

1. **Captions for all speech and meaningful sound.** Use accurate, synchronised, sidecar captions (SRT or VTT). Include speaker identification and important sounds. See [caption-design](../caption-design/SKILL.md). Auto-captions without review do not meet the bar.
2. **A transcript alongside the video.** A text transcript helps deaf-blind users, search and skimming. Export it from the transcript (`get_transcript`, or `export_timeline` with `srt` or `vtt`).
3. **Describe what is only visual.** If on-screen information isn't spoken (text, a chart, an action), either narrate it in the main audio or provide audio description. When planning narration (`generate_narration`), write the visual information into the script.
4. **No dangerous flashing.** Avoid more than three flashes in any one-second period, and large saturated red flashes. Strobing dips to black or white, fast `camera_shake` and very fast cutting need care. Check them before export.
5. **Readable text.** On-screen text needs a 4.5:1 contrast ratio against its background (3:1 for large text), a minimum size of about 4% of frame height for body text, and enough time to read (see [editing-rhythm](../editing-rhythm/SKILL.md)).
6. **Clear audio.** Keep dialogue well above music (ducking, 15–20 LU under voice for accessibility-first content). Avoid important speech over loud effects. Keep a consistent level (`normalize_audio`).
7. **Don't rely on colour alone.** Status shown as red or green needs a label or shape too.
8. **Predictable pacing.** Avoid cuts so rapid that content can't be followed when it is instructional. Offer chapters (markers) for navigation.

## Examples

**Accessible tutorial delivery.** Run `generate_subtitles`, correct the text, and add sound tags with `update_subtitles`. Use `deliver_project` with SRT, VTT and OTIO, plus the transcript from `get_transcript`. Put the chapters in the description from markers.

**High-energy promo.** Before export, look at every section with fast `camera_shake`, rapid dips or very fast cutting. Render those segments (`render_segment`) and count the flashes per second visually. Slow them down or reduce them where there are more than 3 per second.

## Anti-patterns

- Burned-in captions only, with no sidecar file and no transcript.
- Captions that leave out speaker changes or key sounds.
- Information shown only in a fast on-screen graphic.
- Strobing transitions or rapid black/white dips.
- Low-contrast lower thirds over busy footage.
- Background music that competes with speech.

## Validation criteria

- **measured:** a caption track covers every speech segment. Compare transcript speech ranges with caption cues; `run_quality_check` subtitle checks pass.
- **measured:** the dialogue-to-music balance is 15 LU or more where accessibility-first (`mix_audio` with `dry_run`, or `audio_quality_report` per track).
- **measured:** deliverables include sidecar captions and a transcript file. List them.
- **review:** you have checked sections with flashing-prone effects frame by frame. Automatic flash analysis is not available in this server, so say so, and never claim the video passed a flash test unless a dedicated tool ran.
- **review:** you have checked text contrast on rendered frames where text overlays video.
