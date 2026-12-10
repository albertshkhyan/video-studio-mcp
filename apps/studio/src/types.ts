/**
 * Shapes of the views the server's tools return (snake_case, seconds).
 * Only the fields the studio reads are listed; the server is the source of truth.
 */

export interface Settings {
  width: number;
  height: number;
  frame_rate: string;
  sample_rate: number;
  channels: number;
  background_color: string;
}

export interface ProjectHeader {
  project_id: string;
  name: string;
  revision: number;
  duration_seconds: number;
  duration_timecode: string;
  settings: Settings;
  updated_at: string;
}

export interface Transform {
  fit: "contain" | "cover" | "fill" | "none";
  scale: number;
  offsetX: number;
  offsetY: number;
  rotation: number;
  flipHorizontal: boolean;
  flipVertical: boolean;
  opacity: number;
  crop: { left: number; top: number; right: number; bottom: number };
}

export interface EffectView {
  effect_id: string;
  type: string;
  enabled: boolean;
  params: Record<string, number | string | boolean>;
}

export interface ClipView {
  clip_id: string;
  name?: string;
  asset_id: string;
  asset_name?: string;
  start: number;
  end: number;
  duration: number;
  source_in: number;
  source_out: number;
  speed?: number;
  enabled?: boolean;
  volume?: number;
  audio_enabled?: boolean;
  transform?: Transform;
  effects?: EffectView[];
  transition_in?: { type: string; duration: number };
  keyframes?: Array<{ property: string; at: number; value: number; interpolation: string }>;
  group_id?: string;
}

export interface CueView {
  cue_id: string;
  start: number;
  end: number;
  text: string;
  speaker?: string;
  word_timed?: boolean;
}

export type TrackKind = "video" | "audio" | "subtitle";

export interface TrackView {
  track_id: string;
  kind: TrackKind;
  name: string;
  flags: { muted: boolean; solo: boolean; locked: boolean; hidden: boolean };
  volume?: number;
  clips?: ClipView[];
  cues?: CueView[];
  cue_count?: number;
  cues_truncated?: string;
  burn_in?: boolean;
}

export interface MarkerView {
  marker_id: string;
  at: number;
  label: string;
  color?: string;
  note?: string;
}

export interface TimelineView extends ProjectHeader {
  tracks: TrackView[];
  markers: MarkerView[];
}

export interface AssetView {
  asset_id: string;
  name: string;
  kind: "video" | "audio" | "image";
  status: "online" | "missing" | "changed";
  path: string;
  duration_seconds: number | null;
  size_bytes: number;
  proxy?: { path: string; width: number; height: number };
  video?: { codec: string; width: number; height: number; frame_rate?: string; has_alpha?: boolean };
  audio?: { codec: string; sample_rate: number; channels: number };
  license?: { spdx?: string; attribution?: string };
  origin?: { producer: string; role?: string };
}

export interface ProjectListItem {
  project_id: string;
  name: string;
  revision: number;
  assets: number;
  tracks: number;
  updated_at: string;
}

export interface ProjectStatus {
  history: { can_undo: boolean; can_redo: boolean; undo: string[]; redo: string[] };
  snapshots: Array<{ snapshot_id: string; label: string; created_at: string; revision: number }>;
}

export interface EffectParam {
  name: string;
  type: "number" | "string" | "boolean" | "enum" | "color" | "curve" | "path";
  min?: number;
  max?: number;
  default?: number | string | boolean;
  options?: string[];
  description?: string;
  unit?: string;
}

export interface EffectInfo {
  id: string;
  name: string;
  category: "video" | "audio" | "transition";
  status: "available" | "planned" | "unavailable_in_this_ffmpeg";
  description: string;
  params: EffectParam[];
  performance?: string;
  gpu?: string;
  preview?: boolean;
  export?: boolean;
}

export interface JobInfo {
  job_id: string;
  kind: "render" | "analysis" | "media";
  label: string;
  status: "queued" | "running" | "succeeded" | "failed" | "cancelled" | "interrupted";
  progress: number | null;
  message?: string;
  project_id?: string;
  result?: { output?: string; [key: string]: unknown };
  error?: { code: string; message: string; hint?: string };
}

export interface PlanOperation {
  operation_id: string;
  kind: string;
  start: number;
  end: number;
  duration: number;
  reason: string;
  confidence: number;
  provenance?: string;
}

export interface PlanSummary {
  plan_id: string;
  strategy: string;
  status: "proposed" | "applied" | "rejected" | "partially_applied";
  stale: boolean;
  summary: string;
  estimate: { original_duration_seconds: number; resulting_duration_seconds: number; removed_seconds: number };
  operations: number;
}

export interface PlanDetail extends Omit<PlanSummary, "operations"> {
  operations: PlanOperation[];
  warnings?: string[];
  preview?: JobInfo & { output?: string; resulting_duration_seconds?: number };
}

export interface AnalysisView {
  analysis_id: string;
  asset_id: string;
  kind: string;
  provenance: "measured" | "ai_interpretation" | "heuristic";
  provenance_note: string;
  tool: { name: string; version?: string };
  summary: Record<string, unknown>;
  segment_count: number;
  segments: Array<{ start: number; end: number; confidence?: number; value?: number | string; label?: string; text?: string }>;
  created_at: string;
}

export interface TranscriptMatch {
  transcript_id: string;
  asset_id: string;
  text: string;
  context: string;
  source_start: number;
  source_end: number;
  confidence: number;
  speaker?: string;
  timeline: Array<{ track_id: string; clip_id: string; start: number; end: number }>;
}

export interface ActivityEntry {
  id: string;
  at: string;
  source: "agent" | "studio";
  tool: string;
  ok: boolean;
  duration_ms: number;
  project_id?: string;
  args: Record<string, unknown>;
  error?: { code: string; message: string };
}

export interface StudioRequest {
  id: string;
  created_at: string;
  project_id?: string;
  text: string;
  status: "pending" | "seen" | "in_progress" | "done" | "declined";
  reply?: string;
  updated_at: string;
}

export type Selection = { kind: "clip"; id: string; trackId: string } | { kind: "track"; id: string } | { kind: "asset"; id: string } | null;
