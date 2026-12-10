import { useState } from "react";
import { bytes, shortTime } from "../format";
import { findClip, useStudio } from "../store";
import type { AssetView, ClipView, EffectInfo, EffectView, TrackView, Transform } from "../types";
import { NumberField, Section, SliderField, TextField, Toggle } from "./fields";
import { addAssetToTimeline } from "./MediaLibrary";

const DEFAULT_TRANSFORM: Transform = { fit: "contain", scale: 1, offsetX: 0, offsetY: 0, rotation: 0, flipHorizontal: false, flipVertical: false, opacity: 1, crop: { left: 0, top: 0, right: 0, bottom: 0 } };

export function Inspector() {
  const selection = useStudio((s) => s.selection);
  const timeline = useStudio((s) => s.timeline);
  const assets = useStudio((s) => s.assets);
  if (selection?.kind === "clip") {
    const found = findClip(timeline, selection.id);
    if (found) return <ClipInspector clip={found.clip} track={found.track} asset={assets.find((a) => a.asset_id === found.clip.asset_id)} />;
  }
  if (selection?.kind === "track") {
    const track = timeline?.tracks.find((t) => t.track_id === selection.id);
    if (track) return <TrackInspector track={track} />;
  }
  if (selection?.kind === "asset") {
    const asset = assets.find((a) => a.asset_id === selection.id);
    if (asset) return <AssetInspector asset={asset} />;
  }
  return <p className="muted pad">Select a clip, track or media item to see and change its properties.</p>;
}

function ClipInspector({ clip, track, asset }: { clip: ClipView; track: TrackView; asset: AssetView | undefined }) {
  const edit = useStudio((s) => s.edit);
  const effects = useStudio((s) => s.effects);
  const t = clip.transform ?? DEFAULT_TRANSFORM;
  const locked = track.flags.locked;
  const setTransform = (patch: Record<string, unknown>) => void edit("update_clip", { clip_id: clip.clip_id, transform: patch });
  const transitions = effects.filter((e) => e.category === "transition" && e.status === "available");
  const catalog = effects.filter((e) => e.category === (track.kind === "audio" ? "audio" : "video") || (track.kind === "video" && e.category === "audio" && clip.audio_enabled !== false && !!asset?.audio));

  return (
    <div className="inspector">
      {locked && <p className="notice">This track is locked. Unlock it to edit.</p>}
      <Section title="Clip">
        <TextField label="Name" value={clip.name ?? ""} placeholder={clip.asset_name} onCommit={(name) => void edit("update_clip", { clip_id: clip.clip_id, name: name || undefined })} />
        <div className="muted small pad-b">
          {clip.asset_name} · {track.name}
        </div>
        <Toggle label="Enabled" checked={clip.enabled !== false} onChange={(enabled) => void edit("update_clip", { clip_id: clip.clip_id, enabled })} disabled={locked} />
      </Section>
      <Section title="Timing">
        <div className="grid2">
          <NumberField label="Start" unit="s" min={0} value={clip.start} disabled={locked} onCommit={(start) => void edit("move_clip", { clip_id: clip.clip_id, start })} />
          <NumberField label="Duration" unit="s" min={0.01} value={clip.duration} disabled={locked} onCommit={(d) => void edit("trim_clip", { clip_id: clip.clip_id, mode: "trim", edge: "end", to: clip.start + d })} />
          <NumberField
            label="Source in"
            unit="s"
            min={0}
            value={clip.source_in}
            disabled={locked}
            title="Slip: show another part of the source without moving the clip"
            onCommit={(v) => void edit("trim_clip", { clip_id: clip.clip_id, mode: "slip", delta: v - clip.source_in })}
          />
          <NumberField label="Speed" unit="×" min={0.1} max={10} value={clip.speed ?? 1} disabled={locked} onCommit={(speed) => void edit("set_clip_speed", { clip_id: clip.clip_id, speed })} />
        </div>
        <div className="muted tiny">
          Timeline {shortTime(clip.start)} – {shortTime(clip.end)} · source {shortTime(clip.source_in)} – {shortTime(clip.source_out)}
        </div>
      </Section>
      {(track.kind === "audio" || asset?.audio) && (
        <Section title="Audio">
          <SliderField label="Volume" min={0} max={4} step={0.01} value={clip.volume ?? 1} format={(v) => `${v <= 0 ? "-∞" : (20 * Math.log10(v)).toFixed(1)} dB`} onCommit={(volume) => void edit("update_clip", { clip_id: clip.clip_id, volume })} />
          {track.kind === "video" && <Toggle label="Use this clip's sound" checked={clip.audio_enabled !== false} onChange={(audio_enabled) => void edit("update_clip", { clip_id: clip.clip_id, audio_enabled })} disabled={locked} />}
        </Section>
      )}
      {track.kind === "video" && (
        <Section title="Transform">
          <label className="field">
            <span>Fit</span>
            <select value={t.fit} onChange={(e) => setTransform({ fit: e.target.value })} disabled={locked}>
              <option value="contain">Contain</option>
              <option value="cover">Cover</option>
              <option value="fill">Fill (stretch)</option>
              <option value="none">Original size</option>
            </select>
          </label>
          <div className="grid2">
            <NumberField label="Scale" min={0.01} max={20} step={0.05} value={t.scale} disabled={locked} onCommit={(scale) => setTransform({ scale })} />
            <NumberField label="Rotation" unit="°" min={-360} max={360} value={t.rotation} disabled={locked} onCommit={(rotation) => setTransform({ rotation })} />
            <NumberField label="Offset X" unit="px" value={t.offsetX} disabled={locked} onCommit={(offset_x) => setTransform({ offset_x })} />
            <NumberField label="Offset Y" unit="px" value={t.offsetY} disabled={locked} onCommit={(offset_y) => setTransform({ offset_y })} />
          </div>
          <SliderField label="Opacity" min={0} max={1} step={0.01} value={t.opacity} format={(v) => `${Math.round(v * 100)}%`} onCommit={(opacity) => setTransform({ opacity })} />
          <div className="row">
            <Toggle label="Flip H" checked={t.flipHorizontal} onChange={(flip_horizontal) => setTransform({ flip_horizontal })} disabled={locked} />
            <Toggle label="Flip V" checked={t.flipVertical} onChange={(flip_vertical) => setTransform({ flip_vertical })} disabled={locked} />
          </div>
          {clip.keyframes?.length ? (
            <div className="muted tiny">
              Animated: {[...new Set(clip.keyframes.map((k) => k.property))].join(", ")} ({clip.keyframes.length} keyframes). Animated properties follow their keyframes.
            </div>
          ) : null}
        </Section>
      )}
      {track.kind === "video" && <TransitionEditor clip={clip} transitions={transitions} disabled={locked} />}
      <Section title="Effects">
        {(clip.effects ?? []).map((fx) => (
          <EffectEditor key={fx.effect_id} clipId={clip.clip_id} effect={fx} info={effects.find((e) => e.id === fx.type)} disabled={locked} />
        ))}
        <AddEffect clipId={clip.clip_id} catalog={catalog} disabled={locked} />
      </Section>
      {track.kind === "video" && <ColorQuick clipId={clip.clip_id} disabled={locked} />}
    </div>
  );
}

