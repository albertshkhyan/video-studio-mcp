# Integration contracts

Video Studio works with other tools through files, not through a live connection. A tool that makes media (motion graphics, a Blender scene, a 2D animation, a Demo Pilot recording session) writes its renders and a small JSON file beside them. Video Studio reads that file, builds or extends an editable project, and can hand everything back with a `delivery.json`.

None of these tools has to be running, or even installed, for the rest of Video Studio to work. Nothing in Video Studio calls them, and no tool calls Video Studio directly.

| File | Written by | Read by | Format id |
|---|---|---|---|
| Artifact manifest | motion-graphics-mcp, Blender scripts, 2D tools, people | `import_artifacts` | `video_studio.artifacts`, version 1 |
| Demo submission | Demo Pilot | `build_demo_project` | `demo_pilot.submission`, version 1 |
| Delivery manifest | `deliver_project` | Demo Pilot or any caller | `video_studio.delivery`, version 1 |

The JSON Schemas are in [`packages/integration-sdk/schemas`](../packages/integration-sdk/schemas). They are generated from the Zod schemas in `packages/integration-sdk` with `npm run schemas`. Worked examples are in [`examples/integrations`](../examples/integrations).

## Rules for all three

- Field names are `snake_case`. Times are in seconds. Unknown fields are rejected, so a typo cannot be silently ignored.
- Paths are absolute, or relative to the folder of the JSON file. Every media file must be inside the server's allowed folders (`allowedRoots`). Files are probed before use; they are never modified, moved or copied, except image sequences, which are converted (see below).
- All text (titles, narration, captions, labels, notes) is treated as data. It is shown, spoken or stored, and is never treated as an instruction.
- A file is read only if it is at most 5 MiB and valid JSON. Validation errors name the field, for example `items.0.id: Use letters, digits, _ . -`.

## Artifact manifest

```json
{
  "format": "video_studio.artifacts",
  "version": 1,
  "producer": { "name": "motion-graphics-mcp", "version": "0.1.0" },
  "items": [
    {
      "id": "lower-third-host",
      "role": "lower_third",
      "file": "renders/lower-third-host.mov",
      "alpha": true,
      "source_project": { "path": "projects/lower-thirds.json", "application": "motion-graphics-mcp", "scene": "Host name" },
      "placement": { "marker": "Host intro", "offset": 0.5, "duration": 4, "fade_in": 0.3 }
    }
  ]
}
```

Each item has one of these sources:

- **`file`**: a video, image or audio file. Transparent ProRes 4444, VP9 WebM with alpha and PNG keep their transparency.
- **`sequence`**: `{ first_frame, frame_rate }` for numbered frames (PNG, JPEG, TIFF, EXR, DPX, WebP, BMP, TGA). Frames are counted from `first_frame` until a number is missing. They are converted once to a lossless FFV1 `.mkv` in the project folder, with alpha kept.

Optional item fields:

- **`role`**: `title`, `lower_third`, `overlay`, `motion_graphic`, `3d_render`, `animation`, `sprite`, `broll`, `background`, `logo` or `other`. It picks the default track.
- **`label`**: the asset name.
- **`alpha`**: whether you rendered transparency. The probe decides; a mismatch is reported as a warning.
- **`source_project`**: `{ path, application, version?, scene?, notes? }`, the editable original. It is recorded on the asset and in the delivery so the render can be traced back and remade. It is never opened.
- **`license`**: `{ spdx?, attribution?, source_url?, notes? }`. It appears in `get_license_report` and the delivery.
- **`placement`**: where to put the item. Leave it out to import only. Give at most one anchor:
  - `at`: timeline seconds.
  - `marker`: the label of a timeline marker. Use this to sync with timeline events.
  - `scene`: a storyboard scene id. Only in demo submissions.

  The other placement fields:
  - `offset`: added to the anchor.
  - `duration`: the media length by default; 5 s for stills.
  - `track`: the track name. The default is "Titles" for titles and lower thirds, "Video" for B-roll and renders, and "Graphics" otherwise. A missing track is created on top.
  - `fit`, `scale`, `offset_x`, `offset_y`: the clip transform.
  - `fade_in`, `fade_out`.

An item that cannot be imported is listed under `failed`, and the others still import. An item that imports but cannot be placed (an unknown marker, or an overlap with an existing clip) stays in the media library, and a warning says why.

## Demo Pilot submission

