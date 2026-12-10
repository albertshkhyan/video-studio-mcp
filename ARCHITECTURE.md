# Architecture

video-studio-mcp keeps one canonical project per edit and treats every output as something derived from it. Agents change the project through small, validated operations. FFmpeg turns the project into pictures and sound.

```
 MCP client ──stdio──▶ apps/mcp-server ──▶ ProjectStore (JSON on disk, undo history)
 apps/cli ─────stdio──▶ (same server, spawned as a child process)
 apps/studio ──HTTP on 127.0.0.1──▶ (same server: ToolRegistry, StudioHub, store and job events)
                         │                    ▲
                         │   pure edits       │
                         ├──▶ packages/timeline (operations on VideoProject)
                         │
                         ├──▶ packages/edit-planner (plans → timeline operations)
                         │
                         ├──▶ packages/subtitle-engine (SRT/VTT/ASS, caption presets, segmentation)
                         │
                         ├──▶ packages/visual-qa (timeline and rendered-file checks, reports)
                         ├──▶ packages/ai-analysis (OCR merging, prompts, answer checks, search)
                         ├──▶ packages/exporters (OpenTimelineIO in and out)
                         ├──▶ packages/integration-sdk (artifact, Demo Pilot and delivery contracts)
                         │
                         ├──▶ integrations/whisper   ──▶ whisper-cli  (optional, separate process)
                         ├──▶ integrations/piper     ──▶ piper        (optional, separate process)
                         ├──▶ integrations/tesseract ──▶ tesseract    (optional, separate process)
                         ├──▶ integrations/sherpa-onnx ─▶ sherpa-onnx-offline-speaker-diarization (optional, separate process)
                         ├──▶ integrations/ollama    ──▶ Ollama HTTP on 127.0.0.1 (optional, off by default)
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
| `edit-planner` | Builds inspectable `EditPlan`s (remove silence, remove words, keep transcript segments, snap to beats, jump cuts, repeated takes, highlights), B-roll suggestions and reframing maths, and applies selected operations | project-schema, timeline |
| `visual-qa` | Deterministic checks of a timeline and of a rendered file, and the JSON/Markdown report | core, media-engine, project-schema, timeline |
| `exporters` | OpenTimelineIO: `toOtio` writes a project; `parseOtio` reads an untrusted document (sizes capped, every field checked) and `buildTimeline` turns it into tracks, reporting what has no equivalent. Pure functions; media is resolved by the caller | project-schema, timeline |
| `integration-sdk` | The file contracts other tools use (artifact manifest, Demo Pilot submission, delivery manifest) as Zod schemas and generated JSON Schemas, plus the pure parts of using them: demo scene planning (lengths, held frames, caption chunks, markers) and placement resolution. Producers can depend on it alone | zod |
| `ai-analysis` | Engine-independent AI analysis: merging OCR samples into segments, prompts and checks for model answers, lexical content search, assigning speaker turns to transcript words | none |
| `integrations/tesseract` | Runs Tesseract on extracted frames and parses its TSV into lines with confidence | core |
| `integrations/ollama` | Minimal client for a local Ollama server: loopback only, size-capped answers, JSON output | core |
| `integrations/whisper` | Runs whisper.cpp on extracted 16 kHz audio and parses its JSON into transcripts (words, sentences, confidence) | core, media-engine |
| `integrations/sherpa-onnx` | Runs sherpa-onnx speaker diarization on extracted 16 kHz mono audio and parses its turns (start, end, speaker, confidence) | core, media-engine |
| `integrations/piper` | Lists configured voices with their licences and synthesises speech with Piper, then sets pace and loudness with FFmpeg | core, media-engine |
| `apps/mcp-server` | MCP tools, resources and prompts; turns agent input (seconds, snake_case) into engine calls (ticks) | all of the above |
| `apps/studio` | The visual studio: React 19 views and a Zustand store of server state. Every edit is a tool call; frames, playback, waveforms and thumbnails come from the server. No editing logic | react, react-dom, zustand (Vite to build) |
| `apps/cli` | The `video-studio` command: spawns the server over stdio and calls its tools, following jobs to the end. No editing logic | @modelcontextprotocol/client, video-studio-mcp |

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
- Undo and redo restore snapshots. A restore still gets a new revision; plans compare a content fingerprint as well, so a plan made for the restored state stays valid and a plan made for anything else is stale.
- Tools accept an optional `expected_revision` for optimistic locking.

## Edit plans

Automatic editing never changes the timeline directly.

1. A strategy reads its evidence and produces an `EditPlan`. `remove_silence` uses **measured** silence analyses. `remove_words` and `keep_segments` use transcripts, so their operations are `ai_interpretation` or `heuristic`, and confidence includes the recogniser's own. `snap_to_beats` produces `move_cut` operations instead of removals: each moves one cut with a roll edit onto the nearest reachable beat, after checking on a copy that both clips have the source media for it. Each operation records its timeline range, a reason, a confidence score, its provenance and the analysis or transcript segments it is based on.
2. `preview_edit_plan` can render the result from an in-memory copy.
3. `apply_edit_plan` applies all or selected operations as **one** undoable edit, and only if the project is still at the plan's `basedOnRevision` or has the same content (`basedOnFingerprint`, FNV-1a over settings, assets, tracks and markers). Cut moves are applied first, then removals from the end of the timeline backwards, so earlier ranges stay valid.

## Rendering

`compileProject` turns a project, or a time range of it, into a single FFmpeg `filter_complex`.

- **Video:** a colour canvas is created. For each clip, the source is seeked with `-ss/-t`, then goes through speed (`setpts`), frame-rate conforming (`fps`), trim, crop/flip/quarter turns, and a scale to an exact size computed by `fittedSize` (the tools use the same function, so the sizes they report are what is drawn). Then come shape masks, effects, alpha fades, the incoming transition, animated scale, opacity, the shift to its timeline position, and `overlay` onto the canvas (bottom track first).
- **Audio:** each clip is time-stretched with an `atempo` chain, resampled, given volume and keyframe envelopes, effects and fades. It is delayed to its timeline position with sample accuracy and mixed with `amix` (no normalisation). Optional loudness normalisation runs on the master.
- **Transitions:** every transition except the dips plays the previous clip's source handle under the start of the next clip (the "tail"), and audio crossfades over it. The incoming clip is on top: a dissolve fades its alpha in; wipes, slides, circles and the radial wipe are `xfade` from a fully transparent frame into the clip, which turns xfade's pattern into an alpha reveal; pushes move both clips with eased `overlay` x/y expressions; zoom scales both with `eval=frame`. Dips fade each side to a colour. No intermediate files are rendered.
- **Animation:** keyframes compile to FFmpeg expressions: scale through `scale` with per-frame evaluation, offsets through `overlay` x/y on the canvas clock, volume through `volume` with `eval=frame`. Interpolation is linear, hold or eased (quadratic in/out, smoothstep in-out). FFmpeg's `colorchannelmixer` cannot take a time expression, so opacity keyframes are sampled per frame into a `sendcmd` script. Camera shake adds two sines per axis to the overlay position. Masks are drawn once with `geq` at the clip's fitted size, looped, and multiplied into the alpha channel.
- **Speed ramps** are a run of constant-speed clips (`speed_ramp`), not a continuous time curve, so every piece stays an ordinary editable clip.

`renderProject` writes to a `.partial` file and renames it when finished. It picks VideoToolbox (or another hardware encoder) when available and retries on the CPU if that fails. It tags colour metadata and validates the result with ffprobe (codec, size, frame rate, constant frame rate, duration, audio).

**Strategies added in 0.4:**
- `jump_cuts` removes pauses between words (transcript word timings), keeping a short breath at each cut. A pause the silence analysis confirms as quiet gets more confidence; untranscribed assets fall back to their silence analysis.
- `remove_repeated_takes` splits transcripts into sentences and compares each with the next few (longest common subsequence of words, fillers ignored). When most of a sentence is said again soon after, it removes the earlier attempt and what was said in between, keeping the last take.
- `highlights` scores moments (sentences when there is a transcript, otherwise shots or slices) from measured features (silent share, black/frozen/blurry share, scene-cut rate) and transcript features (keyword hits, words per second). It keeps the best moments in timeline order up to the target length; moments under 60 % of the best score never pad a cut past half the target. The plan's removals are everything else.
- `suggestBroll` finds shots without a cut longer than a threshold and ranks imported assets by file-name words said nearby. It is a suggestion list, not a plan.

## Reframing

`reframe_video` duplicates the project, sets a narrower canvas (the source height becomes the width), and gives every full-frame clip one crop per shot:
1. Shots come from scene cuts (detected on the copy). Cuts closer than `min_shot_seconds` are ignored.
2. Three times per shot are decoded to 160-pixel-wide greyscale pairs 0.2 s apart. Per column, detail (gradient energy) and motion (frame difference above a noise threshold) are summed, with motion weighted more when present.
3. The crop window with the most of that weight wins, re-centred on what it holds; if leaving the centre gains less than `min_gain`, the crop stays centred.
4. The crop becomes `fit: cover` plus `offsetX`, clamped so the picture always covers the canvas. Clips are split at the shot boundaries.
Overlays (scaled or offset clips), rotated, animated and locked clips are listed and left alone. A crop map (source frames with the kept window outlined) is returned for review.

With `motion: "follow"` the interest is measured every `follow_interval` seconds of each shot, smoothed, limited to 0.3 of the width per second, and written as eased `offset_x` keyframes (simplified to within 4 px). A shot whose interest moves less than 4 % of the width keeps one crop.

## Motion tracking

`track_motion` converts the box the agent gives in canvas pixels to source pixels through the clip's transform (`canvasToSource`), decodes the clip's source range to greyscale at a size where the box is about 40 pixels across, and follows it forward and backward from the given time. Each frame is searched around the last position by normalised cross-correlation, refined to sub-pixel with a parabola fit, and the template adapts slowly while the match is above 0.8. Below `min_confidence` it stops and reports where, instead of guessing. The samples are stored as a `motion_track` analysis (boxes in source pixels; measured). An attached clip gets `offset_x`/`offset_y` keyframes from the tracked centre mapped back to the canvas (`sourceToCanvas`), simplified to within 0.75 px.

## Interchange

**OpenTimelineIO.** `export_timeline` with `otio` writes Timeline.1 / Stack.1 / Track.1 / Clip.1 / Gap.1 / Transition.1 / ExternalReference.1 / LinearTimeWarp.1 / Marker.2, the versions every OTIO release reads (newer releases upgrade them on load; checked with OpenTimelineIO 0.18.1). Times are written at the timeline rate, source in-points at the media's rate, at full double precision so they read back to the same tick. The model's transitions start at the cut and play the outgoing clip's tail, so they are written with `in_offset` 0 and `out_offset` = duration; dips straddle the cut (half each side). Sound of clips on video tracks is also written as an audio track, as other editors expect; on re-import that copy is recognised and skipped. Everything OTIO has no field for travels in `metadata.video_studio` (whole clips, track flags and order, project settings, subtitle tracks), so a round trip is lossless.

`import_timeline` always makes a new project. Media URLs become paths (relative ones against the .otio file's folder; other schemes are refused, as network access is off), go through the path guard and are probed like `import_media`. A dissolve with an `in_offset` is turned into this model by moving the cut earlier by that amount, which keeps the blend in the same place; when the incoming clip has no media for that, the transition is shortened and the warning says by how much. Nested stacks, reverse or freeze speeds, other editors' effects, unknown transitions and unusable media become gaps or are left out, each with a warning; nothing is approximated. Video clips from other editors carry picture only, because those editors put sound on audio tracks.

**Image sequences.** `import_image_sequence` takes the first frame, counts the following numbers in the same folder (each through the path guard, no links out of the folder) and stops at the first missing one, reporting a gap if later frames exist. FFmpeg reads them with the image2 demuxer from an exact pattern in which every literal `%` is escaped, then writes a lossless FFV1 Matroska file in the project folder, keeping alpha. The asset records where it came from (`derivedFrom`).

**Proxies.** `generate_proxy` writes H.264 copies at a chosen height with every frame kept and the same length and audio, so timings match. `render_frame` and `render_segment` read a proxy when its file exists and it is at least about as tall as the preview; crops are scaled to the proxy's size. `render_video` and every measurement read the originals. Relinking drops the proxy; assets with transparency get none, as H.264 would lose it.

**Transparency.** With `alpha` set (ProRes 4444 in MOV/MKV, VP9 in WebM/MKV, PNG sequences) the canvas starts transparent and stays so wherever no clip covers it. FFmpeg's own VP8/VP9 decoders drop WebM alpha, so assets whose probe reports alpha (`alpha_mode`) are decoded with libvpx. GIFs use a two-pass palette (`palettegen` on frame differences, `paletteuse` with Bayer dithering) at rates GIF can time exactly.

## Integrations

Specialised tools (motion graphics, Blender, 2D animation, Demo Pilot) stay separate programs. They exchange files described by versioned JSON contracts in `packages/integration-sdk`; the full reference is [docs/integrations.md](docs/integrations.md). Video Studio never calls them, and nothing in the core needs them.

- **`import_artifacts`** reads an artifact manifest (size-capped, schema-checked), imports each item like `import_media` or `import_image_sequence` with its licence and an `origin` (producer, item id, role, the editable source project), and optionally places it. A placement anchors to seconds or to a timeline marker, so a graphic follows an edit point; the default track depends on the role. Failures are per item.
- **`build_demo_project`** turns a Demo Pilot submission into a new project in one job. `planDemo` (pure) decides scenes from the storyboard, else feature ranges, else whole media; narration is spoken first (Piper, if a licensed voice is configured) so each scene can be lengthened to fit it, with a held last frame for recordings. One `mutate` then builds the Demo, Narration, Captions and Titles tracks, transitions, markers for features and interactions, and the motion graphics, so the build is one undo step.
- **`deliver_project`** renders, validates with ffprobe, writes SRT/VTT, a thumbnail and the OTIO timeline into a new folder, and lists everything in `delivery.json`, itself checked against `DeliveryManifestSchema` before it is written.

## Studio

The studio is a second way into the same tools, not a second editor.

- **One set of tools.** `createServerFactory` registers every tool module on each MCP connection through `instrumented`, which logs each call to the `StudioHub` as `agent`. `DashboardController` builds a `ToolRegistry` from the same modules: it records each tool's input schema and handler instead of serving MCP, and `call()` validates the input with that schema and runs the handler, logging the call as `studio`. The validation, path checks, revision checks, undo history and job handling are the tools' own.
- **Events.** `ProjectStore` and `JobManager` emit change events (project revisions, plans, analyses, transcripts, job progress at most every 250 ms). The HTTP server forwards them, with the hub's activity and requests, as Server-Sent Events. The browser refetches what changed, so agent edits show up within a moment and concurrent edits fail with a revision conflict instead of overwriting each other.
- **Frontend.** The store holds server views (`get_timeline`, `list_assets`, `get_project_status`) and UI state only: selection, playhead, zoom, open panels. A drag in the timeline is turned into one tool call (`move_clip`, `trim_clip` with its mode, `add_clip`) on release, with `expected_revision`. The program monitor shows `render_frame` stills and plays `render_segment` chunks; the source monitor plays the original or its proxy through `/api/file`.
- **Requests.** Text typed in the assistant panel is stored in `dataDir/studio/requests.json` (control characters stripped, 4000 characters at most). The agent reads it with `get_studio_requests`, treating it as the user's words, and answers with `respond_to_studio_request`.
- **HTTP.** `node:http` on 127.0.0.1, started by `open_studio`. The security checks are listed in [SECURITY.md](SECURITY.md).

## Packages, previews and summaries

- **Project packages** (`export_project`, `import_project`, apps/mcp-server `packaging.ts`): a new folder with `video-studio-package.json` (format `video_studio.package` v1), `project.json`, analyses, transcripts, `timeline.otio` and optionally `media/`. Media the studio made itself is copied by default; other media is referenced by original path, size and fingerprint. On import the manifest is checked against a strict schema, every listed file must be a plain relative path that resolves inside the package and stays under a size cap, and the project is validated before anything is created. Packaged media is copied into the new project; referenced media is used only if it is inside the allowed folders, otherwise the asset is marked missing (pointing at a path that does not exist) until `relink_asset`. Proxies, renders and undo history are not packaged.
- **`preview_project`** renders the whole timeline through the same filter graph as an export at a reduced height (proxies where usable), then takes a contact sheet of the preview as a storyboard.
- **`suggest_cuts`** runs the planner's pure strategies (remove_silence, remove_words, remove_repeated_takes) in memory and adds black, frozen and blurry stretches mapped to the timeline; nothing is stored except silence analyses it had to run.
- **`generate_video_summary`**: `buildOutline` (ai-analysis, pure) splits the video into chapters at scene cuts and long pauses (minimum length grows until the chapter cap holds) and fills each from transcripts, speakers, on-screen text and descriptions; shots, silence and problem stretches are measured. With `narrative`, a local text model writes prose and chapter titles from the outline only, stored nowhere and labelled `ai_interpretation`.
- **`list_renderers`** reports the FFmpeg renderer (codec to encoder table `VIDEO_CODEC_ENCODERS`, hardware encoders, features) and MLT as evaluated but not used.

## Render cache and incremental previews

**Cache keys.** `renderKey` (media-engine `cache.ts`) hashes with SHA-256 everything that decides the output: the compiled `filter_complex`, the input arguments (paths and seeks), each input's fingerprint, size and modification time, burn-in subtitle files by content (not by path), the output arguments and the FFmpeg version. Two renders with the same key produce the same bytes, so a hit is copied instead of rendered. `RenderCache` stores entries as `<key>.<ext>` in `<dataDir>/cache/render`, writes through a temporary file and a rename, refreshes an entry's modification time on every hit, and removes the least recently used entries once the total passes `preview.cacheMb`. Keys and extensions are validated, so no caller can turn a key into a path. Every render first re-checks its assets on disk (size and modification time, then the sampled fingerprint) and refuses changed or missing ones, so a file replaced in place cannot be served from a stale entry. Proxies get a new file name each time they are made. The cache holds only renders and can be deleted at any time.

**Frames.** `render_frame`, colour previews and scopes look up a frame before rendering it and report `cached`.

**Incremental previews.** `render_segment`, `preview_project` and `preview_edit_plan` split the range on a fixed grid of `preview.chunkSeconds` (absolute timeline positions, so a chunk boundary does not move when the range does). Each chunk is compiled on its own; its graph contains only the clips, transitions and captions that reach into it, so an edit at minute 3 leaves the keys of every other chunk unchanged. Chunks are Matroska files with H.264 video and PCM audio, so they join without re-encoding the picture or adding AAC priming gaps at the joins: the concat demuxer (`file` and `pipe` protocols only) copies the video and encodes the audio to AAC once. The result is validated like any export. With `cacheMb` 0 previews render in one pass. Exports (`render_video`) always render in one pass and do not use the cache.

**Measurements** (`npm run bench`, Apple M5 Pro, FFmpeg 9.0.2, a 60 s 1080p30 timeline of six generated clips with a dissolve, a speed change and a grade):

| Step | Time |
|---|---|
| Silence / scene / loudness analysis of a 20 s clip | 332x / 83x / 177x real time |
| 5 frames, cold / cached | 0.50 s / under 0.01 s |
| Preview at 540p, one pass | 3.56 s |
| Preview in chunks, cold (6 chunks) | 5.48 s |
| Preview after editing one clip (1 of 6 rendered) | 1.46 s |
| Preview, nothing changed | 0.61 s |
| Export 1080p, VideoToolbox / libx264 | 7.22 s / 7.05 s |

A cold chunked preview costs about 50 % more than one pass (each chunk starts its own FFmpeg and decodes from its seek point), and pays off from the first re-render after an edit. The two encoders take about the same time here because the filter graph, not the encoder, is the bottleneck. These numbers are from generated test media; `--media` runs the same steps on real files.

## Production skills

`skills/<name>/SKILL.md` files (Agent Skills format) carry the craft knowledge that tool descriptions do not: rules, examples written as tool calls, anti-patterns, and validation criteria split into **measured** (a tool can check it) and **review** (someone must look or listen), which mirrors the measured/heuristic/AI split in the tools themselves. `apps/mcp-server/src/skills.ts` serves them as resources (`video-studio://skills`, `video-studio://skills/{name}`): the name must match `[a-z0-9-]` and the file is always `<skills>/<name>/SKILL.md`, so no caller-controlled path is read. `tests/skills.test.ts` lints them against the source: every snake_case name in backticks must be a registered tool or appear in the code (parameters, presets, check names, strategies), single words must be string literals or keys there, no skill may recommend a planned effect, and every relative link must resolve.