function TransitionEditor({ clip, transitions, disabled }: { clip: ClipView; transitions: EffectInfo[]; disabled: boolean }) {
  const edit = useStudio((s) => s.edit);
  const [type, setType] = useState(clip.transition_in?.type ?? "cross_dissolve");
  const [duration, setDuration] = useState(clip.transition_in?.duration ?? 0.5);
  return (
    <Section title="Transition in">
      <p className="muted tiny">From the clip before this one on the same track.</p>
      <div className="row">
        <select value={type} onChange={(e) => setType(e.target.value)} disabled={disabled}>
          {transitions.map((t) => (
            <option key={t.id} value={t.id}>
              {t.name}
            </option>
          ))}
        </select>
        <input type="number" className="short" min={0.04} max={10} step={0.1} value={duration} onChange={(e) => setDuration(Number(e.target.value))} disabled={disabled} aria-label="Transition length (s)" />
        <span className="muted small">s</span>
      </div>
      <div className="row">
        <button onClick={() => void edit("add_transition", { clip_id: clip.clip_id, type, duration })} disabled={disabled}>
          {clip.transition_in ? "Change" : "Add"}
        </button>
        {clip.transition_in && (
          <button onClick={() => void edit("add_transition", { clip_id: clip.clip_id, type: "none" })} disabled={disabled}>
            Remove
          </button>
        )}
      </div>
      {clip.transition_in && (
        <div className="muted tiny">
          Now: {clip.transition_in.type}, {clip.transition_in.duration}s
        </div>
      )}
    </Section>
  );
}

