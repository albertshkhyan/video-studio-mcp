import { pathToFileURL } from "node:url";
import {
  type Asset,
  type Clip,
  ClipSchema,
  type Marker,
  type ProjectSettings,
  ProjectSettingsSchema,
  type Rational,
  TICKS_PER_SECOND,
  TRANSITION_TYPES,
  type Ticks,
  type Track,
  TrackSchema,
  type TransitionType,
  type VideoProject,
  isDipTransition,
  rationalFromNumber,
  rationalToNumber,
  scaleTicks
} from "@video-studio/project-schema";
import { assetSourceLength, sourceOut, speedIsValid } from "@video-studio/timeline";

/**
 * OpenTimelineIO (.otio JSON) interchange.
 *
 * Written with the long-standing schema versions (Timeline.1, Stack.1,
 * Track.1, Clip.1, Gap.1, Transition.1, ExternalReference.1,
 * LinearTimeWarp.1, Marker.2) that every OTIO release and adapter reads; newer
 * OTIO upgrades them on load. Everything OTIO has no field for (transforms,
 * effects, keyframes, subtitles, the exact transition type) travels in
 * `metadata.video_studio`, so a round trip through this studio is lossless
 * while other tools see a plain cut list.
 */

const NS = "video_studio";
const FORMAT_VERSION = 1;

type Json = Record<string, unknown>;

function rt(ticks: Ticks, rate: number): Json {
  // Full double precision, so reading it back lands on the same tick.
  let value = (ticks * rate) / TICKS_PER_SECOND;
  const whole = Math.round(value);
  if (Math.abs(value - whole) < 1e-9) value = whole;
  return { OTIO_SCHEMA: "RationalTime.1", rate, value };
}

function tr(start: Ticks, duration: Ticks, rate: number): Json {
  return { OTIO_SCHEMA: "TimeRange.1", start_time: rt(start, rate), duration: rt(duration, rate) };
}

function rateOf(r: Rational): number {
  return rationalToNumber(r);
}

const OTIO_COLORS = ["PINK", "RED", "ORANGE", "YELLOW", "GREEN", "CYAN", "BLUE", "PURPLE", "MAGENTA", "BLACK", "WHITE"] as const;

function markerColor(color: string | undefined): string {
  const up = (color ?? "").toUpperCase();
  return (OTIO_COLORS as readonly string[]).includes(up) ? up : "RED";
}

function mediaRate(asset: Asset, fallback: number): number {
  const v = asset.media.streams.find((s) => s.type === "video" && !s.isAttachedPicture);
  return v?.frameRate && asset.kind === "video" ? rateOf(v.frameRate) : fallback;
}

function externalReference(asset: Asset, rate: number): Json {
  return {
    OTIO_SCHEMA: "ExternalReference.1",
    name: asset.name,
    target_url: pathToFileURL(asset.path).href,
    available_range: asset.kind === "image" ? null : tr(0, asset.media.durationTicks, rate),
    metadata: { [NS]: { asset_id: asset.id, kind: asset.kind, fingerprint: asset.fingerprint.value, ...(asset.license ? { license: asset.license } : {}) } }
  };
}

function marker(m: Marker, rate: number): Json {
  return {
    OTIO_SCHEMA: "Marker.2",
    name: m.label,
    color: markerColor(m.color),
    marked_range: tr(m.at, 0, rate),
    comment: m.note ?? "",
    metadata: { [NS]: { marker_id: m.id, ...(m.color ? { color: m.color } : {}) } }
  };
}

function gap(duration: Ticks, rate: number): Json {
  return { OTIO_SCHEMA: "Gap.1", name: "", source_range: tr(0, duration, rate), effects: [], markers: [], enabled: true, metadata: {} };
}