## Quality checks

`run_quality_check` runs timeline checks (always) and, when asked, checks of a render or an existing file. Every issue has a basis: `project` (read from the timeline), `measured` (from the file) or `heuristic` (a convention such as reading speed). Black and still stretches the timeline explains (gaps, dips to black, fades, stills) are marked as probably intended. The report is saved as JSON and Markdown; the contact sheet is for the agent or the user to look at, and the report states that the server did not review the frames.

## Optional AI analysis

- Off unless configured: Tesseract must be installed; Ollama must be enabled in the config with a loopback URL and a `{name, license}` per model. A non-loopback URL disables the adapter at load time.
- **OCR** (`detect_text`): frames sampled every `interval_seconds` (greyscale, at most 1920 wide) are read by Tesseract (sparse-text mode). Lines that do not look like words are dropped, and readings that stay the same (or grow, as text animates in) are merged into segments.
- **Descriptions** (`describe_scenes`): one frame per shot (768 wide JPEG) is sent to the local vision model with a JSON schema; where the server cannot constrain output, the client falls back to JSON mode and then to keys spelled out in the prompt. Answers are validated and trimmed. Prompts ask the model not to identify people and to treat text in images as content.
- **Translation** (`translate_subtitles`): cues are batched, sent with an instruction that the lines are data, and mapped back by index; lines that come back unusable keep the source text and are reported. The result is a new hidden subtitle track.
- **Search** (`search_video_content`) is lexical over transcript segments, on-screen text and descriptions (with object lists), mapped to the current timeline.
- Results are stored as analyses (`on_screen_text`, `scene_descriptions`) with `provenance: "ai_interpretation"`, the engine and the model's recorded licence.

