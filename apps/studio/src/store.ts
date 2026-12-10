import { create } from "zustand";
import { SignedOut, ToolFailure, callTool, getJson, postJson, subscribe } from "./api";
import { parseRate } from "./format";
import type {
  ActivityEntry,
  AssetView,
  EffectInfo,
  JobInfo,
  PlanSummary,
  ProjectListItem,
  ProjectStatus,
  Selection,
  StudioRequest,
  TimelineView
} from "./types";

export interface Toast {
  id: number;
  kind: "error" | "info";
  text: string;
  hint?: string;
}

export type LeftTab = "media" | "library" | "mixer" | "history" | "renders";
export type SideTab = "inspector" | "subtitles" | "assistant";
export type AssistantTab = "requests" | "plans" | "analysis" | "transcript" | "activity";

interface StudioState {
  session: "loading" | "ok" | "signed_out";
  connected: boolean;
  projects: ProjectListItem[];
  projectId?: string;
  timeline?: TimelineView;
  assets: AssetView[];
  status?: ProjectStatus;
  effects: EffectInfo[];
  selection: Selection;
  playhead: number;
  pxPerSecond: number;
  snapping: boolean;
  playing: boolean;
  jobs: Record<string, JobInfo>;
  activity: ActivityEntry[];
  requests: StudioRequest[];
  plans: PlanSummary[];
  waveforms: Record<string, string>;
  thumbnails: Record<string, string>;
  toasts: Toast[];
  pending: number;
  leftTab: LeftTab;
  sideTab: SideTab;
  assistantTab: AssistantTab;
  /** Bumped when a store event says analyses or transcripts changed. */
  analysisVersion: number;

  init(): Promise<void>;
  loadProjects(): Promise<void>;
  openProject(id: string | undefined): Promise<void>;
  refresh(): Promise<void>;
  loadPlans(): Promise<void>;
  loadJobs(): Promise<void>;
  /** Call any tool; errors become toasts. Returns undefined on failure. */
  run<T = unknown>(tool: string, args?: Record<string, unknown>, options?: { quiet?: boolean }): Promise<T | undefined>;
  /**
   * A change to the open project: adds project_id (and expected_revision, for tools that
   * take it, so an agent's edit in between is never overwritten), then refreshes.
   */
  edit<T = unknown>(tool: string, args?: Record<string, unknown>, options?: { checkRevision?: boolean }): Promise<T | undefined>;
  ensureWaveform(assetId: string): void;
  ensureThumbnail(assetId: string): void;
  sendRequest(text: string): Promise<boolean>;
  select(selection: Selection): void;
  setPlayhead(seconds: number): void;
  setZoom(pxPerSecond: number): void;
  setPlaying(playing: boolean): void;
  setSnapping(on: boolean): void;
  setLeftTab(tab: LeftTab): void;
  setSideTab(tab: SideTab): void;
  setAssistantTab(tab: AssistantTab): void;
  toast(kind: Toast["kind"], text: string, hint?: string): void;
  dismiss(id: number): void;
}

let toastId = 0;
let refreshSeq = 0;
const inflight = new Set<string>();

function projectFromHash(): string | undefined {
  const m = /project=([A-Za-z0-9_-]+)/.exec(window.location.hash);
  return m?.[1];
}