function transition(type: TransitionType, durationTicks: Ticks, rate: number): Json {
  // Non-dip transitions run after the cut on the outgoing clip's tail; dips straddle it.
  const dip = isDipTransition(type);
  const before = dip ? Math.floor(durationTicks / 2) : 0;
  return {
    OTIO_SCHEMA: "Transition.1",
    name: type,
    transition_type: type === "cross_dissolve" ? "SMPTE_Dissolve" : "Custom_Transition",
    in_offset: rt(before, rate),
    out_offset: rt(durationTicks - before, rate),
    metadata: { [NS]: { type, duration_ticks: durationTicks } }
  };
}

function otioClip(clip: Clip, asset: Asset | undefined, rate: number, withStudio: boolean): Json {
  const srcRate = asset ? mediaRate(asset, rate) : rate;
  const speed = rationalToNumber(clip.speed);
  return {
    OTIO_SCHEMA: "Clip.1",
    name: clip.name ?? asset?.name ?? clip.id,
    // OTIO: start is the media in-point, duration is the length on the track.
    source_range: { OTIO_SCHEMA: "TimeRange.1", start_time: rt(clip.sourceIn, srcRate), duration: rt(clip.duration, rate) },
    effects: speed === 1 ? [] : [{ OTIO_SCHEMA: "LinearTimeWarp.1", name: "speed", effect_name: "LinearTimeWarp", time_scalar: speed, metadata: {} }],
    markers: [],
    enabled: clip.enabled,
    media_reference: asset ? externalReference(asset, srcRate) : { OTIO_SCHEMA: "MissingReference.1", name: clip.assetId, available_range: null, metadata: {} },
    metadata: withStudio ? { [NS]: { clip } } : {}
  };
}

/** Track children: clips with gaps between them and transitions before the clip they lead into. */
function trackChildren(clips: readonly Clip[], assets: ReadonlyMap<string, Asset>, rate: number, options: { audioOnly: boolean }): Json[] {
  const out: Json[] = [];
  let cursor = 0;
  let prevEnd = -1;
  for (const clip of [...clips].sort((a, b) => a.start - b.start)) {
    if (clip.start > cursor) out.push(gap(clip.start - cursor, rate));
    const t = clip.transitionIn;
    if (t && prevEnd === clip.start && (!options.audioOnly || !isDipTransition(t.type))) {
      out.push(options.audioOnly ? { ...transition("cross_dissolve", t.durationTicks, rate), name: "audio crossfade" } : transition(t.type, t.durationTicks, rate));
    }
    out.push(otioClip(clip, assets.get(clip.assetId), rate, !options.audioOnly));
    cursor = clip.start + clip.duration;
    prevEnd = cursor;
  }
  return out;
}

export function toOtio(project: VideoProject): Json {
  const rate = rateOf(project.settings.frameRate);
  const assets = new Map(project.assets.map((a) => [a.id, a]));
  const order = new Map(project.tracks.map((t, i) => [t.id, i]));
  const studioTrack = (t: Track, extra: Json = {}) => ({
    [NS]: { track_id: t.id, order: order.get(t.id), kind: t.kind, muted: t.muted, solo: t.solo, locked: t.locked, hidden: t.hidden, volume: t.volume, ...extra }
  });
  const video: Json[] = [];
  const audio: Json[] = [];
  for (const t of project.tracks) {
    if (t.kind === "video") {
      video.push({
        OTIO_SCHEMA: "Track.1",
        name: t.name,
        kind: "Video",
        source_range: null,
        effects: [],
        markers: [],
        enabled: !t.hidden,
        metadata: studioTrack(t),
        children: trackChildren(t.clips, assets, rate, { audioOnly: false })
      });
      // Video clips carry their own sound here; other editors expect it on an audio track.
      const sounding = t.clips.filter((c) => c.audioEnabled && assets.get(c.assetId)?.media.hasAudio);
      if (sounding.length) {
        audio.push({
          OTIO_SCHEMA: "Track.1",
          name: `${t.name} (audio)`,
          kind: "Audio",
          source_range: null,
          effects: [],
          markers: [],
          enabled: !t.muted,
          metadata: { [NS]: { companion_of: t.id } },
          children: trackChildren(sounding, assets, rate, { audioOnly: true })
        });
      }
    } else if (t.kind === "audio") {
      audio.push({
        OTIO_SCHEMA: "Track.1",
        name: t.name,
        kind: "Audio",
        source_range: null,
        effects: [],
        markers: [],
        enabled: !t.muted,
        metadata: studioTrack(t),
        children: trackChildren(t.clips, assets, rate, { audioOnly: false })
      });
    }
  }
  return {
    OTIO_SCHEMA: "Timeline.1",
    name: project.name,
    global_start_time: rt(0, rate),
    metadata: {
      [NS]: {
        format_version: FORMAT_VERSION,
        project_id: project.id,
        revision: project.revision,
        settings: project.settings,
        ...(project.description ? { description: project.description } : {}),
        // OTIO has no subtitle tracks; they travel here whole.
        subtitle_tracks: project.tracks.filter((t) => t.kind === "subtitle"),
        subtitle_order: project.tracks.flatMap((t, i) => (t.kind === "subtitle" ? [i] : []))
      }
    },
    tracks: {
      OTIO_SCHEMA: "Stack.1",
      name: "tracks",
      source_range: null,
      effects: [],
      markers: project.markers.map((m) => marker(m, rate)),
      enabled: true,
      metadata: {},
      children: [...video, ...audio]
    }
  };
}

