import { useState } from "react";
import { findClip, useStudio } from "../store";
import type { EffectInfo } from "../types";
import { Tabs } from "./Tabs";

export function Library() {
  const effects = useStudio((s) => s.effects);
  const selection = useStudio((s) => s.selection);
  const timeline = useStudio((s) => s.timeline);
  const [category, setCategory] = useState<EffectInfo["category"]>("video");
  const [query, setQuery] = useState("");
  const selected = selection?.kind === "clip" ? findClip(timeline, selection.id) : undefined;

  const list = effects.filter((e) => e.category === category && (!query || `${e.name} ${e.description}`.toLowerCase().includes(query.toLowerCase())));
  const apply = (e: EffectInfo) => {
    if (!selected) return useStudio.getState().toast("info", "Select a clip on the timeline first.");
    if (e.category === "transition") void useStudio.getState().edit("add_transition", { clip_id: selected.clip.clip_id, type: e.id, duration: 0.5 });
    else void useStudio.getState().edit("apply_effect", { clip_id: selected.clip.clip_id, effect: e.id });
  };

  return (
    <div className="library">
      <Tabs
        small
        value={category}
        onChange={setCategory}
        tabs={[
          { id: "video", label: "Video" },
          { id: "audio", label: "Audio" },
          { id: "transition", label: "Transitions" }
        ]}
      />
      <input className="search" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search effects" />
      <ul className="effect-list">
        {list.map((e) => (
          <li key={e.id} className={e.status !== "available" ? "unavailable" : ""}>
            <div className="row">
              <strong>{e.name}</strong>
              <div className="grow" />
              {e.status === "available" ? (
                <button className="small" onClick={() => apply(e)} disabled={!selected} title={selected ? `Apply to ${selected.clip.name ?? selected.clip.asset_name}` : "Select a clip first"}>
                  Apply
                </button>
              ) : (
                <span className="chip bad">{e.status === "planned" ? "planned" : "not in this FFmpeg"}</span>
              )}
            </div>
            <p className="small">{e.description}</p>
            <div className="chips">
              {e.performance && <span className="chip">{e.performance}</span>}
              {e.gpu && <span className="chip">GPU: {e.gpu}</span>}
              <span className="chip">{e.preview ? "preview ✓" : "no preview"}</span>
              <span className="chip">{e.export ? "export ✓" : "no export"}</span>
              {e.params.length > 0 && <span className="chip">{e.params.map((p) => p.name).join(", ")}</span>}
            </div>
          </li>
        ))}
      </ul>
      <p className="muted tiny pad">Renderer: FFmpeg. Unsupported effects are shown as such and never replaced by something else.</p>
    </div>
  );
}
