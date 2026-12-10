import { useEffect, useMemo, useState } from "react";
import { shortTime } from "../format";
import { useStudio } from "../store";
import type { CueView, TrackView } from "../types";

const PRESETS = ["youtube", "shorts", "reels", "tiktok", "tutorial", "documentary", "product_demo"] as const;

interface DraftCue {
  key: string;
  start: number;
  end: number;
  text: string;
  speaker?: string;
}

const toDraft = (cues: CueView[] | undefined): DraftCue[] => (cues ?? []).map((c) => ({ key: c.cue_id, start: c.start, end: c.end, text: c.text, ...(c.speaker ? { speaker: c.speaker } : {}) }));

export function SubtitleEditor() {
  const timeline = useStudio((s) => s.timeline);
  const selection = useStudio((s) => s.selection);
  const edit = useStudio((s) => s.edit);
  const subtitleTracks = useMemo(() => timeline?.tracks.filter((t) => t.kind === "subtitle") ?? [], [timeline]);
  const [trackId, setTrackId] = useState<string>();
  const selectedTrack = selection?.kind === "track" ? subtitleTracks.find((t) => t.track_id === selection.id) : undefined;
  const track: TrackView | undefined = selectedTrack ?? subtitleTracks.find((t) => t.track_id === trackId) ?? subtitleTracks[0];

  const [draft, setDraft] = useState<DraftCue[]>([]);
  const [dirty, setDirty] = useState(false);
  const [preset, setPreset] = useState<(typeof PRESETS)[number]>("youtube");
  useEffect(() => {
    setDraft(toDraft(track?.cues));
    setDirty(false);
  }, [track?.track_id, track?.cues]);

  if (!timeline) return null;
  if (!track) {
    return (
      <div className="pad">
        <p className="muted">No subtitle track yet.</p>
        <div className="row wrap">
          <button onClick={() => void edit("create_track", { kind: "subtitle", name: "Subtitles" })}>Add a subtitle track</button>
          <button onClick={() => void edit("generate_subtitles", { preset })} title="Make captions from the transcripts of the media on the timeline">
            Captions from transcripts
          </button>
        </div>
        <p className="muted tiny">Captions from transcripts need a transcription first (transcribe_audio, which needs whisper.cpp). Transcripts are AI interpretations: proofread them.</p>
      </div>
    );
  }

  const truncated = Boolean(track.cues_truncated);
  const change = (key: string, patch: Partial<DraftCue>) => {
    setDraft(draft.map((c) => (c.key === key ? { ...c, ...patch } : c)));
    setDirty(true);
  };
  const add = () => {
    const at = useStudio.getState().playhead;
    setDraft([...draft, { key: `new-${Date.now()}`, start: at, end: at + 2, text: "" }].sort((a, b) => a.start - b.start));
    setDirty(true);
  };
  const save = () => {
    const cues = draft.filter((c) => c.text.trim()).map((c) => ({ start: c.start, end: c.end, text: c.text, ...(c.speaker ? { speaker: c.speaker } : {}) }));
    void edit("update_subtitles", { track_id: track.track_id, cues, mode: "replace" });
  };

  return (
    <div className="subtitles">
      <div className="row pad-x">
        {subtitleTracks.length > 1 && (
          <select value={track.track_id} onChange={(e) => setTrackId(e.target.value)}>
            {subtitleTracks.map((t) => (
              <option key={t.track_id} value={t.track_id}>
                {t.name}
              </option>
            ))}
          </select>
        )}
        <strong>{track.name}</strong>
        <span className="muted small">{track.cue_count ?? draft.length} cues</span>
        <div className="grow" />
        <button onClick={add}>+ Cue at playhead</button>
        <button className="primary" onClick={save} disabled={!dirty || truncated}>
          Save
        </button>
      </div>
      {truncated && <p className="notice">This track has more cues than the editor loads; editing here is off so none are lost. Export it as SRT to edit elsewhere.</p>}
      <div className="cue-table">
        {draft.map((c) => (
          <div key={c.key} className="cue-row">
            <button className="link tc-small" onClick={() => useStudio.getState().setPlayhead(c.start)} title="Go to this cue">
              {shortTime(c.start)}
            </button>
            <input type="number" step={0.1} min={0} value={c.start} onChange={(e) => change(c.key, { start: Number(e.target.value) })} aria-label="Start (s)" />
            <input type="number" step={0.1} min={0} value={c.end} onChange={(e) => change(c.key, { end: Number(e.target.value) })} aria-label="End (s)" />
            <textarea value={c.text} rows={1} onChange={(e) => change(c.key, { text: e.target.value })} aria-label="Text" maxLength={2000} />
            <button
              className="link"
              title="Delete cue"
              onClick={() => {
                setDraft(draft.filter((x) => x.key !== c.key));
                setDirty(true);
              }}
            >
              ✕
            </button>
          </div>
        ))}
        {draft.length === 0 && <p className="muted pad">No cues. Add one at the playhead.</p>}
      </div>
      <div className="section">
        <h3>Style</h3>
        <div className="row wrap">
          <select value={preset} onChange={(e) => setPreset(e.target.value as (typeof PRESETS)[number])}>
            {PRESETS.map((p) => (
              <option key={p}>{p}</option>
            ))}
          </select>
          <button onClick={() => void edit("apply_caption_style", { track_id: track.track_id, preset })}>Apply style</button>
          <label className="check">
            <input type="checkbox" checked={Boolean(track.burn_in)} onChange={(e) => void edit("apply_caption_style", { track_id: track.track_id, burn_in: e.target.checked })} /> Burn into the video
          </label>
        </div>
        <p className="muted tiny">Styles scale to the canvas. Without burn-in, captions are exported as separate SRT/VTT files.</p>
      </div>
    </div>
  );
}