// ---------------------------------------------------------------------------
// Reading. The document is untrusted: every field is checked, strings are
// clipped, and sizes are capped. Nothing here touches the file system.

export const OTIO_LIMITS = { maxTracks: 64, maxItemsPerTrack: 20_000, maxMarkers: 2_000 } as const;

export class OtioError extends Error {}

const obj = (v: unknown): Json | undefined => (v && typeof v === "object" && !Array.isArray(v) ? (v as Json) : undefined);
const str = (v: unknown, max = 256): string => (typeof v === "string" ? v.slice(0, max) : "");
const schemaName = (v: Json | undefined): string => str(v?.OTIO_SCHEMA, 64).split(".")[0] ?? "";

function readTime(v: unknown): { seconds: number; rate: number } | undefined {
  const o = obj(v);
  const rate = Number(o?.rate);
  const value = Number(o?.value);
  if (!o || !Number.isFinite(rate) || rate <= 0 || rate > 1e6 || !Number.isFinite(value) || Math.abs(value) > 1e12) return undefined;
  return { seconds: value / rate, rate };
}

function readRange(v: unknown): { start: number; duration: number; rate: number } | undefined {
  const o = obj(v);
  const start = readTime(o?.start_time);
  const duration = readTime(o?.duration);
  if (!start || !duration || duration.seconds < 0) return undefined;
  return { start: start.seconds, duration: duration.seconds, rate: duration.rate };
}

const toTicks = (seconds: number): Ticks => Math.max(0, Math.round(seconds * TICKS_PER_SECOND));

export type OtioMedia =
  | { kind: "external"; url: string; availableStart: number; name: string; studio?: Json }
  | { kind: "unusable"; reason: string };

export type OtioItem =
  | { type: "gap"; duration: Ticks; note?: string }
  | { type: "clip"; name: string; sourceIn: Ticks; duration: Ticks; speed: number; enabled: boolean; media: OtioMedia; studio?: unknown; markers: OtioMarker[]; unsupportedEffects: string[] }
  | { type: "transition"; name: string; transitionType: string; inOffset: Ticks; outOffset: Ticks; studioType?: string };

export interface OtioMarker {
  name: string;
  /** Seconds: timeline time for stack and track markers; for clip markers, media seconds after the clip's in-point. */
  at: number;
  comment: string;
  color: string;
  studioColor?: string;
}

export interface OtioTrack {
  name: string;
  kind: "video" | "audio";
  enabled: boolean;
  items: OtioItem[];
  markers: OtioMarker[];
  studio?: Json;
}

export interface ParsedOtio {
  name: string;
  /** Best guess of the timeline frame rate (from the document's times). */
  rate?: number;
  tracks: OtioTrack[];
  markers: OtioMarker[];
  studio?: Json;
  warnings: string[];
}

