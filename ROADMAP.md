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

## 0.3: Audio studio and colour (done)

- Audio effects: three-band EQ, low-pass, limiter, voice enhancement, channel tools (left/right only, mono mix, swap), pitch shift through Rubber Band when FFmpeg has it. Crossfades are cross dissolves on audio tracks; speed changes keep the pitch (`atempo`).
- Beat detection (spectral-flux onsets, tempo estimate with alternatives, dynamic-programming beat tracker) with optional timeline markers. A `snap_to_beats` plan strategy moves existing cuts onto beats with roll edits (`synchronize_to_music`).
- Audio QA report for an asset, the timeline mix or a file: clipping, true peak, loudness against a target, noise floor, DC offset, channel balance, silences, loudness range and level jumps.
- Colour: exposure, colour balance, RGB curves, lift/gamma/gain, HDR-to-SDR tone mapping (HDR sources only). Colour analysis with heuristic issue flags; automatic correction and statistical shot matching written as editable effects and measured before and after. Scopes (histogram, waveform, RGB parade, vectorscope) and side-by-side before/after frames.
- `update_effect` to tune or switch off effects without removing them.
- OpenColorIO evaluated, not integrated: FFmpeg's `ocio` filter (since 8.1) is missing from common builds. See [docs/color-management.md](docs/color-management.md).

Moved to later milestones: OpenColorIO effect (when FFmpeg builds include it), per-track loudness mixing and a dedicated normalisation tool.

## 0.4: Smarter editing (done)

- Quality checks (`run_quality_check`): timeline checks (media status, gaps, short clips, upscaling, framing, frame rate, speed, gain, transitions, A/V sync, subtitle timing, reading speed, overflow and safe area) and, on a render or file, export validation, stream lengths, black, frozen and blurry frames (with intended black told apart) and audio. JSON and Markdown reports and a contact sheet for the agent to look at. The server never claims a visual review it did not do.
- Blur detection (`detect_blurry_frames`), relative to the asset's own sharp parts.
- Plan strategies: `jump_cuts` (pauses between words, checked against measured silence), `remove_repeated_takes` (keeps the last take), `highlights` (scored moments kept in order to a target length, for highlight reels and short-form cut-downs), several lengths at once (`generate_edit_alternatives`), and `suggest_broll`.
- Plans record a content fingerprint, so undo back to the state a plan was made for keeps it valid.
- `reframe_video` to 9:16, 4:5 or 1:1 on a copy of the project: one crop per shot from measured detail and motion, with a crop map to check.
- Optional local AI analysis, stored as `ai_interpretation`: on-screen text with Tesseract (`detect_text`), scene descriptions with a local vision model through Ollama (`describe_scenes`, off by default, loopback only), subtitle translation with a local text model (`translate_subtitles`), lexical search over transcripts, on-screen text and descriptions (`search_video_content`), and `list_available_models` with recorded licences.

Moved to later milestones: crops that pan within a shot (needs keyframed position), face and object detection with boxes, embedding-based semantic search and summaries, speaker diarization, narration synced to scenes, subjective quality review by a vision model.

## 0.5: Studio and interchange (done)

- Done: visual studio (`apps/studio`, opened with `open_studio` or `video-studio studio`): media library, source and program monitors, multi-track timeline with drag, trim, ripple, roll, slip, slide, snapping, zoom, waveforms and thumbnails, inspector, effects and transitions, colour controls, mixer, subtitle editor, history and snapshots, render queue, and an assistant panel (requests to the agent, plan preview and approval, analysis, transcript search, before/after, activity log). Every edit is a call to the server's own tools; no timeline logic lives in the frontend
- Done: wipes, slides, pushes, zoom and shape transitions; keyframed scale, position and opacity with easing (Ken Burns, crops that pan within a shot); shape masks; camera shake; stepped speed ramps; motion tracking that can drive another clip
- Done: OpenTimelineIO export and import (lossless round trip through this studio; other editors' cuts, gaps, speed, dissolves and markers), preview proxies, image-sequence import (alpha kept), GIF, PNG-sequence and transparent (ProRes 4444, VP9 WebM) export, transparent WebM read with its alpha
- Done: integration contracts (artifact manifests for motion-graphics-mcp, Blender and 2D renders with placement by time or marker; Demo Pilot submissions built into an edited, narrated, captioned project; delivery folders with `delivery.json`), with JSON Schemas and examples
- Done: CLI (`apps/cli`) for scripted renders, deliveries and any tool call
- Done: narration synced to scenes (in `build_demo_project`: scenes lengthen to fit the spoken narration) and `synchronize_narration` for any narration track (to markers, shot changes or given times, with optional speed-up within a limit)
- Done: speaker diarization through an optional sherpa-onnx adapter (`detect_speakers`, `rename_speakers`): speaker turns as AI interpretations, speaker-labelled transcripts, search by speaker, speakers in VTT and ASS captions, model licences recorded and non-commercial licences flagged

## 0.6: Complete toolset and production readiness (in progress)

Closes the remaining gaps against the original brief: the tools it lists that do not exist yet, the performance work, and the production skills.

- Done: audio levels: `normalize_audio` (each clip measured with EBU R128 and brought to a loudness target with non-destructive gain, capped by true peak) and `mix_audio` (track levels, mute and solo, per-track loudness targets, optional validated WAV or MP3 mixdown)
- Done: remaining tools: `suggest_cuts` (read-only cut suggestions with reasons, before any plan), `preview_project` (fast reduced-resolution preview of the whole timeline), `export_project` (portable project package with a media manifest and hashes), `list_renderers`, `generate_video_summary` (structured outline from measured analyses and transcripts; optional narrative from a local text model)
- Done: performance: content-addressed render cache for frames and preview chunks, incremental previews (only changed chunks are rendered again), configurable media job concurrency, `npm run bench` on generated or real media
- Done: `skills/`: 17 production skills for agents (editing, storytelling, composition, shot selection, rhythm, continuity, sound design, colour, short-form, product videos, tutorials, screen recordings, captions, accessibility, QA, export, licensing), each with rules, examples, anti-patterns and validation criteria, served as MCP resources and checked against the code by a test; `set_asset_license` and licence flags (unknown, non-commercial, no-derivatives, share-alike, missing attribution) in `get_license_report`
- Done: optional object and face detection (`detect_objects`): ONNX Runtime with YOLOX (Apache-2.0, 80 COCO categories) and YuNet (MIT, faces), installed by `npm run setup:detection` with pinned hashes; boxes stored as AI interpretations, visible ranges placed on the timeline, a detection sheet, and detected labels searchable with `search_video_content`
