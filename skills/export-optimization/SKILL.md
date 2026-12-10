---
name: export-optimization
description: Choose export presets, codecs, bitrates, containers, loudness, colour tags and hardware encoding for each destination, then validate the file. Use when rendering final deliverables, masters, platform uploads, transparent overlays, GIFs or audio-only files.
---

# Export optimisation

## Rules

1. **Start from a preset.** `render_video` and `deliver_project` take a `preset`. Override only what you have a reason to (`settings`). Presets carry canvas, codec, quality and loudness targets.
2. **Match the destination.**

| Destination | Preset | Notes |
|---|---|---|
| YouTube 1080p / 4K | `youtube_1080p` / `youtube_4k` | −14 LUFS; uploads are re-encoded, so a higher quality master helps |
| Shorts, Reels, TikTok | `youtube_shorts`, `instagram_reels`, `tiktok` | 1080×1920 H.264, −14 LUFS |
| LinkedIn | `linkedin` | 1080p H.264 |
| Product demo, screen content | `product_demo` | higher quality for sharp UI text, −16 LUFS |
| Archive or hand-off master | `master_prores` | ProRes; large files, edit-friendly |
| Overlay with transparency | `transparent_prores`, `transparent_webm`, `png_sequence` | alpha kept; check the receiving app supports it |
| Web embed | `web_vp9` | VP9 WebM |
| Animated preview | `gif` | short only; no audio |
| Audio only | `audio_wav`, `audio_mp3` | |

3. **Keep the source frame rate.** Don't convert 24 to 30 or 30 to 60 unless the destination requires it. Conforming creates judder or duplicate frames.
4. **Don't upscale for the export.** A 1080p project exported as 4K gains nothing but bitrate. Export at the project canvas.
5. **Loudness is part of the export.** Presets normalise the master. Check the result with `audio_quality_report` on the file. Peaks rise after lossy encoding, so keep the −1 dBTP ceiling.
6. **Colour tags.** SDR exports are tagged BT.709. Don't strip or change the tags, and confirm them with `validate_export` (`color_tags`).
7. **Hardware encoding.** `hardware: "auto"` uses VideoToolbox where available, with CPU fallback on failure. For the smallest file at a given quality, CPU x264 or x265 is usually better. On this machine's benchmark the two were about equally fast, because the filter graph was the bottleneck.
8. **Never overwrite sources.** Output goes to a new path. `overwrite: true` is only for re-exporting your own previous render.
9. **Validate every file.** `validate_export` checks codec, size, rate, constant frame rate, duration and audio. `deliver_project` validates and writes a manifest.
10. **Check codec support.** Use `list_renderers` for which encoders this FFmpeg build has. Not every codec and container pair works.

## Examples

**Full delivery for a launch.** `deliver_project` with `preset: "youtube_1080p"`, SRT and VTT subtitles, `thumbnail_at` at the hero frame, and `include_otio: true`. Then `deliver_project` again for a `master_prores` archive copy into another folder.

**Lower third for another editor.** Use `render_video` with `preset: "transparent_prores"` and check that `validate_export` reports an alpha-capable pixel format.

**A short loop for documentation.** Use the `gif` preset on a 4–6 s range (`start` and `end`), at a small size.

## Anti-patterns

- Exporting at a very high bitrate to "be safe" for a platform that re-encodes anyway (it slows uploads and gains little).
- Converting frame rates or aspect ratios at export instead of in the project.
- GIFs longer than about 10 s.
- Delivering unvalidated files.
- ProRes to a social platform, or H.264 as an archive master.

## Validation criteria

- **measured:** `validate_export` passes every check on each delivered file (codec, resolution, frame rate, duration, audio, colour tags).
- **measured:** the loudness and true peak of each file match the preset's target (`audio_quality_report` with `file_path`).
- **measured:** the file sizes are sensible for the duration and preset. Report the size and the average bitrate.
- **review:** you have opened or inspected a frame of the final file (`extract_frames` on the imported result, or the delivery thumbnail).