function readMarkers(v: unknown): OtioMarker[] {
  if (!Array.isArray(v)) return [];
  return v.slice(0, OTIO_LIMITS.maxMarkers).flatMap((m) => {
    const o = obj(m);
    const range = readRange(o?.marked_range);
    if (!o || schemaName(o) !== "Marker" || !range) return [];
    const studio = obj(obj(o.metadata)?.[NS]);
    const studioColor = str(studio?.color, 32);
    return [{ name: str(o.name), at: range.start, comment: str(o.comment, 2000), color: str(o.color, 32).toLowerCase(), ...(studioColor ? { studioColor } : {}) }];
  });
}

/** Length of an item OTIO would give it: its source_range, or the sum of its children. */
function itemDuration(o: Json, depth = 0): number {
  const range = readRange(o.source_range);
  if (range) return range.duration;
  if (depth > 8 || !Array.isArray(o.children)) return 0;
  const kind = schemaName(o);
  const lengths = o.children.map((c) => (obj(c) && schemaName(obj(c)) !== "Transition" ? itemDuration(obj(c)!, depth + 1) : 0));
  return kind === "Stack" ? Math.max(0, ...lengths) : lengths.reduce((a, b) => a + b, 0);
}

function readMedia(v: unknown): OtioMedia {
  const o = obj(v);
  const kind = schemaName(o);
  if (kind === "ExternalReference") {
    const url = str(o!.target_url, 4096);
    if (!url) return { kind: "unusable", reason: "an external reference without a target_url" };
    const available = readRange(o!.available_range);
    const studio = obj(obj(o!.metadata)?.[NS]);
    return { kind: "external", url, availableStart: available?.start ?? 0, name: str(o!.name), ...(studio ? { studio } : {}) };
  }
  if (kind === "MissingReference" || !o) return { kind: "unusable", reason: "missing media (MissingReference)" };
  if (kind === "ImageSequenceReference") return { kind: "unusable", reason: "an image sequence reference (import the frames with import_image_sequence, then add_clip)" };
  if (kind === "GeneratorReference") return { kind: "unusable", reason: `generated media (${str(o.generator_kind, 64) || "generator"}), which has no file` };
  return { kind: "unusable", reason: `an unknown media reference (${str(o.OTIO_SCHEMA, 64)})` };
}

function readItem(v: unknown, trackName: string, warnings: string[]): OtioItem | undefined {
  const o = obj(v);
  const kind = schemaName(o);
  if (!o) return undefined;
  if (kind === "Gap") return { type: "gap", duration: toTicks(itemDuration(o)) };
  if (kind === "Transition") {
    const inOffset = readTime(o.in_offset);
    const outOffset = readTime(o.out_offset);
    const studioType = str(obj(obj(o.metadata)?.[NS])?.type, 64);
    return {
      type: "transition",
      name: str(o.name),
      transitionType: str(o.transition_type, 64),
      inOffset: toTicks(inOffset?.seconds ?? 0),
      outOffset: toTicks(outOffset?.seconds ?? 0),
      ...(studioType ? { studioType } : {})
    };
  }
  if (kind === "Clip") {
    const range = readRange(o.source_range);
    // Clip.2 keeps several references and names the active one.
    const refs = obj(o.media_references);
    const ref = refs ? refs[str(o.active_media_reference_key, 128) || "DEFAULT_MEDIA"] : o.media_reference;
    const media = readMedia(ref);
    const available = media.kind === "external" ? media.availableStart : 0;
    let duration = range?.duration;
    let start = range?.start;
    if (duration === undefined) {
      // No trim: the whole available media.
      const avail = readRange(obj(ref)?.available_range);
      duration = avail?.duration;
      start = avail?.start;
    }
    if (duration === undefined || start === undefined) {
      warnings.push(`${trackName}: clip "${str(o.name)}" has no length and was skipped.`);
      return undefined;
    }
    let speed = 1;
    const unsupported: string[] = [];
    for (const e of Array.isArray(o.effects) ? o.effects.slice(0, 32) : []) {
      const eo = obj(e);
      const ek = schemaName(eo);
      if (ek === "LinearTimeWarp") speed *= Number(eo!.time_scalar);
      else if (ek === "FreezeFrame") speed = 0;
      else unsupported.push(str(eo?.effect_name, 64) || str(eo?.name, 64) || str(eo?.OTIO_SCHEMA, 64) || "effect");
    }
    return {
      type: "clip",
      name: str(o.name),
      sourceIn: toTicks(start - available),
      duration: toTicks(duration),
      speed,
      enabled: o.enabled !== false,
      media,
      ...(obj(obj(o.metadata)?.[NS])?.clip ? { studio: obj(obj(o.metadata)?.[NS])!.clip } : {}),
      markers: readMarkers(o.markers).map((m) => ({ ...m, at: m.at - start! })),
      unsupportedEffects: unsupported
    };
  }
  if (kind === "Stack" || kind === "Track") {
    warnings.push(`${trackName}: a nested ${kind.toLowerCase()} "${str(o.name)}" is not supported yet and became a gap of the same length.`);
    return { type: "gap", duration: toTicks(itemDuration(o)), note: "nested composition" };
  }
  warnings.push(`${trackName}: an unknown item (${str(o.OTIO_SCHEMA, 64)}) was skipped.`);
  return undefined;
}

