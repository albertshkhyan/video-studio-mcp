import { useEffect, useRef, useState } from "react";
import { fileUrl } from "../api";
import { parseRate, timecode } from "../format";
import { findClip, useStudio } from "../store";
import type { JobInfo } from "../types";
import { Tabs } from "./Tabs";

const SEGMENT_SECONDS = 10;
const PREVIEW_HEIGHT = 360;

export function Monitor() {
  const [tab, setTab] = useState<"program" | "source">("program");
  return (
    <div className="monitor">
      <Tabs
        small
        value={tab}
        onChange={setTab}
        tabs={[
          { id: "program", label: "Program" },
          { id: "source", label: "Source" }
        ]}
      />
      {tab === "program" ? <ProgramMonitor /> : <SourceMonitor />}
    </div>
  );
}

/** Preview segments already rendered for this revision, by start time. */
const segmentCache = new Map<string, string>();

async function renderSegment(projectId: string, revision: number, start: number, end: number): Promise<string | undefined> {
  const key = `${projectId}:${revision}:${start.toFixed(3)}`;
  const hit = segmentCache.get(key);
  if (hit) return hit;
  const job = await useStudio.getState().run<JobInfo>("render_segment", { project_id: projectId, start, end, height: PREVIEW_HEIGHT, use_proxies: true, wait_seconds: 55 });
  const output = job?.status === "succeeded" ? job.result?.output : undefined;
  if (output) segmentCache.set(key, output);
  else if (job && job.status !== "succeeded") useStudio.getState().toast("info", `The preview is still rendering (${job.status}); see Renders.`);
  return output;
}

