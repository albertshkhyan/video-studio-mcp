# Third-party licences

video-studio-mcp is licensed under Apache-2.0. This file lists what it depends on and how.

## Runtime dependencies (installed from npm)

| Package | Licence | Use |
|---|---|---|
| `@modelcontextprotocol/server` | Apache-2.0 | MCP server SDK |
| `@modelcontextprotocol/core` | Apache-2.0 | MCP SDK core (dependency of the server SDK) |
| `@opentelemetry/api` | Apache-2.0 | Tracing API (dependency of the server SDK) |
| `zod` | MIT | Schema validation |

## Development dependencies

| Package | Licence |
|---|---|
| `@modelcontextprotocol/client` | Apache-2.0 |
| `typescript` | Apache-2.0 |
| `vitest` | MIT |
| `@types/node` | MIT |

## External programs (not bundled)

| Program | Licence | How it is used |
|---|---|---|
| FFmpeg / FFprobe | LGPL-2.1+; GPL-2.0+ or GPL-3.0+ when built with `--enable-gpl` / `--enable-version3` | Started as a separate process. Nothing is linked or distributed. |

Common FFmpeg builds (for example Homebrew's) are compiled with `--enable-gpl` because they include libx264/libx265. Running such a binary as a separate program does not change this project's licence. If you **redistribute** an FFmpeg binary together with this project, its licence obligations apply to that binary.

To see the exact build on your machine, call the `get_license_report` tool. It reads the build configuration of the FFmpeg it finds.

## Media and models

No media, fonts, LUTs or AI models are bundled. Record the licence of imported media with `import_media`'s `license` field; `get_license_report` lists it per project.

Optional engines on the roadmap are documented here when they are integrated, after their current licences are verified. Two examples: whisper.cpp is MIT. For Piper, the original rhasspy/piper is MIT, but its maintained successor uses a different licence, and every voice model has its own. Each model's licence is recorded when it is used.