/** Parse an .otio document (already JSON-decoded). */
export function parseOtio(doc: unknown): ParsedOtio {
  const root = obj(doc);
  if (!root || schemaName(root) !== "Timeline") {
    throw new OtioError(`Not an OpenTimelineIO timeline (OTIO_SCHEMA is ${JSON.stringify(root?.OTIO_SCHEMA ?? null)}; expected Timeline.N).`);
  }
  const warnings: string[] = [];
  const stack = obj(root.tracks);
  if (!stack || schemaName(stack) !== "Stack" || !Array.isArray(stack.children)) throw new OtioError("The timeline has no track stack.");
  if (stack.children.length > OTIO_LIMITS.maxTracks) throw new OtioError(`The timeline has ${stack.children.length} tracks; at most ${OTIO_LIMITS.maxTracks} are read.`);
  let rate = readTime(root.global_start_time)?.rate;
  const tracks: OtioTrack[] = [];
  for (const t of stack.children) {
    const o = obj(t);
    if (!o) continue;
    const name = str(o.name, 128) || `Track ${tracks.length + 1}`;
    if (schemaName(o) !== "Track") {
      warnings.push(`"${name}": a ${schemaName(o) || "non-track"} directly in the stack is not supported and was skipped.`);
      continue;
    }
    const kind = str(o.kind, 16).toLowerCase();
    if (kind !== "video" && kind !== "audio") {
      warnings.push(`"${name}": track kind "${kind}" is not supported and was skipped.`);
      continue;
    }
    const children = Array.isArray(o.children) ? o.children : [];
    if (children.length > OTIO_LIMITS.maxItemsPerTrack) throw new OtioError(`Track "${name}" has ${children.length} items; at most ${OTIO_LIMITS.maxItemsPerTrack} are read.`);
    const items: OtioItem[] = [];
    for (const c of children) {
      const item = readItem(c, `"${name}"`, warnings);
      if (item) items.push(item);
      if (!rate && item?.type !== "transition") rate = readRange(obj(c)?.source_range)?.rate;
    }
    const studio = obj(obj(o.metadata)?.[NS]);
    tracks.push({ name, kind, enabled: o.enabled !== false, items, markers: readMarkers(o.markers), ...(studio ? { studio } : {}) });
  }
  const studio = obj(obj(root.metadata)?.[NS]);
  return { name: str(root.name) || "Imported timeline", ...(rate ? { rate } : {}), tracks, markers: readMarkers(stack.markers), ...(studio ? { studio } : {}), warnings };
}

// ---------------------------------------------------------------------------
// Building a project from a parsed document.

export interface BuiltTimeline {
  settings?: ProjectSettings;
  tracks: Track[];
  markers: Marker[];
  warnings: string[];
  /** Clips that became gaps, with the reason. */
  dropped: number;
}

