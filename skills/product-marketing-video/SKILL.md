---
name: product-marketing-video
description: Produce product launch videos, ads and feature promos: problem-solution structure, benefit-led messaging, hero shots, honest claims, branding and calls to action. Use when the video's job is to make someone want, try or buy a product.
---

# Product marketing videos

## Rules

1. **Lead with the viewer's problem or outcome, not the product name.** "Stop losing an hour a day to X" beats "Introducing Y 2.0".
2. **Benefits over features.** Show what the user achieves. Mention a feature only as the reason the benefit is believable.
3. **Show, don't tell.** Real product footage (screen recordings, hands-on shots) beats animated claims. A cursor doing the thing in three seconds is a demonstration.
4. **One message per video.** A launch video can cover 3 benefits at most. A 15-second ad covers one.
5. **Every claim must be true and supportable.** Numbers on screen ("3x faster") need a source the team can point to. Don't invent statistics, testimonials or customer logos. Use only real, licensed customer material.
6. **Brand consistently, but lightly.** Use the logo at the end (and a small mark at the start if required). Use brand colours in graphics. Fonts must be licensed for the use (see [asset-licensing](../asset-licensing/SKILL.md)).
7. **A clear call to action.** One action, on screen long enough to read (3 s or more), and said aloud if there is narration.
8. **Cut variants for each channel.** 16:9 for the site and YouTube; 9:16 and 1:1 for social; 6, 15 and 30-second versions for paid placements. Use `generate_edit_alternatives` and `reframe_video`.

## Structure (30–90 s)

1. Hook: the problem or desired outcome (0–3 s).
2. Turn: the product appears as the answer (3–8 s).
3. Proof: 2–3 benefits, each shown in use (most of the runtime).
4. Trust: a real result, quote or customer (optional, only if it is real).
5. Call to action and logo (last 3–5 s).

## Examples

**Launch video from Demo Pilot material.** `build_demo_project` takes the screen recordings, interaction timestamps and script. Narration timing comes from `generate_narration` and `synchronize_narration` to the interaction markers. Add music with `apply_audio_ducking`. Use `deliver_project` with `product_demo` for the master, then `reframe_video` for a 9:16 cut-down.

**15-second ad from a 60-second promo.** `duplicate_project`, then `create_edit_plan` with `keep_segments` for the hook, the single strongest benefit and the call to action. Preview it, apply it, and re-time the music (`synchronize_to_music`).

## Anti-patterns

- Opening on the logo or a slow brand intro.
- A list of features read over stock footage.
- Invented metrics, fake testimonials, "as seen in" logos without permission.
- Calls to action shown for one second, or several calls to action at once.
- Music or fonts without a licence for commercial use.
- A UI shown so small that nothing is legible on a phone.

## Validation criteria

- **review:** every on-screen claim has a source the requester confirmed. List any unverified claim instead of shipping it.
- **measured:** `get_license_report` shows every asset (music, fonts, voices, stock) with a licence that allows commercial use, and no unknown licences.
- **measured:** the call to action is on screen for at least 3 s (marker or clip duration in `get_timeline`).
- **measured:** each channel variant has the right canvas and preset (`validate_export` per file).
- **review:** you have inspected the hook frame and the call-to-action frame (`render_frame`) for legibility at phone size.
