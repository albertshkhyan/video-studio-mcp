import { type DragEvent, type PointerEvent as ReactPointerEvent, type WheelEvent, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { fileUrl } from "../api";
import { clamp, parseRate, shortTime, snapTime, tickStep } from "../format";
import { useStudio } from "../store";
import type { AssetView, ClipView, TrackKind, TrackView } from "../types";
import { ASSET_MIME, addAssetToTimeline } from "./MediaLibrary";

const HEADER_WIDTH = 168;
const RULER_HEIGHT = 26;
const LANE_HEIGHT: Record<TrackKind, number> = { video: 58, audio: 46, subtitle: 34 };
const SNAP_PX = 8;

type DragMode = "move" | "trim-start" | "trim-end" | "slip" | "slide";
interface Drag {
  clip: ClipView;
  track: TrackView;
  mode: DragMode;
  trimMode: "trim" | "ripple" | "roll";
  startX: number;
  dx: number;
  targetTrackId: string;
  moved: boolean;
}

export function Timeline() {
  const timeline = useStudio((s) => s.timeline)!;
  const pps = useStudio((s) => s.pxPerSecond);
  const playhead = useStudio((s) => s.playhead);
  const playing = useStudio((s) => s.playing);
  const snapping = useStudio((s) => s.snapping);
  const selection = useStudio((s) => s.selection);
  const assets = useStudio((s) => s.assets);
  const scroller = useRef<HTMLDivElement>(null);
  const [scrollLeft, setScrollLeft] = useState(0);
  const [viewWidth, setViewWidth] = useState(800);
  const [drag, setDrag] = useState<Drag | null>(null);
  const [scrubbing, setScrubbing] = useState(false);

  const fps = parseRate(timeline.settings.frame_rate);
  const duration = timeline.duration_seconds;
  const contentWidth = Math.max(viewWidth, (duration + 20) * pps);
  const assetsById = useMemo(() => new Map(assets.map((a) => [a.asset_id, a])), [assets]);

  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setViewWidth(el.clientWidth - HEADER_WIDTH));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // Keep the playhead in view while playing.
  useEffect(() => {
    const el = scroller.current;
    if (!el || !playing) return;
    const x = playhead * pps;
    if (x < el.scrollLeft || x > el.scrollLeft + viewWidth - 40) el.scrollLeft = Math.max(0, x - 40);
  }, [playhead, playing, pps, viewWidth]);

  const snapCandidates = useMemo(() => {
    const out: number[] = [0, playhead, ...timeline.markers.map((m) => m.at)];
    for (const t of timeline.tracks) for (const c of t.clips ?? []) out.push(c.start, c.end);
    return out;
  }, [timeline, playhead]);

  const snap = (value: number, exclude?: ClipView) => {
    if (!snapping) return value;
    const candidates = exclude ? snapCandidates.filter((c) => c !== exclude.start && c !== exclude.end) : snapCandidates;
    return snapTime(value, candidates, SNAP_PX / pps);
  };

  const timeAt = (clientX: number) => {
    const el = scroller.current!;
    const rect = el.getBoundingClientRect();
    return Math.max(0, (clientX - rect.left - HEADER_WIDTH + el.scrollLeft) / pps);
  };

  // ---- clip dragging ---------------------------------------------------------

  const beginDrag = (e: ReactPointerEvent, clip: ClipView, track: TrackView, mode: DragMode) => {
    if (e.button !== 0) return;
    e.stopPropagation();
    useStudio.getState().select({ kind: "clip", id: clip.clip_id, trackId: track.track_id });
    if (track.flags.locked) return;
    (e.target as HTMLElement).setPointerCapture(e.pointerId);
    let actual = mode;
    if (mode === "move" && (e.metaKey || e.ctrlKey)) actual = "slip";
    else if (mode === "move" && e.altKey) actual = "slide";
    setDrag({ clip, track, mode: actual, trimMode: e.altKey ? "ripple" : e.shiftKey ? "roll" : "trim", startX: e.clientX, dx: 0, targetTrackId: track.track_id, moved: false });
  };

  const onDragMove = (e: ReactPointerEvent) => {
    if (!drag) return;
    const dx = e.clientX - drag.startX;
    let target = drag.targetTrackId;
    if (drag.mode === "move") {
      const lane = (document.elementFromPoint(e.clientX, e.clientY) as HTMLElement | null)?.closest<HTMLElement>("[data-track-id]");
      const candidate = lane ? timeline.tracks.find((t) => t.track_id === lane.dataset.trackId) : undefined;
      if (candidate && candidate.kind === drag.track.kind && !candidate.flags.locked) target = candidate.track_id;
    }
    setDrag({ ...drag, dx, targetTrackId: target, moved: drag.moved || Math.abs(dx) > 2 || target !== drag.track.track_id });
  };

  const ghost = (d: Drag): { start: number; end: number } => {
    const delta = d.dx / pps;
    const { clip } = d;
    switch (d.mode) {
      case "move": {
        const len = clip.end - clip.start;
        let start = Math.max(0, clip.start + delta);
        const snappedStart = snap(start, clip);
        const snappedEnd = snap(start + len, clip);
        start = snappedStart !== start ? snappedStart : snappedEnd !== start + len ? snappedEnd - len : start;
        return { start: Math.max(0, start), end: Math.max(0, start) + len };
      }
      case "trim-start":
        return { start: clamp(snap(clip.start + delta, clip), 0, clip.end - 1 / fps), end: clip.end };
      case "trim-end":
        return { start: clip.start, end: Math.max(clip.start + 1 / fps, snap(clip.end + delta, clip)) };
      case "slide":
        return { start: Math.max(0, clip.start + delta), end: Math.max(0, clip.start + delta) + (clip.end - clip.start) };
      default:
        return { start: clip.start, end: clip.end };
    }
  };

  const endDrag = async () => {
    const d = drag;
    setDrag(null);
    if (!d || !d.moved) return;
    const g = ghost(d);
    const delta = d.dx / pps;
    const { edit } = useStudio.getState();
    const id = d.clip.clip_id;
    if (d.mode === "move") {
      const changedTrack = d.targetTrackId !== d.track.track_id;
      if (!changedTrack && Math.abs(g.start - d.clip.start) < 0.5 / fps) return;
      await edit("move_clip", { clip_id: id, start: g.start, ...(changedTrack ? { track_id: d.targetTrackId } : {}) });
    } else if (d.mode === "slip") {
      await edit("trim_clip", { clip_id: id, mode: "slip", delta: -delta });
    } else if (d.mode === "slide") {
      await edit("trim_clip", { clip_id: id, mode: "slide", delta });
    } else {
      const edge = d.mode === "trim-start" ? "start" : "end";
      const to = edge === "start" ? g.start : g.end;
      if (d.trimMode === "roll") {
        // Roll moves the cut after a clip; for a start edge, roll the clip before it.
        const before = edge === "start" ? d.track.clips?.find((c) => Math.abs(c.end - d.clip.start) < 0.5 / fps) : d.clip;
        if (!before) {
          useStudio.getState().toast("info", "Roll needs a clip directly next to this edge.");
          return;
        }
        await edit("trim_clip", { clip_id: before.clip_id, mode: "roll", to });
      } else {
        await edit("trim_clip", { clip_id: id, mode: d.trimMode, edge, to });
      }
    }
  };

  // ---- ruler / playhead --------------------------------------------------------

  const onRulerDown = (e: ReactPointerEvent) => {
    (e.target as HTMLElement).setPointerCapture(e.pointerId);
    useStudio.getState().setPlaying(false);
    setScrubbing(true);
    useStudio.getState().setPlayhead(snap(timeAt(e.clientX)));
  };
  const onRulerMove = (e: ReactPointerEvent) => {
    if (scrubbing) useStudio.getState().setPlayhead(timeAt(e.clientX));
  };

  const onWheel = (e: WheelEvent) => {
    if (!(e.ctrlKey || e.metaKey)) return;
    e.preventDefault();
    const el = scroller.current!;
    const t = timeAt(e.clientX);
    const next = clamp(pps * (e.deltaY < 0 ? 1.15 : 1 / 1.15), 2, 800);
    useStudio.getState().setZoom(next);
    requestAnimationFrame(() => {
      el.scrollLeft = Math.max(0, t * next - (e.clientX - el.getBoundingClientRect().left - HEADER_WIDTH));
    });
  };

  // ---- asset drop -----------------------------------------------------------------

  const onDrop = (e: DragEvent, track?: TrackView) => {
    const assetId = e.dataTransfer.getData(ASSET_MIME);
    if (!assetId) return;
    e.preventDefault();
    const asset = assetsById.get(assetId);
    if (!asset) return;
    const fits = track && !track.flags.locked && (asset.kind === "audio" ? track.kind === "audio" : track.kind === "video");
    void addAssetToTimeline(asset, snap(timeAt(e.clientX)), fits ? track.track_id : undefined);
  };

  const step = tickStep(pps);
  const firstTick = Math.floor(scrollLeft / pps / step) * step;
  const ticks: number[] = [];
  for (let t = firstTick; t * pps < scrollLeft + viewWidth + 100 && ticks.length < 400; t += step) ticks.push(t);

  const selectedClipId = selection?.kind === "clip" ? selection.id : undefined;
  const selectedTrackId = selection?.kind === "track" ? selection.id : undefined;

  return (
    <div className="timeline">
      <TimelineToolbar />
      <div className="tl-scroll" ref={scroller} onScroll={(e) => setScrollLeft((e.target as HTMLElement).scrollLeft)} onWheel={onWheel}>
        <div className="tl-content" style={{ width: contentWidth + HEADER_WIDTH }}>
          <div className="tl-ruler-row" style={{ height: RULER_HEIGHT }}>
            <div className="tl-corner" style={{ width: HEADER_WIDTH }}>
              <AddTrack />
            </div>
            <div className="tl-ruler" style={{ width: contentWidth }} onPointerDown={onRulerDown} onPointerMove={onRulerMove} onPointerUp={() => setScrubbing(false)}>
              {ticks.map((t) => (
                <div key={t.toFixed(4)} className="tick" style={{ left: t * pps }}>
                  <span>{shortTime(t)}</span>
                </div>
              ))}
              {timeline.markers.map((m) => (
                <div
                  key={m.marker_id}
                  className="marker"
                  style={{ left: m.at * pps, ...(m.color ? { borderBottomColor: m.color } : {}) }}
                  title={`${m.label}${m.note ? `\n${m.note}` : ""}\nDouble-click to remove`}
                  onPointerDown={(e) => {
                    e.stopPropagation();
                    useStudio.getState().setPlayhead(m.at);
                  }}
                  onDoubleClick={() => void useStudio.getState().edit("remove_marker", { marker_id: m.marker_id })}
                />
              ))}
            </div>
          </div>
          {timeline.tracks.length === 0 && (
            <div className="tl-empty" onDragOver={(e) => e.dataTransfer.types.includes(ASSET_MIME) && e.preventDefault()} onDrop={(e) => onDrop(e)}>
              Drag media here, or add a track with the buttons on the left.
            </div>
          )}
          {timeline.tracks.map((track) => (
            <div key={track.track_id} className={`tl-row ${track.kind}`} style={{ height: LANE_HEIGHT[track.kind] }}>
              <TrackHeader track={track} selected={selectedTrackId === track.track_id} />
              <div
                className={`tl-lane ${track.flags.locked ? "locked" : ""} ${drag?.mode === "move" && drag.targetTrackId === track.track_id && drag.targetTrackId !== drag.track.track_id ? "drop-target" : ""}`}
                data-track-id={track.track_id}
                style={{ width: contentWidth }}
                onPointerDown={(e) => {
                  if (e.target === e.currentTarget) {
                    useStudio.getState().select({ kind: "track", id: track.track_id });
                    useStudio.getState().setPlayhead(timeAt(e.clientX));
                  }
                }}
                onDragOver={(e) => e.dataTransfer.types.includes(ASSET_MIME) && e.preventDefault()}
                onDrop={(e) => onDrop(e, track)}
              >
                {track.kind === "subtitle"
                  ? track.cues?.map((q) => (
                      <div
                        key={q.cue_id}
                        className="cue"
                        style={{ left: q.start * pps, width: Math.max(2, (q.end - q.start) * pps) }}
                        title={q.text}
                        onPointerDown={(e) => {
                          e.stopPropagation();
                          useStudio.getState().select({ kind: "track", id: track.track_id });
                          useStudio.getState().setPlayhead(q.start);
                        }}
                      >
                        {q.text}
                      </div>
                    ))
                  : track.clips?.map((clip) => {
                      const dragging = drag?.clip.clip_id === clip.clip_id && drag.moved;
                      const g = dragging ? ghost(drag) : clip;
                      return (
                        <Clip
                          key={clip.clip_id}
                          clip={clip}
                          track={track}
                          asset={assetsById.get(clip.asset_id)}
                          pps={pps}
                          left={g.start * pps}
                          width={Math.max(3, (g.end - g.start) * pps)}
                          selected={selectedClipId === clip.clip_id}
                          dragging={dragging}
                          lift={dragging && drag.targetTrackId !== track.track_id}
                          onBegin={beginDrag}
                          onMove={onDragMove}
                          onEnd={() => void endDrag()}
                        />
                      );
                    })}
              </div>
            </div>
          ))}
          <div className="tl-playhead" style={{ left: HEADER_WIDTH + playhead * pps }} />
        </div>
      </div>
      <p className="tl-help muted tiny">
        Drag clips to move · edges to trim (Alt ripple, Shift roll) · ⌘/Ctrl-drag to slip · Alt-drag to slide · ⌘/Ctrl-scroll to zoom · Space play · S split · ⌫ delete
      </p>
    </div>
  );
}

