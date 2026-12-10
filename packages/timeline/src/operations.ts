import {
  type CaptionStyle,
  type CueWord,
  type Clip,
  type EffectInstance,
  type Keyframe,
  type KeyframeProperty,
  type Marker,
  type Rational,
  type SubtitleCue,
  type Ticks,
  type Track,
  type TrackKind,
  type Transform,
  type TransitionType,
  type VideoProject,
  ClipSchema,
  EffectValidationError,
  KEYFRAME_RANGES,
  TransformSchema,
  getEffectDefinition,
  invert,
  isDipTransition,
  normalizeEffectParams,
  reduceRational,
  scaleTicks
} from "@video-studio/project-schema";
import { TimelineError } from "./errors.js";
import {
  assertUnlocked,
  assetSourceLength,
  clipEnd,
  frameTicks,
  isTrackCompatible,
  nextAdjacent,
  overlapping,
  previousAdjacent,
  requireAsset,
  requireClip,
  requireTrack,
  sliceKeyframes,
  snap,
  sortTrack,
  sourceDuration,
  sourceOut,
  speedIsValid
} from "./queries.js";

// ---------------------------------------------------------------------------
// Edit context and wrapper

export interface EditContext {
  newId(prefix: string): string;
  now(): string;
}

const ID_ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789";

export function randomId(prefix: string, length = 12): string {
  const bytes = new Uint8Array(length);
  globalThis.crypto.getRandomValues(bytes);
  let out = "";
  for (const b of bytes) out += ID_ALPHABET[b % ID_ALPHABET.length];
  return `${prefix}_${out}`;
}

export const defaultContext: EditContext = {
  newId: (prefix) => randomId(prefix),
  now: () => new Date().toISOString()
};

export interface EditTools {
  ctx: EditContext;
  warn(message: string): void;
}

export interface EditOutcome<T> {
  project: VideoProject;
  result: T;
  warnings: string[];
}

/**
 * Run a mutating edit on a deep copy of the project. The original is never
 * modified; on success the copy gets a new revision and timestamp.
 */
export function edit<T>(
  project: VideoProject,
  mutate: (draft: VideoProject, tools: EditTools) => T,
  ctx: EditContext = defaultContext
): EditOutcome<T> {
  const draft = structuredClone(project);
  const warnings: string[] = [];
  const result = mutate(draft, { ctx, warn: (m) => warnings.push(m) });
  for (const track of draft.tracks) {
    sortTrack(track);
    pruneInvalidTransitions(draft, track, warnings);
  }
  draft.revision = project.revision + 1;
  draft.updatedAt = ctx.now();
  return { project: draft, result, warnings };
}

// ---------------------------------------------------------------------------
// Internal helpers

function assertPositive(value: Ticks, label: string): void {
  if (!(value > 0)) throw new TimelineError("invalid_argument", `${label} must be greater than zero.`);
}

function assertSourceInBounds(project: VideoProject, clip: Clip): void {
  const asset = requireAsset(project, clip.assetId);
  if (clip.sourceIn < 0) {
    throw new TimelineError("out_of_bounds", `Clip would start before the beginning of "${asset.name}".`, "Use a later source in-point.");
  }
  const tolerance = frameTicks(project);
  const available = assetSourceLength(asset);
  if (sourceOut(clip) > available + tolerance) {
    throw new TimelineError(
      "out_of_bounds",
      `Clip needs source media up to ${(sourceOut(clip) / 705_600_000).toFixed(3)} s but "${asset.name}" is ${(available / 705_600_000).toFixed(3)} s long.`,
      "Shorten the clip, lower the in-point, or increase the speed."
    );
  }
}

function assertNoOverlap(track: Track, start: Ticks, end: Ticks, exclude: ReadonlySet<string>): void {
  const hits = overlapping(track, start, end, exclude);
  if (hits.length > 0) {
    throw new TimelineError(
      "overlap",
      `That range overlaps ${hits.length} clip(s) on "${track.name}": ${hits.map((c) => c.id).join(", ")}.`,
      'Pick a free position, or pass mode "overwrite" or "insert".'
    );
  }
}

function withoutEffects(effects: EffectInstance[], types: string[], ctx: EditContext): EffectInstance[] {
  return effects.filter((e) => !types.includes(e.type)).map((e) => ({ ...e, id: ctx.newId("fx") }));
}

/** Shift the clip's head: drop `delta` timeline ticks from its start. */
function trimHead(clip: Clip, delta: Ticks): void {
  clip.keyframes = sliceKeyframes(clip.keyframes, delta, clip.duration);
  clip.sourceIn += scaleTicks(delta, clip.speed);
  clip.start += delta;
  clip.duration -= delta;
  delete clip.transitionIn;
}

/** Reveal `amount` more timeline ticks of source before the clip's head. */
function extendHead(clip: Clip, amount: Ticks): void {
  clip.keyframes = clip.keyframes.map((k) => ({ ...k, at: k.at + amount }));
  clip.sourceIn -= scaleTicks(amount, clip.speed);
  clip.start -= amount;
  clip.duration += amount;
  delete clip.transitionIn;
}

function trimTail(clip: Clip, newDuration: Ticks): void {
  clip.keyframes = sliceKeyframes(clip.keyframes, 0, newDuration);
  clip.duration = newDuration;
}

/** Split `clip` at absolute timeline time `at`; returns the new right-hand clip. */
function splitAt(track: Track, clip: Clip, at: Ticks, ctx: EditContext): Clip {
  const offset = at - clip.start;
  const right: Clip = {
    ...structuredClone(clip),
    id: ctx.newId("clip"),
    start: at,
    duration: clip.duration - offset,
    sourceIn: clip.sourceIn + scaleTicks(offset, clip.speed),
    keyframes: sliceKeyframes(clip.keyframes, offset, clip.duration),
    effects: withoutEffects(clip.effects, ["fade_in", "audio_fade_in"], ctx)
  };
  delete right.transitionIn;
  clip.keyframes = sliceKeyframes(clip.keyframes, 0, offset);
  clip.duration = offset;
  clip.effects = clip.effects.filter((e) => e.type !== "fade_out" && e.type !== "audio_fade_out");
  track.clips.push(right);
  return right;
}

