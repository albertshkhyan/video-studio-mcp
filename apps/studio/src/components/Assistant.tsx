import { useEffect, useState } from "react";
import { fileUrl } from "../api";
import { shortTime } from "../format";
import { findClip, useStudio } from "../store";
import type { ActivityEntry, AnalysisView, JobInfo, PlanDetail, PlanSummary, StudioRequest, TranscriptMatch } from "../types";
import { Tabs } from "./Tabs";

export function Assistant() {
  const tab = useStudio((s) => s.assistantTab);
  const setTab = useStudio((s) => s.setAssistantTab);
  const plans = useStudio((s) => s.plans.filter((p) => p.status === "proposed").length);
  return (
    <div className="assistant">
      <Tabs
        small
        value={tab}
        onChange={setTab}
        tabs={[
          { id: "requests", label: "Ask" },
          { id: "plans", label: "Plans", badge: plans || undefined },
          { id: "analysis", label: "Analysis" },
          { id: "transcript", label: "Transcript" },
          { id: "activity", label: "Activity" }
        ]}
      />
      {tab === "requests" && <Requests />}
      {tab === "plans" && <Plans />}
      {tab === "analysis" && <Analysis />}
      {tab === "transcript" && <Transcript />}
      {tab === "activity" && <Activity />}
    </div>
  );
}

// ---- requests to the agent ---------------------------------------------------

function Requests() {
  const requests = useStudio((s) => s.requests);
  const projectId = useStudio((s) => s.projectId);
  const [text, setText] = useState("");
  const mine = requests.filter((r) => !r.project_id || r.project_id === projectId);
  return (
    <div className="requests">
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (!text.trim()) return;
          void useStudio
            .getState()
            .sendRequest(text.trim())
            .then((ok) => ok && setText(""));
        }}
      >
        <textarea value={text} onChange={(e) => setText(e.target.value)} rows={3} maxLength={4000} placeholder='Tell the agent what to do, e.g. "Cut the pauses in the interview and add captions"' />
        <div className="row">
          <span className="muted tiny">Your agent reads these with get_studio_requests and replies here.</span>
          <div className="grow" />
          <button className="primary" type="submit" disabled={!text.trim()}>
            Send
          </button>
        </div>
      </form>
      <ul className="request-list">
        {mine.map((r) => (
          <RequestItem key={r.id} request={r} />
        ))}
        {mine.length === 0 && <li className="muted small">No requests yet.</li>}
      </ul>
    </div>
  );
}

const STATUS_TEXT: Record<StudioRequest["status"], string> = { pending: "waiting for the agent", seen: "seen by the agent", in_progress: "in progress", done: "done", declined: "declined" };

function RequestItem({ request }: { request: StudioRequest }) {
  return (
    <li className={`request ${request.status}`}>
      <div className="row">
        <span className="chip">{STATUS_TEXT[request.status]}</span>
        <span className="muted tiny">{new Date(request.created_at).toLocaleTimeString()}</span>
      </div>
      <p className="you">{request.text}</p>
      {request.reply && <p className="reply">{request.reply}</p>}
    </li>
  );
}

// ---- edit plans ----------------------------------------------------------------

function Plans() {
  const plans = useStudio((s) => s.plans);
  const run = useStudio((s) => s.run);
  const projectId = useStudio((s) => s.projectId)!;
  const [open, setOpen] = useState<string>();
  const suggest = async (tool: string, args: Record<string, unknown> = {}) => {
    const plan = await run<PlanDetail>(tool, { project_id: projectId, ...args });
    if (plan) {
      await useStudio.getState().loadPlans();
      setOpen(plan.plan_id);
    }
  };
  return (
    <div className="plans">
      <div className="row wrap pad-x">
        <span className="muted small">Propose:</span>
        <button className="small" onClick={() => void suggest("remove_silence")} title="Cut silent stretches (measured with FFmpeg)">
          Remove silences
        </button>
        <button className="small" onClick={() => void suggest("create_edit_plan", { strategy: "jump_cuts" })} title="Needs a transcript">
          Jump cuts
        </button>
        <button className="small" onClick={() => void suggest("create_edit_plan", { strategy: "remove_repeated_takes" })} title="Needs a transcript">
          Repeated takes
        </button>
      </div>
      <p className="muted tiny pad-x">Plans change nothing until you apply them. Each cut has a reason and a confidence; preview before applying.</p>
      {plans.length === 0 && <p className="muted pad">No plans yet. Propose one above, or ask the agent.</p>}
      <ul className="plan-list">
        {plans.map((p) => (
          <PlanCard key={p.plan_id} plan={p} open={open === p.plan_id} onToggle={() => setOpen(open === p.plan_id ? undefined : p.plan_id)} />
        ))}
      </ul>
    </div>
  );
}

