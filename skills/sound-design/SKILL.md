---
name: sound-design
description: Clean, balance and shape dialogue, music, effects and ambience to a loudness target. Use for audio cleanup, mixing voice against music, ducking, adding sound effects or room tone, normalising levels, and preparing audio deliverables.
---

# Sound design and mixing

Viewers forgive a soft picture much more readily than bad sound. Get dialogue clear first, then build everything else around it.

## Rules

1. **Measure before you touch.** Run `audio_quality_report` (clipping, noise, silence, loudness) and `analyze_audio` on each source. Its findings are measured: quote numbers, not impressions.
2. **Clean in this order: remove, then shape, then control.**
   - Remove low rumble with `high_pass` (around 80 Hz for voice).
   - Reduce noise with `audio_denoise`, or `enhance_audio` at modest strength.
   - Shape tone with `equalizer`.
   - Control dynamics with `compressor`, then `limiter` last.
   Every one of these is an `apply_effect` call and can be undone.
3. **Level the dialogue clips first.** `normalize_audio` in `clips` mode brings each clip to a target (−16 LUFS is a good dialogue level for web). Gain is capped by true peak and `max_gain_db`. Use `dry_run` first to see the decisions.
4. **Music sits under the voice.** Typically 10–20 LU below dialogue while speech is present. Use `apply_audio_ducking` with `trigger: "speech"` (or `"clips"` on the dialogue track), with `duck_db` from −10 to −15. Use attack of about 0.2–0.3 s and release of about 0.5–1 s so the ducking doesn't pump.
5. **Set track balance, then the master.** Use `mix_audio` for track gain, `relative_to` (for example music 12 LU under voice) and mute or solo. The export preset's loudness normalisation (−14 LUFS integrated, −1 dBTP for social and web) sets the final level.
6. **Room tone under everything.** Fill gaps in dialogue with ambience so cuts don't drop to digital silence.
7. **Sound effects support, not decorate.** Use whooshes only on motion that is on screen. Add hits on cuts that matter. Keep effects below dialogue in level.
8. **Respect headroom.** Keep the true peak at −1 dBTP or lower for delivery. Lossy encoders (AAC, MP3) can push peaks above the source.
9. **Mono check.** Dialogue should be centred, and the mix should still work summed to mono (phones, single speakers).

## Delivery targets

| Use | Integrated | True peak |
|---|---|---|
| YouTube, social, web | −14 LUFS | −1 dBTP |
| Podcasts, spoken-word web | −16 LUFS | −1 dBTP |
| Broadcast (EBU R128) | −23 LUFS | −1 dBTP |
| US broadcast (ATSC A/85) | −24 LKFS | −2 dBTP |

## Examples

**Noisy laptop recording with music.**
1. `audio_quality_report` on the voice asset reports noise floor −48 dBFS, no clipping.
2. On the voice clip: `apply_effect` with `high_pass` (80 Hz), then `enhance_audio` with strength 0.5, then `compressor`.
3. `normalize_audio` with `mode: "clips"` and `target_lufs: -16` on the voice track.
4. `apply_audio_ducking` on the music track with `trigger: "speech"` and `duck_db: -14`.
5. `audio_quality_report` with `timeline: true` to check the result. Export with the `youtube_1080p` preset (−14 LUFS master).

**Narration over a demo.** Narration from `generate_narration` is already normalised (`loudness_lufs` −16). Duck the music against the narration track with `trigger: "clips"`.

## Anti-patterns

- Normalising the master only, so that quiet and loud clips stay inconsistent.
- Heavy noise reduction that leaves "underwater" artefacts. Lower the strength instead.
- Music at the same level as the voice.
- Ducking that pumps on every word (attack or release too short).
- Clipping fixed by limiting alone. Lower the gain at the source.
- Hard cuts in ambience that reveal every edit.

## Validation criteria

- **measured:** `audio_quality_report` with `timeline: true` shows integrated loudness within ±1 LU of the target, true peak at or below the ceiling, and no clipping.
- **measured:** `normalize_audio` with `dry_run` shows dialogue clips within about 2 LU of each other.
- **measured:** `run_quality_check` has no `audio_quality` errors and no unexplained `audio_gaps`.
- **review:** you have listened to, or had someone listen to, every duck and transition in `render_segment` output. If nobody listened, say that it is unreviewed.
