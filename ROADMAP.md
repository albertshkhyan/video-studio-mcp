# Roadmap

0.1 covers the core loop: project → media → timeline edits → measured analysis → reviewed automatic edits → validated export.

Each milestone below adds real capability behind the same project format. Every engine stays optional: core editing never requires an AI model, a GPU or a network connection.

## 0.1: MVP (done)

- Versioned project format with tick-based time, undo/redo, snapshots, autosave
- Editing: add, split, trim, ripple, roll, slip, slide, move, speed, ripple delete, markers, keyframed volume, transforms (fit, scale, position, crop, rotate, flip, opacity)
- 19 effects, cross dissolve and dip to black, with declared capabilities and runtime filter checks
- Analysis: silence, scene cuts, black frames, frozen frames, loudness (EBU R128)
- Edit plans: remove silence, with preview, selective apply and stale detection
- Rendering: one filter graph, VideoToolbox with CPU fallback, 14 presets, ffprobe validation, frame/segment previews
- Subtitles: SRT/VTT import and export
- Security: path guard, protocol whitelist, no shell, timeouts, protected source media

## 0.2: Words (done)

- Transcription with whisper.cpp (optional adapter): stored transcripts with sentence segments, word timestamps and confidence (`ai_interpretation`), transcript resources, search mapped to the current timeline
- Transcript-based editing plans: `remove_words` (filler words by default, or any phrase) and `keep_segments` (keep only chosen sentences)
- Captions generated from speech through the current edit, with word timings that follow later ripple edits; seven presets; word highlighting and karaoke; ASS export; burn-in through FFmpeg with libass
- Narration with Piper (optional): script segments placed on a narration track, each voice's licence recorded on its assets; ducking by clips, by transcribed speech or by ranges

Moved to later milestones: subtitle translation and speaker diarization (optional adapters, 0.4), syncing narration to detected scenes (0.4).

## 0.3: Audio studio and colour

- EQ, limiter, voice enhancement, crossfades, mono/stereo, pitch and time stretch (Rubber Band when available)
- Beat detection and cutting to music
- Audio QA report: clipping, noise floor, level consistency
- Colour: curves, lift/gamma/gain, colour matching, scopes (histogram, waveform, parade, vectorscope), before/after frames, OpenColorIO evaluation

## 0.4: Smarter editing

- Plan strategies: jump cuts, highlights, short-form cutdowns, repeated-take removal, B-roll suggestions, alternative versions
- Reframing horizontal to vertical, with subject tracking through an optional vision adapter
- Optional local AI analysis (faces, objects, OCR, scene description, semantic search), stored as `ai_interpretation` and kept apart from measurements
- Subtitle translation and speaker diarization through optional adapters; narration synced to scenes
- Visual QA pipeline: subtitle overflow, unexpected gaps, broken transitions, A/V sync, with machine- and human-readable reports

## 0.5: Studio and interchange

- React studio (`apps/studio`): media library, monitors, multi-track timeline, inspector, plan approval, render queue. It uses the same project store and services; no timeline logic lives in the frontend.
- OpenTimelineIO import/export, proxies, image sequences, GIF, transparent video export
- Wipes, slides, zoom transitions, speed ramps, masks and motion tracking
- Integration contracts for motion-graphics-mcp, Blender renders and Demo Pilot submissions (artifact manifests, not tight coupling)
- CLI (`apps/cli`) for scripted renders