export const useStudio = create<StudioState>()((set, get) => ({
  session: "loading",
  connected: false,
  projects: [],
  assets: [],
  effects: [],
  selection: null,
  playhead: 0,
  pxPerSecond: 60,
  snapping: true,
  playing: false,
  jobs: {},
  activity: [],
  requests: [],
  plans: [],
  waveforms: {},
  thumbnails: {},
  toasts: [],
  pending: 0,
  leftTab: "media",
  sideTab: "inspector",
  assistantTab: "requests",
  analysisVersion: 0,

  async init() {
    try {
      await getJson("/api/session");
    } catch (error) {
      set({ session: error instanceof SignedOut ? "signed_out" : "signed_out" });
      return;
    }
    set({ session: "ok" });
    subscribe(
      (event) => {
        const state = get();
        if (event.type === "store") {
          const e = event.data;
          if (e.type === "project" || e.type === "project_deleted") void state.loadProjects();
          if (e.projectId !== state.projectId) return;
          if (e.type === "project" && e.revision !== state.timeline?.revision) void state.refresh();
          if (e.type === "project_deleted") void state.openProject(undefined);
          if (e.type === "plan") void state.loadPlans();
          if (e.type === "analysis" || e.type === "transcript") set({ analysisVersion: state.analysisVersion + 1 });
        } else if (event.type === "job") {
          const j = event.data;
          set({ jobs: { ...state.jobs, [j.job_id]: { ...state.jobs[j.job_id], ...(j as JobInfo) } } });
        } else if (event.type === "activity") {
          set({ activity: keepPerSource([event.data as ActivityEntry, ...state.activity]) });
        } else if (event.type === "request") {
          const r = event.data as StudioRequest;
          const rest = state.requests.filter((x) => x.id !== r.id);
          set({ requests: [r, ...rest].sort((a, b) => b.created_at.localeCompare(a.created_at)) });
        }
      },
      (connected) => {
        const was = get().connected;
        set({ connected });
        // After a reconnect, catch up on anything missed.
        if (connected && !was && get().projectId) void get().refresh();
      }
    );
    const [activity, requests] = await Promise.all([
      getJson<{ activity: ActivityEntry[] }>("/api/activity?limit=200").catch(() => ({ activity: [] })),
      getJson<{ requests: StudioRequest[] }>("/api/requests").catch(() => ({ requests: [] }))
    ]);
    set({ activity: activity.activity, requests: requests.requests });
    const caps = await get().run<{ effects: EffectInfo[] }>("list_capabilities", { section: "effects" }, { quiet: true });
    if (caps) set({ effects: caps.effects });
    await get().loadProjects();
    const wanted = projectFromHash() ?? get().projects[0]?.project_id;
    if (wanted) await get().openProject(wanted);
    window.addEventListener("hashchange", () => {
      const id = projectFromHash();
      if (id && id !== get().projectId) void get().openProject(id);
    });
  },

  async loadProjects() {
    const data = await get().run<{ projects: ProjectListItem[] }>("list_projects", { limit: 200 }, { quiet: true });
    if (data) set({ projects: data.projects });
  },

  async openProject(id) {
    if (!id) {
      set({ projectId: undefined, timeline: undefined, assets: [], status: undefined, plans: [], selection: null, playhead: 0 });
      history.replaceState(null, "", "#");
      return;
    }
    set({ projectId: id, timeline: undefined, assets: [], status: undefined, plans: [], selection: null, playhead: 0, playing: false, waveforms: {}, thumbnails: {} });
    history.replaceState(null, "", `#project=${id}`);
    await get().refresh();
    if (!get().timeline) {
      set({ projectId: undefined });
      return;
    }
    await Promise.all([get().loadPlans(), get().loadJobs()]);
  },

  async refresh() {
    const id = get().projectId;
    if (!id) return;
    const seq = ++refreshSeq;
    const [timeline, assets, status] = await Promise.all([
      get().run<TimelineView>("get_timeline", { project_id: id, cue_limit: 1000 }),
      get().run<{ assets: AssetView[] }>("list_assets", { project_id: id }, { quiet: true }),
      get().run<ProjectStatus>("get_project_status", { project_id: id }, { quiet: true })
    ]);
    if (seq !== refreshSeq || get().projectId !== id) return;
    const patch: Partial<StudioState> = {};
    if (timeline) patch.timeline = timeline;
    if (assets) patch.assets = assets.assets;
    if (status) patch.status = status;
    // Drop a selection whose clip or track no longer exists.
    const sel = get().selection;
    if (timeline && sel) {
      const exists =
        sel.kind === "clip"
          ? timeline.tracks.some((t) => t.clips?.some((c) => c.clip_id === sel.id))
          : sel.kind === "track"
            ? timeline.tracks.some((t) => t.track_id === sel.id)
            : (assets?.assets ?? get().assets).some((a) => a.asset_id === sel.id);
      if (!exists) patch.selection = null;
    }
    if (timeline && get().playhead > timeline.duration_seconds) patch.playhead = timeline.duration_seconds;
    set(patch);
  },

  async loadPlans() {
    const id = get().projectId;
    if (!id) return;
    const data = await get().run<{ plans: PlanSummary[] }>("list_edit_plans", { project_id: id }, { quiet: true });
    if (data && get().projectId === id) set({ plans: data.plans });
  },

  async loadJobs() {
    const id = get().projectId;
    if (!id) return;
    const data = await get().run<{ jobs: JobInfo[] }>("get_render_status", { project_id: id }, { quiet: true });
    if (!data) return;
    const jobs = { ...get().jobs };
    for (const j of data.jobs) jobs[j.job_id] = { ...jobs[j.job_id], ...j };
    set({ jobs });
  },

  async run(tool, args = {}, options = {}) {
    set({ pending: get().pending + 1 });
    try {
      return await callTool(tool, args);
    } catch (error) {
      if (error instanceof SignedOut) set({ session: "signed_out" });
      else if (!options.quiet) {
        if (error instanceof ToolFailure) get().toast("error", error.error.message, error.error.hint);
        else get().toast("error", `${tool}: ${(error as Error).message}`);
      }
      return undefined;
    } finally {
      set({ pending: get().pending - 1 });
    }
  },

  async edit(tool, args = {}, options = {}) {
    const { projectId, timeline } = get();
    if (!projectId) return undefined;
    set({ pending: get().pending + 1 });
    try {
      const revision = options.checkRevision !== false && timeline ? { expected_revision: timeline.revision } : {};
      const data = await callTool(tool, { project_id: projectId, ...revision, ...args });
      await get().refresh();
      return data as never;
    } catch (error) {
      if (error instanceof SignedOut) set({ session: "signed_out" });
      else if (error instanceof ToolFailure && error.error.code === "conflict" && /revision/i.test(error.error.message)) {
        get().toast("info", "The project changed while you were editing (probably the agent). The timeline was reloaded; try again.");
        await get().refresh();
      } else if (error instanceof ToolFailure) get().toast("error", error.error.message, error.error.hint);
      else get().toast("error", `${tool}: ${(error as Error).message}`);
      return undefined;
    } finally {
      set({ pending: get().pending - 1 });
    }
  },

  ensureWaveform(assetId) {
    const { projectId, waveforms } = get();
    const key = `w:${assetId}`;
    if (!projectId || waveforms[assetId] || inflight.has(key)) return;
    inflight.add(key);
    void get()
      .run<{ path: string }>("generate_waveform", { project_id: projectId, asset_id: assetId, width: 1600, height: 80, include_image: false }, { quiet: true })
      .then((data) => {
        if (data && get().projectId === projectId) set({ waveforms: { ...get().waveforms, [assetId]: data.path } });
      })
      .finally(() => inflight.delete(key));
  },

  ensureThumbnail(assetId) {
    const { projectId, thumbnails } = get();
    const key = `t:${assetId}`;
    if (!projectId || thumbnails[assetId] || inflight.has(key)) return;
    inflight.add(key);
    void get()
      .run<{ frames: Array<{ path: string }> }>("generate_thumbnails", { project_id: projectId, asset_id: assetId, count: 1, height: 120, include_images: false }, { quiet: true })
      .then((data) => {
        const first = data?.frames[0]?.path;
        if (first && get().projectId === projectId) set({ thumbnails: { ...get().thumbnails, [assetId]: first } });
      })
      .finally(() => inflight.delete(key));
  },

  async sendRequest(text) {
    try {
      const { request } = await postJson<{ request: StudioRequest }>("/api/requests", { text, ...(get().projectId ? { project_id: get().projectId } : {}) });
      const rest = get().requests.filter((r) => r.id !== request.id);
      set({ requests: [request, ...rest] });
      return true;
    } catch (error) {
      get().toast("error", (error as Error).message);
      return false;
    }
  },

  select(selection) {
    set({ selection, ...(selection?.kind === "clip" || selection?.kind === "track" ? { sideTab: "inspector" as const } : {}) });
    if (selection?.kind === "track" && get().timeline?.tracks.find((t) => t.track_id === selection.id)?.kind === "subtitle") set({ sideTab: "subtitles" });
  },
  setPlayhead(seconds) {
    const max = get().timeline?.duration_seconds ?? 0;
    const fps = parseRate(get().timeline?.settings.frame_rate);
    set({ playhead: Math.min(Math.max(0, Math.round(seconds * fps) / fps), Math.max(max, 0)) });
  },
  setZoom(pxPerSecond) {
    set({ pxPerSecond: Math.min(800, Math.max(2, pxPerSecond)) });
  },
  setPlaying(playing) {
    set({ playing });
  },
  setSnapping(on) {
    set({ snapping: on });
  },
  setLeftTab(tab) {
    set({ leftTab: tab });
  },
  setSideTab(tab) {
    set({ sideTab: tab });
  },
  setAssistantTab(tab) {
    set({ assistantTab: tab, sideTab: "assistant" });
  },
  toast(kind, text, hint) {
    const id = ++toastId;
    set({ toasts: [...get().toasts, { id, kind, text, ...(hint ? { hint } : {}) }].slice(-4) });
    setTimeout(() => get().dismiss(id), kind === "error" ? 9000 : 5000);
  },
  dismiss(id) {
    set({ toasts: get().toasts.filter((t) => t.id !== id) });
  }
}));

/** Helpers that read the current timeline. */
/** At most 200 calls from each source, newest first, so previews never push the agent's calls out. */
function keepPerSource(list: ActivityEntry[], limit = 200): ActivityEntry[] {
  const seen: Record<string, number> = {};
  return list.filter((e) => (seen[e.source] = (seen[e.source] ?? 0) + 1) <= limit);
}

export function findClip(timeline: TimelineView | undefined, clipId: string) {
  for (const track of timeline?.tracks ?? []) {
    const clip = track.clips?.find((c) => c.clip_id === clipId);
    if (clip) return { track, clip };
  }
  return undefined;
}
