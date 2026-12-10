# Third-party licences

video-studio-mcp is licensed under Apache-2.0. This file lists what it depends on and how.

## Runtime dependencies (installed from npm)

| Package | Licence | Use |
|---|---|---|
| `@modelcontextprotocol/server` | Apache-2.0 | MCP server SDK |
| `@modelcontextprotocol/core` | Apache-2.0 | MCP SDK core (dependency of the server SDK) |
| `@opentelemetry/api` | Apache-2.0 | Tracing API (dependency of the server SDK) |
| `zod` | MIT | Schema validation |
| `@modelcontextprotocol/client` | Apache-2.0 | MCP client SDK, used by the `video-studio` CLI (`apps/cli`) and the smoke tests |
| `cross-spawn`, `path-key`, `shebang-command`, `shebang-regex` | MIT | Process spawning (dependencies of the client SDK) |
| `which`, `isexe` | ISC | Executable lookup (dependencies of the client SDK) |
| `eventsource`, `eventsource-parser`, `jose`, `pkce-challenge` | MIT | HTTP transport and OAuth support in the client SDK; the CLI uses stdio only and never loads them for a network connection |

The server package (`apps/mcp-server`) does not depend on the client SDK. Only the CLI does.

### Bundled into the studio (`apps/studio/dist`)

| Package | Licence | Use |
|---|---|---|
| `react`, `react-dom` | MIT | UI |
| `scheduler` | MIT | Dependency of react-dom |
| `zustand` | MIT | State store of the studio UI |

The studio is built into static files that the server serves. The build writes the full licence texts of everything in the bundle to `apps/studio/dist/licenses.txt` (served at `/licenses.txt`), and the script file names it in a banner. The server package itself does not depend on these packages.

## Development dependencies

