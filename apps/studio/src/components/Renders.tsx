import { useEffect, useState } from "react";
import { fileUrl } from "../api";
import { useStudio } from "../store";
import type { JobInfo } from "../types";
import { Toggle } from "./fields";

interface Preset {
  id: string;
  name: string;
  description: string;
  canvas?: { width: number; height: number };
  settings: Record<string, unknown>;
}

const settingText = (value: unknown): string =>
  value && typeof value === "object"
    ? Object.entries(value as Record<string, unknown>)
        .map(([k, v]) => `${k} ${String(v)}`)
        .join(", ")
    : String(value);

export function Renders() {
  const jobs = useStudio((s) => s.jobs);
  const projectId = useStudio((s) => s.projectId)!;
  const timeline = useStudio((s) => s.timeline);
  const run = useStudio((s) => s.run);
  const [presets, setPresets] = useState<Preset[]>([]);
  const [hardware, setHardware] = useState<string[]>([]);
  const [preset, setPreset] = useState("youtube_1080p");
  const [output, setOutput] = useState("");
  const [overwrite, setOverwrite] = useState(false);
  const [range, setRange] = useState<"all" | "playhead">("all");

  useEffect(() => {
    void run<{ export: { presets: Preset[]; hardware_encoders: string[] } }>("list_capabilities", { section: "export" }, { quiet: true }).then((d) => {
      if (!d) return;
      setPresets(d.export.presets);
      setHardware(d.export.hardware_encoders);
    });
  }, [run]);

  const chosen = presets.find((p) => p.id === preset);

  const render = async () => {
    // With no path the server picks the project's renders folder and a name.
    const path = output.trim();
    const playhead = useStudio.getState().playhead;
    await run("render_video", { project_id: projectId, preset, ...(path ? { output_path: path } : {}), overwrite, wait_seconds: 0, ...(range === "playhead" ? { start: playhead } : {}) });
  };

  // Newest first (insertion order reversed); running and queued jobs on top. sort() is stable.
  const list = Object.values(jobs)
    .reverse()
    .filter((j) => !j.project_id || j.project_id === projectId)
    .sort((a, b) => order(a) - order(b))
    .slice(0, 40);

  return (
    <div className="renders">
      <section className="section">
        <h3>Export</h3>
        <label className="field">
          <span>Preset</span>
          <select value={preset} onChange={(e) => setPreset(e.target.value)}>
            {presets.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
        </label>
        {chosen && (
          <>
            <p className="muted tiny">{chosen.description}</p>
            <div className="chips">
              {["container", "videoCodec", "audioCodec", "width", "height", "frameRate", "quality", "videoBitrateKbps", "loudness"].map((k) =>
                chosen.settings[k] !== undefined ? (
                  <span key={k} className="chip">
                    {k}: {settingText(chosen.settings[k])}
                  </span>
                ) : null
              )}
            </div>
          </>
        )}
        <label className="field">
          <span>Output file</span>
          <input value={output} onChange={(e) => setOutput(e.target.value)} placeholder="Default: the project's renders folder" spellCheck={false} />
        </label>
        <div className="row wrap">
          <label className="check">
            <input type="radio" checked={range === "all"} onChange={() => setRange("all")} /> Whole timeline
          </label>
          <label className="check">
            <input type="radio" checked={range === "playhead"} onChange={() => setRange("playhead")} /> From playhead
          </label>
          <Toggle label="Replace an existing file" checked={overwrite} onChange={setOverwrite} />
        </div>
        <button className="primary" onClick={() => void render()} disabled={!timeline || timeline.duration_seconds <= 0}>
          Render
        </button>
        <p className="muted tiny">
          Hardware encoders: {hardware.length ? hardware.join(", ") : "none found (CPU)"}. Every export is checked with ffprobe; that check is technical, not a review of the picture.
        </p>
      </section>
      <section className="section">
        <h3>Queue</h3>
        {list.length === 0 && <p className="muted small">No renders or analyses yet.</p>}
        <ul className="jobs">
          {list.map((j) => (
            <JobRow key={j.job_id} job={j} />
          ))}
        </ul>
      </section>
    </div>
  );
}

function order(j: JobInfo): number {
  return j.status === "running" ? 0 : j.status === "queued" ? 1 : 2;
}

function JobRow({ job }: { job: JobInfo }) {
  const run = useStudio((s) => s.run);
  const [detail, setDetail] = useState<JobInfo>();
  const active = job.status === "running" || job.status === "queued";
  useEffect(() => {
    if (job.status === "succeeded" || job.status === "failed") {
      void run<JobInfo>("get_render_status", { job_id: job.job_id }, { quiet: true }).then((d) => d && setDetail(d));
    }
  }, [job.status, job.job_id, run]);
  const output = detail?.result?.output;
  const validation = detail?.result?.validation as { ok?: boolean } | undefined;
  return (
    <li className={`job ${job.status}`}>
      <div className="row">
        <span className="job-label" title={job.label}>
          {job.label}
        </span>
        <div className="grow" />
        <span className={`chip ${job.status === "failed" ? "bad" : ""}`}>{job.status}</span>
        {active && (
          <button className="small" onClick={() => void run("cancel_render", { job_id: job.job_id })}>
            Cancel
          </button>
        )}
      </div>
      {active && (
        <div className="progress">
          <div style={{ width: `${job.progress ?? 0}%` }} />
        </div>
      )}
      {job.message && active && <div className="muted tiny">{job.message}</div>}
      {detail?.error && <div className="bad small">{detail.error.message}</div>}
      {output && (
        <div className="tiny">
          <a href={fileUrl(String(output))} target="_blank" rel="noreferrer">
            {String(output).split("/").pop()}
          </a>
          {validation && <span className={validation.ok ? "ok" : "bad"}> · ffprobe {validation.ok ? "passed" : "found problems"}</span>}
        </div>
      )}
    </li>
  );
}