function Clip(props: {
  clip: ClipView;
  track: TrackView;
  asset: AssetView | undefined;
  pps: number;
  left: number;
  width: number;
  selected: boolean;
  dragging: boolean;
  lift: boolean;
  onBegin: (e: ReactPointerEvent, clip: ClipView, track: TrackView, mode: DragMode) => void;
  onMove: (e: ReactPointerEvent) => void;
  onEnd: () => void;
}) {
  const { clip, track, asset, pps, left, width, selected, dragging, lift, onBegin, onMove, onEnd } = props;
  const wave = useStudio((s) => (asset ? s.waveforms[asset.asset_id] : undefined));
  const thumb = useStudio((s) => (asset ? s.thumbnails[asset.asset_id] : undefined));
  const showWave = !!asset?.audio && (track.kind === "audio" || clip.audio_enabled !== false);
  useEffect(() => {
    if (asset?.status !== "online") return;
    if (showWave) useStudio.getState().ensureWaveform(asset.asset_id);
    if (track.kind === "video" && asset.kind !== "audio") useStudio.getState().ensureThumbnail(asset.asset_id);
  }, [asset?.asset_id, asset?.status, asset?.kind, showWave, track.kind]);

  // The waveform image spans the whole source; show the part this clip uses.
  const sourceSpan = Math.max(1e-3, clip.source_out - clip.source_in);
  const total = asset?.duration_seconds ?? sourceSpan;
  const waveWidth = (total / sourceSpan) * width;
  const waveStyle = wave ? { backgroundImage: `url("${fileUrl(wave)}")`, backgroundSize: `${waveWidth}px 100%`, backgroundPositionX: `${-(clip.source_in / total) * waveWidth}px` } : undefined;

  return (
    <div
      className={`clip ${track.kind} ${selected ? "selected" : ""} ${clip.enabled === false ? "disabled" : ""} ${dragging ? "dragging" : ""} ${lift ? "lift" : ""} ${asset?.status !== "online" ? "offline" : ""}`}
      style={{ left, width }}
      onPointerDown={(e) => onBegin(e, clip, track, "move")}
      onPointerMove={onMove}
      onPointerUp={onEnd}
      title={`${clip.name ?? clip.asset_name ?? clip.asset_id}\n${shortTime(clip.start)} – ${shortTime(clip.end)} (${shortTime(clip.duration)})`}
    >
      {clip.transition_in && <div className="transition-mark" style={{ width: Math.min(width, clip.transition_in.duration * pps) }} title={`${clip.transition_in.type} ${clip.transition_in.duration}s`} />}
      {track.kind === "video" && thumb && <img className="clip-thumb" src={fileUrl(thumb)} alt="" draggable={false} />}
      {showWave && waveStyle && <div className={`clip-wave ${track.kind === "video" ? "half" : ""}`} style={waveStyle} />}
      <div className="clip-label">
        {clip.name ?? clip.asset_name}
        {clip.speed !== undefined && <span className="tag">{clip.speed}×</span>}
        {clip.effects?.length ? <span className="tag">fx {clip.effects.length}</span> : null}
        {clip.keyframes?.length ? <span className="tag">◆</span> : null}
      </div>
      <div className="handle start" onPointerDown={(e) => onBegin(e, clip, track, "trim-start")} onPointerMove={onMove} onPointerUp={onEnd} />
      <div className="handle end" onPointerDown={(e) => onBegin(e, clip, track, "trim-end")} onPointerMove={onMove} onPointerUp={onEnd} />
    </div>
  );
}