/** Remove everything in [start, end) on one track, splitting or trimming clips at the edges. */
function clearRange(track: Track, start: Ticks, end: Ticks, ctx: EditContext): void {
  for (const clip of [...track.clips]) {
    const cEnd = clipEnd(clip);
    if (clip.start >= end || cEnd <= start) continue;
    if (clip.start >= start && cEnd <= end) {
      track.clips = track.clips.filter((c) => c.id !== clip.id);
    } else if (clip.start < start && cEnd > end) {
      splitAt(track, clip, end, ctx);
      trimTail(clip, start - clip.start);
    } else if (clip.start < start) {
      trimTail(clip, start - clip.start);
    } else {
      trimHead(clip, end - clip.start);
    }
  }
  const kept: SubtitleCue[] = [];
  const add = (cue: SubtitleCue | undefined) => cue && kept.push(cue);
  for (const cue of track.cues) {
    if (cue.start >= end || cue.end <= start) kept.push(cue);
    else if (cue.start < start && cue.end > end) add(cutCue({ ...cue, end: cue.end - (end - start) }, cue, start, end));
    else if (cue.start < start) add(cutCue({ ...cue, end: start }, cue, start, end));
    else if (cue.end > end) add(cutCue({ ...cue, start: end }, cue, start, end));
  }
  track.cues = kept;
}

/**
 * Keep a cue's word timings and text in step with a ripple cut of [start, end):
 * words mostly inside the cut are dropped from both, words after it move up
 * when the cue itself is not shifted later (it spans the cut).
 */
function cutCue(next: SubtitleCue, original: SubtitleCue, start: Ticks, end: Ticks): SubtitleCue | undefined {
  if (!original.words?.length) return next;
  const delta = end - start;
  const spans = original.start < start && original.end > end;
  const lines = original.text.split("\n").map((l) => l.trim().split(/\s+/).filter(Boolean));
  const keep = original.words.map((w) => {
    const mid = (w.start + w.end) / 2;
    return mid < start || mid >= end;
  });
  const words = original.words
    .filter((_, i) => keep[i])
    .map((w) => {
      const before = (w.start + w.end) / 2 < start;
      let a = before ? w.start : Math.max(w.start, end);
      let b = before ? Math.min(w.end, start) : w.end;
      if (spans && !before) {
        a -= delta;
        b -= delta;
      }
      a = Math.max(next.start, Math.min(a, next.end));
      b = Math.max(a, Math.min(b, next.end));
      return { ...w, start: a, end: b };
    });
  if (words.length === 0) return undefined;
  const aligned = lines.reduce((n, l) => n + l.length, 0) === original.words.length;
  if (!aligned) {
    // Text and words disagree (edited by hand): keep the text, drop the timings.
    const { words: _dropped, ...rest } = next;
    return rest;
  }
  let i = 0;
  const text = lines
    .map((line) => line.filter(() => keep[i++]).join(" "))
    .filter(Boolean)
    .join("\n");
  return { ...next, text, words };
}

function shiftAfter(track: Track, from: Ticks, delta: Ticks, excludeId?: string): void {
  for (const clip of track.clips) {
    if (clip.id !== excludeId && clip.start >= from) clip.start += delta;
  }
  for (const cue of track.cues) {
    if (cue.start >= from) {
      cue.start += delta;
      cue.end += delta;
      if (cue.words) cue.words = cue.words.map((w) => ({ ...w, start: w.start + delta, end: w.end + delta }));
    }
  }
  if (track.clips.some((c) => c.start < 0) || track.cues.some((c) => c.start < 0)) {
    throw new TimelineError("out_of_bounds", "The edit would move content before time zero.");
  }
}

function pruneInvalidTransitions(project: VideoProject, track: Track, warnings: string[]): void {
  for (const clip of track.clips) {
    if (!clip.transitionIn) continue;
    const prev = previousAdjacent(track, clip);
    const d = clip.transitionIn.durationTicks;
    let problem: string | undefined;
    if (!prev) problem = "no clip ends exactly where it starts";
    else if (d > clip.duration || d > prev.duration) problem = "the transition is longer than one of the clips";
    else if (!isDipTransition(clip.transitionIn.type)) {
      const asset = project.assets.find((a) => a.id === prev.assetId);
      if (asset && asset.kind !== "image" && sourceOut(prev) + scaleTicks(d, prev.speed) > assetSourceLength(asset) + frameTicks(project)) {
        problem = "the previous clip has no source handle for the transition";
      }
    }
    if (problem) {
      warnings.push(`Removed the ${clip.transitionIn.type} on clip ${clip.id}: ${problem}.`);
      delete clip.transitionIn;
    }
  }
}

function makeClip(fields: Partial<Clip> & Pick<Clip, "id" | "assetId" | "start" | "duration" | "sourceIn">): Clip {
  return ClipSchema.parse(fields);
}

// ---------------------------------------------------------------------------
// Tracks and markers

export function createTrack(
  project: VideoProject,
  ctx: EditContext,
  input: { kind: TrackKind; name?: string; index?: number; language?: string }
): Track {
  const sameKind = project.tracks.filter((t) => t.kind === input.kind).length;
  const prefix = input.kind === "video" ? "V" : input.kind === "audio" ? "A" : "S";
  const track: Track = {
    id: ctx.newId("track"),
    kind: input.kind,
    name: input.name ?? `${prefix}${sameKind + 1}`,
    muted: false,
    solo: false,
    locked: false,
    hidden: false,
    volume: 1,
    clips: [],
    cues: [],
    burnIn: false,
    ...(input.language ? { language: input.language } : {})
  };
  const index = input.index === undefined ? project.tracks.length : Math.max(0, Math.min(input.index, project.tracks.length));
  project.tracks.splice(index, 0, track);
  return track;
}

