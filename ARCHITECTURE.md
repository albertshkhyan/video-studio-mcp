# Architecture

video-studio-mcp keeps one canonical project per edit and treats every output as something derived from it. Agents change the project through small, validated operations. FFmpeg turns the project into pictures and sound.

```
 MCP client ──stdio──▶ apps/mcp-server ──▶ ProjectStore (JSON on disk, undo history)
                         │                    ▲
                         │   pure edits       │
                         ├──▶ packages/timeline (operations on VideoProject)
                         │
                         ├──▶ packages/edit-planner (plans → timeline operations)
                         │
                         ├──▶ packages/subtitle-engine (SRT/VTT/ASS, caption presets, segmentation)
                         │
                         ├──▶ integrations/whisper ──▶ whisper-cli   (optional, separate process)
                         ├──▶ integrations/piper   ──▶ piper         (optional, separate process)
                         │
                         └──▶ packages/media-engine ──▶ ffmpeg / ffprobe (separate processes)
                                compile · render · burn-in · analyse · validate
```

## Packages

| Package | Responsibility | Depends on |
|---|---|---|
| `project-schema` | The versioned `VideoProjectSpec` (Zod), tick/rational time maths, the effect catalog with declared capabilities | zod |
| `timeline` | Editing operations (add, split, trim, ripple, roll, slip, slide, move, speed, transitions, effects, keyframes, subtitles) and undo/redo stacks. Pure functions; no I/O. | project-schema |
| `core` | Config loading, `PathGuard`, safe subprocess runner, atomic file writes, JSON logger, `JobManager`, `ProjectStore` | project-schema, timeline |
| `subtitle-engine` | SRT/VTT parsing and writing, ASS writing (styles, word highlight, karaoke), caption presets, turning timed words into readable captions | project-schema |
| `media-engine` | FFmpeg wrapper, probing, the filter-graph compiler, rendering with encoder selection and fallback, caption burn-in, measured analyses, export validation, frames/contact sheets/waveforms | core, project-schema, subtitle-engine |
| `edit-planner` | Builds inspectable `EditPlan`s (remove silence, remove words, keep transcript segments) and applies selected operations | project-schema, timeline |
| `integrations/whisper` | Runs whisper.cpp on extracted 16 kHz audio and parses its JSON into transcripts (words, sentences, confidence) | core, media-engine |
| `integrations/piper` | Lists configured voices with their licences and synthesises speech with Piper, then sets pace and loudness with FFmpeg | core, media-engine |
| `apps/mcp-server` | MCP tools, resources and prompts; turns agent input (seconds, snake_case) into engine calls (ticks) | all of the above |

Modules from the target layout, such as the audio engine and color engine, are added once they have real work to do. They are not created as empty packages.

## Time

All timeline values are integer **ticks**: 705,600,000 per second, also known as flicks. This number divides evenly by the common frame rates (24, 25, 30, 48, 50, 60, 120, and the NTSC rates ×1000/1001) and audio rates (44.1, 48, 96 kHz).

- Frame rates and speeds are reduced rationals (`30000/1001`, `1/2`).
- Scaling uses BigInt with explicit rounding, so no floating-point drift builds up.
- Every edit snaps to the project frame grid.
- Agents see seconds. The server converts at the boundary.

## The project and edits

- A project is a JSON document validated by `VideoProjectSchema`. It contains assets (probed metadata, a sampled SHA-256 fingerprint and an online/missing/changed status), tracks (video, audio, subtitle) with clips or cues, and markers.
- `edit(project, fn)` runs an operation on a deep copy, sorts tracks, prunes transitions that are no longer valid (with a warning), and increments `revision`.
- `ProjectStore.mutate` serialises edits per project, validates the result, records the previous state in the undo history and writes atomically (temp file and rename).
- Undo and redo restore snapshots. A restore still gets a new revision, so a plan made earlier is detected as stale.
- Tools accept an optional `expected_revision` for optimistic locking.

## Edit plans

Automatic editing never changes the timeline directly.

1. A strategy reads its evidence and produces an `EditPlan`. `remove_silence` uses **measured** silence analyses. `remove_words` and `keep_segments` use transcripts, so their operations are `ai_interpretation` or `heuristic`, and confidence includes the recogniser's own. `snap_to_beats` produces `move_cut` operations instead of removals: each moves one cut with a roll edit onto the nearest reachable beat, after checking on a copy that both clips have the source media for it. Each operation records its timeline range, a reason, a confidence score, its provenance and the analysis or transcript segments it is based on.
2. `preview_edit_plan` can render the result from an in-memory copy.
3. `apply_edit_plan` applies all or selected operations as **one** undoable edit, and only if the project is still at the plan's `basedOnRevision`. Cut moves are applied first, then removals from the end of the timeline backwards, so earlier ranges stay valid.

## Rendering

`compileProject` turns a project, or a time range of it, into a single FFmpeg `filter_complex`.

- **Video:** a colour canvas is created. For each clip, the source is seeked with `-ss/-t`, then goes through speed (`setpts`), frame-rate conforming (`fps`), trim, transform (fit, crop, rotate, flip, scale), effects, and alpha fades/opacity. It is then shifted to its timeline position and composited with `overlay` (bottom track first).
- **Audio:** each clip is time-stretched with an `atempo` chain, resampled, given volume and keyframe envelopes, effects and fades. It is delayed to its timeline position with sample accuracy and mixed with `amix` (no normalisation). Optional loudness normalisation runs on the master.
- **Transitions:** dissolves use the source handles of both clips, so no intermediate files are rendered.