/** Best rational for a speed factor within 0.1 %. */
function speedRational(v: number): Rational | undefined {
  if (!Number.isFinite(v) || v <= 0) return undefined;
  for (let den = 1; den <= 1000; den++) {
    const num = Math.round(v * den);
    if (num > 0 && Math.abs(num / den - v) <= v * 1e-3) return { num, den };
  }
  return undefined;
}

const VALID_TYPES = new Set<string>(TRANSITION_TYPES);

/**
 * Turn the parsed tracks into studio tracks. `assetFor` maps a media URL to
 * an imported asset (or a reason it could not be used); `newId` makes ids.
 */
export function buildTimeline(
  parsed: ParsedOtio,
  options: { assetFor: (media: OtioMedia & { kind: "external" }) => Asset | string; newId: (prefix: string) => string; frameTicks: Ticks }
): BuiltTimeline {
  const warnings: string[] = [];
  let dropped = 0;
  const settings = parsed.studio ? ProjectSettingsSchema.safeParse(parsed.studio.settings) : undefined;
  // Tracks this studio wrote as audio copies of video tracks: skipped when the
  // video track comes back with its clips' own audio settings.
  const studioTrackIds = new Set(parsed.tracks.flatMap((t) => (typeof t.studio?.track_id === "string" ? [t.studio.track_id] : [])));

  const tracks: Track[] = [];
  /** Original position of each track (when this studio wrote the file). */
  const positions: (number | undefined)[] = [];
  const markers: Marker[] = [];
  const addMarker = (m: OtioMarker, at: Ticks) => {
    markers.push({ id: options.newId("marker"), at, label: m.name || "Marker", ...(m.studioColor || m.color ? { color: (m.studioColor || m.color).slice(0, 32) } : {}), ...(m.comment ? { note: m.comment } : {}) });
  };

  for (const t of parsed.tracks) {
    if (typeof t.studio?.companion_of === "string" && studioTrackIds.has(t.studio.companion_of)) continue;
    const label = `"${t.name}"`;
    const s = t.studio;
    const track: Track = TrackSchema.parse({
      id: options.newId("track"),
      kind: t.kind,
      name: t.name,
      muted: typeof s?.muted === "boolean" ? s.muted : t.kind === "audio" && !t.enabled,
      solo: s?.solo === true,
      locked: s?.locked === true,
      hidden: typeof s?.hidden === "boolean" ? s.hidden : t.kind === "video" && !t.enabled,
      volume: typeof s?.volume === "number" && s.volume >= 0 && s.volume <= 8 ? s.volume : 1,
      clips: []
    });
    let cursor = 0;
    let pending: Extract<OtioItem, { type: "transition" }> | undefined;
    let prev: { clip: Clip; asset: Asset } | undefined;
    for (const item of t.items) {
      if (item.type === "transition") {
        pending = item;
        continue;
      }
      if (item.type === "gap") {
        if (pending) warnings.push(`${label}: a transition next to a gap at ${(cursor / TICKS_PER_SECOND).toFixed(2)} s was dropped (fades from or to nothing are effects here: use fade_in/fade_out).`);
        pending = undefined;
        prev = undefined;
        cursor += item.duration;
        continue;
      }
      const at = cursor;
      cursor += item.duration;
      const fail = (reason: string) => {
        warnings.push(`${label}: clip "${item.name}" at ${(at / TICKS_PER_SECOND).toFixed(2)} s became a gap: ${reason}.`);
        if (pending) warnings.push(`${label}: the transition "${pending.name || pending.transitionType}" into "${item.name}" was dropped with it.`);
        dropped++;
        pending = undefined;
        prev = undefined;
      };
      if (item.duration <= 0) {
        pending = undefined;
        continue;
      }
      if (item.media.kind !== "external") {
        fail(item.media.reason);
        continue;
      }
      const asset = options.assetFor(item.media);
      if (typeof asset === "string") {
        fail(asset);
        continue;
      }
      if (t.kind === "video" && asset.kind === "audio") {
        fail("it is audio on a video track");
        continue;
      }
      if (t.kind === "audio" && !asset.media.hasAudio) {
        fail("its media has no sound");
        continue;
      }
      const speed = speedRational(item.speed);
      if (!speed || !speedIsValid(speed)) {
        fail(item.speed <= 0 ? (item.speed === 0 ? "freeze frames from other editors are not supported yet" : "reverse playback is not supported yet") : `speed ${item.speed} is outside 0.1-16x`);
        continue;
      }
      if (item.unsupportedEffects.length) warnings.push(`${label}: clip "${item.name}": effects ${item.unsupportedEffects.join(", ")} have no equivalent here and were left out.`);

      // Our own metadata restores what OTIO cannot say; timing always comes from OTIO.
      const studio = item.studio !== undefined ? ClipSchema.safeParse(item.studio) : undefined;
      const extra = studio?.success
        ? {
            transform: studio.data.transform,
            effects: studio.data.effects,
            keyframes: studio.data.keyframes.filter((k) => k.at <= item.duration),
            volume: studio.data.volume,
            audioEnabled: studio.data.audioEnabled,
            ...(studio.data.groupId ? { groupId: studio.data.groupId } : {})
          }
        : // OTIO video tracks carry picture only; sound comes from audio tracks.
          { audioEnabled: t.kind === "audio" };
      if (item.studio !== undefined && !studio?.success) warnings.push(`${label}: clip "${item.name}": its video_studio metadata did not validate; only the cut was imported.`);
      const clip: Clip = ClipSchema.parse({
        id: options.newId("clip"),
        assetId: asset.id,
        ...(item.name ? { name: item.name.slice(0, 256) } : {}),
        start: at,
        duration: item.duration,
        sourceIn: asset.kind === "image" ? 0 : item.sourceIn,
        speed,
        enabled: item.enabled,
        ...extra
      });
      const length = assetSourceLength(asset);
      if (asset.kind !== "image" && sourceOut(clip) > length + options.frameTicks) {
        fail(`it reads past the end of ${asset.name}`);
        continue;
      }

      // Clip markers sit on media frames; place them before any cut is rolled.
      for (const m of item.markers) {
        if (m.at < 0) continue;
        const local = Math.round(toTicks(m.at) * (speed.den / speed.num));
        if (local <= item.duration) addMarker(m, at + local);
      }
      if (pending && prev && clipEndsAt(prev.clip) === clip.start) {
        applyTransition(pending, prev, { clip, asset }, label, warnings, options.frameTicks);
      } else if (pending) {
        warnings.push(`${label}: a transition before "${item.name}" has no clip before it and was dropped.`);
      }
      pending = undefined;
      track.clips.push(clip);
      prev = { clip, asset };
    }
    if (pending) warnings.push(`${label}: a transition at the end of the track was dropped (use fade_out).`);
    for (const m of t.markers) addMarker(m, toTicks(m.at));
    tracks.push(track);
    positions.push(typeof s?.order === "number" ? s.order : undefined);
  }
  for (const m of parsed.markers) addMarker(m, toTicks(m.at));

  // Subtitle tracks written by this studio.
  const subs = Array.isArray(parsed.studio?.subtitle_tracks) ? parsed.studio.subtitle_tracks.slice(0, 16) : [];
  const subOrder = Array.isArray(parsed.studio?.subtitle_order) ? parsed.studio.subtitle_order : [];
  subs.forEach((raw, i) => {
    const st = TrackSchema.safeParse(raw);
    if (st.success && st.data.kind === "subtitle") {
      tracks.push({ ...st.data, id: options.newId("track"), clips: [] });
      positions.push(typeof subOrder[i] === "number" ? subOrder[i] : undefined);
    } else warnings.push("A subtitle track in the video_studio metadata did not validate and was skipped.");
  });
  // Put tracks back in their original order when every one of them says where it was.
  const ordered =
    positions.every((p) => p !== undefined) && new Set(positions).size === positions.length
      ? tracks.map((t, i) => ({ t, p: positions[i]! })).sort((a, b) => a.p - b.p).map((x) => x.t)
      : tracks;
  return { ...(settings?.success ? { settings: settings.data } : {}), tracks: ordered, markers: markers.slice(0, OTIO_LIMITS.maxMarkers), warnings, dropped };
}