export interface TrackPatch {
  name?: string;
  muted?: boolean;
  solo?: boolean;
  locked?: boolean;
  hidden?: boolean;
  volume?: number;
  burnIn?: boolean;
  captionStyle?: CaptionStyle;
}

export function updateTrack(project: VideoProject, trackId: string, patch: TrackPatch): Track {
  const track = requireTrack(project, trackId);
  if ((patch.burnIn !== undefined || patch.captionStyle !== undefined) && track.kind !== "subtitle") {
    throw new TimelineError("incompatible", `Track "${track.name}" is not a subtitle track; caption settings apply to subtitle tracks only.`);
  }
  Object.assign(track, Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined)));
  return track;
}

export function removeTrack(project: VideoProject, trackId: string, force: boolean): void {
  const track = requireTrack(project, trackId);
  assertUnlocked(track);
  if (!force && (track.clips.length > 0 || track.cues.length > 0)) {
    throw new TimelineError("conflict", `Track "${track.name}" is not empty.`, "Pass force: true to delete it with its clips.");
  }
  project.tracks = project.tracks.filter((t) => t.id !== trackId);
}

export function addMarker(project: VideoProject, ctx: EditContext, input: Omit<Marker, "id">): Marker {
  const marker: Marker = { id: ctx.newId("marker"), ...input, at: snap(project, input.at) };
  project.markers.push(marker);
  project.markers.sort((a, b) => a.at - b.at);
  return marker;
}

export function removeMarker(project: VideoProject, markerId: string): void {
  if (!project.markers.some((m) => m.id === markerId)) throw new TimelineError("not_found", `Marker ${markerId} not found.`);
  project.markers = project.markers.filter((m) => m.id !== markerId);
}

// ---------------------------------------------------------------------------
// Clips

export type PlacementMode = "fail" | "overwrite" | "insert";

export interface AddClipInput {
  trackId: string;
  assetId: string;
  start: Ticks;
  sourceIn?: Ticks;
  duration?: Ticks;
  speed?: Rational;
  mode?: PlacementMode;
  name?: string;
  volume?: number;
  audioEnabled?: boolean;
  transform?: Partial<Transform>;
}

const DEFAULT_IMAGE_SECONDS = 5;

export function addClip(project: VideoProject, tools: EditTools, input: AddClipInput): Clip {
  const { ctx } = tools;
  const track = requireTrack(project, input.trackId);
  assertUnlocked(track);
  if (track.kind === "subtitle") {
    throw new TimelineError("incompatible", "Subtitle tracks hold cues, not clips.", "Use update_subtitles for subtitle tracks.");
  }
  const asset = requireAsset(project, input.assetId);
  if (asset.status !== "online") {
    throw new TimelineError("conflict", `Asset "${asset.name}" is ${asset.status}.`, "Relink it with relink_asset first.");
  }
  if (!isTrackCompatible(track.kind, asset)) {
    throw new TimelineError(
      "incompatible",
      `A ${asset.kind} asset${asset.kind === "video" && !asset.media.hasAudio ? " without audio" : ""} cannot go on ${track.kind} track "${track.name}".`,
      track.kind === "audio" ? "Use a video track for pictures." : "Use an audio track for audio-only media."
    );
  }
  const speed = reduceRational(input.speed ?? { num: 1, den: 1 });
  if (!speedIsValid(speed)) throw new TimelineError("invalid_argument", "Speed must be between 0.1x and 16x.");
  const sourceIn = asset.kind === "image" ? 0 : input.sourceIn ?? 0;
  const available = assetSourceLength(asset);
  if (sourceIn >= available) throw new TimelineError("out_of_bounds", `In-point is past the end of "${asset.name}".`);
  const start = snap(project, input.start);
  let duration: Ticks;
  if (input.duration !== undefined) {
    duration = snap(project, input.duration);
  } else if (asset.kind === "image") {
    duration = snap(project, DEFAULT_IMAGE_SECONDS * 705_600_000);
  } else {
    duration = snap(project, scaleTicks(available - sourceIn, invert(speed)), "floor");
  }
  assertPositive(duration, "Clip duration");

  const clip = makeClip({
    id: ctx.newId("clip"),
    assetId: asset.id,
    start,
    duration,
    sourceIn,
    speed,
    ...(input.name ? { name: input.name } : {}),
    ...(input.volume !== undefined ? { volume: input.volume } : {}),
    ...(input.audioEnabled !== undefined ? { audioEnabled: input.audioEnabled } : {}),
    transform: TransformSchema.parse(input.transform ?? {})
  });
  assertSourceInBounds(project, clip);

  const mode = input.mode ?? "fail";
  if (mode === "fail") assertNoOverlap(track, start, start + duration, new Set());
  else if (mode === "overwrite") clearRange(track, start, start + duration, ctx);
  else {
    const straddling = track.clips.find((c) => c.start < start && clipEnd(c) > start);
    if (straddling) splitAt(track, straddling, start, ctx);
    shiftAfter(track, start, duration);
  }
  track.clips.push(clip);
  return clip;
}

export interface ClipPatch {
  name?: string;
  enabled?: boolean;
  volume?: number;
  audioEnabled?: boolean;
  transform?: Partial<Transform>;
  groupId?: string | null;
}

