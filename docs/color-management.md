# Colour management

How video-studio-mcp handles colour today, and what we found when we evaluated OpenColorIO (milestone 0.3).

## What happens today

- **Probe.** `import_media` records each video stream's colour tags (`colorSpace`, `colorPrimaries`, `colorTransfer`, `colorRange`); `inspect_media` shows them.
- **Working space.** Clips are composited in the project's colour space (`settings.colorSpace`: bt709 by default, or bt601 / bt2020). Exports are tagged with it, so players do not guess.
- **Grading.** Every grade is an ordinary, editable effect on a clip: `exposure`, `color_adjust`, `color_temperature`, `color_balance`, `curves`, `lift_gamma_gain` and `lut`. The grading tools (`apply_color_correction`, `match_color_grade`, `apply_lut`) only write these effects. They do not bake anything into the media.
- **HDR.** `tonemap_sdr` converts PQ or HLG sources to SDR BT.709 using `zscale` and `tonemap`. It is refused for clips whose source is not tagged `smpte2084` or `arib-std-b67`, so SDR footage is never converted by accident. It needs an FFmpeg build with zimg, such as Homebrew's `ffmpeg-full`.
- **Measurement.** `analyze_colors`, `generate_color_scopes` and `render_before_after` measure rendered frames as 8-bit RGB, after the clip's effects.
  - Their statistics are measurements.
  - Their issue labels (such as "colour cast") are heuristics over those numbers.
  - Neither is an aesthetic judgement.

### Automatic correction and matching

The models behind these tools are simple, so they can be explained:

- **Auto correction:**
  1. Stretch each channel's 0.5–99.5 % range to full scale. This sets the black and white points and removes casts in the shadows and highlights.
  2. Apply a gamma that moves mean brightness toward 0.45, only when the image is clearly too dark or too bright.
  3. Blend the result with no change, according to `strength`.
- **Matching** gives each RGB channel of the target the reference's mean and spread (a Reinhard-style transfer in RGB).

Both are written as one `lift_gamma_gain` effect, so the result can be read, tuned and undone. Their limits:

- Neither handles secondaries (for example skin tones only).
- Neither can make different scenes "look alike".
- Matching is meaningful only between shots of similar content.

## OpenColorIO evaluation

[OpenColorIO](https://opencolorio.org) (OCIO) is the Academy Software Foundation's colour management library. It is the standard way to apply ACES and camera log-to-display transforms consistently across applications.

| Question | Finding (checked December 2026) |
|---|---|
| Licence | BSD-3-Clause; compatible with this project and with commercial use. |
| Current version | 2.6.0 (Homebrew `opencolorio` formula); 2.5 is in the VFX Reference Platform for calendar year 2026. |
| FFmpeg support | FFmpeg has an `ocio` video filter since release 8.1 (`libavfilter/vf_opencolorio.c`). It is built only with `--enable-libopencolorio`. |
| Availability here | Neither Homebrew build on the development machine has it (`ffmpeg` 9.0.2 and `ffmpeg-full` 9.0.2: no `ocio` filter, no `libopencolorio` in the build configuration). |
| Other routes | Node bindings: none maintained. Python bindings (`PyOpenColorIO`): would mean a Python sidecar processing frames outside FFmpeg, which breaks the single-filter-graph renderer. |

### Decision

OCIO is **not integrated in 0.3**. Integrating it would add an effect that no common FFmpeg build can render. A Python sidecar would add a second frame pipeline and a mandatory dependency, both of which the project avoids.

The plan, once FFmpeg builds with `--enable-libopencolorio` are common (or for users who build their own):

1. Add an `ocio` effect: config file, source and target colour spaces, or a display/view pair. The config file goes through the path guard like LUT files.
2. Declare it with `ffmpegFilters: ["ocio"]`. The existing capability check then reports it as `unavailable_in_this_ffmpeg` until such a build is installed, instead of approximating it.
3. Read OCIO configs as untrusted input: an OCIO config can reference LUT files by path, so those paths must also resolve inside the allowed folders.

Until then, ACES or camera-log workflows can use the LUT a camera vendor or OCIO itself produces (`ociobakelut`), applied with `apply_lut`.

## Sources

- [OpenColorIO licence](https://opencolorio.readthedocs.io/en/main/aswf/license.html)
- [OCIO 2.5 release notes](https://opencolorio.readthedocs.io/en/latest/releases/ocio_2_5.html)
- [FFmpeg `ocio` filter source](https://ffmpeg.org/doxygen/trunk/vf__opencolorio_8c_source.html) and [filter documentation (8.1)](https://ayosec.github.io/ffmpeg-filters-docs/8.1/Filters/Video/ocio.html)
- [ASWF encoding guidelines: FFmpeg OCIO filter](https://academysoftwarefoundation.github.io/EncodingGuidelines/FfmpegOcio.html)