function ProgramMonitor() {
  const projectId = useStudio((s) => s.projectId)!;
  const timeline = useStudio((s) => s.timeline);
  const playhead = useStudio((s) => s.playhead);
  const playing = useStudio((s) => s.playing);
  const selection = useStudio((s) => s.selection);
  const [frame, setFrame] = useState<string>();
  const [loadingFrame, setLoadingFrame] = useState(false);
  const [segment, setSegment] = useState<{ start: number; end: number; path: string }>();
  const [preparing, setPreparing] = useState(false);
  const [compare, setCompare] = useState<string>();
  const video = useRef<HTMLVideoElement>(null);
  const next = useRef<Promise<string | undefined> | null>(null);
  const seq = useRef(0);

  const duration = timeline?.duration_seconds ?? 0;
  const fps = parseRate(timeline?.settings.frame_rate);
  const revision = timeline?.revision ?? 0;

  // Still frame at the playhead, rendered by the server (debounced while scrubbing).
  useEffect(() => {
    if (playing || !timeline || duration <= 0) return;
    const at = Math.min(playhead, Math.max(0, duration - 1 / fps));
    const mine = ++seq.current;
    setLoadingFrame(true);
    const t = setTimeout(() => {
      void useStudio
        .getState()
        .run<{ path: string }>("render_frame", { project_id: projectId, at, height: PREVIEW_HEIGHT, include_image: false, use_proxies: true }, { quiet: true })
        .then((data) => {
          if (mine !== seq.current) return;
          setLoadingFrame(false);
          if (data) setFrame(data.path);
        });
    }, 90);
    return () => clearTimeout(t);
  }, [projectId, revision, playhead, playing, duration, fps, timeline]);

  // A new revision invalidates what is playing.
  useEffect(() => {
    if (playing) useStudio.getState().setPlaying(false);
    setSegment(undefined);
    setCompare(undefined);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [revision]);

  const startPlayback = async (from: number) => {
    if (duration <= 0) return;
    const start = from >= duration - 1 / fps ? 0 : from;
    const end = Math.min(duration, start + SEGMENT_SECONDS);
    setPreparing(true);
    const path = await renderSegment(projectId, revision, start, end);
    setPreparing(false);
    if (!path || useStudio.getState().timeline?.revision !== revision) return;
    next.current = null;
    setSegment({ start, end, path });
    useStudio.getState().setPlaying(true);
  };

  const stop = () => {
    useStudio.getState().setPlaying(false);
    video.current?.pause();
  };

  const toggle = () => (playing ? stop() : void startPlayback(useStudio.getState().playhead));

  useEffect(() => {
    const onToggle = () => toggle();
    window.addEventListener("studio:toggle-play", onToggle);
    return () => window.removeEventListener("studio:toggle-play", onToggle);
  });

  useEffect(() => {
    if (!playing) {
      video.current?.pause();
      return;
    }
    void video.current?.play().catch(() => stop());
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [playing, segment?.path]);

  const onTime = () => {
    const v = video.current;
    if (!v || !segment || !playing) return;
    useStudio.getState().setPlayhead(segment.start + v.currentTime);
    // Fetch the next segment halfway through this one.
    if (!next.current && segment.end < duration && v.currentTime > (segment.end - segment.start) / 2) {
      next.current = renderSegment(projectId, revision, segment.end, Math.min(duration, segment.end + SEGMENT_SECONDS));
    }
  };

  const onEnded = async () => {
    if (!segment || segment.end >= duration - 1e-3) {
      stop();
      useStudio.getState().setPlayhead(duration);
      return;
    }
    const pending = next.current ?? renderSegment(projectId, revision, segment.end, Math.min(duration, segment.end + SEGMENT_SECONDS));
    const path = await pending;
    next.current = null;
    if (!path || !useStudio.getState().playing) return stop();
    setSegment({ start: segment.end, end: Math.min(duration, segment.end + SEGMENT_SECONDS), path });
  };

  const selected = selection?.kind === "clip" ? findClip(timeline, selection.id) : undefined;
  const canCompare = !!selected?.clip.effects?.some((e) => e.enabled);
  const runCompare = async () => {
    if (!selected) return;
    const at = Math.min(Math.max(playhead, selected.clip.start), selected.clip.end - 1 / fps);
    const data = await useStudio.getState().run<{ path: string }>("render_before_after", { project_id: projectId, clip_id: selected.clip.clip_id, at, include_image: false });
    if (data) setCompare(data.path);
  };

  const step = (frames: number) => {
    stop();
    useStudio.getState().setPlayhead(useStudio.getState().playhead + frames / fps);
  };

  const aspect = timeline ? `${timeline.settings.width} / ${timeline.settings.height}` : "16 / 9";

  return (
    <div className="monitor-body">
      <div className="screen-wrap">
        <div className="screen" style={{ aspectRatio: aspect }}>
          {compare ? (
            <>
              <img src={fileUrl(compare)} alt="Before (left) and after (right)" />
              <div className="screen-label">Before | After at {timecode(playhead, fps)}</div>
            </>
          ) : playing && segment ? (
            <video ref={video} key={segment.path} src={fileUrl(segment.path)} onTimeUpdate={onTime} onEnded={() => void onEnded()} playsInline />
          ) : frame && duration > 0 ? (
            <img src={fileUrl(frame)} alt={`Frame at ${timecode(playhead, fps)}`} className={loadingFrame ? "stale" : ""} />
          ) : (
            <div className="empty-screen">{duration > 0 ? "Rendering…" : "The timeline is empty. Add media to see it here."}</div>
          )}
          {preparing && <div className="screen-label">Rendering preview…</div>}
        </div>
      </div>
      <div className="transport">
        <button onClick={() => (stop(), useStudio.getState().setPlayhead(0))} title="Go to start (Home)">
          ⏮
        </button>
        <button onClick={() => step(-1)} title="Previous frame (←)">
          ◀︎
        </button>
        <button className="play" onClick={toggle} disabled={duration <= 0 || preparing} title="Play/pause (Space)">
          {playing ? "❚❚" : "▶"}
        </button>
        <button onClick={() => step(1)} title="Next frame (→)">
          ▶︎
        </button>
        <button onClick={() => (stop(), useStudio.getState().setPlayhead(duration))} title="Go to end (End)">
          ⏭
        </button>
        <span className="tc">{timecode(playhead, fps)}</span>
        <span className="muted small">/ {timecode(duration, fps)}</span>
        <div className="grow" />
        {compare ? (
          <button onClick={() => setCompare(undefined)}>Close before/after</button>
        ) : (
          <button onClick={() => void runCompare()} disabled={!canCompare} title={canCompare ? "Render this moment without and with the clip's effects" : "Select a clip with enabled effects"}>
            Before/after
          </button>
        )}
      </div>
      <p className="muted tiny">Frames and playback are rendered by the server from the project ({PREVIEW_HEIGHT}p preview; proxies used when present).</p>
    </div>
  );
}

function SourceMonitor() {
  const selection = useStudio((s) => s.selection);
  const timeline = useStudio((s) => s.timeline);
  const assets = useStudio((s) => s.assets);
  const [failed, setFailed] = useState(false);
  const assetId = selection?.kind === "asset" ? selection.id : selection?.kind === "clip" ? findClip(timeline, selection.id)?.clip.asset_id : undefined;
  const asset = assets.find((a) => a.asset_id === assetId);
  useEffect(() => setFailed(false), [assetId]);

  if (!asset) return <div className="monitor-body"><div className="empty-screen">Select media or a clip to view its source.</div></div>;
  const src = fileUrl(asset.proxy?.path ?? asset.path);
  return (
    <div className="monitor-body">
      <div className="screen-wrap">
        <div className="screen" style={{ aspectRatio: asset.video ? `${asset.video.width} / ${asset.video.height}` : "16 / 9" }}>
          {asset.kind === "image" ? (
            <img src={src} alt={asset.name} />
          ) : failed ? (
            <div className="empty-screen">This browser cannot play {asset.name}. Make a proxy (Media) or use the Program monitor.</div>
          ) : (
            <video key={src} src={src} controls playsInline onError={() => setFailed(true)} />
          )}
        </div>
      </div>
      <p className="muted tiny">
        {asset.name}
        {asset.proxy ? " (proxy)" : ""}, read-only. Source files are never changed.
      </p>
    </div>
  );
}