export function updateClip(project: VideoProject, clipId: string, patch: ClipPatch): Clip {
  const { track, clip } = requireClip(project, clipId);
  assertUnlocked(track);
  if (patch.name !== undefined) clip.name = patch.name;
  if (patch.enabled !== undefined) clip.enabled = patch.enabled;
  if (patch.volume !== undefined) clip.volume = patch.volume;
  if (patch.audioEnabled !== undefined) clip.audioEnabled = patch.audioEnabled;
  if (patch.transform) clip.transform = TransformSchema.parse({ ...clip.transform, ...patch.transform });
  if (patch.groupId === null) delete clip.groupId;
  else if (patch.groupId !== undefined) clip.groupId = patch.groupId;
  return clip;
}

export function removeClip(project: VideoProject, clipId: string, ripple: boolean): void {
  const { track, clip } = requireClip(project, clipId);
  assertUnlocked(track);
  track.clips = track.clips.filter((c) => c.id !== clipId);
  if (ripple) shiftAfter(track, clipEnd(clip), -clip.duration);
}

export function splitClip(project: VideoProject, ctx: EditContext, clipId: string, at: Ticks): { left: Clip; right: Clip } {
  const { track, clip } = requireClip(project, clipId);
  assertUnlocked(track);
  const cut = snap(project, at);
  if (cut <= clip.start || cut >= clipEnd(clip)) {
    throw new TimelineError(
      "out_of_bounds",
      "The split point must fall strictly inside the clip.",
      `Clip ${clip.id} spans ${clip.start}..${clipEnd(clip)} ticks.`
    );
  }
  const right = splitAt(track, clip, cut, ctx);
  return { left: clip, right };
}

/** Move one clip edge. With ripple, later clips on the track shift to close or open the gap. */
export function trimClip(project: VideoProject, clipId: string, edge: "start" | "end", to: Ticks, ripple: boolean): Clip {
  const { track, clip } = requireClip(project, clipId);
  assertUnlocked(track);
  const target = snap(project, to);
  const exclude = new Set([clip.id]);
  if (edge === "start") {
    const delta = target - clip.start;
    if (delta === 0) return clip;
    if (delta >= clip.duration) throw new TimelineError("out_of_bounds", "Trimming the start past the clip end would remove the clip.", "Use remove_clip instead.");
    const originalStart = clip.start;
    const oldEnd = clipEnd(clip);
    if (delta > 0) trimHead(clip, delta);
    else extendHead(clip, -delta);
    assertSourceInBounds(project, clip);
    if (ripple) {
      // Ripple: the clip keeps its position and later clips close/open the gap.
      clip.start = originalStart;
      shiftAfter(track, oldEnd, -delta, clip.id);
    } else {
      assertNoOverlap(track, clip.start, clipEnd(clip), exclude);
    }
    return clip;
  }
  const newDuration = target - clip.start;
  assertPositive(newDuration, "Trimmed duration");
  const oldEnd = clipEnd(clip);
  if (newDuration < clip.duration) trimTail(clip, newDuration);
  else clip.duration = newDuration;
  assertSourceInBounds(project, clip);
  if (ripple) shiftAfter(track, oldEnd, target - oldEnd, clip.id);
  else assertNoOverlap(track, clip.start, clipEnd(clip), exclude);
  return clip;
}

/** Roll edit: move the cut between `clipId` and the clip that follows it. */
export function rollEdit(project: VideoProject, clipId: string, cutAt: Ticks): { left: Clip; right: Clip } {
  const { track, clip: left } = requireClip(project, clipId);
  assertUnlocked(track);
  const right = nextAdjacent(track, left);
  if (!right) throw new TimelineError("conflict", "Roll needs a clip that starts exactly where this one ends.", "Use trim_clip mode trim instead.");
  const cut = snap(project, cutAt);
  const delta = cut - clipEnd(left);
  if (delta === 0) return { left, right };
  if (cut <= left.start || cut >= clipEnd(right)) throw new TimelineError("out_of_bounds", "The new cut must stay inside both clips.");
  const transition = right.transitionIn;
  if (delta > 0) {
    left.duration += delta;
    trimHead(right, delta);
  } else {
    trimTail(left, left.duration + delta);
    extendHead(right, -delta);
  }
  // The cut moved but it is still a cut: keep its transition.
  if (transition) right.transitionIn = transition;
  assertSourceInBounds(project, left);
  assertSourceInBounds(project, right);
  return { left, right };
}

/** Slip: change which part of the source the clip shows, without moving it. */
export function slipClip(project: VideoProject, clipId: string, sourceDelta: Ticks): Clip {
  const { track, clip } = requireClip(project, clipId);
  assertUnlocked(track);
  clip.sourceIn += sourceDelta;
  assertSourceInBounds(project, clip);
  return clip;
}

/** Slide: move the clip; its neighbours shorten/extend so nothing else moves. */
export function slideClip(project: VideoProject, clipId: string, delta: Ticks): Clip {
  const { track, clip } = requireClip(project, clipId);
  assertUnlocked(track);
  const d = snap(project, delta);
  if (d === 0) return clip;
  const prev = previousAdjacent(track, clip);
  const next = nextAdjacent(track, clip);
  const newStart = clip.start + d;
  if (newStart < 0) throw new TimelineError("out_of_bounds", "Slide would move the clip before time zero.");
  if (prev) {
    const newDuration = prev.duration + d;
    assertPositive(newDuration, "Previous clip duration after slide");
    if (d < 0) trimTail(prev, newDuration);
    else prev.duration = newDuration;
    assertSourceInBounds(project, prev);
  }
  if (next) {
    if (d >= next.duration) throw new TimelineError("out_of_bounds", "Slide would consume the whole next clip.");
    if (d > 0) trimHead(next, d);
    else extendHead(next, -d);
    assertSourceInBounds(project, next);
  }
  clip.start = newStart;
  const exclude = new Set([clip.id, ...(prev ? [prev.id] : []), ...(next ? [next.id] : [])]);
  assertNoOverlap(track, clip.start, clipEnd(clip), exclude);
  return clip;
}

