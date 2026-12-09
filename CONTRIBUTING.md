# Contributing

Thanks for helping. A few rules keep the project reliable.

## Setup

```bash
npm install
npm run build
npm run fixtures   # small FFmpeg-generated test clips
npm test
npm run smoke      # full MCP round trip
```

You need FFmpeg on `PATH`. If FFmpeg is missing, the integration tests skip themselves.

## Rules

1. **TypeScript strict, no `any`.** Validate data at every boundary with Zod: tool input, files read from disk, ffprobe output.
2. **Time is ticks.** Never store floating-point seconds in the project. Convert at the MCP boundary with `ticks()` and `sec()`.
3. **Edits are pure.** Timeline operations take a draft project and return values; they do no I/O. Put validation and error hints (`TimelineError(code, message, hint)`) where the agent can act on them.
4. **No silent substitution.** If something cannot be done exactly, refuse it with a hint, or warn. Never fall back to something different without saying so.
5. **Measured vs interpreted.** Analysis results carry their provenance. Do not label heuristics or model output as `measured`.
6. **Subprocesses go through `runProcess` / `Ffmpeg`.** No shell, `file:` inputs with the protocol whitelist, a timeout on every call.
7. **New dependencies** must be maintained, have a permissive or otherwise commercially usable licence, and be justified in the PR. Add them to [THIRD_PARTY_LICENSES.md](THIRD_PARTY_LICENSES.md). Optional engines (AI models, Whisper, Piper) must never become required.
8. **Tests:** unit tests next to the code (`*.test.ts`). Anything that touches FFmpeg needs a case in `tests/` using generated fixtures. A new tool needs a step in one of the smoke scripts in `apps/mcp-server/scripts/` (`smoke.mjs`, `speech-smoke.mjs`, `audio-color-smoke.mjs`).

## Pull requests

- Keep them focused, and describe what changed for users of the MCP tools.
- `npm run build && npm test && npm run smoke` must pass.
- New tools need a clear description that says when to use them (the description is the agent's documentation), a strict input schema and correct annotations.
