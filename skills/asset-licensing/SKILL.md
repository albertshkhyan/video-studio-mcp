---
name: asset-licensing
description: Track and respect copyright and licences for footage, music, sound effects, fonts, images, LUTs, voice models and AI models used in a video, including attribution and commercial-use limits. Use when importing third-party assets, before publishing commercially, and when asked whether a video is cleared to use.
---

# Copyright and asset licensing

This skill is practical guidance, not legal advice. When rights are unclear, escalate to the owner or a lawyer instead of guessing.

## Rules

1. **Record a licence for every asset you didn't create.** Record it at import (`import_media` with `license: { spdx, attribution, source_url, notes }`) or later with `set_asset_license`. `get_license_report` with `project_id` lists every asset and voice with its licence, and flags `unknown`, `non_commercial`, `no_derivatives`, `share_alike` and `attribution_missing`.
2. **Unknown means not cleared.** An asset without a known licence is not cleared for publishing, however common it is ("it's on YouTube" is not a licence).
3. **Know the common licences.**
   - **CC0 / public domain:** free to use. Attribution is appreciated but not required.
   - **CC BY:** use and modify, with attribution (author, title, source and licence).
   - **CC BY-SA:** as CC BY, but adaptations must be shared under the same licence. Check that this is acceptable for the whole video.
   - **CC BY-NC:** no commercial use. Not usable in ads, product videos or monetised channels.
   - **CC BY-ND:** no derivatives, so cutting and grading it is a problem.
   - **Royalty-free stock or music libraries:** read the actual terms. Many cover online use but not broadcast, or need a per-project licence.
4. **Music needs the right licence for the use.** Syncing music to picture needs a sync licence or a library licence that covers video. Content ID claims are not the same as permission.
5. **Fonts are software.** Burned-in titles and captions use the font. SIL OFL fonts may be embedded and burned in. Many desktop font licences restrict video or broadcast use.
6. **People and places.** Recognisable people in promotional content need releases. Private locations and trademarks visible in shot may need permission for advertising.
7. **AI models and voices carry licences too.** Piper voices, diarization models and local LLMs each have licences recorded in the config. The server records them on generated assets. Some voices and datasets are non-commercial. Never clone or imitate a real person's voice without their consent; this server does not support voice cloning.
8. **Attribution goes where viewers see it.** Put credits in the video, the description, or both, as the licence requires. Keep the full list (`get_license_report`) with the project.
9. **Keep evidence.** Store the licence URL in `source_url`, and the purchase reference, download date and any release forms in `notes` (`set_asset_license`).

## Examples

**Before a commercial launch.** `get_license_report` shows 14 assets: 12 cleared (own footage, CC0 icons), 1 music track `CC-BY-NC-4.0` flagged `non_commercial`, and 1 font flagged `unknown`. The music is non-commercial, so replace it with a commercially licensed track. Find the font's licence and record it with `set_asset_license` (or replace the font with an OFL one). Re-run the report until `project_summary` shows zero `unknown` and zero `non_commercial`.

**Credits for a CC BY clip.** Text: "'Harbour at dawn' by A. Author, CC BY 4.0, via Wikimedia Commons" in the end credits and the description.

## Anti-patterns

- "Royalty-free" taken to mean "no licence terms".
- Using a trending song in a brand video because it is available in the app.
- Non-commercial voices or models in client work.
- Removing watermarks from stock previews.
- Fonts copied from another project without checking the licence.
- Claiming a video is cleared when any asset's licence is unknown.

## Validation criteria

- **measured:** `get_license_report` has zero assets with an unknown licence and zero non-commercial items in commercial work.
- **measured:** `project_summary.attribution_missing` is zero: every CC BY or CC BY-SA asset has an attribution line recorded.
- **review:** the credits or description contain every required attribution. List them in the report.
- **review:** any remaining rights questions (people, trademarks, music) are listed for the owner to decide, not silently assumed cleared.