export function moveClip(
  project: VideoProject,
  ctx: EditContext,
  clipId: string,
  input: { start: Ticks; trackId?: string; mode?: "fail" | "overwrite" }
): Clip {
  const { track: from, clip } = requireClip(project, clipId);
  assertUnlocked(from);
  const to = input.trackId ? requireTrack(project, input.trackId) : from;
  assertUnlocked(to);
  const asset = requireAsset(project, clip.assetId);
  if (!isTrackCompatible(to.kind, asset)) throw new TimelineError("incompatible", `Clip cannot move to ${to.kind} track "${to.name}".`);
  const start = snap(project, input.start);
  from.clips = from.clips.filter((c) => c.id !== clip.id);
  if ((input.mode ?? "fail") === "overwrite") clearRange(to, start, start + clip.duration, ctx);
  else assertNoOverlap(to, start, start + clip.duration, new Set());
  clip.start = start;
  to.clips.push(clip);
  return clip;
}

/** Change speed while keeping the same source range. Duration changes accordingly. */
export function setClipSpeed(project: VideoProject, clipId: string, speed: Rational, ripple: boolean): Clip {
  const { track, clip } = requireClip(project, clipId);
  assertUnlocked(track);
  const reduced = reduceRational(speed);
  if (!speedIsValid(reduced)) throw new TimelineError("invalid_argument", "Speed must be between 0.1x and 16x.");
  const src = sourceDuration(clip);
  const oldEnd = clipEnd(clip);
  const newDuration = snap(project, scaleTicks(src, invert(reduced)), "floor");
  assertPositive(newDuration, "Clip duration at that speed");
  const ratio = newDuration / clip.duration;
  clip.keyframes = clip.keyframes.map((k) => ({ ...k, at: Math.round(k.at * ratio) }));
  clip.speed = reduced;
  clip.duration = newDuration;
  assertSourceInBounds(project, clip);
  if (ripple) shiftAfter(track, oldEnd, clipEnd(clip) - oldEnd, clip.id);
  else assertNoOverlap(track, clip.start, clipEnd(clip), new Set([clip.id]));
  return clip;
}

export interface SpeedRampInput {
  /** Clip-relative timeline time where the ramp begins (current timing). */
  at: Ticks;
  /** Length of the ramp in the clip's current timing. */
  length: Ticks;
  toSpeed: number;
  /** Number of constant-speed steps the ramp is made of. */
  steps: number;
  easing: "linear" | "ease_in_out";
}

/**
 * A speed ramp as a run of constant-speed pieces: the part before `at` keeps
 * its speed, the ramp is split into `steps` pieces of equal source length whose
 * speeds move from the current speed to `toSpeed`, and the rest plays at
 * `toSpeed`. Later clips on the same track ripple. Each piece is an ordinary
 * clip (grouped), so it stays editable; audio keeps its pitch per piece.
 */
export function speedRamp(project: VideoProject, ctx: EditContext, clipId: string, input: SpeedRampInput): Clip[] {
  const { track, clip } = requireClip(project, clipId);
  assertUnlocked(track);
  const from = clip.speed.num / clip.speed.den;
  if (!speedIsValid(reduceRational({ num: Math.round(input.toSpeed * 1000), den: 1000 }))) throw new TimelineError("invalid_argument", "Speed must be between 0.1x and 16x.");
  const frame = frameTicks(project);
  const at = snap(project, input.at);
  const end = Math.min(clip.duration, snap(project, input.at + input.length));
  if (at < 0 || at >= clip.duration || end <= at) throw new TimelineError("out_of_bounds", "The ramp must start inside the clip and have a positive length.", `The clip is ${clip.duration} ticks long.`);
  let steps = Math.max(2, Math.min(24, Math.round(input.steps)));
  // Every piece must stay at least two frames long at its new speed.
  const pieceLength = (n: number) => Math.floor((end - at) / n);
  const fastest = Math.max(from, input.toSpeed);
  while (steps > 2 && (pieceLength(steps) * from) / fastest < 2 * frame) steps--;
  if ((pieceLength(steps) * from) / fastest < 2 * frame) throw new TimelineError("out_of_bounds", "The ramp is too short for that speed change.", "Make the ramp longer.");
  const groupId = clip.groupId ?? ctx.newId("group");
  clip.groupId = groupId;
  // Cut: [head][ramp pieces...][tail]
  const pieces: Clip[] = [];
  let current = clip;
  if (at > 0) current = splitAt(track, clip, clip.start + at, ctx);
  const rampStart = current.start;
  for (let i = 1; i < steps; i++) {
    const cutAt = snap(project, rampStart + Math.round(((end - at) * i) / steps));
    pieces.push(current);
    if (cutAt > current.start && cutAt < clipEnd(current)) current = splitAt(track, current, cutAt, ctx);
  }
  pieces.push(current);
  let tail: Clip | undefined;
  const rampEnd = rampStart + (end - at);
  if (rampEnd < clipEnd(current) && rampEnd > current.start) tail = splitAt(track, current, snap(project, rampEnd), ctx);
  const ease = (x: number) => (input.easing === "ease_in_out" ? x * x * (3 - 2 * x) : x);
  const targets = pieces.map((_, i) => from + (input.toSpeed - from) * ease((i + 0.5) / pieces.length));
  for (const c of [...pieces, ...(tail ? [tail] : [])]) c.groupId = groupId;
  // Re-time from the end backwards so each ripple moves only clips already done.
  const all = [...pieces.map((c, i) => [c, targets[i]!] as const), ...(tail ? [[tail, input.toSpeed] as const] : [])];
  for (const [c, speed] of [...all].reverse()) {
    setClipSpeed(project, c.id, reduceRational({ num: Math.round(speed * 1000), den: 1000 }), true);
  }
  return [...pieces, ...(tail ? [tail] : [])];
}

/**
 * Remove [start, end) from the timeline and close the gap.
 * Applies to the given tracks, or to every unlocked track (keeps sync).
 */
