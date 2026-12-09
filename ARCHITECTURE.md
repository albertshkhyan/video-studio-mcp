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
                         └──▶ packages/media-engine ──▶ ffmpeg / ffprobe (separate processes)
                                compile · render · analyse · validate
```

## Packages

| Package | Responsibility | Depends on |
|---|---|---|
| `project-schema` | The versioned `VideoProjectSpec` (Zod), tick/rational time maths, the effect catalog with declared capabilities | zod |
| `timeline` | Editing operations (add, split, trim, ripple, roll, slip, slide, move, speed, transitions, effects, keyframes, subtitles) and undo/redo stacks. Pure functions; no I/O. | project-schema |
| `core` | Config loading, `PathGuard`, safe subprocess runner, atomic file writes, JSON logger, `JobManager`, `ProjectStore` | project-schema, timeline |
| `media-engine` | FFmpeg wrapper, probing, the filter-graph compiler, rendering with encoder selection and fallback, measured analyses, export validation, frames/contact sheets/waveforms, subtitle formats | core, project-schema |
| `edit-planner` | Builds inspectable `EditPlan`s (currently remove-silence) and applies selected operations | project-schema, timeline |
| `apps/mcp-server` | MCP tools, resources and prompts; turns agent input (seconds, snake_case) into engine calls (ticks) | all of the above |

Modules from the target layout, such as the audio engine, subtitle engine and color engine, are added once they have real work to do. They are not created as empty packages.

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

1. A strategy (for now `remove_silence`) reads **measured** analysis results and produces an `EditPlan`. Each operation records its timeline range, a reason, a confidence score, its provenance (`measured`, `heuristic` or `ai_interpretation`) and the analysis segments it is based on.
2. `preview_edit_plan` can render the result from an in-memory copy.
3. `apply_edit_plan` applies all or selected operations as **one** undoable edit, and only if the project is still at the plan's `basedOnRevision`.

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

Results are stored per project with timestamps in source time, confidence scores and `provenance: "measured"`. Interpretations by AI models will be stored as `ai_interpretation` and never mixed with measurements.

## Jobs

`JobManager` runs renders and analyses with per-kind concurrency limits, progress and cancellation (SIGTERM, then SIGKILL). It writes every state change to disk. After a crash or restart, jobs that were running are reported as `interrupted` instead of vanishing. Tools wait up to `wait_seconds` and then return a `job_id` for polling.

## Extending

- **New effect:** add an entry to `EFFECT_CATALOG` with its parameters and required filters. Then implement its filter in `media-engine/src/compile.ts`. An effect with `status: "planned"` is refused, so it never renders as something else.
- **New plan strategy:** add a function in `edit-planner` that returns `EditPlan` operations backed by evidence. Then expose it through `create_edit_plan`.
- **New tool:** add it to the matching module in `apps/mcp-server/src/tools/`. Give it a strict Zod input schema, annotations and a description that states when to use it.
