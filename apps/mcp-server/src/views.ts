import { planIsCurrent } from "@video-studio/edit-planner";
import { segmentsToSeconds } from "@video-studio/media-engine";
import {
  type AnalysisResult,
  type Asset,
  type Clip,
  type EditPlan,
  type Track,
  type VideoProject,
  formatTimecode,
  rationalToNumber
} from "@video-studio/project-schema";
import { clipEnd, projectDuration, sourceOut } from "@video-studio/timeline";
import { rateText, sec } from "./util.js";

export function projectHeader(p: VideoProject): Record<string, unknown> {
  const duration = projectDuration(p);
  return {
    project_id: p.id,
    name: p.name,
    revision: p.revision,
    duration_seconds: sec(duration),
    duration_timecode: formatTimecode(duration, p.settings.frameRate),
    settings: {
      width: p.settings.width,
      height: p.settings.height,
      frame_rate: rateText(p.settings.frameRate),
      sample_rate: p.settings.sampleRate,
      channels: p.settings.channels,
      background_color: p.settings.backgroundColor,
      color_space: p.settings.colorSpace
    },
    updated_at: p.updatedAt
  };
}

export function assetView(a: Asset): Record<string, unknown> {
  const video = a.media.streams.find((s) => s.type === "video");
  const audio = a.media.streams.find((s) => s.type === "audio");
  return {
    asset_id: a.id,
    name: a.name,
    kind: a.kind,
    status: a.status,
    path: a.path,
    duration_seconds: a.kind === "image" ? null : sec(a.media.durationTicks),
    size_bytes: a.sizeBytes,
    container: a.media.formatName,
    ...(a.proxy ? { proxy: { path: a.proxy.path, width: a.proxy.width, height: a.proxy.height, note: "Previews only; exports read the original." } } : {}),
    ...(a.origin
      ? {
          origin: {
            producer: a.origin.producer,
            ...(a.origin.producerVersion ? { producer_version: a.origin.producerVersion } : {}),
            ...(a.origin.itemId ? { item_id: a.origin.itemId } : {}),
            ...(a.origin.role ? { role: a.origin.role } : {}),
            ...(a.origin.sourceProject ? { source_project: a.origin.sourceProject, source_project_note: "Reference only; the server never opens it." } : {})
          }
        }
      : {}),
    ...(a.derivedFrom ? { derived_from: { kind: a.derivedFrom.kind, pattern: a.derivedFrom.pattern, first_frame: a.derivedFrom.firstFrame, frames: a.derivedFrom.frames, frame_rate: rateText(a.derivedFrom.frameRate), codec: a.derivedFrom.codec } } : {}),
    ...(video
      ? {
          video: {
            codec: video.codec,
            width: video.width,
            height: video.height,
            frame_rate: video.frameRate ? rateText(video.frameRate) : undefined,
            variable_frame_rate: video.variableFrameRate,
            pixel_format: video.pixelFormat,
            has_alpha: video.hasAlpha,
            color: { space: video.colorSpace, transfer: video.colorTransfer, primaries: video.colorPrimaries, range: video.colorRange },
            rotation: video.rotation
          }
        }
      : {}),
    ...(audio ? { audio: { codec: audio.codec, sample_rate: audio.sampleRate, channels: audio.channels } } : {}),
    ...(a.license ? { license: a.license } : {})
  };
}

function clipView(c: Clip, assets: Map<string, Asset>): Record<string, unknown> {
  const speed = rationalToNumber(c.speed);
  const t = c.transform;
  const isDefaultTransform = t.fit === "contain" && t.scale === 1 && t.offsetX === 0 && t.offsetY === 0 && t.rotation === 0 && !t.flipHorizontal && !t.flipVertical && t.opacity === 1 && t.crop.left + t.crop.top + t.crop.right + t.crop.bottom === 0;
  return {
    clip_id: c.id,
    ...(c.name ? { name: c.name } : {}),
    asset_id: c.assetId,
    asset_name: assets.get(c.assetId)?.name,
    start: sec(c.start),
    end: sec(clipEnd(c)),
    duration: sec(c.duration),
    source_in: sec(c.sourceIn),
    source_out: sec(sourceOut(c)),
    ...(speed !== 1 ? { speed } : {}),
    ...(c.enabled ? {} : { enabled: false }),
    ...(c.volume !== 1 ? { volume: c.volume } : {}),
    ...(c.audioEnabled ? {} : { audio_enabled: false }),
    ...(isDefaultTransform ? {} : { transform: t }),
    ...(c.effects.length ? { effects: c.effects.map((e) => ({ effect_id: e.id, type: e.type, enabled: e.enabled, params: e.params })) } : {}),
    ...(c.transitionIn ? { transition_in: { type: c.transitionIn.type, duration: sec(c.transitionIn.durationTicks) } } : {}),
    ...(c.keyframes.length ? { keyframes: c.keyframes.map((k) => ({ property: k.property, at: sec(k.at), value: k.value, interpolation: k.interpolation })) } : {}),
    ...(c.groupId ? { group_id: c.groupId } : {})
  };
}