export function rippleDelete(
  project: VideoProject,
  tools: EditTools,
  input: { start: Ticks; end: Ticks; trackIds?: string[] }
): { removedTicks: Ticks; tracks: string[] } {
  const start = snap(project, input.start);
  const end = snap(project, input.end);
  if (end <= start) throw new TimelineError("invalid_argument", "Range end must be after its start.");
  const targets = input.trackIds ? input.trackIds.map((id) => requireTrack(project, id)) : project.tracks.filter((t) => !t.locked);
  for (const t of targets) assertUnlocked(t);
  const skipped = project.tracks.filter((t) => !targets.includes(t) && (t.clips.length > 0 || t.cues.length > 0));
  if (skipped.length > 0) {
    tools.warn(`Tracks not rippled (may now be out of sync): ${skipped.map((t) => t.name).join(", ")}.`);
  }
  const delta = end - start;
  for (const track of targets) {
    clearRange(track, start, end, tools.ctx);
    shiftAfter(track, end, -delta);
  }
  if (!input.trackIds) {
    project.markers = project.markers.filter((m) => m.at < start || m.at >= end).map((m) => (m.at >= end ? { ...m, at: m.at - delta } : m));
  }
  return { removedTicks: delta, tracks: targets.map((t) => t.id) };
}

// ---------------------------------------------------------------------------
// Transitions, effects, keyframes, subtitles

export function addTransition(project: VideoProject, clipId: string, type: TransitionType, durationTicks: Ticks): Clip {
  const { track, clip } = requireClip(project, clipId);
  assertUnlocked(track);
  if (track.kind !== "video" && type !== "cross_dissolve") {
    throw new TimelineError("incompatible", `${type} only applies to video tracks.`, "Use cross_dissolve for audio crossfades.");
  }
  const duration = snap(project, durationTicks);
  assertPositive(duration, "Transition duration");
  const prev = previousAdjacent(track, clip);
  if (!prev) {
    throw new TimelineError("conflict", "A transition needs a previous clip that ends exactly where this clip starts.", "Move the clips together first (move_clip), or use a fade_in effect.");
  }
  if (duration > clip.duration || duration > prev.duration) {
    throw new TimelineError("out_of_bounds", "The transition is longer than one of the two clips.", "Use a shorter duration.");
  }
  if (!isDipTransition(type)) {
    const asset = requireAsset(project, prev.assetId);
    const needed = sourceOut(prev) + scaleTicks(duration, prev.speed);
    if (asset.kind !== "image" && needed > assetSourceLength(asset) + frameTicks(project)) {
      throw new TimelineError(
        "out_of_bounds",
        `The previous clip (${prev.id}) has no unused source media after its out point for a ${type} of that length.`,
        "Trim the previous clip's end earlier first (trim_clip with ripple), or use dip_to_black."
      );
    }
  }
  clip.transitionIn = { type, durationTicks: duration };
  return clip;
}

export function removeTransition(project: VideoProject, clipId: string): Clip {
  const { track, clip } = requireClip(project, clipId);
  assertUnlocked(track);
  delete clip.transitionIn;
  return clip;
}

export function applyEffect(
  project: VideoProject,
  ctx: EditContext,
  clipId: string,
  type: string,
  params: Record<string, number | string | boolean>
): EffectInstance {
  const { track, clip } = requireClip(project, clipId);
  assertUnlocked(track);
  const def = getEffectDefinition(type);
  if (def?.category === "video" && track.kind !== "video") {
    throw new TimelineError("incompatible", `"${type}" is a video effect but clip ${clip.id} is on an audio track.`);
  }
  let normalized: Record<string, number | string>;
  try {
    normalized = normalizeEffectParams(type, params, ["video", "audio"]);
  } catch (error) {
    if (error instanceof EffectValidationError) throw new TimelineError("invalid_argument", error.message, error.hint);
    throw error;
  }
  if (clip.effects.length >= 32) throw new TimelineError("conflict", "A clip can carry at most 32 effects.");
  const effect: EffectInstance = { id: ctx.newId("fx"), type, enabled: true, params: normalized };
  clip.effects.push(effect);
  return effect;
}

/** Change some parameters of an existing effect, or turn it on/off. Unchanged parameters keep their values. */
export function updateEffect(
  project: VideoProject,
  clipId: string,
  effectId: string,
  patch: { params?: Record<string, number | string | boolean>; enabled?: boolean }
): EffectInstance {
  const { track, clip } = requireClip(project, clipId);
  assertUnlocked(track);
  const effect = clip.effects.find((e) => e.id === effectId);
  if (!effect) throw new TimelineError("not_found", `Effect ${effectId} not found on clip ${clipId}.`, "get_timeline lists effect ids.");
  if (patch.params) {
    try {
      effect.params = normalizeEffectParams(effect.type, { ...(effect.params as Record<string, number | string>), ...patch.params }, ["video", "audio"]);
    } catch (error) {
      if (error instanceof EffectValidationError) throw new TimelineError("invalid_argument", error.message, error.hint);
      throw error;
    }
  }
  if (patch.enabled !== undefined) effect.enabled = patch.enabled;
  return effect;
}

export function removeEffect(project: VideoProject, clipId: string, effectId: string): void {
  const { track, clip } = requireClip(project, clipId);
  assertUnlocked(track);
  if (!clip.effects.some((e) => e.id === effectId)) throw new TimelineError("not_found", `Effect ${effectId} not found on clip ${clipId}.`);
  clip.effects = clip.effects.filter((e) => e.id !== effectId);
}