function TrackHeader({ track, selected }: { track: TrackView; selected: boolean }) {
  const toggle = (flag: "muted" | "solo" | "locked" | "hidden") => void useStudio.getState().edit("update_track", { track_id: track.track_id, [flag]: !track.flags[flag] });
  return (
    <div className={`tl-header ${selected ? "selected" : ""}`} style={{ width: HEADER_WIDTH }} onClick={() => useStudio.getState().select({ kind: "track", id: track.track_id })}>
      <span className={`kind ${track.kind}`}>{track.kind === "video" ? "V" : track.kind === "audio" ? "A" : "S"}</span>
      <span className="track-name" title={track.name}>
        {track.name}
      </span>
      <span className="flags" onClick={(e) => e.stopPropagation()}>
        {track.kind !== "subtitle" && (
          <>
            <button className={track.flags.muted ? "on" : ""} onClick={() => toggle("muted")} title="Mute">
              M
            </button>
            <button className={track.flags.solo ? "on" : ""} onClick={() => toggle("solo")} title="Solo">
              S
            </button>
          </>
        )}
        {track.kind !== "audio" && (
          <button className={track.flags.hidden ? "on" : ""} onClick={() => toggle("hidden")} title="Hide">
            H
          </button>
        )}
        <button className={track.flags.locked ? "on" : ""} onClick={() => toggle("locked")} title="Lock">
          L
        </button>
      </span>
    </div>
  );
}