function PlanCard({ plan, open, onToggle }: { plan: PlanSummary; open: boolean; onToggle: () => void }) {
  const run = useStudio((s) => s.run);
  const edit = useStudio((s) => s.edit);
  const projectId = useStudio((s) => s.projectId)!;
  const revision = useStudio((s) => s.timeline?.revision);
  const [detail, setDetail] = useState<PlanDetail>();
  const [chosen, setChosen] = useState<Set<string>>(new Set());
  const [preview, setPreview] = useState<string>();
  const [rendering, setRendering] = useState(false);

  useEffect(() => {
    if (!open) return;
    void run<PlanDetail>("preview_edit_plan", { project_id: projectId, plan_id: plan.plan_id }, { quiet: true }).then((d) => {
      if (!d) return;
      setDetail(d);
      setChosen(new Set(d.operations.map((o) => o.operation_id)));
    });
  }, [open, plan.plan_id, plan.status, projectId, revision, run]);

  const watch = async () => {
    setRendering(true);
    const d = await run<PlanDetail>("preview_edit_plan", { project_id: projectId, plan_id: plan.plan_id, operation_ids: [...chosen], render_preview: true, preview_height: 360, wait_seconds: 55 });
    setRendering(false);
    const out = (d?.preview as (JobInfo & { output?: string }) | undefined)?.output ?? d?.preview?.result?.output;
    if (out) setPreview(String(out));
    else if (d?.preview) useStudio.getState().toast("info", `The preview is ${d.preview.status}; see Renders.`);
  };

  const proposed = plan.status === "proposed";
  return (
    <li className={`plan ${plan.status} ${plan.stale ? "stale" : ""}`}>
      <div className="plan-head" onClick={onToggle}>
        <div className="row">
          <strong>{plan.strategy.replaceAll("_", " ")}</strong>
          <span className="chip">{plan.status}</span>
          {plan.stale && <span className="chip bad" title="The timeline changed since this plan was made">out of date</span>}
        </div>
        <p className="small">{plan.summary}</p>
        <p className="muted tiny">
          {shortTime(plan.estimate.original_duration_seconds)} → {shortTime(plan.estimate.resulting_duration_seconds)} (−{shortTime(plan.estimate.removed_seconds)}) · {plan.operations} change(s)
        </p>
      </div>
      {open && detail && (
        <div className="plan-body">
          {detail.warnings?.map((w) => (
            <p key={w} className="notice">
              {w}
            </p>
          ))}
          <ul className="ops">
            {detail.operations.map((o) => (
              <li key={o.operation_id}>
                <label className="check">
                  <input
                    type="checkbox"
                    disabled={!proposed}
                    checked={chosen.has(o.operation_id)}
                    onChange={(e) => {
                      const next = new Set(chosen);
                      if (e.target.checked) next.add(o.operation_id);
                      else next.delete(o.operation_id);
                      setChosen(next);
                    }}
                  />
                  <button className="link" onClick={() => useStudio.getState().setPlayhead(o.start)}>
                    {shortTime(o.start)}–{shortTime(o.end)}
                  </button>
                  <span className="conf" title={`Confidence ${Math.round(o.confidence * 100)}%${o.provenance ? ` (${o.provenance})` : ""}`}>
                    {Math.round(o.confidence * 100)}%
                  </span>
                </label>
                <div className="muted tiny">
                  {o.kind.replaceAll("_", " ")}: {o.reason}
                </div>
              </li>
            ))}
          </ul>
          {preview && <video className="plan-preview" src={fileUrl(preview)} controls />}
          {proposed && (
            <div className="row wrap">
              <button onClick={() => void watch()} disabled={rendering || chosen.size === 0}>
                {rendering ? "Rendering…" : "Watch result"}
              </button>
              <button className="primary" disabled={chosen.size === 0 || plan.stale} onClick={() => void edit("apply_edit_plan", { plan_id: plan.plan_id, operation_ids: [...chosen] }, { checkRevision: false })}>
                Apply {chosen.size === detail.operations.length ? "all" : `${chosen.size}`}
              </button>
              <button onClick={() => void edit("reject_edit_plan", { plan_id: plan.plan_id }, { checkRevision: false })}>Reject</button>
            </div>
          )}
          {!proposed && <p className="muted tiny">This plan was {plan.status.replaceAll("_", " ")}. Undo it from History.</p>}
        </div>
      )}
    </li>
  );
}

