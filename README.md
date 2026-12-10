<div align="center">

# 🎬 video-studio-mcp

### Give your AI agent a real video editor.

Tell Claude, Cursor or Codex what you want in plain English. It cuts, captions, colour-grades and renders your video on your own machine, and every edit stays reviewable and undoable.

[![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE)
[![Node.js 20.3+](https://img.shields.io/badge/node-%3E%3D20.3-339933?logo=node.js&logoColor=white)](package.json)
[![MCP server](https://img.shields.io/badge/MCP-server-7C3AED)](https://modelcontextprotocol.io)
[![Powered by FFmpeg](https://img.shields.io/badge/powered%20by-FFmpeg-007808?logo=ffmpeg&logoColor=white)](https://ffmpeg.org)
![122 tools](https://img.shields.io/badge/tools-122-orange)
![Local-first](https://img.shields.io/badge/cloud-none-success)

[See it in action](#-see-it-in-action) · [Quick start](#-quick-start) · [What it can do](#-what-your-agent-can-do) · [Studio](#-the-studio) · [CLI](#-command-line) · [Configuration](#configuration) · [Roadmap](ROADMAP.md)

</div>

---

> *"Import ~/Movies/interview.mov, cut every pause over half a second, add TikTok-style captions and export it for YouTube and Shorts."*

Your agent turns that into a **saved, multi-track project**. It shows you a cut list to approve, checks frames around the cuts, and hands back a validated export. Your source footage is never touched.

<p align="center">
  <img src="docs/media/studio.gif" alt="The browser studio: scrubbing through transitions, the agent applies a black-and-white effect over MCP and it appears live, then Undo in the studio reverts it" width="900">
  <br>
  <sub>The browser studio. The agent applies an effect over MCP, the change appears live, and Undo in the studio reverts it.</sub>
</p>

## 🎥 See it in action

These clips were edited and rendered with video-studio-mcp's own tools, from footage generated with FFmpeg.

<table>
  <tr>
    <td align="center" width="34%">
      <img src="docs/media/captions.gif" alt="Vertical short with big uppercase captions; the spoken word is highlighted in yellow" width="260"><br>
      <b>Captions from speech</b><br>
      <sub><code>transcribe_audio</code> → <code>generate_subtitles</code> with the <code>shorts</code> preset, burned in. Word timings come from whisper.cpp.</sub>
    </td>
    <td align="center">
      <img src="docs/media/reframe.gif" alt="A 16:9 clip of a moving ball next to its 9:16 reframe, where the crop pans to follow the ball" width="520"><br>
      <b>16:9 → 9:16 with a crop that follows the action</b><br>
      <sub><code>reframe_video</code> with <code>motion: "follow"</code>: motion is measured per column and the crop pans on eased keyframes. Both halves were rendered by the tool; the side-by-side layout was added with FFmpeg.</sub>
      <br><br>
      <img src="docs/media/transitions.gif" alt="Four shots joined by a circle reveal, a push and a zoom transition" width="520"><br>
      <b>Transitions</b><br>
      <sub><code>add_transition</code>: <code>circle_open</code>, <code>push_left</code> and <code>zoom</code>, rendered with the <code>gif</code> export preset.</sub>
    </td>
  </tr>
</table>

## Why video-studio-mcp?

Most AI video tools are either a cloud black box or a pile of one-off FFmpeg commands. video-studio-mcp gives an agent what a human editor has: a real timeline, measurements it can trust, and an undo button.

| | |
|---|---|
| 🛡️ **Non-destructive** | The agent edits a project, not your files. Sources are never modified, and every step can be undone, snapshotted and restored. |
| 🏠 **Local and free** | No accounts, no API keys, no uploads, no per-minute fees. FFmpeg does the work on your machine. Optional AI engines run locally too. |
| ✅ **You stay in charge** | Automatic edits such as silence removal, filler cuts, highlights and cutting to the beat arrive as **plans**. You review each cut, with its reason and confidence, before anything changes. |
| 🎯 **Frame-accurate** | Time is stored as integer ticks (705,600,000 per second), so 23.976 and 29.97 fps stay exact through every cut. |
| 👀 **The agent checks its work** | It renders frames to look at, runs quality checks and validates every export with ffprobe. |
| 🙅 **Honest by design** | Features it can't do on your machine are refused, not faked. Measurements and AI guesses are labelled separately. |

## ✨ Highlights

- **A real timeline.** Multi-track editing with trim, ripple, roll, slip and slide, speed changes and ramps, keyframes, masks, Ken Burns moves and motion tracking.
- **Edit by what is said.** Transcribe with whisper.cpp, search the transcript, cut filler words, tell speakers apart, and remove repeated takes.
- **Captions people watch.** Seven presets (YouTube, Shorts, Reels, TikTok, tutorial, documentary, product demo) with word highlighting or karaoke timing. Captions stay in sync after later cuts.
- **Narration.** Generate a voice-over with Piper, fit it to markers or shot changes, and duck the music under it automatically.
- **Sound and colour.** Loudness normalisation, audio cleanup and quality reports, plus auto or manual colour correction, shot matching, LUTs, scopes and before/after views.
- **Short-form ready.** Reframe landscape footage to 9:16, 4:5 or square with crops that follow the action, then export with presets for Shorts, Reels, TikTok and LinkedIn.
- **Fits your workflow.** OpenTimelineIO export and import to and from DaVinci Resolve, Kdenlive and Premiere. Transparent ProRes and WebM exports, PNG sequences and GIFs.
- **A browser studio.** Watch the agent edit live, scrub the timeline, approve plans and type instructions back to it.
- **Optional local AI.** Object and face detection (ONNX), on-screen text (OCR), scene descriptions and subtitle translation through a local Ollama. Nothing leaves your machine.
- **Production know-how built in.** 17 editing skills (storytelling, rhythm, sound design, colour, short-form, tutorials, QA and more) teach the agent how to cut well, not just how to call tools.

## 🚀 Quick start

You need **Node.js 20.3+** and **FFmpeg** (`brew install ffmpeg` on macOS).

```bash
git clone https://github.com/albertshkhyan/video-studio-mcp.git
cd video-studio-mcp
npm install && npm run build
cp video-studio.config.example.json video-studio.config.json   # set allowedRoots to your footage folders
```

**Using Claude Code or Cursor?** You're done: open the folder and the server is picked up automatically through [.mcp.json](.mcp.json) and [.cursor/mcp.json](.cursor/mcp.json).

**Using another MCP client?** Add this to its config:

```json
{
  "mcpServers": {
    "video-studio": {
      "command": "node",
      "args": ["/absolute/path/to/video-studio-mcp/apps/mcp-server/dist/index.js"],
      "env": { "VIDEO_STUDIO_ROOTS": "/Users/me/Movies:/Users/me/Projects/footage" }
    }
  }
}
```

Then ask your agent to `check_dependencies` to see which optional engines are ready.

### Things to try

- *"Tighten this talking-head video: remove silences and ums, then show me the plan."*
- *"Make a 30-second vertical highlight reel from this podcast with Reels captions."*
- *"Cut these clips to the beat of track.mp3."*
- *"Match the colour of camera B to camera A and show me before and after."*
- *"Write a narration for this product demo, sync it to the markers and duck the music."*
- *"Run a quality check and export a ProRes master plus a YouTube 4K version."*

## 🧭 How a session works

> *"Import ~/Movies/interview.mov, cut the pauses longer than half a second, and export it for YouTube."*

1. `create_project` → `import_media` → `create_track` → `add_clip`
2. `remove_silence` returns a **plan**: 23 cuts removing 1 min 42 s, each with a reason and a confidence score.
3. The agent shows you the plan and **waits for your approval**.
4. `apply_edit_plan`, then `render_frame` around a few cuts so the agent can look at them.
5. `render_video` with the `youtube_1080p` preset. The result includes an ffprobe validation report.

Changed your mind? `undo`.

## 🧰 What your agent can do

122 tools, grouped by area:

| Area | Tools |
|---|---|
| Projects | `create_project` `list_projects` `open_project` `inspect_project` `get_project_status` `save_project` (snapshot) `restore_snapshot` `duplicate_project` `delete_project` `undo` `redo` |
| Media | `import_media` `import_image_sequence` (numbered PNG/JPEG/TIFF/EXR/DPX frames, alpha kept) `inspect_media` `list_assets` `relink_asset` `set_asset_license` `remove_asset` `generate_proxy` `generate_thumbnails` `extract_frames` `generate_contact_sheet` `generate_waveform` `extract_audio` |
| Timeline | `get_timeline` `create_track` `update_track` `remove_track` `add_clip` `update_clip` `remove_clip` `split_clip` `trim_clip` (trim, ripple, roll, slip, slide) `move_clip` `ripple_delete` `set_clip_speed` `add_keyframe` `add_transition` `apply_effect` `update_effect` `remove_effect` `add_marker` `remove_marker` `update_subtitles` |
| Motion | `add_keyframe` (scale, position, opacity, volume; linear, hold and eased) `remove_keyframes` `animate_clip` (Ken Burns zooms and pans) `speed_ramp` `track_motion` (follow a region; another clip can move with it) |
| Analysis | `analyze_video` `detect_silence` `detect_scenes` `detect_black_frames` `detect_frozen_frames` `detect_blurry_frames` `detect_beats` `track_motion` `analyze_audio` `get_analysis` |
| AI analysis (optional) | `detect_objects` (objects and faces with boxes, local ONNX models) `detect_text` (OCR) `describe_scenes` (local vision model) `search_video_content` `generate_video_summary` (chapters, speech, shots, on-screen text; optional prose from a local model) `list_available_models` |
| Quality | `run_quality_check` (timeline checks, optional render or file checks, contact sheet, JSON and Markdown report) |
| Audio | `audio_quality_report` (asset, timeline mix or file) `enhance_audio` `normalize_audio` `mix_audio` `apply_audio_ducking` `generate_waveform` `extract_audio` |
| Colour | `analyze_colors` `apply_color_correction` (auto or manual) `match_color_grade` `apply_lut` `generate_color_scopes` `render_before_after` |
| Automatic editing | `suggest_cuts` (a read-only survey of pauses, fillers, repeated takes and bad frames) `create_edit_plan` (remove_silence, remove_words, keep_segments, snap_to_beats, jump_cuts, remove_repeated_takes, highlights) `remove_silence` `remove_fillers` `synchronize_to_music` `generate_highlights` `generate_edit_alternatives` `suggest_broll` `reframe_video` (fixed or following crops) `preview_edit_plan` `apply_edit_plan` `reject_edit_plan` `list_edit_plans` |
| Speech and captions | `transcribe_audio` `get_transcript` `search_transcript` `generate_subtitles` `apply_caption_style` `translate_subtitles` (local model) `remove_fillers` `detect_speakers` `rename_speakers` `list_voices` `generate_narration` `synchronize_narration` `apply_audio_ducking` |
| Rendering | `render_frame` `render_segment` (both use proxies when present) `preview_project` (whole timeline at low resolution with a storyboard) `render_video` `get_render_status` `cancel_render` `validate_export` `list_renderers` |
| Interchange | `export_timeline` (OpenTimelineIO, JSON, SRT, VTT, ASS) `import_timeline` (OpenTimelineIO from Resolve, Kdenlive, Premiere via adapters, or this studio) `export_project` / `import_project` (portable project packages with analyses, transcripts and optionally media) |
| Integrations | `import_artifacts` (renders from motion-graphics tools, Blender, 2D animation, with placement by time or marker) `build_demo_project` (Demo Pilot submissions: scenes, narration, captions, markers) `deliver_project` (video, subtitles, thumbnail, OTIO and `delivery.json` in one folder) |
| Studio | `open_studio` (the visual editor's address) `get_studio_requests` `respond_to_studio_request` (instructions the user typed in the studio) |
| System | `list_capabilities` `check_dependencies` `get_system_resources` `get_license_report` `get_diagnostics` |

The server also offers:

- **Resources:** projects, timelines, analysis results, transcripts, edit plans, the effect catalog, export presets, caption presets and the production skills, under `video-studio://…`.
- **Prompts:** `tighten_talking_head`, `rough_cut`, `caption_and_clean`, `narrate_outline`, `export_for_platform`, `quality_check`, `clean_up_audio`, `color_grade`, `cut_to_music` and `cut_down_recording`.

<details>
<summary><b>Effects, transitions, captions and export presets</b></summary>

**Production skills:** [skills/](skills/README.md) holds 17 skills for agents: editing, storytelling, composition, shot selection, rhythm, continuity, sound design, colour, short-form, product videos, tutorials, screen recordings, captions, accessibility, QA, export and licensing. Each has rules, worked examples with real tool calls, anti-patterns, and validation criteria marked as measured (a tool checks it) or review (someone has to look). They are served as `video-studio://skills/{name}` and can be linked into Claude Code as native skills. A test keeps every tool, parameter and preset they name in step with the code.

**Captions:** presets `youtube`, `shorts`, `reels`, `tiktok`, `tutorial`, `documentary` and `product_demo`, scaled to the project size, with word highlighting or karaoke timing. Captions are built through the current edit and keep word timings, so later cuts keep them in sync. Transcripts are stored as `ai_interpretation`, never as measurements.

**Video effects:** fade in/out, shape mask (rectangle or ellipse, soft edge), camera shake, exposure, colour adjust (brightness, contrast, saturation, gamma), colour temperature, colour balance (shadows/midtones/highlights), RGB curves (presets and custom points), lift/gamma/gain, 3D LUT, HDR-to-SDR tone mapping (HDR sources only; needs zimg), black and white, blur, sharpen, vignette, film grain, chromatic aberration, chroma key, denoise, stabilise.

**Audio effects:** fades, denoise, high-pass, low-pass, three-band equalizer, compressor, limiter, voice enhancement, channel tools (left/right only, mono mix, swap), pitch shift with optional formant preservation (needs FFmpeg with Rubber Band). Speed changes keep the pitch.

**Transitions:** cross dissolve (an audio crossfade on audio tracks), dip to black or white, wipes, slides and pushes in four directions, zoom through, circle open/close and radial wipe.

**Colour management:** see [docs/color-management.md](docs/color-management.md), including the OpenColorIO evaluation.

**Export presets:** YouTube 1080p and 4K, Shorts, Reels, TikTok, LinkedIn, product demo, cinematic trailer, educational, portfolio, ProRes master, WebM VP9, WAV, MP3, GIF (palette-optimised loop), PNG sequence, and transparent video (ProRes 4444 or VP9 WebM with alpha: the parts of the canvas no clip covers stay clear, for overlays in other editors).

**OpenTimelineIO:** exports write the long-standing OTIO schemas every adapter reads (checked by loading the files with OpenTimelineIO 0.18.1, which is not a dependency). Other editors see tracks, cuts, gaps, speed changes, dissolves and markers; transforms, effects, keyframes, subtitle tracks and exact transition types travel in `metadata.video_studio`, so a round trip through this studio is lossless. On import, anything without an equivalent (nested stacks, reverse or freeze speed, other editors' effects, missing or remote media) is listed in the warnings, never approximated.

**Integrations:** other tools hand over renders through documented JSON files, not live connections, and none of them is needed for anything else. See [docs/integrations.md](docs/integrations.md) for the artifact manifest, the Demo Pilot submission and the delivery manifest. JSON Schemas are in `packages/integration-sdk/schemas` and examples in `examples/integrations`.

</details>

## 🖥️ The studio

`apps/studio` is a visual editor in the browser: a media library, source and program monitors, a multi-track timeline (drag to move, trim edges with ripple, roll, slip and slide, snapping, zoom, waveforms and thumbnails), an inspector for clips, tracks and media, the effects and transitions catalogue, colour controls, an audio mixer, a subtitle editor, history with snapshots, and a render queue. Its assistant panel shows edit plans to preview and approve or reject, analysis results with measured and AI-made findings kept apart, transcript search, before and after frames, and a live log of every tool call, the agent's and yours.

Ask the agent to run `open_studio`, or run `npx video-studio studio`, and open the address it prints. The studio is a view and a remote control: every change is a call to the same tools the agent uses, checked and undoable the same way, and frames and playback are rendered by the server. Edits made by the agent appear as they happen. Text typed in the assistant panel goes to the agent, which reads it with `get_studio_requests` and answers with `respond_to_studio_request`.

The studio listens on 127.0.0.1 only, and only after `open_studio`. The address carries a random token, new each time the server starts, that the browser exchanges for a session cookie; see [SECURITY.md](SECURITY.md). `npm run build` builds it; `npm run dev:studio` runs it with hot reload against a server whose studio address is in `VIDEO_STUDIO_URL`.

## ⌨️ Command line

`video-studio` (in `apps/cli`) starts the same server and calls its tools, for scripts and CI. It contains no editing logic of its own.

```bash
npx video-studio tools                                  # list the tools
npx video-studio describe render_video                  # a tool's input schema
npx video-studio call inspect_media '{"path":"/Users/me/Movies/a.mov"}'
npx video-studio render proj_ab12cd34ef56 --preset youtube_1080p --out out/final.mp4
npx video-studio demo submission.json --deliver out/demo
npx video-studio artifacts proj_ab12cd34ef56 renders/artifacts.json
npx video-studio import-otio edit.otio --name "From Resolve"
npx video-studio export-otio proj_ab12cd34ef56 --out out/edit.otio
npx video-studio studio --project proj_ab12cd34ef56     # open the visual studio; Ctrl-C stops it
```

Jobs are followed until they finish; Ctrl-C cancels them. `--no-wait` returns the job id instead. Settings come from the same config file and environment variables as the server. Exit codes: 0 success, 1 tool error, 2 usage error.

## 🔌 Optional engines

Each one switches on more tools. `list_capabilities` (section `speech`) and `check_dependencies` show what works on your machine.

| Unlocks | Install |
|---|---|
| **Burned-in captions** | An FFmpeg built with libass. Homebrew's plain `ffmpeg` lacks it; `brew install ffmpeg-full` has it (point `ffmpegPath`/`ffprobePath` at `/opt/homebrew/opt/ffmpeg-full/bin/`). Without it, captions still export as SRT, VTT and ASS. |
| **Transcription** | [whisper.cpp](https://github.com/ggml-org/whisper.cpp) (`brew install whisper-cpp`) and a ggml model, e.g. `ggml-base.en.bin` or `ggml-small.bin`. |
| **Narration** | [Piper](https://github.com/OHF-Voice/piper1-gpl) (`pip install piper-tts`) and voice models (`.onnx` + `.onnx.json`). Check each voice's licence on its model card and record it in the config. |
| **Who speaks when** | [sherpa-onnx](https://github.com/k2-fsa/sherpa-onnx) (Apache-2.0): a prebuilt release's `bin/sherpa-onnx-offline-speaker-diarization`, plus [pyannote segmentation-3.0](https://huggingface.co/pyannote/segmentation-3.0) (MIT) and a speaker-embedding model such as WeSpeaker ResNet34 trained on VoxCeleb (CC-BY-4.0; give attribution). Record each model's licence in the config. Avoid models with non-commercial licences (for example reverb-diarization); the server warns when a recorded licence says so. |
| **Objects and faces** | `npm run setup:detection` installs [ONNX Runtime for Node](https://github.com/microsoft/onnxruntime) (MIT, about 300 MB, into the data folder, not into the project), downloads [YOLOX-S](https://github.com/Megvii-BaseDetection/YOLOX) (Apache-2.0; 80 COCO categories) and [YuNet](https://github.com/opencv/opencv_zoo/tree/main/models/face_detection_yunet) (MIT; faces), checks each file against a pinned SHA-256, and prints the `engines.detection` settings to add. `--object-model nano` picks the smaller, less accurate YOLOX-Nano; `--no-faces` skips YuNet. |
| **On-screen text (OCR)** | [Tesseract](https://github.com/tesseract-ocr/tesseract) (`brew install tesseract`, Apache-2.0). |
| **Scene descriptions and subtitle translation** | [Ollama](https://github.com/ollama/ollama) (MIT) running locally, with a vision model and a text model you choose. Off by default; turn it on in the config and record each model's licence. Model licences differ: Qwen3 models are Apache-2.0, Gemma models use the Gemma Terms of Use, which restrict some uses. Frames and text are only sent to a loopback address. |

## Configuration

The server only reads and writes inside the folders you allow. Settings come from `video-studio.config.json`. The server looks for it in three places and uses the first it finds:

1. the path in `$VIDEO_STUDIO_CONFIG`
2. `./video-studio.config.json` (in the server's working folder)
3. `~/.config/video-studio/config.json`

Environment variables override individual settings. Relative paths in the config file are resolved from the config file's folder, and `~` means your home folder.

<details>
<summary><b>All settings</b></summary>

| Setting | Env override | Default | Meaning |
|---|---|---|---|
| `allowedRoots` | `VIDEO_STUDIO_ROOTS` (`:`-separated; `;` on Windows) | current folder | Folders media may be read from and exports written to |
| `dataDir` | `VIDEO_STUDIO_DATA_DIR` | `~/.video-studio` | Projects, history, analyses, plans, renders |
| `ffmpegPath` / `ffprobePath` | `VIDEO_STUDIO_FFMPEG` / `VIDEO_STUDIO_FFPROBE` | `ffmpeg` / `ffprobe` | Executables |
| `hardwareAcceleration` | `VIDEO_STUDIO_HWACCEL` | `auto` | `auto` uses VideoToolbox when present, with CPU fallback; `off` forces CPU |
| `limits.*` | | see example | Timeouts, concurrent jobs, import size limit, FFmpeg threads |
| `preview.maxHeight` | | `540` | Height of preview frames |
| `preview.cacheMb` | | `4096` | Size of the render cache in `<dataDir>/cache/render` (least recently used entries go first); `0` turns caching and chunked previews off |
| `preview.chunkSeconds` | | `10` | Length of preview chunks; only chunks whose content changed are rendered again |
| `limits.maxConcurrentMediaJobs` | | `2` | Proxy, import and other media jobs run at the same time |
| `history.limit` | | `100` | Undo steps kept per project |
| `logLevel` | `VIDEO_STUDIO_LOG_LEVEL` | `info` | Logs go to stderr as JSON lines |
| `engines.whisper.path` / `.model` | `VIDEO_STUDIO_WHISPER` / `VIDEO_STUDIO_WHISPER_MODEL` | `whisper-cli` / none | whisper.cpp binary and ggml model; transcription is off without a model |
| `engines.whisper.language` / `.threads` | | `auto` / `4` | Default spoken language and CPU threads |
| `engines.piper.path` | `VIDEO_STUDIO_PIPER` | `piper` | Piper binary |
| `engines.piper.voices` | | `[]` | `{ id, model, license, attribution?, language? }` per voice; the licence is recorded on every narration asset |
| `engines.diarization.path` | `VIDEO_STUDIO_DIARIZATION` | `sherpa-onnx-offline-speaker-diarization` | sherpa-onnx diarization binary |
| `engines.diarization.segmentationModel` / `.embeddingModel` | | none | `{ path, license, attribution? }` each; `detect_speakers` is off until both are set |
| `engines.diarization.threads` / `.timeoutMs` | | `2` / 2 hours | CPU threads per model and the time limit of one run |
| `engines.detection.runtimeDir` | | `<dataDir>/runtime` | Folder whose `node_modules` holds onnxruntime-node |
| `engines.detection.objectModel` / `.faceModel` | | none | `{ path, license, attribution? }`: a YOLOX ONNX export and YuNet; `detect_objects` finds what has a model |
| `engines.detection.threads` | | `2` | CPU threads per model |
| `engines.tesseract.path` / `.languages` | `VIDEO_STUDIO_TESSERACT` | `tesseract` / `eng` | OCR binary and languages (`eng+deu`) |
| `engines.ollama.enabled` / `.url` | | `false` / `http://127.0.0.1:11434` | Local Ollama server; must be a loopback address or it stays off |
| `engines.ollama.visionModel` / `.textModel` | | none | `{ name, license }` for `describe_scenes` and `translate_subtitles` |
| `studio.port` | `VIDEO_STUDIO_STUDIO_PORT` | `0` (any free port) | Loopback port of the visual studio; it only listens after `open_studio` |
| `studio.staticDir` | | `apps/studio/dist` | Folder with the built studio |

</details>

## 🧪 Tested against real FFmpeg

Every area has a smoke test that starts the real server over stdio and drives it through an MCP client, on clips generated with FFmpeg.

```bash
npm test             # unit + engine integration tests
npm run fixtures     # generate test media into fixtures/generated
npm run smoke        # build, start the server over stdio, run 61 tool calls
npm run smoke:speech # transcription, filler cuts, captions (with burn-in), narration, narration timing, ducking
npm run smoke:speakers # speaker diarization, renaming, speaker-labelled transcripts and captions
npm run smoke:detection # object and face detection (contract always; real models after setup:detection)
npm run smoke:audio-color # beats and cutting to music, audio QA, audio effects, colour correction, matching, scopes
npm run smoke:editing # quality checks, plan strategies, reframing, optional OCR and local models
npm run smoke:motion  # transitions, keyframes, masks, Ken Burns, speed ramps, tracking, following reframes (frames are measured)
npm run smoke:interchange # GIF, PNG sequence and transparent exports, proxies, image sequences, OpenTimelineIO round trip
npm run smoke:integrations # artifact manifests, a Demo Pilot submission built and delivered, the CLI
npm run bench        # timings on generated 1080p media, or on your own files with --media a.mp4,b.mov
```

`smoke:speech` needs whisper.cpp with a model and macOS `say` (to make a speech clip); it skips otherwise. Piper is replaced by a stub there, so it checks the narration contract, not voice quality. `smoke:speakers` uses the real sherpa-onnx engine when `VIDEO_STUDIO_DIARIZATION`, `VIDEO_STUDIO_DIARIZATION_SEGMENTATION` and `VIDEO_STUDIO_DIARIZATION_EMBEDDING` (or `engines.diarization` in the local config) are set, and a stub with the same command-line contract otherwise.

## 📍 Status

**0.6, "Complete toolset and production readiness".** The core editing, analysis, planning and export pipeline works end to end.

- **0.2:** transcription, captions and narration
- **0.3:** the audio and colour studio
- **0.4:** quality checks, smarter automatic edits and optional local AI analysis
- **0.5:** the browser studio, OpenTimelineIO interchange, proxies, integration contracts, a command line and optional speaker diarization
- **0.6:** loudness normalisation and mixing, cut suggestions, fast previews, project packages, video summaries, a render cache with incremental previews, 17 production skills, licence tracking per asset, and optional object and face detection

See the [roadmap](ROADMAP.md) for what's next.

## 🏗️ Repository layout

```
apps/mcp-server        MCP server (tools, resources, prompts)
apps/cli               `video-studio` command: a thin MCP client of the server
apps/studio            Visual studio (React, Vite): a view over the server's tools, no editing logic
packages/project-schema  Versioned project format (Zod), time maths, effect catalog
packages/timeline        Editing operations, undo/redo (pure functions, no I/O)
packages/core            Config, path guard, safe subprocesses, jobs, project store
packages/subtitle-engine Subtitle formats (SRT, VTT, ASS), caption presets, word-to-caption segmentation
packages/media-engine    FFmpeg: probe, filter-graph compiler, render, burn-in, analysis, validation
packages/edit-planner    Edit plans (silence, words, transcript segments, beats, jump cuts, retakes, highlights), B-roll suggestions, reframing maths
packages/visual-qa       Quality checks of timelines and rendered files, reports
packages/exporters       OpenTimelineIO export and import (pure functions, untrusted input checked)
packages/integration-sdk Integration contracts (artifact manifest, Demo Pilot submission, delivery), JSON Schemas, demo planning
packages/ai-analysis     Engine-independent AI analysis: OCR merging, prompts and answer checks, content search
integrations/whisper     whisper.cpp adapter (transcription)
integrations/piper       Piper adapter (narration)
integrations/tesseract   Tesseract adapter (OCR)
integrations/sherpa-onnx sherpa-onnx adapter (speaker diarization)
integrations/onnx-detect  Object and face detection through ONNX Runtime (YOLOX, YuNet decoding)
integrations/ollama      Local Ollama client (loopback only)
scripts/                 Fixture and JSON Schema generators
tests/                   Engine integration tests against real FFmpeg, skills checks
examples/integrations    Example artifact manifest and Demo Pilot submission
docs/                    Design notes (colour management, integration contracts)
skills/                  Production skills for agents (SKILL.md each), also served as MCP resources
```

See [ARCHITECTURE.md](ARCHITECTURE.md) for the design, [SECURITY.md](SECURITY.md) for the threat model, and [THIRD_PARTY_LICENSES.md](THIRD_PARTY_LICENSES.md) for licensing.

## 🤝 Contributing

Issues and pull requests are welcome. Run `npm test` and the relevant `npm run smoke:*` before opening a PR. If you add a tool, keep the [skills](skills/README.md) in step: a test checks every tool, parameter and preset they name.

If video-studio-mcp saves you an afternoon in a video editor, a ⭐ helps others find it.

## License

Apache-2.0. FFmpeg is not bundled; it runs as a separate program under its own licence (see [THIRD_PARTY_LICENSES.md](THIRD_PARTY_LICENSES.md)).