| Package | Licence |
|---|---|
| `typescript` | Apache-2.0 |
| `vitest` | MIT |
| `@types/node` | MIT |
| `vite` (with `rolldown`, `postcss`, `picomatch`, `nanoid`, `picocolors`, `source-map-js`) | MIT; ISC and BSD-3-Clause for the last two |
| `lightningcss` (Vite's CSS minifier) | MPL-2.0; used as a build tool only, nothing of it is in the bundle |
| `@vitejs/plugin-react` | MIT |
| `@types/react`, `@types/react-dom`, `csstype` | MIT |

## External programs (not bundled)

| Program | Licence | How it is used |
|---|---|---|
| FFmpeg / FFprobe | LGPL-2.1+; GPL-2.0+ or GPL-3.0+ when built with `--enable-gpl` / `--enable-version3` | Started as a separate process. Nothing is linked or distributed. |
| libass (inside FFmpeg builds such as `ffmpeg-full`) | ISC | Used by FFmpeg's `ass` filter for burned-in captions. Optional. |
| Rubber Band Library (inside FFmpeg builds such as `ffmpeg-full`) | GPL-2.0-or-later, or a commercial licence from Breakfast Quay | Used by FFmpeg's `rubberband` filter for the `pitch_shift` effect. Optional. It only runs inside the FFmpeg process; this project neither links nor distributes it. If you distribute an FFmpeg built with it, that binary is under the GPL unless you hold a commercial Rubber Band licence. |
| zimg (inside FFmpeg builds such as `ffmpeg-full`) | WTFPL | Used by FFmpeg's `zscale` filter for HDR-to-SDR tone mapping. Optional. |
| OpenColorIO | BSD-3-Clause | Evaluated, not used yet (see [docs/color-management.md](docs/color-management.md)). |
| whisper.cpp (`whisper-cli`) | MIT | Optional transcription. Started as a separate process. |
| Piper (`piper`, from [OHF-Voice/piper1-gpl](https://github.com/OHF-Voice/piper1-gpl)) | GPL-3.0 | Optional narration. Started as a separate process, never linked or bundled. The archived original, rhasspy/piper, was MIT; the same command-line contract works with both. |
| sherpa-onnx (`sherpa-onnx-offline-speaker-diarization`, tested with 2.0.4) | Apache-2.0 | Optional speaker diarization. Started as a separate process on audio the server extracts; use the prebuilt release archives from [k2-fsa/sherpa-onnx](https://github.com/k2-fsa/sherpa-onnx/releases). Its bundled ONNX Runtime library is MIT. |
| ONNX Runtime for Node (`onnxruntime-node` 1.31.1) | MIT | Optional object and face detection, loaded in-process. Not a dependency: `npm run setup:detection` installs it into the data folder. |
| Tesseract OCR (`tesseract`, 5.x) | Apache-2.0 | Optional on-screen text recognition. Started as a separate process on frames the server extracts. Its language data (tessdata) is also Apache-2.0. |
| Ollama | MIT | Optional local model server for scene descriptions and subtitle translation. Reached over HTTP on the loopback interface only; off by default. Nothing is bundled. |

Common FFmpeg builds (for example Homebrew's) are compiled with `--enable-gpl` because they include libx264/libx265. Running such a binary as a separate program does not change this project's licence. If you **redistribute** an FFmpeg binary together with this project, its licence obligations apply to that binary.

To see the exact build on your machine, call the `get_license_report` tool. It reads the build configuration of the FFmpeg it finds.

## Media and models

No media, fonts, LUTs or AI models are bundled. Record the licence of imported media with `import_media`'s `license` field; `get_license_report` lists it per project.

- **Whisper models:** OpenAI's Whisper weights are MIT; the ggml conversions used by whisper.cpp are published under the same licence. Transcripts are your data.
- **Piper voices:** every voice model has its own licence, set by its training dataset (for example CC0, CC-BY or research-only terms). The server refuses a voice that is not configured, and each configured voice must state its licence (`engines.piper.voices[].license`). That licence and the attribution are written onto every narration asset, so `get_license_report` shows them. Check a voice's model card before commercial use.
- **Speaker diarization models:** both must be configured with their licence (`engines.diarization.segmentationModel` / `.embeddingModel`), which `get_license_report` and `check_dependencies` show; a licence that reads as non-commercial is flagged. Tested with [pyannote segmentation-3.0](https://huggingface.co/pyannote/segmentation-3.0) (MIT; the LICENSE file ships in sherpa-onnx's ONNX export) and the [WeSpeaker](https://wenet-e2e.github.io/wespeaker/pretrained.html) ResNet34 model trained on VoxCeleb, which inherits the dataset's [CC-BY-4.0](https://www.fon.hum.uva.nl/praat/manual/VoxCeleb_CC-BY-4_0_license.html) licence (attribution required). Avoid reverb-diarization-v1, which is licensed for non-commercial use only. The licences of the 3D-Speaker models were not verified here; check before using them commercially.
- **Detection models:** [YOLOX](https://github.com/Megvii-BaseDetection/YOLOX) code and released ONNX exports come from Megvii's Apache-2.0 repository (release 0.1.1rc0); the weights are trained on COCO, whose annotations are CC-BY-4.0. [YuNet](https://github.com/opencv/opencv_zoo/tree/main/models/face_detection_yunet) (face_detection_yunet_2023mar.onnx) is MIT (Shiqi Yu); its training code, libfacedetection.train, is BSD-3-Clause. Both must be configured with their licence, and `get_license_report` lists them. Ultralytics YOLO models were not used because they are AGPL-3.0.
- **Models run through Ollama:** each model has its own licence, and some popular ones are not open source. The config requires `{name, license}` for each model, and the licence is written into every analysis it produces. Checked with `ollama show` for the models used in testing: Qwen3 and Qwen3.5 (`qwen3:4b-instruct`, `qwen3.5:9b`) are Apache-2.0; Gemma (`gemma3`) is under the Gemma Terms of Use, which carry use restrictions; Llama models carry the Llama community licences, which have their own restrictions. Check a model's licence before commercial use.
- **Fonts for captions:** captions use fonts installed on your system, through libass. Check the font's licence before publishing burned-in captions.