const clipEndsAt = (c: Clip) => c.start + c.duration;

/**
 * Turn an OTIO transition into this studio's model, where the transition
 * starts at the cut and plays the outgoing clip's tail. A transition that
 * also starts before the cut (in_offset) is handled by moving the cut
 * earlier by in_offset, which keeps the blend at the same place.
 */
function applyTransition(
  t: Extract<OtioItem, { type: "transition" }>,
  a: { clip: Clip; asset: Asset },
  b: { clip: Clip; asset: Asset },
  label: string,
  warnings: string[],
  frame: Ticks
): void {
  const type: TransitionType | undefined =
    t.studioType && VALID_TYPES.has(t.studioType) ? (t.studioType as TransitionType) : t.transitionType === "SMPTE_Dissolve" ? "cross_dissolve" : undefined;
  const where = `${label} at ${(b.clip.start / TICKS_PER_SECOND).toFixed(2)} s`;
  if (!type) {
    warnings.push(`${where}: transition "${t.name || t.transitionType}" has no equivalent here; the cut was kept without it.`);
    return;
  }
  let total = t.inOffset + t.outOffset;
  if (total <= 0) return;
  if (isDipTransition(type)) {
    // Dips straddle the cut already.
    if (total > b.clip.duration || total > a.clip.duration) {
      warnings.push(`${where}: the ${type} was longer than a clip and was left out.`);
      return;
    }
    b.clip.transitionIn = { type, durationTicks: total };
    return;
  }
  let roll = t.inOffset;
  if (roll > 0) {
    // b needs unused media before its in-point to start earlier.
    const headroom = b.asset.kind === "image" ? Number.MAX_SAFE_INTEGER : scaleTicks(b.clip.sourceIn, { num: b.clip.speed.den, den: b.clip.speed.num });
    const possible = Math.min(roll, headroom, a.clip.duration - frame);
    if (possible < roll) {
      warnings.push(`${where}: the ${type} started ${((roll - possible) / TICKS_PER_SECOND).toFixed(2)} s earlier in the original than this clip's media allows; it now starts at the cut minus ${(Math.max(0, possible) / TICKS_PER_SECOND).toFixed(2)} s.`);
      total -= roll - Math.max(0, possible);
      roll = Math.max(0, possible);
    }
    a.clip.duration -= roll;
    b.clip.start -= roll;
    b.clip.duration += roll;
    if (b.asset.kind !== "image") b.clip.sourceIn -= scaleTicks(roll, b.clip.speed);
    if (b.clip.sourceIn < 0) b.clip.sourceIn = 0;
  }
  // a's tail must have media for the whole transition.
  const tailRoom = a.asset.kind === "image" ? Number.MAX_SAFE_INTEGER : assetSourceLength(a.asset) + frame - sourceOut(a.clip);
  const maxByTail = a.asset.kind === "image" ? total : scaleTicks(Math.max(0, tailRoom), { num: a.clip.speed.den, den: a.clip.speed.num });
  const d = Math.min(total, maxByTail, a.clip.duration, b.clip.duration);
  if (d < frame) {
    warnings.push(`${where}: the outgoing clip has no media after its out-point, so the ${type} was left out.`);
    return;
  }
  if (d < total) warnings.push(`${where}: the ${type} was shortened to ${(d / TICKS_PER_SECOND).toFixed(2)} s to fit the outgoing clip's media.`);
  b.clip.transitionIn = { type, durationTicks: d };
}

/** Frame rate for a new project from a parsed document. */
export function guessFrameRate(parsed: ParsedOtio): Rational | undefined {
  return parsed.rate ? rationalFromNumber(parsed.rate) : undefined;
}
