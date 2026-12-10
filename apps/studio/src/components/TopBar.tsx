import { useState } from "react";
import { useStudio } from "../store";

const SIZES = [
  { label: "1920×1080 (YouTube)", width: 1920, height: 1080 },
  { label: "1080×1920 (Shorts, Reels, TikTok)", width: 1080, height: 1920 },
  { label: "1080×1080 (square)", width: 1080, height: 1080 },
  { label: "3840×2160 (4K)", width: 3840, height: 2160 },
  { label: "1280×720", width: 1280, height: 720 }
];

export function TopBar() {
  const projects = useStudio((s) => s.projects);
  const projectId = useStudio((s) => s.projectId);
  const timeline = useStudio((s) => s.timeline);
  const status = useStudio((s) => s.status);
  const connected = useStudio((s) => s.connected);
  const pending = useStudio((s) => s.pending);
  const [creating, setCreating] = useState(false);

  const undo = () => void useStudio.getState().edit("undo", {}, { checkRevision: false });
  const redo = () => void useStudio.getState().edit("redo", {}, { checkRevision: false });

  return (
    <header className="topbar">
      <div className="brand">
        <svg viewBox="0 0 32 32" width="20" height="20" aria-hidden>
          <rect x="5" y="9" width="22" height="14" rx="2" fill="none" stroke="currentColor" strokeWidth="2" />
          <path d="M14 12.5v7l6-3.5z" fill="currentColor" />
        </svg>
        Video Studio
      </div>
      <select aria-label="Project" value={projectId ?? ""} onChange={(e) => void useStudio.getState().openProject(e.target.value || undefined)}>
        <option value="">Choose a project…</option>
        {projects.map((p) => (
          <option key={p.project_id} value={p.project_id}>
            {p.name}
          </option>
        ))}
      </select>
      <button onClick={() => setCreating(true)}>New</button>
      <div className="sep" />
      <button onClick={undo} disabled={!status?.history.can_undo} title={status?.history.undo[0] ? `Undo: ${status.history.undo[0]} (⌘Z)` : "Nothing to undo"}>
        Undo
      </button>
      <button onClick={redo} disabled={!status?.history.can_redo} title={status?.history.redo[0] ? `Redo: ${status.history.redo[0]} (⇧⌘Z)` : "Nothing to redo"}>
        Redo
      </button>
      <div className="grow" />
      {timeline && (
        <span className="muted small">
          {timeline.settings.width}×{timeline.settings.height} · {timeline.settings.frame_rate} fps · {timeline.duration_timecode} · rev {timeline.revision}
        </span>
      )}
      <span className={`dot ${connected ? "on" : "off"}`} title={connected ? "Live: changes by the agent appear here" : "Reconnecting…"} />
      {pending > 0 && <span className="spinner" aria-label="Working" />}
      {creating && <NewProjectDialog onClose={() => setCreating(false)} />}
    </header>
  );
}

function NewProjectDialog({ onClose }: { onClose: () => void }) {
  const [name, setName] = useState("Untitled");
  const [size, setSize] = useState(0);
  const [fps, setFps] = useState("30");
  const create = async () => {
    const s = SIZES[size]!;
    const data = await useStudio.getState().run<{ project_id: string }>("create_project", { name, width: s.width, height: s.height, frame_rate: fps });
    if (data) {
      await useStudio.getState().loadProjects();
      await useStudio.getState().openProject(data.project_id);
      onClose();
    }
  };
  return (
    <div className="modal-backdrop" onClick={onClose}>
      <form
        className="modal"
        onClick={(e) => e.stopPropagation()}
        onSubmit={(e) => {
          e.preventDefault();
          void create();
        }}
      >
        <h2>New project</h2>
        <label>
          Name
          <input autoFocus value={name} onChange={(e) => setName(e.target.value)} maxLength={256} />
        </label>
        <label>
          Canvas
          <select value={size} onChange={(e) => setSize(Number(e.target.value))}>
            {SIZES.map((s, i) => (
              <option key={s.label} value={i}>
                {s.label}
              </option>
            ))}
          </select>
        </label>
        <label>
          Frame rate
          <select value={fps} onChange={(e) => setFps(e.target.value)}>
            {["24", "25", "29.97", "30", "50", "60"].map((f) => (
              <option key={f}>{f}</option>
            ))}
          </select>
        </label>
        <div className="row end">
          <button type="button" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="primary">
            Create
          </button>
        </div>
      </form>
    </div>
  );
}