function AddTrack() {
  const add = (kind: TrackKind) => void useStudio.getState().edit("create_track", { kind });
  return (
    <div className="add-track">
      <span className="muted tiny">Add</span>
      <button onClick={() => add("video")} title="Add a video track">
        +V
      </button>
      <button onClick={() => add("audio")} title="Add an audio track">
        +A
      </button>
      <button onClick={() => add("subtitle")} title="Add a subtitle track">
        +S
      </button>
    </div>
  );
}

function TimelineToolbar() {
  const pps = useStudio((s) => s.pxPerSecond);
  const snapping = useStudio((s) => s.snapping);
  const selection = useStudio((s) => s.selection);
  const hasClip = selection?.kind === "clip";
  const duration = useStudio((s) => s.timeline?.duration_seconds ?? 0);
  return (
    <div className="tl-toolbar">
      <button onClick={() => splitSelected()} disabled={!hasClip} title="Split the selected clip at the playhead (S)">
        Split
      </button>
      <button onClick={() => deleteSelected(false)} disabled={!hasClip} title="Remove the selected clip (⌫)">
        Delete
      </button>
      <button onClick={() => deleteSelected(true)} disabled={!hasClip} title="Remove and close the gap (⇧⌫)">
        Ripple delete
      </button>
      <button onClick={() => addMarker()} title="Add a marker at the playhead (M)">
        Marker
      </button>
      <div className="sep" />
      <label className="check">
        <input type="checkbox" checked={snapping} onChange={(e) => useStudio.getState().setSnapping(e.target.checked)} /> Snap
      </label>
      <div className="grow" />
      <span className="muted tiny">Zoom</span>
      <input type="range" min={Math.log(2)} max={Math.log(800)} step={0.01} value={Math.log(pps)} onChange={(e) => useStudio.getState().setZoom(Math.exp(Number(e.target.value)))} aria-label="Zoom" />
      <button
        onClick={() => {
          const el = document.querySelector(".tl-scroll");
          const width = (el?.clientWidth ?? 1000) - HEADER_WIDTH - 40;
          if (duration > 0) useStudio.getState().setZoom(width / duration);
        }}
        title="Fit the whole timeline"
      >
        Fit
      </button>
    </div>
  );
}

export function splitSelected(): void {
  const { selection, playhead, edit, toast } = useStudio.getState();
  if (selection?.kind !== "clip") return toast("info", "Select a clip to split.");
  void edit("split_clip", { clip_id: selection.id, at: playhead });
}

export function deleteSelected(ripple: boolean): void {
  const { selection, edit } = useStudio.getState();
  if (selection?.kind !== "clip") return;
  void edit("remove_clip", { clip_id: selection.id, ...(ripple ? { ripple: true } : {}) });
}

export function addMarker(): void {
  const { playhead, timeline, edit } = useStudio.getState();
  const n = (timeline?.markers.length ?? 0) + 1;
  void edit("add_marker", { at: playhead, label: `Marker ${n}` });
}