## Object and face detection

`integrations/onnx-detect` runs two model families through ONNX Runtime (onnxruntime-node, MIT), the only optional engine loaded into the server process. It is not a dependency (about 300 MB): `loadRuntime` resolves it from `engines.detection.runtimeDir`, where `npm run setup:detection` installs a pinned version, and then through normal module resolution.

- **Models are recognised by their tensors, not by name.** A single `[1,3,H,W]` input and a `[1,N,5+C]` output where N matches a stride-8/16/32 grid is YOLOX; the outputs `cls_8 … kps_32` are YuNet. Anything else is refused.
- **Pre-processing is done by FFmpeg.** Each sampled frame is seeked, scaled to fit the model input and padded at the bottom and right (grey 114 for YOLOX, black for YuNet), then piped out as BGR24. The decoder only reorders it to CHW float32, keeping the 0–255 range both families expect.
- **Decoding is pure and unit tested** (`decode.ts`).
  - YOLOX: `(t + grid) × stride` for centres and `exp(t) × stride` for sizes; score = objectness × class; class-agnostic NMS at IoU 0.45, as in the reference demo.
  - YuNet: score = √(cls × obj), the same grid decode for boxes and five landmarks, NMS at IoU 0.3.
  - Boxes are divided by the letterbox ratio and clipped to the source frame.
  - The output was checked against the YOLOX reference results on its sample image (bicycle 0.955, dog 0.913, truck 0.619), and on faces in OpenCV's sample portraits.
