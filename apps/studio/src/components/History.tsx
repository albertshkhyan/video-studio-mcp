import { useState } from "react";
import { useStudio } from "../store";

export function History() {
  const status = useStudio((s) => s.status);
  const edit = useStudio((s) => s.edit);
  const [label, setLabel] = useState("");
  if (!status) return <p className="muted pad">Loading…</p>;

  const undoTo = async (steps: number) => {
    for (let i = 0; i < steps; i++) if (!(await edit("undo", {}, { checkRevision: false }))) break;
  };
  const redoTo = async (steps: number) => {
    for (let i = 0; i < steps; i++) if (!(await edit("redo", {}, { checkRevision: false }))) break;
  };

  return (
    <div className="history">
      <h3 className="pad-x">Edits</h3>
      <p className="muted tiny pad-x">Every change, by you or the agent, is one step. Click a step to go back to just after it.</p>
      <ul className="steps">
        {[...status.history.redo].reverse().map((l, i, all) => (
          <li key={`r${i}`} className="redo" onClick={() => void redoTo(all.length - i)} title="Redo up to here">
            {l}
          </li>
        ))}
        <li className="now">Now</li>
        {status.history.undo.map((l, i) => (
          <li key={`u${i}`} onClick={() => void undoTo(i + 1)} title="Undo this and everything above">
            {l}
          </li>
        ))}
        {status.history.undo.length === 0 && <li className="muted">No edits yet</li>}
      </ul>
      <h3 className="pad-x">Snapshots</h3>
      <form
        className="row pad-x"
        onSubmit={(e) => {
          e.preventDefault();
          if (!label.trim()) return;
          void edit("save_project", { label: label.trim() }, { checkRevision: false }).then((r) => r && setLabel(""));
        }}
      >
        <input value={label} onChange={(e) => setLabel(e.target.value)} placeholder="Snapshot name" maxLength={200} />
        <button type="submit" disabled={!label.trim()}>
          Save
        </button>
      </form>
      <ul className="steps">
        {status.snapshots.map((s) => (
          <li key={s.snapshot_id} className="snapshot">
            <span>
              {s.label} <span className="muted tiny">rev {s.revision} · {new Date(s.created_at).toLocaleString()}</span>
            </span>
            <button
              className="small"
              onClick={() => window.confirm(`Restore "${s.label}"? This is a new edit, so you can undo it.`) && void edit("restore_snapshot", { snapshot_id: s.snapshot_id }, { checkRevision: false })}
            >
              Restore
            </button>
          </li>
        ))}
        {status.snapshots.length === 0 && <li className="muted">No snapshots</li>}
      </ul>
    </div>
  );
}