export function addKeyframe(project: VideoProject, clipId: string, keyframe: Keyframe): Clip {
  const { track, clip } = requireClip(project, clipId);
  assertUnlocked(track);
  if (keyframe.at < 0 || keyframe.at > clip.duration) {
    throw new TimelineError("out_of_bounds", "Keyframe time is clip-relative and must lie within the clip.", `Use 0..${clip.duration} ticks.`);
  }
  const range = KEYFRAME_RANGES[keyframe.property];
  if (!Number.isFinite(keyframe.value) || keyframe.value < range.min || keyframe.value > range.max) {
    throw new TimelineError("invalid_argument", `${keyframe.property} keyframes take values between ${range.min} and ${range.max}.`);
  }
  clip.keyframes = clip.keyframes.filter((k) => !(k.property === keyframe.property && k.at === keyframe.at));
  clip.keyframes.push(keyframe);
  clip.keyframes.sort((a, b) => a.at - b.at);
  return clip;
}

/** Remove a clip's keyframes for one property, or all of them. Returns how many were removed. */
export function removeKeyframes(project: VideoProject, clipId: string, property?: KeyframeProperty, at?: Ticks): number {
  const { track, clip } = requireClip(project, clipId);
  assertUnlocked(track);
  const before = clip.keyframes.length;
  clip.keyframes = clip.keyframes.filter((k) => !((property === undefined || k.property === property) && (at === undefined || k.at === at)));
  return before - clip.keyframes.length;
}

/** Replace a property's keyframes with a new set (validated, clip-relative). */
export function setKeyframes(project: VideoProject, clipId: string, property: KeyframeProperty, keyframes: ReadonlyArray<Omit<Keyframe, "property">>): Clip {
  const { track, clip } = requireClip(project, clipId);
  assertUnlocked(track);
  const range = KEYFRAME_RANGES[property];
  if (keyframes.length > 400) throw new TimelineError("invalid_argument", "At most 400 keyframes per property.", "Simplify the motion.");
  for (const k of keyframes) {
    if (k.at < 0 || k.at > clip.duration) throw new TimelineError("out_of_bounds", "Keyframe time is clip-relative and must lie within the clip.", `Use 0..${clip.duration} ticks.`);
    if (!Number.isFinite(k.value) || k.value < range.min || k.value > range.max) throw new TimelineError("invalid_argument", `${property} keyframes take values between ${range.min} and ${range.max}.`);
  }
  const byTime = new Map<number, Keyframe>();
  for (const k of keyframes) byTime.set(k.at, { property, at: k.at, value: k.value, interpolation: k.interpolation });
  clip.keyframes = [...clip.keyframes.filter((k) => k.property !== property), ...byTime.values()].sort((a, b) => a.at - b.at);
  return clip;
}

export function setSubtitleCues(
  project: VideoProject,
  tools: EditTools,
  trackId: string,
  cues: Array<{ start: Ticks; end: Ticks; text: string; speaker?: string; words?: CueWord[] }>,
  mode: "replace" | "append"
): SubtitleCue[] {
  const track = requireTrack(project, trackId);
  assertUnlocked(track);
  if (track.kind !== "subtitle") throw new TimelineError("incompatible", `Track "${track.name}" is not a subtitle track.`, "Create one with create_track kind subtitle.");
  const created = cues.map((c) => {
    if (c.end <= c.start) throw new TimelineError("invalid_argument", `Cue "${c.text.slice(0, 40)}" ends before it starts.`);
    return {
      id: tools.ctx.newId("cue"),
      start: snap(project, c.start),
      end: snap(project, c.end),
      text: c.text,
      ...(c.speaker ? { speaker: c.speaker } : {}),
      ...(c.words?.length ? { words: c.words.map((w) => ({ start: snap(project, w.start), end: Math.max(snap(project, w.start), snap(project, w.end)), text: w.text, ...(w.speaker ? { speaker: w.speaker } : {}) })) } : {})
    };
  });
  track.cues = mode === "replace" ? created : [...track.cues, ...created];
  track.cues.sort((a, b) => a.start - b.start);
  for (let i = 1; i < track.cues.length; i++) {
    if (track.cues[i]!.start < track.cues[i - 1]!.end) {
      tools.warn(`Cues ${track.cues[i - 1]!.id} and ${track.cues[i]!.id} overlap.`);
    }
  }
  return created;
}

// ---------------------------------------------------------------------------
// Audio ducking

export interface DuckingOptions {
  /** Linear gain while ducked (0.25 ≈ -12 dB). */
  duckGain: number;
  /** Fade down before speech starts (ticks). */
  attack: Ticks;
  /** Fade back up after speech ends (ticks). */
  release: Ticks;
  /** Replace existing volume keyframes; otherwise clips that have them are refused. */
  replace: boolean;
}

/**
 * Lower the clips of `trackId` under the given timeline ranges by writing
 * volume keyframes (clip-relative, multiplied with the clip volume).
 */