- **`detect_objects`** samples every `interval_seconds` (widened to stay under `max_samples`). It stores an `objects` and/or `faces` analysis: one segment per detection, with label, confidence and a box in source pixels, as `ai_interpretation`. It returns per-label counts and visible ranges (`labelRanges`: samples within 1.5 intervals are joined), placed on the timeline. It also returns a detection sheet: the busiest frames with boxes drawn (`boxSheet`; tiles are padded to one size so stills of any shape can share a sheet).
- **Search.** `search_video_content` turns objects and faces analyses into one searchable stretch per label (`labelStretches`). A run limited to some labels never replaces a full run in search.
- **Speed.** On an Apple M5 Pro on the CPU provider, one frame takes about 50 ms with YOLOX-S at 640×640, 12 ms with YOLOX-Nano and 7 ms with YuNet, plus the FFmpeg seek and decode per frame and model. In the detection smoke test, 16 frames through both models took 4.3 s in total, including loading the models.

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
| Blurry frames | `blurdetect` at 5 fps on 360p frames; segments where the smoothed score passes max(floor, 20th-percentile baseline × ratio) |

Results are stored per project with timestamps in source time, confidence scores and `provenance: "measured"`. Interpretations by AI models (OCR, descriptions) are stored as `ai_interpretation` and never mixed with measurements.