function EffectEditor({ clipId, effect, info, disabled }: { clipId: string; effect: EffectView; info: EffectInfo | undefined; disabled: boolean }) {
  const edit = useStudio((s) => s.edit);
  const update = (params: Record<string, unknown>) => void edit("update_effect", { clip_id: clipId, effect_id: effect.effect_id, params });
  return (
    <div className={`effect ${effect.enabled ? "" : "off"}`}>
      <div className="row">
        <Toggle label={info?.name ?? effect.type} checked={effect.enabled} disabled={disabled} onChange={(enabled) => void edit("update_effect", { clip_id: clipId, effect_id: effect.effect_id, enabled })} />
        <div className="grow" />
        <button className="link" onClick={() => void edit("remove_effect", { clip_id: clipId, effect_id: effect.effect_id })} disabled={disabled} title="Remove effect">
          ✕
        </button>
      </div>
      {(info?.params ?? []).map((p) => {
        const value = effect.params[p.name] ?? p.default;
        if (p.type === "number")
          return <NumberField key={p.name} label={p.name} unit={p.unit} min={p.min} max={p.max} value={Number(value ?? 0)} disabled={disabled} title={p.description} onCommit={(v) => update({ [p.name]: v })} />;
        if (p.type === "boolean") return <Toggle key={p.name} label={p.name} checked={Boolean(value)} disabled={disabled} onChange={(v) => update({ [p.name]: v })} />;
        if (p.options?.length)
          return (
            <label className="field" key={p.name}>
              <span>{p.name}</span>
              <select value={String(value ?? "")} disabled={disabled} onChange={(e) => update({ [p.name]: e.target.value })}>
                {p.options.map((o) => (
                  <option key={o}>{o}</option>
                ))}
              </select>
            </label>
          );
        return <TextField key={p.name} label={p.name} value={String(value ?? "")} onCommit={(v) => update({ [p.name]: v })} />;
      })}
    </div>
  );
}

function AddEffect({ clipId, catalog, disabled }: { clipId: string; catalog: EffectInfo[]; disabled: boolean }) {
  const edit = useStudio((s) => s.edit);
  const [choice, setChoice] = useState("");
  const available = catalog.filter((e) => e.status === "available");
  return (
    <div className="row">
      <select value={choice} onChange={(e) => setChoice(e.target.value)} disabled={disabled}>
        <option value="">Add effect…</option>
        {available.map((e) => (
          <option key={e.id} value={e.id} title={e.description}>
            {e.category === "audio" ? "♪ " : ""}
            {e.name}
          </option>
        ))}
      </select>
      <button
        disabled={!choice || disabled}
        onClick={() => {
          void edit("apply_effect", { clip_id: clipId, effect: choice });
          setChoice("");
        }}
      >
        Add
      </button>
    </div>
  );
}

function ColorQuick({ clipId, disabled }: { clipId: string; disabled: boolean }) {
  const edit = useStudio((s) => s.edit);
  const [v, setV] = useState({ exposure: 0, contrast: 1, saturation: 1, temperature: 6500 });
  return (
    <Section title="Colour">
      <div className="row">
        <button onClick={() => void edit("apply_color_correction", { clip_id: clipId, mode: "auto" })} disabled={disabled} title="Measure the clip and correct exposure and white balance">
          Auto correct
        </button>
      </div>
      <SliderField label="Exposure" min={-3} max={3} step={0.05} value={v.exposure} onCommit={(exposure) => setV({ ...v, exposure })} format={(x) => `${x.toFixed(2)} EV`} />
      <SliderField label="Contrast" min={0} max={2} step={0.01} value={v.contrast} onCommit={(contrast) => setV({ ...v, contrast })} />
      <SliderField label="Saturation" min={0} max={3} step={0.01} value={v.saturation} onCommit={(saturation) => setV({ ...v, saturation })} />
      <SliderField label="Temperature" min={2000} max={12000} step={100} value={v.temperature} onCommit={(temperature) => setV({ ...v, temperature })} format={(x) => `${x} K`} />
      <div className="row">
        <button className="primary" disabled={disabled} onClick={() => void edit("apply_color_correction", { clip_id: clipId, mode: "manual", ...v })}>
          Apply grade
        </button>
        <span className="muted tiny">Check it with Before/after in the monitor.</span>
      </div>
    </Section>
  );
}

