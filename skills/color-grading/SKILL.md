---
name: color-grading
description: Correct and grade colour with scopes: exposure, white balance, contrast, shot matching, LUTs and looks, without breaking skin tones or colour metadata. Use when footage looks flat, off-colour or inconsistent, when matching cameras, or when applying a look.
---

# Colour grading

Correct first, then match, then grade. A look on uncorrected footage magnifies every problem.

## Rules

1. **Read the scopes, not the monitor.** Use `generate_color_scopes` (waveform, RGB parade, vectorscope, histogram) and `analyze_colors` at representative moments. The numbers are measured.
2. **Correct exposure and contrast first.** Blacks should sit near the bottom of the waveform without crushing large areas, and highlights should stay below clipping. `apply_color_correction` with `mode: "auto"` and `strength` 0.6–0.8 is a good start; adjust `exposure` and `contrast` by hand from there.
3. **Then white balance.** Neutral greys and whites should line up in the RGB parade. Use `temperature` in `apply_color_correction`, or the `color_temperature` effect.
4. **Protect skin tones.** On the vectorscope, skin sits close to the skin-tone line (between red and yellow) whatever the ethnicity. A grade that pushes skin green or magenta is wrong, whatever the look.
5. **Match before you grade.** Pick a hero shot per scene. Apply `match_color_grade` to the others against it (`reference_clip_id`, or `reference_image` for a still).
6. **Grade with restraint.** Use `lift_gamma_gain` or `color_balance` for the look, and `curves` for contrast. Apply a LUT with `apply_lut` at `intensity` 0.5–0.8 rather than at full strength. A LUT built for log footage is wrong on Rec.709 footage.
7. **Keep colour metadata honest.** The renderer tags BT.709 by default. Don't mix HDR and SDR sources without `tonemap_sdr`. See [docs/color-management.md](../../docs/color-management.md).
8. **Check before and after.** `render_before_after` gives a side-by-side for review, and is the evidence for any claim of improvement.

## Examples

**Flat, slightly blue webcam footage.**
1. `analyze_colors` reports a low-contrast warning and a blue cast.
2. `apply_color_correction` with `mode: "auto"`, `strength: 0.8`, then `temperature: 5200`.
3. `generate_color_scopes` again: the parade channels are closer and the waveform spans more of the range.
4. `render_before_after` at the same timestamp, and say what changed.

**Two cameras, one scene.** Correct camera A's hero shot by hand. Then `match_color_grade` every camera B clip with `reference_clip_id` set to the hero and `strength: 1`. Check one pair with scopes.

**Warm film look.** After correction: `lift_gamma_gain` with slightly warm gain and slightly teal lift, `film_grain` at strength 6–10, and `vignette` with angle 0.4. Keep skin on the skin-tone line.

## Anti-patterns

- Applying a LUT or look before correcting exposure and white balance.
- Crushing blacks or clipping highlights for "contrast".
- A different look per shot within one scene.
- Oversaturating skin. If faces look orange, saturation is too high.
- Grading on a single frame of a shot whose light changes.
- Claiming "colour is fixed" without a before and after or a scope comparison.

## Validation criteria

- **measured:** `analyze_colors` shows no `clipped_highlights`, `crushed_blacks`, `overexposed` or `underexposed` findings on graded shots, or they are intentional and stated.
- **measured:** adjacent shots in a scene have comparable luma averages and white balance in `analyze_colors` after matching.
- **measured:** export metadata matches the intent: `validate_export` passes its `color_tags` check (BT.709 for SDR delivery).
- **review:** you have inspected `render_before_after` and vectorscope images for every graded scene. Say which ones you looked at.
