---
name: continuity-editing
description: Keep space, time, action, eyelines, sound and colour continuous across cuts so the edit feels seamless. Use when cutting multi-camera or multi-take scenes, matching action between shots, using J-cuts and L-cuts, or fixing jarring cuts.
---

# Continuity editing

## Rules

1. **The 180° rule.** Keep the camera on one side of the line between two people, or the line of motion. Crossing it flips screen direction and confuses the viewer. Only cross on a shot that visibly moves across the line, or after a neutral shot straight down the line.
2. **The 30° rule.** Between two shots of the same subject, change the angle by at least 30°, or change the size clearly (medium to close). Otherwise the cut reads as a jump.
3. **Match action.** When cutting during a movement, the action should continue from where it was: same hand, same position, same phase. Overlap the action by a couple of frames rather than dropping it.
4. **Match eyelines and screen direction.** A person looking right should be answered by a person looking left. A subject exiting frame right should enter the next shot from frame left.
5. **Match sound.** Room tone should run under every cut in a scene. Fill gaps in dialogue with room tone, not silence. Crossfade audio across cuts briefly (a few frames).
6. **Use split edits.** For an L-cut, let the outgoing sound continue under the incoming picture. For a J-cut, start the incoming sound before its picture. In this studio: put the dialogue on an audio track (`add_clip` of the same asset on an audio track), set `audio_enabled: false` on the video clip with `update_clip`, then offset the audio clip with `move_clip` and trim it with `trim_clip`.
7. **Match colour.** Shots in one scene should share white balance, exposure and contrast. Use `match_color_grade` against one reference shot.
8. **Continuity of props and state.** A glass that is full in the wide shot must not be empty in the close-up. Pick takes that agree. If none do, cut away to a reaction or B-roll.

## Examples

**Two-camera interview.** Use one camera as the colour reference. `match_color_grade` the other camera's clips to it, with `reference_clip_id`. Cut to the close camera on emphasis and back to the wide for context. Never cut between them while the speaker is mid-word unless the audio stays on one continuous track.

**Cutting a walk from wide to close.** Cut while the foot is landing. Trim the incoming clip so the close-up starts 2–3 frames before the matching moment, so the step continues. Check with `render_frame` on both sides of the cut.

**A jump cut you can't avoid.** Cover it with B-roll (`suggest_broll`), a reaction shot, or a push-in (`animate_clip` with `zoom_in` and amount 0.1 on the second half) so the size changes.

## Anti-patterns

- Crossing the line mid-conversation without a reason.
- Cutting between two angles 10° apart.
- Dead silence between dialogue cuts in a scene that has room tone.
- A shot from another camera with visibly different white balance.
- Dropping the middle of an action at a match cut (the hand teleports).

## Validation criteria

- **measured:** `run_quality_check` shows no `audio_gaps` inside dialogue scenes (or they are explained).
- **measured:** `analyze_colors` on adjacent shots in a scene shows similar white balance and exposure after matching. Compare their reported averages, and note anything that `generate_color_scopes` shows clearly differs.
- **review:** you have rendered (`render_frame`) and inspected the last frame before and the first frame after every match cut, and checked the position and direction of the action.
- **review:** screen direction and eyelines agree across each dialogue exchange, checked on frames rather than assumed.
