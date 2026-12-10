---
name: cinematic-storytelling
description: Structure a video as a story: hook, setup, tension, payoff; sequence shots for meaning; use pacing, sound and reveals deliberately. Use when planning the order and arc of any edit longer than a few shots, trailers, brand films, documentaries and narrative pieces.
---

# Cinematic storytelling

Editing decides what the audience knows and when they learn it. This skill covers structure and sequencing. [editing-rhythm](../editing-rhythm/SKILL.md) covers timing within a sequence.

## Rules

1. **Know the one sentence.** Write down what the viewer should feel or understand at the end before choosing any shot. Every sequence should serve that sentence.
2. **Hook, setup, development, payoff.** Open on the strongest question or image you have, not on logos or context. Give just enough setup to care. Raise the stakes or complexity. Pay off what the opening promised.
3. **Sequence shots in threes or more.** A single shot is a statement; a sequence is a thought. Wide, then medium, then close moves the viewer in. Close, then wide is a reveal.
4. **Withhold, then reveal.** Show the reaction before the cause, or the detail before the context, when you want curiosity. Use it sparingly.
5. **Cut on change.** A new shot should bring new information: a new angle, a new action, a new emotion. Two shots that say the same thing in a row slow the story down.
6. **Let sound lead.** Bring in the next scene's sound before its picture (a J-cut), or let the previous sound carry over the new picture (an L-cut). Use these to join scenes smoothly.
7. **Give the peak room.** Before the emotional or informational climax, slow the cutting and drop the music or bring it down. After the climax, hold the shot longer than feels necessary.
8. **End on purpose.** End on an image, a line, or a call to action. Don't fade out on whatever happened to be last.

## Examples

**A trailer from a long recording.**
1. Run `generate_video_summary` to get chapters and keywords, then `generate_highlights` with `target_seconds: 60`.
2. Reorder the strongest moments: question, escalation, payoff, title. Use `move_clip`; put the trailer in a `duplicate_project` copy.
3. Run `detect_beats` on the music, then `synchronize_to_music` so the escalation cuts land on beats.
4. End on a held frame: `extract_frames` at the final moment, `import_media` the still, `add_clip` it for about 2 s, then `add_transition` `dip_to_black` on it.

**A customer story.** Open on the result (the customer smiling, the metric), go back to the problem, show the turning point, then return to the result with its context now understood. Find each piece with `search_transcript` ("before", "problem", "changed").

**A documentary scene.** Start wide to establish the place. Cut to the person (medium), then the close detail that matters. Lay the interview in as an L-cut over the detail shots.

## Anti-patterns

- Opening with a 10-second logo sting, a title card or "Hi, welcome to…".
- Chronological order by default when a different order tells the story better.
- Using every good shot. Cut the good ones that don't serve the sentence.
- Music that peaks somewhere other than the story's climax.
- Explaining in narration what the picture already shows.
- Ending with a slow fade on dead air.

## Validation criteria

- **review:** you can state the one sentence, and each sequence (shown by markers) maps to hook, setup, development or payoff.
- **review:** the first 5 seconds contain the hook. Check with `render_segment` for 0–5 s and say what is in it.
- **measured:** the climax falls in the last third of the timeline. Mark it with `add_marker` and compare it with the duration.
- **measured:** where you planned music hits, the music peak and the climax marker are within one beat of each other (`detect_beats`).
- **review:** a viewer seeing only the hook and the ending would understand the promise and the payoff.