// ---- analysis ----------------------------------------------------------------------

const KINDS = ["silence", "scenes", "black_frames", "frozen_frames", "blurry_frames", "loudness", "beats"] as const;

function Analysis() {
  const assets = useStudio((s) => s.assets);
  const selection = useStudio((s) => s.selection);
  const timeline = useStudio((s) => s.timeline);
  const version = useStudio((s) => s.analysisVersion);
  const run = useStudio((s) => s.run);
  const projectId = useStudio((s) => s.projectId)!;
  const fromSelection = selection?.kind === "asset" ? selection.id : selection?.kind === "clip" ? findClip(timeline, selection.id)?.clip.asset_id : undefined;
  const [assetId, setAssetId] = useState<string | undefined>(fromSelection ?? assets[0]?.asset_id);
  const [kinds, setKinds] = useState<Set<string>>(new Set(["silence", "scenes"]));
  const [results, setResults] = useState<AnalysisView[]>([]);
  const [running, setRunning] = useState(false);
  useEffect(() => {
    if (fromSelection) setAssetId(fromSelection);
  }, [fromSelection]);
  useEffect(() => {
    if (!assetId) return;
    void run<{ analyses: AnalysisView[] }>("get_analysis", { project_id: projectId, asset_id: assetId, segment_limit: 100 }, { quiet: true }).then((d) => setResults(d?.analyses ?? []));
  }, [assetId, projectId, version, run]);
  const asset = assets.find((a) => a.asset_id === assetId);

  const analyse = async () => {
    if (!assetId) return;
    setRunning(true);
    const job = await run<JobInfo>("analyze_video", { project_id: projectId, asset_id: assetId, analyses: [...kinds], wait_seconds: 55 });
    setRunning(false);
    if (job && job.status !== "succeeded") useStudio.getState().toast("info", `Analysis is ${job.status}; results appear here when it finishes.`);
  };

  return (
    <div className="analysis">
      <div className="pad-x">
        <select value={assetId ?? ""} onChange={(e) => setAssetId(e.target.value)}>
          {assets.map((a) => (
            <option key={a.asset_id} value={a.asset_id}>
              {a.name}
            </option>
          ))}
        </select>
        <div className="row wrap">
          {KINDS.map((k) => (
            <label key={k} className="check small">
              <input
                type="checkbox"
                checked={kinds.has(k)}
                onChange={(e) => {
                  const next = new Set(kinds);
                  if (e.target.checked) next.add(k);
                  else next.delete(k);
                  setKinds(next);
                }}
              />
              {k.replace("_", " ")}
            </label>
          ))}
        </div>
        <button onClick={() => void analyse()} disabled={!asset || running || kinds.size === 0}>
          {running ? "Analysing…" : "Analyse"}
        </button>
      </div>
      {results.length === 0 && <p className="muted pad">No analyses for this media yet.</p>}
      <ul className="analysis-list">
        {results.map((a) => (
          <li key={a.analysis_id}>
            <div className="row">
              <strong>{a.kind.replaceAll("_", " ")}</strong>
              <span className={`chip ${a.provenance === "measured" ? "measured" : "ai"}`} title={a.provenance_note}>
                {a.provenance === "measured" ? "measured" : a.provenance === "ai_interpretation" ? "AI interpretation" : a.provenance}
              </span>
              <div className="grow" />
              <span className="muted tiny">{a.tool.name}</span>
            </div>
            <div className="kv small">
              {Object.entries(a.summary)
                .filter(([, v]) => typeof v !== "object")
                .slice(0, 6)
                .map(([k, v]) => (
                  <span key={k} className="kv-pair">
                    <span className="muted">{k}</span> {String(v)}
                  </span>
                ))}
            </div>
            {a.segments.length > 0 && (
              <details>
                <summary className="small">
                  {a.segment_count} segment(s) <span className="muted tiny">(source-media seconds)</span>
                </summary>
                <ul className="segments">
                  {a.segments.slice(0, 100).map((s, i) => (
                    <li key={i} className="tiny">
                      {shortTime(s.start)}
                      {s.end !== s.start ? `–${shortTime(s.end)}` : ""}
                      {s.label ? ` ${s.label}` : ""}
                      {s.text ? ` “${s.text}”` : ""}
                      {s.value !== undefined ? ` · ${String(s.value)}` : ""}
                      {s.confidence !== undefined ? ` · ${Math.round(s.confidence * 100)}%` : ""}
                    </li>
                  ))}
                </ul>
              </details>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}

// ---- transcript search -----------------------------------------------------------------

function Transcript() {
  const run = useStudio((s) => s.run);
  const projectId = useStudio((s) => s.projectId)!;
  const [query, setQuery] = useState("");
  const [matches, setMatches] = useState<TranscriptMatch[] | null>(null);
  const search = async () => {
    if (!query.trim()) return;
    const d = await run<{ matches: TranscriptMatch[] }>("search_transcript", { project_id: projectId, query: query.trim(), max_results: 100 });
    setMatches(d?.matches ?? []);
  };
  return (
    <div className="transcript">
      <form
        className="row pad-x"
        onSubmit={(e) => {
          e.preventDefault();
          void search();
        }}
      >
        <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Find words in the transcripts" />
        <button type="submit">Search</button>
      </form>
      <p className="muted tiny pad-x">Transcripts come from speech recognition (AI interpretation): check the words before relying on them.</p>
      {matches?.length === 0 && <p className="muted pad">No matches. Transcribe media first if there are no transcripts.</p>}
      <ul className="matches">
        {matches?.map((m, i) => (
          <li key={i}>
            <div className="small">
              {m.speaker && (
                <span className="chip" title="Speaker label from diarization (AI interpretation)">
                  {m.speaker}
                </span>
              )}{" "}
              <strong>{m.text}</strong> <span className="muted tiny">{Math.round(m.confidence * 100)}%</span>
            </div>
            <div className="muted tiny">{m.context}</div>
            <div className="row wrap">
              {m.timeline.length ? (
                m.timeline.map((t) => (
                  <button key={`${t.clip_id}${t.start}`} className="link small" onClick={() => useStudio.getState().setPlayhead(t.start)}>
                    at {shortTime(t.start)}
                  </button>
                ))
              ) : (
                <span className="muted tiny">not on the timeline (source {shortTime(m.source_start)})</span>
              )}
            </div>
          </li>
        ))}
      </ul>
    </div>
  );
}

// ---- activity ------------------------------------------------------------------------------

function Activity() {
  const activity = useStudio((s) => s.activity);
  const [who, setWho] = useState<"all" | "agent" | "studio">("all");
  const list = activity.filter((a) => who === "all" || a.source === who);
  return (
    <div className="activity">
      <div className="row pad-x">
        {(["all", "agent", "studio"] as const).map((w) => (
          <label key={w} className="check small">
            <input type="radio" checked={who === w} onChange={() => setWho(w)} /> {w === "all" ? "Everything" : w === "agent" ? "Agent" : "You"}
          </label>
        ))}
      </div>
      <ul className="activity-list">
        {list.map((a) => (
          <ActivityRow key={a.id} entry={a} />
        ))}
        {list.length === 0 && <li className="muted small">No tool calls yet.</li>}
      </ul>
    </div>
  );
}

function ActivityRow({ entry }: { entry: ActivityEntry }) {
  return (
    <li className={entry.ok ? "" : "failed"}>
      <details>
        <summary>
          <span className={`who ${entry.source}`}>{entry.source === "agent" ? "agent" : "you"}</span>
          <code>{entry.tool}</code>
          <span className="muted tiny">
            {new Date(entry.at).toLocaleTimeString()} · {entry.duration_ms} ms
          </span>
          {!entry.ok && <span className="bad tiny"> {entry.error?.code}</span>}
        </summary>
        {entry.error && <p className="bad tiny">{entry.error.message}</p>}
        <pre className="tiny">{JSON.stringify(entry.args, null, 1)}</pre>
      </details>
    </li>
  );
}