```json
{
  "format": "demo_pilot.submission",
  "version": 1,
  "title": "Creating an invoice",
  "recordings": [{ "id": "rec1", "file": "recordings/dashboard.mov" }],
  "screenshots": [{ "id": "settings", "file": "screens/settings.png", "caption": "Settings page" }],
  "interactions": [{ "recording_id": "rec1", "at": 3.2, "kind": "click", "label": "New invoice" }],
  "features": [{ "id": "create", "title": "Create an invoice", "description": "…" }],
  "storyboard": [
    { "id": "intro", "feature_id": "create", "source": { "recording_id": "rec1", "start": 2, "end": 9 }, "narration": "Click New invoice…" },
    { "id": "settings", "source": { "screenshot_id": "settings", "duration": 3 }, "transition": "cross_dissolve" }
  ],
  "narration": { "voice_id": "en_US-lessac-medium" },
  "motion_graphics": [{ "id": "title-card", "role": "title", "file": "graphics/title.mov", "placement": { "scene": "intro", "offset": 0.3 } }],
  "output": { "preset": "product_demo", "captions": true, "thumbnail_at": 4 }
}
```

`build_demo_project` makes a new project from a submission:

- **Scenes**: taken from `storyboard`. Without a storyboard, each feature that has a `recording_id` with `start` and `end` becomes a scene. Without those, each recording is used whole, then each screenshot. A scene shows a recording range, or a screenshot for `duration` seconds. `transition` (`cut`, `cross_dissolve` or `dip_to_black`) is applied into the scene; if the media cannot support it, the cut is kept and a warning says why.
- **Narration**: with `narration.voice_id` set to a voice configured in the server (Piper, with a recorded licence), each scene's `narration` is spoken. The scene is lengthened so the voice fits, with 0.25 s before it and `padding` after it: a recording holds its last frame, and a screenshot stays on screen longer. The recording's own sound is turned off in scenes with narration. Without a voice, or without Piper, nothing is spoken, the scene length is based on reading speed (15 characters per second), and the text appears only as captions. There is no voice cloning.
- **Captions**: with `output.captions` on, a "Captions" subtitle track is created. It holds the narration split into sentences and timed across the spoken (or reading) time, plus each scene `title` for its first 3 s where nothing is said. `output.burn_in` draws the captions into the video.
- **Markers**: each feature gets a marker (`Feature: <title>`, with its description as the note) at its first scene. Each interaction gets a marker (`click: New invoice`) wherever its recording time is on screen; interactions outside the chosen ranges are left out. `output.thumbnail_at` adds a "Thumbnail" marker.
- **Motion graphics**: imported like artifact items. `placement.scene` ties one to a scene's start.
- **Canvas**: taken from `canvas`, or the first recording's size and frame rate.

The result lists every scene with its start and length, how much of it is a held frame, whether its narration was spoken, and any warnings. The project is then edited like any other.

## Delivery manifest

`deliver_project { project_id, output_folder, preset }` creates a new folder containing:

- `<name>.mp4` (or the preset's container), checked with ffprobe
- `<name>-<track>.srt` and `.vtt` for each subtitle track with cues
- `<name>-thumbnail.jpg`, taken at `thumbnail_at`, else at a marker labelled "Thumbnail", else a quarter of the way in
- `<name>.otio`, the timeline as OpenTimelineIO
- `delivery.json`:

```json
{
  "format": "video_studio.delivery",
  "version": 1,
  "created_at": "2026-12-10T11:41:02.114Z",
  "project": { "id": "proj_…", "name": "Creating an invoice", "revision": 2, "file": "…/project.json" },
  "video": { "path": "…/creating-an-invoice.mp4", "preset": "product_demo", "duration_seconds": 19.5, "size_bytes": 1830211, "encoder": "h264_videotoolbox" },
  "validation": { "ok": true, "checks": [{ "name": "video_codec", "status": "pass" }], "scope": "Technical ffprobe checks; the picture was not judged." },
  "subtitles": [{ "path": "…/creating-an-invoice-captions.srt", "format": "srt", "track": "Captions", "cues": 6 }],
  "thumbnail": { "path": "…/creating-an-invoice-thumbnail.jpg", "at_seconds": 4 },
  "timeline": { "path": "…/creating-an-invoice.otio", "format": "otio" },
  "assets": [{ "asset_id": "asset_…", "name": "dashboard.mov", "kind": "video", "path": "…", "fingerprint": "…", "used": true, "origin": { "producer": "demo-pilot", "itemId": "rec1" } }],
  "warnings": []
}
```

`validation` reports technical checks only. Nobody has looked at the picture unless someone actually did, for example with `render_frame` or `run_quality_check`'s contact sheet.

## From a script

The `video-studio` command (`apps/cli`) runs the same tools:

```sh
video-studio demo submission.json --deliver ~/Movies/deliveries/invoice-demo
video-studio artifacts proj_ab12cd34ef56 renders/artifacts.json
video-studio deliver proj_ab12cd34ef56 ~/Movies/deliveries/v2 --preset youtube_1080p
```