`renderProject` writes to a `.partial` file and renames it when finished. It picks VideoToolbox (or another hardware encoder) when available and retries on the CPU if that fails. It tags colour metadata and validates the result with ffprobe (codec, size, frame rate, constant frame rate, duration, audio).

## Analysis

Analyses run as background jobs. Each one is a deterministic FFmpeg measurement:

| Analysis | FFmpeg filter |
|---|---|
| Silence | `silencedetect` |
| Black frames | `blackdetect` |
| Scene cuts | `scdet` |
| Frozen frames | `freezedetect` |
| Loudness | `ebur128` |
| Beats | PCM decoded by FFmpeg; onsets and beat tracking in TypeScript |

Results are stored per project with timestamps in source time, confidence scores and `provenance: "measured"`. Interpretations by AI models will be stored as `ai_interpretation` and never mixed with measurements.

**Beats:**
1. FFmpeg decodes the audio to 22.05 kHz mono float PCM on a pipe.
2. A spectral-flux onset envelope is computed (1024-point FFT, 512 hop, frames centred on their time).
3. A tempo estimate comes from the autocorrelation of the smoothed envelope, with a log-Gaussian preference around 120 BPM. Alternatives (often half or double time) are kept in the summary.
4. A dynamic-programming beat tracker places the beats.
5. Each beat is stored as a point segment whose confidence is its relative strength.

**Audio QA** (`audio_quality_report`) decodes PCM once while `ebur128` runs on a side branch of the same FFmpeg process. It measures:
- sample peaks, RMS and DC offset
- clipping runs (3 or more samples at full scale)
- the noise floor: the 10th percentile of non-silent 50 ms windows
- silences
- integrated, short-term and range loudness, and true peak

It then turns the numbers into issues with severities and suggestions. For the timeline it first renders the mix to a temporary WAV. The thresholds are conventions, so the report says so.

## Colour

- **Measuring.** Frames are decoded to 256×144 RGB on a pipe. `colorStats` computes per-channel means, spreads and 0.5/99.5 % points, luma percentiles, crushed or clipped shares, saturation and the mean Cb/Cr lean.
- **Measuring a clip.** The project is copied in memory with only that clip, filling the frame. Other tracks, letterboxing and opacity therefore do not skew the numbers.
- **Correcting.** Auto correction and shot matching are per-channel linear maps (`out = a·in + b`), converted to `lift_gamma_gain` parameters (`gain = a + b`, `lift = b / gain`). They are written as one editable effect and then measured again.
- **Rendering.** `lift_gamma_gain` compiles to an exact `lutrgb` expression per channel.
- **Scopes** are FFmpeg's `histogram`, `waveform` (luma and parade) and `vectorscope` filters, tiled with the picture by `xstack`.
- **Before/after.** `render_before_after` renders the timeline twice, the second time with the clip's colour effects disabled in a copy.
- OpenColorIO: see [docs/color-management.md](docs/color-management.md).

## Speech, captions and narration

- **Transcripts** (`transcribe_audio`) are stored per project in source time, like analyses, with `provenance: "ai_interpretation"`. whisper.cpp's decoding windows are split into sentences (and at pauses of 1 s or more), so a segment is a useful unit to keep or cut. Filler words survive only with a biasing prompt, which `keep_fillers` adds.
- **Mapping to the timeline:** `sourceRangeToTimeline` finds every place a source range is visible through enabled clips (respecting speed). A word counts as present only if at least half of it is visible, because frame-snapped cuts leave slivers of removed words.
- **Captions** are ordinary cues on a subtitle track, with optional per-word timings and a `captionStyle`. `wordsToCues` breaks captions at sentence ends, pauses, the preset's line length and maximum duration, and balances two-line wrapping. Ripple edits move cues and their words, and drop words that were cut, so captions stay in sync without regenerating them.
- **Burn-in:** for tracks with `burnIn`, the renderer writes one ASS file per track (sized to the project, cues windowed to the render range) and adds FFmpeg's `ass` filter after compositing. Cue text is escaped so ASS override tags in transcripts cannot take effect. Without libass the render stops with a clear error instead of silently dropping captions.
- **Narration:** Piper reads text on stdin and writes a WAV file. FFmpeg then sets the pace (`atempo`, pitch kept) and loudness, and the result is imported as an asset with the voice licence recorded. Ducking writes ordinary volume keyframes, which stay editable.

## Jobs

`JobManager` runs renders and analyses with per-kind concurrency limits, progress and cancellation (SIGTERM, then SIGKILL). It writes every state change to disk. After a crash or restart, jobs that were running are reported as `interrupted` instead of vanishing. Tools wait up to `wait_seconds` and then return a `job_id` for polling.

## Extending

- **New effect:** add an entry to `EFFECT_CATALOG` with its parameters and required filters. Then implement its filter in `media-engine/src/compile.ts`. An effect with `status: "planned"` is refused, so it never renders as something else.
- **New plan strategy:** add a function in `edit-planner` that returns `EditPlan` operations backed by evidence. Then expose it through `create_edit_plan`.
- **New tool:** add it to the matching module in `apps/mcp-server/src/tools/`. Give it a strict Zod input schema, annotations and a description that states when to use it.
