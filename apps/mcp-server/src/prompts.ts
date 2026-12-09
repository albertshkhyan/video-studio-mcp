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

Visual review:
- render_frame at the start, the end, each transition and two random points; describe what you see.

Finish with a prioritised fix list; do not change the project without my approval.`)
  );
}