function TrackInspector({ track }: { track: TrackView }) {
  const edit = useStudio((s) => s.edit);
  const items = track.kind === "subtitle" ? (track.cue_count ?? 0) : (track.clips?.length ?? 0);
  const remove = () => {
    if (items > 0 && !window.confirm(`Delete "${track.name}" and its ${items} item(s)? You can undo this.`)) return;
    void edit("remove_track", { track_id: track.track_id, force: items > 0 });
  };
  return (
    <div className="inspector">
      <Section title={`${track.kind[0]!.toUpperCase()}${track.kind.slice(1)} track`}>
        <TextField label="Name" value={track.name} onCommit={(name) => name && void edit("update_track", { track_id: track.track_id, name })} />
        {track.kind !== "subtitle" && (
          <SliderField label="Volume" min={0} max={4} step={0.01} value={track.volume ?? 1} format={(v) => `${v <= 0 ? "-∞" : (20 * Math.log10(v)).toFixed(1)} dB`} onCommit={(volume) => void edit("update_track", { track_id: track.track_id, volume })} />
        )}
        <div className="row wrap">
          {track.kind !== "subtitle" && <Toggle label="Muted" checked={track.flags.muted} onChange={(muted) => void edit("update_track", { track_id: track.track_id, muted })} />}
          {track.kind !== "subtitle" && <Toggle label="Solo" checked={track.flags.solo} onChange={(solo) => void edit("update_track", { track_id: track.track_id, solo })} />}
          {track.kind !== "audio" && <Toggle label="Hidden" checked={track.flags.hidden} onChange={(hidden) => void edit("update_track", { track_id: track.track_id, hidden })} />}
          <Toggle label="Locked" checked={track.flags.locked} onChange={(locked) => void edit("update_track", { track_id: track.track_id, locked })} />
        </div>
        <p className="muted small">{items} item(s)</p>
        <button className="danger" onClick={remove}>
          Delete track
        </button>
      </Section>
    </div>
  );
}

function AssetInspector({ asset }: { asset: AssetView }) {
  const run = useStudio((s) => s.run);
  const edit = useStudio((s) => s.edit);
  const projectId = useStudio((s) => s.projectId)!;
  const [relink, setRelink] = useState("");
  return (
    <div className="inspector">
      <Section title="Media">
        <div className="kv">
          <span>Name</span>
          <span>{asset.name}</span>
          <span>File</span>
          <span className="path" title={asset.path}>
            {asset.path}
          </span>
          <span>Status</span>
          <span className={asset.status === "online" ? "" : "bad"}>{asset.status}</span>
          <span>Length</span>
          <span>{asset.duration_seconds !== null ? shortTime(asset.duration_seconds) : "still image"}</span>
          <span>Size</span>
          <span>{bytes(asset.size_bytes)}</span>
          {asset.video && (
            <>
              <span>Video</span>
              <span>
                {asset.video.codec} {asset.video.width}×{asset.video.height}
                {asset.video.frame_rate ? ` @ ${asset.video.frame_rate}` : ""}
                {asset.video.has_alpha ? " · alpha" : ""}
              </span>
            </>
          )}
          {asset.audio && (
            <>
              <span>Audio</span>
              <span>
                {asset.audio.codec} {asset.audio.sample_rate} Hz · {asset.audio.channels} ch
              </span>
            </>
          )}
          {asset.license && (
            <>
              <span>Licence</span>
              <span>{[asset.license.spdx, asset.license.attribution].filter(Boolean).join(" · ") || "recorded"}</span>
            </>
          )}
          {asset.origin && (
            <>
              <span>From</span>
              <span>
                {asset.origin.producer}
                {asset.origin.role ? ` (${asset.origin.role})` : ""}
              </span>
            </>
          )}
        </div>
      </Section>
      <Section title="Actions">
        <div className="row wrap">
          <button onClick={() => void addAssetToTimeline(asset, useStudio.getState().playhead)} disabled={asset.status !== "online"}>
            Add at playhead
          </button>
          {asset.kind === "video" && !asset.video?.has_alpha && (
            <button onClick={() => void run("generate_proxy", { project_id: projectId, asset_ids: [asset.asset_id], wait_seconds: 1 }).then(() => useStudio.getState().setLeftTab("renders"))}>
              {asset.proxy ? "Remake proxy" : "Make proxy"}
            </button>
          )}
          <button onClick={() => useStudio.getState().setAssistantTab("analysis")}>Analyse…</button>
        </div>
      </Section>
      <Section title="Relink">
        <p className="muted tiny">Point this media item at another copy of the file. The new file is checked against the original.</p>
        <div className="row">
          <input value={relink} onChange={(e) => setRelink(e.target.value)} placeholder="/absolute/path/to/file" spellCheck={false} />
          <button disabled={!relink.trim()} onClick={() => void edit("relink_asset", { asset_id: asset.asset_id, path: relink.trim() }, { checkRevision: false }).then((r) => r && setRelink(""))}>
            Relink
          </button>
        </div>
      </Section>
      <Section title="Remove">
        <button
          className="danger"
          onClick={() => window.confirm(`Remove "${asset.name}" from the project? The file on disk is not touched.`) && void edit("remove_asset", { asset_id: asset.asset_id }, { checkRevision: false })}
        >
          Remove from project
        </button>
      </Section>
    </div>
  );
}
