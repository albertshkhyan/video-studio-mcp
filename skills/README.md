# Production skills

These skills cover how to edit well with Video Studio's tools. The tool descriptions say what each tool does; the skills cover professional practice for using them. Each skill is a folder with a `SKILL.md` in the Agent Skills format: front matter with `name` and `description`, then four sections:

- **Rules:** practical rules with concrete numbers where the craft has them.
- **Examples:** worked examples as sequences of real tool calls.
- **Anti-patterns:** common mistakes to avoid.
- **Validation criteria:** checks for finished work. **measured** criteria are checked by a tool. **review** criteria need someone to look or listen, and must not be claimed unless they did.

| Skill | Use it for |
|---|---|
| [video-editing](video-editing/SKILL.md) | The base workflow: rough cut to fine cut, trims, transitions, plans, revisions |
| [cinematic-storytelling](cinematic-storytelling/SKILL.md) | Structure, hooks, reveals, climax and endings |
| [visual-composition](visual-composition/SKILL.md) | Framing, safe areas, picture-in-picture, reframing to other aspect ratios |
| [shot-selection](shot-selection/SKILL.md) | Selects, best takes, B-roll, ruling out unusable shots |
| [editing-rhythm](editing-rhythm/SKILL.md) | Pacing, shot length, cutting to music, jump-cut cadence |
| [continuity-editing](continuity-editing/SKILL.md) | 180° and 30° rules, match on action, split edits, matching shots |
| [sound-design](sound-design/SKILL.md) | Dialogue cleanup, mixing, ducking, loudness targets |
| [color-grading](color-grading/SKILL.md) | Correction, matching, looks, scopes, colour metadata |
| [short-form-video](short-form-video/SKILL.md) | Shorts, Reels and TikTok |
| [product-marketing-video](product-marketing-video/SKILL.md) | Launch videos, ads, honest claims, calls to action |
| [tutorial-video](tutorial-video/SKILL.md) | How-tos and courses |
| [screen-recording-editing](screen-recording-editing/SKILL.md) | Screen recordings, demos, legibility, private data |
| [caption-design](caption-design/SKILL.md) | Line length, reading speed, positioning, burn-in or sidecar, translation |
| [accessibility](accessibility/SKILL.md) | Captions, transcripts, description, flash safety, contrast |
| [video-qa](video-qa/SKILL.md) | Technical checks, measured defects, honest visual review |
| [export-optimization](export-optimization/SKILL.md) | Presets, codecs, loudness, colour tags, validation |
| [asset-licensing](asset-licensing/SKILL.md) | Licences, attribution, commercial use, voices and models |

## Using them

**Any MCP client.** The server publishes the skills as resources: `video-studio://skills` (the index) and `video-studio://skills/{name}` (the Markdown). Clients that can read resources (Claude Code, Claude Desktop, Cursor and others) can attach them to a conversation.

**Claude Code and other clients with native skill support.** Link or copy the folders into the client's skills folder, for example for one project:

```bash
mkdir -p .claude/skills
for s in /path/to/video-studio-mcp/skills/*/; do ln -s "$s" ".claude/skills/$(basename "$s")"; done
```

or into `~/.claude/skills` for every project. The client then loads a skill when its description matches the task.

## Keeping them accurate

`tests/skills.test.ts` checks every skill:
- the front matter names the folder;
- all four sections are present, in order;
- every validation criterion is labelled measured or review;
- relative links resolve;
- every tool, parameter, preset, effect or check named in backticks exists in the source, and no skill recommends an effect that is only planned.

If a tool or parameter is renamed, the test fails until the skills are updated.
