import { useState } from "react";
import { useStudio } from "../store";
import type { JobInfo } from "../types";
import { SliderField } from "./fields";

interface AudioIssue {
  severity: "error" | "warning" | "info";
  kind: string;
  message: string;
  suggestion?: string;
}

const NO_TRACKS: never[] = [];
const db = (v: number) => (v <= 0 ? "-∞ dB" : `${(20 * Math.log10(v)).toFixed(1)} dB`);

export function Mixer() {
  const tracks = useStudio((s) => s.timeline?.tracks ?? NO_TRACKS);
  const edit = useStudio((s) => s.edit);
  const run = useStudio((s) => s.run);
  const projectId = useStudio((s) => s.projectId)!;
  const audible = tracks.filter((t) => t.kind !== "subtitle");
  const [issues, setIssues] = useState<AudioIssue[] | null>(null);
  const [measuring, setMeasuring] = useState(false);

  const report = async () => {
    setMeasuring(true);
    const job = await run<JobInfo>("audio_quality_report", { project_id: projectId, timeline: true, wait_seconds: 55 });
    setMeasuring(false);
    if (!job) return;
    if (job.status !== "succeeded") return useStudio.getState().toast("info", `The measurement is still running (${job.status}); see Renders.`);
    setIssues(((job.result as { issues?: AudioIssue[] } | undefined)?.issues ?? []) as AudioIssue[]);
  };

  return (
    <div className="mixer">
      {audible.length === 0 && <p className="muted pad">No audio or video tracks yet.</p>}
      {audible.map((t) => (
        <div key={t.track_id} className="strip">
          <div className="row">
            <span className={`kind ${t.kind}`}>{t.kind === "video" ? "V" : "A"}</span>
            <strong className="track-name">{t.name}</strong>
            <div className="grow" />
            <button className={`small ${t.flags.muted ? "on" : ""}`} onClick={() => void edit("update_track", { track_id: t.track_id, muted: !t.flags.muted })}>
              M
            </button>
            <button className={`small ${t.flags.solo ? "on" : ""}`} onClick={() => void edit("update_track", { track_id: t.track_id, solo: !t.flags.solo })}>
              S
            </button>
          </div>
          <SliderField label="Level" min={0} max={4} step={0.01} value={t.volume ?? 1} format={db} onCommit={(volume) => void edit("update_track", { track_id: t.track_id, volume })} />
        </div>
      ))}
      <div className="pad">
        <button onClick={() => void report()} disabled={audible.length === 0 || measuring} title="Measure the mixed timeline: clipping, loudness, noise, silence">
          {measuring ? "Measuring…" : "Measure the mix"}
        </button>
        {issues && (
          <ul className="issues">
            {issues.length === 0 && <li className="muted small">No problems found (measured).</li>}
            {issues.map((i, n) => (
              <li key={n} className={i.severity}>
                <strong>{i.severity}</strong> {i.message}
                {i.suggestion && <div className="muted tiny">{i.suggestion}</div>}
              </li>
            ))}
          </ul>
        )}
        <p className="muted tiny">Ducking, loudness and clean-up are available to the agent (apply_audio_ducking, enhance_audio); ask in the Assistant panel.</p>
      </div>
    </div>
  );
}