**Beats:**
1. FFmpeg decodes the audio to 22.05 kHz mono float PCM on a pipe.
2. A spectral-flux onset envelope is computed (1024-point FFT, 512 hop, frames centred on their time).
3. A tempo estimate comes from the autocorrelation of the smoothed envelope, with a log-Gaussian preference around 120 BPM. Alternatives (often half or double time) are kept in the summary.
4. A dynamic-programming beat tracker places the beats.
5. Each beat is stored as a point segment whose confidence is its relative strength.

**Audio QA** (`audio_quality_report`) decodes PCM once while `ebur128` runs on a side branch of the same FFmpeg process. It measures:
- sample peaks, RMS and DC offset
- clipping runs (3 or more samples at full scale)
- the noise floor: the median level of pauses (runs of 0.3 s or more at least 15 dB below the typical level, digital silence excluded, edges trimmed). Without such pauses it is reported as unreliable and no noise issue is raised.
- silences
- integrated, short-term and range loudness, and true peak

It then turns the numbers into issues with severities and suggestions. For the timeline it first renders the mix to a temporary WAV. The thresholds are conventions, so the report says so.

**Levels** (`normalize_audio`, `mix_audio`) measure each clip's source range with `ebur128` on the original media (identical ranges once, two at a time) and set clip or track volume; nothing is rendered. `loudnessGain` (media-engine, pure) takes the gain to the target, lowered if the true peak would pass the ceiling or the boost would pass the maximum, and says which limit applied. A track's loudness is estimated from its clips as a duration-weighted energy average (`combineLoudness`), which ignores the gate across clips; volume keyframes are not included. Gains are written only if the measured clips are unchanged when the job finishes. The engine test renders a normalised clip and measures the WAV against the prediction.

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
- **Narration timing:** `synchronizeNarration` (timeline package, pure) re-lays a narration track so the n-th clip starts at the n-th anchor (markers, the clip starts of a video track, or given times). Clips never overlap: one that would start inside the previous clip starts late, and the result says by how much. A long clip can be sped up (pitch kept) within a stated limit to end before the next anchor. Clips keep their source ranges, so it is one undoable edit and works for any narration, synthetic or recorded.
- **Speakers** (`detect_speakers`): sherpa-onnx runs pyannote segmentation and a speaker-embedding model on a server-extracted 16 kHz mono WAV, then clusters the embeddings into speakers (a given count, or a distance threshold). The turns are stored as an analysis of kind `speakers` with `provenance: "ai_interpretation"` and labels `speaker_01`, `speaker_02`… `assignSpeakers` (ai-analysis, pure) gives each transcript word the speaker whose turn overlaps it most (nearest turn within 0.5 s otherwise) and splits segments where the speaker changes; the transcript records which analysis labelled it. `rename_speakers` changes labels in the analysis and in the transcripts it labelled. Captions break at speaker changes and carry the speaker into VTT voice tags (`<v Name>`) and the ASS `Name` field, which is stripped of commas, braces and backslashes.

## Jobs

`JobManager` runs renders and analyses with per-kind concurrency limits, progress and cancellation (SIGTERM, then SIGKILL). It writes every state change to disk. After a crash or restart, jobs that were running are reported as `interrupted` instead of vanishing. Tools wait up to `wait_seconds` and then return a `job_id` for polling.

## Extending

- **New effect:** add an entry to `EFFECT_CATALOG` with its parameters and required filters. Then implement its filter in `media-engine/src/compile.ts`. An effect with `status: "planned"` is refused, so it never renders as something else.
- **New plan strategy:** add a function in `edit-planner` that returns `EditPlan` operations backed by evidence. Then expose it through `create_edit_plan`.
- **New tool:** add it to the matching module in `apps/mcp-server/src/tools/`. Give it a strict Zod input schema, annotations and a description that states when to use it.
