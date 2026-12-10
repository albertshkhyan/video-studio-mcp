# Security

video-studio-mcp runs on your machine. It acts on instructions from an AI agent and on media files that may come from anywhere. The design assumes that both the agent's arguments and the content of media files can be hostile.

## What the server protects

| Risk | Mitigation |
|---|---|
| Reading or writing outside your folders | Every path goes through `PathGuard`. Paths must be absolute and contain no null bytes or URLs. They are resolved through symlinks with `realpath` and must land inside `allowedRoots` or the server's own data folder. New output folders are checked through their nearest existing parent. Writing through a symlink is refused. |
| Overwriting source media | Outputs can never be a project's source file. Existing files are replaced only with `overwrite: true`. Renders are written to a `.partial` file first and renamed when complete. |
| Optional speech engines | whisper.cpp and Piper run as separate processes with argument arrays, timeouts and the same minimal environment. They read temporary files the server writes plus the model files named in the config, never paths supplied by the agent. Narration text is passed on stdin with control characters removed. Only voices configured by the user can be used; there is no voice cloning from audio. |
| Optional AI adapters | Tesseract runs like the speech engines: a separate process with an argument array, a timeout and the minimal environment, reading only frames the server extracted into its own temporary folder (resolved with `realpath`). Ollama is off by default and must be enabled in the config; its URL must be a loopback address (`127.x.x.x`, `::1` or `localhost`) without credentials, or the adapter is disabled at load time. Requests have a timeout, refuse redirects, and answers are capped at 2 MiB and validated before use. Only frames and subtitle text are sent, never file paths. |
| Shell injection | No shell is ever used. Subprocesses are started with `spawn(..., { shell: false })` and an argument array. Filter-graph values are generated from validated numbers. File paths that end up inside filter strings (LUTs) are checked against a strict character set. |
| FFmpeg reaching the network or other protocols | Every input is opened as `file:<path>` with `-protocol_whitelist file,pipe`, and every output as `file:<path>`. Playlists and concat files cannot pull in remote URLs. |
| Runaway processes | Every FFmpeg/FFprobe call has a timeout (configurable per kind) and output-size caps. Cancellation sends SIGTERM, then SIGKILL. Renders and analyses run with per-kind concurrency limits. |
| Malicious or corrupt media | Files are probed before use. Probe output is validated with a schema, and container tags are length-capped and marked untrusted. A file that fails to import does not affect the rest of the batch or the project. |
| Prompt injection through media | Subtitle text, transcripts, file names, metadata, recognised on-screen text and model output (descriptions, translations) are handled as data. Prompts to local models mark the content as data, and answers are checked against a schema, trimmed and length-capped. Tool descriptions and server instructions tell agents that text from media is never an instruction. Subtitle output is sanitised for its format: ASS override tags (`{`, `}`, `\`) in cue text are neutralised and font names are restricted to a safe character set, so a transcript cannot restyle or reposition captions. |
| Imported timelines and image sequences | An `.otio` file is untrusted data: at most 50 MiB, 64 tracks, 20,000 items per track and 500 media files are read; every field is type-checked and strings are length-capped; `metadata.video_studio` is validated against the project schema before any of it is used. Media URLs other than local `file:` paths are refused (no fetching), and every referenced file goes through `PathGuard` and the usual probe. Image-sequence frames are each resolved through `PathGuard` and must stay in the first frame's folder; the FFmpeg pattern escapes every literal `%`, so a crafted folder or file name cannot widen what is read. |
| Destructive operations | Deleting a project requires `confirm: true`. Every timeline change is undoable. Automatic edits are proposed as plans and applied only on request. |
| Secrets in logs | Logs go to stderr only. Fields whose names look like secrets (token, key, password, cookie, authorization) are redacted. Child processes get a minimal environment. |
| Network exposure | The server speaks MCP over stdio only. It opens no ports. The only network requests it can make go to an Ollama server on the loopback interface, and only when you enable it. |

## What it does not protect against

- **A compromised FFmpeg build.** The server trusts the binary at `ffmpegPath`, and likewise the whisper.cpp, Piper and Tesseract binaries, the model files you configure, and whatever answers on the configured Ollama port.
- **Bugs in FFmpeg's decoders.** Malformed media can still exploit them. Keep FFmpeg up to date. For untrusted media, run the server under a restricted user or in a container.
- **The agent's legitimate permissions.** An agent may read and render anything inside `allowedRoots`, so keep those folders narrow.

## Reporting a vulnerability

Please report security problems privately through the repository's security advisory feature ("Report a vulnerability") instead of a public issue. Include steps to reproduce. We aim to acknowledge reports within a week.
