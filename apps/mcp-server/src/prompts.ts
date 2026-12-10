import type { McpServer } from "@modelcontextprotocol/server";
import { EXPORT_PRESETS } from "@video-studio/media-engine";
import * as z from "zod/v4";

const user = (text: string) => ({ messages: [{ role: "user" as const, content: { type: "text" as const, text } }] });

/** Reusable production workflows. Each spells out the tool sequence and the checks that matter. */
export function registerPrompts(server: McpServer): void {
  server.registerPrompt(
    "tighten_talking_head",
    {
      title: "Tighten a talking-head recording",
      description: "Remove pauses from a recording through a reviewed edit plan, then verify the result.",
      argsSchema: z.object({
        project_id: z.string().describe("Project to edit"),
        pause_seconds: z.string().optional().describe("Shortest pause to cut, default 0.6")
      })
    },
    ({ project_id, pause_seconds }) =>
      user(`Tighten the talking-head edit in project ${project_id}.

1. open_project, then get_timeline to see the tracks.
2. save_project with label "before tightening".
3. remove_silence with min_remove_seconds ${pause_seconds ?? "0.6"} and padding_seconds 0.15.
4. Show me the plan: number of cuts, total time removed, the shortest and lowest-confidence cuts, and any warnings (especially tracks that will not ripple, e.g. music).
5. Wait for my approval. Then apply_edit_plan (or only the operation_ids I approve).
6. Verify: get_timeline, then render_frame just before and after two of the cuts, and look at the frames. Report only what you actually saw.
7. Offer render_segment around a cut so I can listen to the pacing.`)
  );

  server.registerPrompt(
    "rough_cut",
    {
      title: "Rough cut from media files",
      description: "Create a project, import media, analyse it and assemble a first cut.",
      argsSchema: z.object({
        name: z.string().describe("Project name"),
        media_paths: z.string().describe("Absolute media paths, one per line or comma-separated"),
        destination: z.string().optional().describe("youtube, shorts, reels, tiktok or linkedin")
      })
    },
    ({ name, media_paths, destination }) =>
      user(`Build a rough cut called "${name}" for ${destination ?? "youtube"}.

Media:
${media_paths}

1. create_project with the canvas for the destination (1920x1080 for YouTube/LinkedIn, 1080x1920 for Shorts/Reels/TikTok) and 30 fps unless the footage clearly uses another rate.
2. import_media with all paths; report any file that failed and why.
3. generate_contact_sheet for each video and describe what each one shows (only from the sheets you looked at).
4. analyze_video on each video (scenes, silence, black_frames, loudness).
5. Propose a structure (order, rough in/out points, B-roll placement) and wait for my approval before editing.
6. After approval: create_track (V1 main, V2 overlays, A1 music if any), add_clip, and add transitions only where they help.
7. render_frame at 3–5 key moments and check them; then render_segment of the opening.`)
  );

  server.registerPrompt(
    "export_for_platform",
    {
      title: "Export for a platform",
      description: "Choose the right preset, check the canvas, render and validate.",
      argsSchema: z.object({
        project_id: z.string().describe("Project to export"),
        preset: z.string().optional().describe(`Preset id: ${EXPORT_PRESETS.map((p) => p.id).join(", ")}`)
      })
    },
    ({ project_id, preset }) =>
      user(`Export project ${project_id}${preset ? ` with preset ${preset}` : ""}.

1. inspect_project and list_capabilities section "export". If no preset was given, pick the one that matches the project canvas and say why.
2. If the preset's canvas differs from the project canvas, stop and tell me (the picture would be letterboxed, not reframed).
3. list_assets with check_files true; relink anything missing before rendering.
4. render_video; follow get_render_status until it finishes.
5. Report the validation result. Report technical checks as technical only. Do not claim visual quality unless you inspected frames with render_frame.`)
  );

  server.registerPrompt(
    "caption_and_clean",
    {
      title: "Transcribe, clean up fillers and caption",
      description: "Transcribe the dialogue, cut fillers through a reviewed plan, then generate styled captions that follow the edit.",
      argsSchema: z.object({
        project_id: z.string().describe("Project to edit"),
        caption_preset: z.string().optional().describe("youtube, shorts, reels, tiktok, tutorial, documentary or product_demo"),
        burn_in: z.string().optional().describe('"yes" to draw captions into the picture')
      })
    },
    ({ project_id, caption_preset, burn_in }) =>
      user(`Clean up and caption project ${project_id}.

1. list_capabilities section "speech". If transcription is unavailable, tell me what to install and stop.
2. get_timeline; find the main dialogue asset. transcribe_audio on it with keep_fillers true (follow the job with get_render_status).
3. remove_fillers. Show me: number of cuts, total time removed, the lowest-confidence matches with their text, and warnings. Wait for my approval, then apply_edit_plan (or only the operations I approve).
4. generate_subtitles with preset ${caption_preset ?? "youtube"}${burn_in === "yes" ? " and burn_in true" : ""}. Show me the first cues and point out names, numbers and terms I should proofread (the transcript is a model interpretation).
5. ${burn_in === "yes" ? "render_frame at two moments with captions and look at them: legible, inside the safe area, not covering faces or UI. Report only what you saw." : "export_timeline as srt so I can upload it separately."}`)
  );

  server.registerPrompt(
    "narrate_outline",
    {
      title: "Narrate a video from an outline",
      description: "Turn an outline into a narration script, synthesise it with a local voice and duck the music under it.",
      argsSchema: z.object({
        project_id: z.string().describe("Project to narrate"),
        outline: z.string().describe("Outline or script, one point per line")
      })
    },
    ({ project_id, outline }) =>
      user(`Add narration to project ${project_id} from this outline:

${outline}

1. list_voices. If narration is unavailable, tell me what to install and stop. Tell me each voice's licence; pick one that allows my use, or ask.
2. get_timeline and the markers/scenes (detect_scenes if useful) to see where each point belongs.
3. Write a short narration script: one segment per point, about 2.5 words per second of the section it covers. Show it to me with proposed start times and wait for my approval.
4. generate_narration with the approved segments and their "at" times.
5. If there is a music track: apply_audio_ducking with trigger "clips" and the narration track as trigger_track_id (about -12 dB).
6. render_segment of the first section so I can listen; report any segment that runs into the next one.`)
  );

  server.registerPrompt(
    "quality_check",
    {
      title: "Quality check an edit",
      description: "Deterministic checks plus a frame-by-frame look at key moments, reported separately.",
      argsSchema: z.object({ project_id: z.string().describe("Project to check") })
    },
    ({ project_id }) =>
      user(`Run a quality check on project ${project_id}. Keep two separate sections: "Measured" (tool results) and "Visual review" (only frames you actually looked at).

Measured:
- list_assets with check_files true (missing/changed media).
- get_timeline: gaps between clips on V1, clips with disabled audio, very short clips (< 0.3 s), transitions.
- analyze_audio on the main dialogue asset(s): loudness vs -14 LUFS / -1 dBTP, clipping risk, long silences.
- detect_black_frames and detect_frozen_frames on the main video asset(s).
- If an export exists, validate_export on it.
- Subtitle tracks: cues that overlap, run past the timeline end, are on screen < 0.7 s, or have lines longer than the track's caption style allows.

Visual review:
- render_frame at the start, the end, each transition and two random points; describe what you see.

Finish with a prioritised fix list; do not change the project without my approval.`)
  );

  server.registerPrompt(
    "clean_up_audio",
    {
      title: "Clean up and level the audio",
      description: "Measure the audio, fix voice and level problems with effects, and verify with a second measurement.",
      argsSchema: z.object({
        project_id: z.string().describe("Project to work on"),
        target: z.string().optional().describe("Loudness target: youtube (-14 LUFS), podcast (-16) or broadcast (-23)")
      })
    },
    ({ project_id, target }) => {
      const lufs = target === "broadcast" ? -23 : target === "podcast" ? -16 : -14;
      return user(`Clean up the audio of project ${project_id} for ${target ?? "youtube"} (${lufs} LUFS, -1 dBTP).

1. get_timeline; note the speech and music tracks.
2. audio_quality_report with timeline: true, target_lufs ${lufs}. Also run it on each speech asset (asset_id) to separate source problems from mix problems.
3. Explain the issues in plain words, worst first. Clipping in a source cannot be undone, only softened: say so if found.
4. Propose fixes and wait for approval: enhance_audio on speech clips (strength by noise floor: about 0.3 if the floor is below -60 dBFS, 0.6 above -50), audio_denoise for steady hiss, high_pass or equalizer for rumble or boxiness, apply_audio_ducking for music under speech, normalize_audio (mode clips) so takes match, mix_audio to sit music about 12-18 LU under speech, a limiter only if peaks remain.
5. Apply them, then run audio_quality_report on the timeline again and compare before/after numbers.
6. Remind me that loudness is normalised at export (render_video loudness settings), and offer render_segment so I can listen. Do not claim it sounds better: only the measurements are known.`);
    }
  );

  server.registerPrompt(
    "color_grade",
    {
      title: "Correct and match colour",
      description: "Measure each shot, correct exposure and casts, match shots to a hero shot, and check every change visually.",
      argsSchema: z.object({
        project_id: z.string().describe("Project to work on"),
        hero_clip_id: z.string().optional().describe("Clip whose look the others should match"),
        look: z.string().optional().describe("Optional creative look, e.g. a LUT path or 'warm', 'cool', 'high contrast'")
      })
    },
    ({ project_id, hero_clip_id, look }) =>
      user(`Grade project ${project_id}.

1. get_timeline; list the video clips.
2. analyze_colors for each clip (clip_id). Summarise exposure, contrast and cast per clip in a table. render_frame one frame of each and say whether the "issues" look intended (night scene, sunset) or wrong; only judge frames you looked at.
3. ${hero_clip_id ? `Correct the hero clip ${hero_clip_id} first` : "Pick the best-exposed clip as the hero and tell me which"}: apply_color_correction mode auto (strength 0.6–0.8), then render_before_after and look at it.
4. match_color_grade every other clip of the same scene to the hero (reference_clip_id). Report distance_to_reference before/after; check each with render_before_after.
5. ${look ? `Apply the look "${look}" last (apply_lut for a LUT file, otherwise apply_color_correction manual or curves), on every clip, with the same settings.` : "Ask whether I want a creative look on top."}
6. generate_color_scopes on two key frames of the timeline and point out clipped highlights or crushed blacks.
7. Every change is an undoable effect; list them so I can tune them with update_effect.`)
  );

  server.registerPrompt(
    "cut_to_music",
    {
      title: "Cut to the beat",
      description: "Detect the music's beats and move existing cuts onto them through a reviewed plan.",
      argsSchema: z.object({
        project_id: z.string().describe("Project to edit"),
        music_asset_id: z.string().describe("The music asset (already on the timeline)"),
        feel: z.string().optional().describe("every_beat, half_time or per_bar")
      })
    },
    ({ project_id, music_asset_id, feel }) => {
      const nth = feel === "per_bar" ? 4 : feel === "half_time" ? 2 : 1;
      return user(`Cut project ${project_id} to the music asset ${music_asset_id}.

1. get_timeline. The music must be on an audio track and the picture cuts on a video track with back-to-back clips.
2. detect_beats on ${music_asset_id} with add_markers true, marker_every 4. Report the BPM, tempo confidence and alternative tempos. If confidence is low, warn that the grid may be wrong.
3. save_project with label "before beat sync".
4. synchronize_to_music with music_asset_id ${music_asset_id}, every_nth_beat ${nth}, max_shift_seconds 0.25.
5. Show the plan: how many cuts move, by how much, and which cuts could not be reached. Wait for my approval, then apply_edit_plan.
6. render_segment over a few cuts so I can watch them; do not claim they are on the beat unless I confirm after watching.`);
    }
  );

  server.registerPrompt(
    "cut_down_recording",
    {
      title: "Cut a long recording down",
      description: "Tighten a talking recording (retakes, pauses) and propose shorter versions through reviewed plans, then check the result.",
      argsSchema: z.object({
        project_id: z.string().describe("Project with the recording on the timeline"),
        targets: z.string().optional().describe("Comma-separated target lengths in seconds, e.g. 30,60"),
        keywords: z.string().optional().describe("Comma-separated topics that matter most")
      })
    },
    ({ project_id, targets, keywords }) => {
      const lengths = (targets ?? "30,60").split(",").map((t) => Number(t.trim())).filter((t) => t > 0);
      const words = (keywords ?? "").split(",").map((k) => k.trim()).filter(Boolean);
      return user(`Cut down the recording in project ${project_id}.

1. get_timeline and get_project_status. If the main clip has speech and no transcript exists, transcribe_audio it (keep_fillers true).
2. save_project with label "before cut-down".
3. create_edit_plan strategy remove_repeated_takes. Show each operation's removed and kept text; wait for my approval before apply_edit_plan.
4. create_edit_plan strategy jump_cuts (min_pause_seconds 0.5). Report how much it removes; apply after my approval.
5. generate_edit_alternatives with targets_seconds ${JSON.stringify(lengths.length >= 2 ? lengths : [...lengths, (lengths[0] ?? 30) * 2])}${words.length ? ` and keywords ${JSON.stringify(words)}` : ""}. For each version list the kept moments with their text and score. Scores are a ranking heuristic: say so, and do not call a moment "the best part" on the score alone.
6. For each version I want to keep: apply_edit_plan, duplicate_project (the copy keeps that version), then undo here before applying the next. Plans made before a change go stale, so make all versions first.
7. suggest_broll on the result; list where cut-aways would help and which imported clips might fit.
8. run_quality_check with render true and look at the contact sheet before reporting.`);
    }
  );
}