export function trackView(track: Track, assets: Map<string, Asset>, cueLimit: number): Record<string, unknown> {
  return {
    track_id: track.id,
    kind: track.kind,
    name: track.name,
    flags: { muted: track.muted, solo: track.solo, locked: track.locked, hidden: track.hidden },
    ...(track.volume !== 1 ? { volume: track.volume } : {}),
    ...(track.language ? { language: track.language } : {}),
    ...(track.kind === "subtitle"
      ? {
          burn_in: track.burnIn,
          ...(track.captionStyle ? { caption_style: { preset: track.captionStyle.preset, position: track.captionStyle.position, font_size: track.captionStyle.fontSize, highlight: track.captionStyle.highlight } } : {}),
          cue_count: track.cues.length,
          cues: track.cues
            .slice(0, cueLimit)
            .map((q) => ({ cue_id: q.id, start: sec(q.start), end: sec(q.end), text: q.text, ...(q.speaker ? { speaker: q.speaker } : {}), ...(q.words?.length ? { word_timed: true } : {}) })),
          ...(track.cues.length > cueLimit ? { cues_truncated: `Showing ${cueLimit} of ${track.cues.length}. Use export_timeline format srt/vtt/json for all cues.` } : {})
        }
      : { clips: track.clips.map((c) => clipView(c, assets)) })
  };
}

export function timelineView(p: VideoProject, options: { trackId?: string; cueLimit?: number } = {}): Record<string, unknown> {
  const assets = new Map(p.assets.map((a) => [a.id, a]));
  const tracks = options.trackId ? p.tracks.filter((t) => t.id === options.trackId) : p.tracks;
  return {
    ...projectHeader(p),
    time_unit: "seconds (timeline time unless named source_*)",
    track_order: "Video tracks later in the list are composited on top.",
    tracks: tracks.map((t) => trackView(t, assets, options.cueLimit ?? 50)),
    markers: p.markers.map((m) => ({ marker_id: m.id, at: sec(m.at), label: m.label, ...(m.color ? { color: m.color } : {}), ...(m.note ? { note: m.note } : {}) }))
  };
}

export function projectSummary(p: VideoProject): Record<string, unknown> {
  return {
    ...projectHeader(p),
    ...(p.description ? { description: p.description } : {}),
    assets: p.assets.map((a) => ({ asset_id: a.id, name: a.name, kind: a.kind, status: a.status, duration_seconds: a.kind === "image" ? null : sec(a.media.durationTicks) })),
    tracks: p.tracks.map((t) => ({
      track_id: t.id,
      kind: t.kind,
      name: t.name,
      items: t.kind === "subtitle" ? t.cues.length : t.clips.length,
      ...(t.locked ? { locked: true } : {}),
      ...(t.muted ? { muted: true } : {}),
      ...(t.hidden ? { hidden: true } : {})
    })),
    marker_count: p.markers.length
  };
}

export function analysisView(a: AnalysisResult, segmentLimit = 200): Record<string, unknown> {
  const segments = segmentsToSeconds(a.segments);
  return {
    analysis_id: a.id,
    asset_id: a.assetId,
    kind: a.kind,
    provenance: a.provenance,
    provenance_note:
      a.provenance === "measured" ? "Deterministic measurement by FFmpeg; times are in source-media seconds." : "Not a direct measurement; treat as a suggestion.",
    tool: a.tool,
    parameters: a.parameters,
    summary: a.summary,
    segment_count: segments.length,
    segments: segments.slice(0, segmentLimit),
    ...(segments.length > segmentLimit
      ? { segments_truncated: `Showing ${segmentLimit} of ${segments.length}. Read resource video-studio://projects/${a.projectId}/analysis/${a.id} for all.` }
      : {}),
    created_at: a.createdAt
  };
}

export function planView(plan: EditPlan, project?: VideoProject): Record<string, unknown> {
  const currentRevision = project?.revision;
  const stale = project !== undefined && plan.status === "proposed" && !planIsCurrent(plan, project);
  return {
    plan_id: plan.id,
    project_id: plan.projectId,
    strategy: plan.strategy,
    status: plan.status,
    based_on_revision: plan.basedOnRevision,
    ...(currentRevision !== undefined ? { current_revision: currentRevision, stale } : {}),
    summary: plan.summary,
    parameters: plan.parameters,
    estimate: {
      original_duration_seconds: sec(plan.estimate.originalDurationTicks),
      resulting_duration_seconds: sec(plan.estimate.resultingDurationTicks),
      removed_seconds: sec(plan.estimate.removedTicks)
    },
    operations: plan.operations.map((op) => ({
      operation_id: op.id,
      kind: op.kind,
      start: sec(op.start),
      end: sec(op.end),
      duration: sec(op.end - op.start),
      reason: op.reason,
      confidence: op.confidence,
      provenance: op.provenance,
      ...(op.kind === "move_cut" && op.to !== undefined ? { clip_id: op.clipId, cut_from: sec(op.to === op.start ? op.end : op.start), cut_to: sec(op.to) } : {}),
      evidence: op.evidence.map((e) => ({
        ...(e.analysisId ? { analysis_id: e.analysisId } : {}),
        ...(e.transcriptId ? { transcript_id: e.transcriptId } : {}),
        asset_id: e.assetId,
        source_start: sec(e.sourceStart),
        source_end: sec(e.sourceEnd),
        ...(e.text ? { text: e.text } : {})
      }))
    })),
    warnings: plan.warnings,
    ...(plan.appliedAt ? { applied_at: plan.appliedAt, applied_revision: plan.appliedRevision } : {}),
    ...(stale ? { stale_note: "The project changed after this plan was made. Create a new plan before applying." } : {})
  };
}