export function applyDucking(
  project: VideoProject,
  tools: EditTools,
  trackId: string,
  ranges: ReadonlyArray<{ start: Ticks; end: Ticks }>,
  options: DuckingOptions
): { clipsChanged: string[]; duckedRanges: number } {
  const track = requireTrack(project, trackId);
  assertUnlocked(track);
  if (track.kind === "subtitle") throw new TimelineError("incompatible", "Subtitle tracks have no audio to duck.");
  if (options.duckGain < 0 || options.duckGain >= 1) throw new TimelineError("invalid_argument", "The ducked gain must be between 0 and 1.");
  // Merge ranges whose fades would overlap.
  const sorted = [...ranges].filter((r) => r.end > r.start).sort((a, b) => a.start - b.start);
  const merged: Array<{ start: Ticks; end: Ticks }> = [];
  for (const r of sorted) {
    const last = merged[merged.length - 1];
    if (last && r.start - options.attack <= last.end + options.release) last.end = Math.max(last.end, r.end);
    else merged.push({ ...r });
  }
  const changed: string[] = [];
  for (const clip of track.clips) {
    const end = clipEnd(clip);
    const hits = merged.filter((r) => r.start - options.attack < end && r.end + options.release > clip.start);
    if (hits.length === 0) continue;
    const existing = clip.keyframes.filter((k) => k.property === "volume");
    if (existing.length && !options.replace) {
      throw new TimelineError("conflict", `Clip ${clip.id} already has volume keyframes.`, "Pass replace: true to overwrite them.");
    }
    const points = new Map<Ticks, number>();
    const put = (at: Ticks, value: number) => {
      const local = Math.max(0, Math.min(clip.duration, at - clip.start));
      // A ducked value wins over a full-level value at the same instant.
      points.set(local, Math.min(points.get(local) ?? Infinity, value));
    };
    for (const r of hits) {
      put(r.start - options.attack, 1);
      put(r.start, options.duckGain);
      put(r.end, options.duckGain);
      put(r.end + options.release, 1);
    }
    clip.keyframes = [
      ...clip.keyframes.filter((k) => k.property !== "volume"),
      ...[...points.entries()].sort((a, b) => a[0] - b[0]).map(([at, value]) => ({ property: "volume" as const, at, value, interpolation: "linear" as const }))
    ];
    changed.push(clip.id);
  }
  if (changed.length === 0) tools.warn("No clip on the track overlaps the ranges to duck under.");
  return { clipsChanged: changed, duckedRanges: merged.length };
}

// ---------------------------------------------------------------------------
// Narration synchronisation

export interface NarrationSyncOptions {
  /** Timeline instants (ticks) the clips should start at, in any order. */
  anchors: readonly Ticks[];
  /** Added to every anchor (a short delay after a cut sounds natural). */
  offset: Ticks;
  /** Space kept between a clip that runs long and the next clip. */
  minGap: Ticks;
  /** Speed a clip up (pitch kept) to end before the next anchor, up to this factor; 1 = never. */
  maxSpeedUp: number;
  /** Where the clips after the last anchor go: one after another (minGap apart), or where they are. */
  extraClips: "follow" | "keep";
}

export interface NarrationSyncEntry {
  clipId: string;
  from: Ticks;
  to: Ticks;
  anchor?: Ticks;
  /** How far after its anchor the clip starts because the clip before it ran long. */
  late: Ticks;
  /** How far the clip still runs past the next anchor. */
  overrun: Ticks;
  speedUp?: number;
}

/**
 * Re-lay the clips of a narration track so the n-th clip (by current start)
 * starts at the n-th anchor. Clips never overlap: a clip that would start
 * before the previous one ends starts late, and a long clip may be sped up
 * (within maxSpeedUp) to end before the next anchor. Every clip keeps its
 * source range, so the change is fully reversible with undo.
 */
export function synchronizeNarration(
  project: VideoProject,
  tools: EditTools,
  trackId: string,
  options: NarrationSyncOptions
): { entries: NarrationSyncEntry[]; unusedAnchors: Ticks[] } {
  const track = requireTrack(project, trackId);
  assertUnlocked(track);
  if (track.kind !== "audio") throw new TimelineError("incompatible", `Track "${track.name}" is not an audio track.`);
  if (track.clips.length === 0) throw new TimelineError("invalid_argument", `Track "${track.name}" has no clips to synchronise.`);
  if (!(options.maxSpeedUp >= 1 && options.maxSpeedUp <= 2)) throw new TimelineError("invalid_argument", "maxSpeedUp must be between 1 and 2.");
  const anchors = [...new Set(options.anchors.map((a) => Math.max(0, snap(project, a + options.offset))))].sort((a, b) => a - b);
  if (anchors.length === 0) throw new TimelineError("invalid_argument", "No anchors to synchronise to.");
  const clips = [...track.clips].sort((a, b) => a.start - b.start);
  track.clips = [];
  const entries: NarrationSyncEntry[] = [];
  let prevEnd = 0;
  for (const [i, clip] of clips.entries()) {
    const from = clip.start;
    const anchor = anchors[i];
    const gapAfterPrev = i === 0 ? 0 : prevEnd + options.minGap;
    let start: Ticks;
    if (anchor !== undefined) start = Math.max(anchor, gapAfterPrev);
    else if (options.extraClips === "keep") start = Math.max(clip.start, gapAfterPrev);
    else start = gapAfterPrev;
    start = Math.max(start, snap(project, start, "ceil"));
    clip.start = start;
    track.clips.push(clip);
    const next = anchors[i + 1];
    let speedUp: number | undefined;
    if (anchor !== undefined && next !== undefined && clipEnd(clip) > next - options.minGap && options.maxSpeedUp > 1) {
      const window = next - options.minGap - start;
      const needed = window > 0 ? clip.duration / window : Infinity;
      const factor = Math.min(needed, options.maxSpeedUp);
      if (factor > 1.001) {
        const current = clip.speed.num / clip.speed.den;
        const speed = reduceRational({ num: Math.round(current * factor * 1000), den: 1000 });
        setClipSpeed(project, clip.id, speed, false);
        speedUp = Math.round(factor * 1000) / 1000;
      }
    }
    prevEnd = clipEnd(clip);
    entries.push({
      clipId: clip.id,
      from,
      to: clip.start,
      ...(anchor !== undefined ? { anchor } : {}),
      late: anchor !== undefined ? clip.start - anchor : 0,
      overrun: anchor !== undefined && next !== undefined ? Math.max(0, prevEnd - next) : 0,
      ...(speedUp ? { speedUp } : {})
    });
  }
  sortTrack(track);
  const late = entries.filter((e) => e.late > 0).length;
  if (late) tools.warn(`${late} clip(s) start after their anchor because the clip before runs long.`);
  if (clips.length > anchors.length) tools.warn(`${clips.length - anchors.length} clip(s) had no anchor and were ${options.extraClips === "keep" ? "left in place where possible" : "placed one after another"}.`);
  return { entries, unusedAnchors: anchors.slice(clips.length) };
}
