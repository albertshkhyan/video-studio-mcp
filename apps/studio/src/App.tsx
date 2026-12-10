import { useEffect } from "react";
import { Assistant } from "./components/Assistant";
import { History } from "./components/History";
import { Inspector } from "./components/Inspector";
import { Library } from "./components/Library";
import { MediaLibrary } from "./components/MediaLibrary";
import { Mixer } from "./components/Mixer";
import { Monitor } from "./components/Monitor";
import { Renders } from "./components/Renders";
import { SubtitleEditor } from "./components/SubtitleEditor";
import { Tabs } from "./components/Tabs";
import { Timeline } from "./components/Timeline";
import { Toasts } from "./components/Toasts";
import { TopBar } from "./components/TopBar";
import { useKeyboard } from "./keyboard";
import { useStudio } from "./store";

export function App() {
  const session = useStudio((s) => s.session);
  const projectId = useStudio((s) => s.projectId);
  const loaded = useStudio((s) => s.timeline?.project_id === s.projectId);
  const leftTab = useStudio((s) => s.leftTab);
  const sideTab = useStudio((s) => s.sideTab);
  const setLeftTab = useStudio((s) => s.setLeftTab);
  const setSideTab = useStudio((s) => s.setSideTab);
  const runningJobs = useStudio((s) => Object.values(s.jobs).filter((j) => j.status === "running" || j.status === "queued").length);
  const openRequests = useStudio((s) => s.requests.filter((r) => r.status === "pending" || r.status === "seen" || r.status === "in_progress").length);

  useEffect(() => {
    void useStudio.getState().init();
  }, []);
  useKeyboard();

  if (session === "loading") return <div className="splash">Connecting to Video Studio…</div>;
  if (session === "signed_out") {
    return (
      <div className="splash">
        <h1>Video Studio</h1>
        <p>This window is not signed in. Ask your agent to run <code>open_studio</code>, or run <code>video-studio studio</code>, and open the link it gives you.</p>
        <p className="muted">The link carries a private token and works only on this computer.</p>
      </div>
    );
  }

  return (
    <div className="app">
      <TopBar />
      {projectId && !loaded ? (
        <div className="splash">
          <div className="spinner" style={{ margin: "0 auto 12px" }} />
          Opening the project…
        </div>
      ) : projectId ? (
        <div className="workspace">
          <aside className="panel left">
            <Tabs
              value={leftTab}
              onChange={setLeftTab}
              tabs={[
                { id: "media", label: "Media" },
                { id: "library", label: "Effects" },
                { id: "mixer", label: "Mixer" },
                { id: "history", label: "History" },
                { id: "renders", label: "Renders", badge: runningJobs || undefined }
              ]}
            />
            <div className="panel-body">
              {leftTab === "media" && <MediaLibrary />}
              {leftTab === "library" && <Library />}
              {leftTab === "mixer" && <Mixer />}
              {leftTab === "history" && <History />}
              {leftTab === "renders" && <Renders />}
            </div>
          </aside>
          <main className="center">
            <Monitor />
          </main>
          <aside className="panel right">
            <Tabs
              value={sideTab}
              onChange={setSideTab}
              tabs={[
                { id: "inspector", label: "Inspector" },
                { id: "subtitles", label: "Subtitles" },
                { id: "assistant", label: "Assistant", badge: openRequests || undefined }
              ]}
            />
            <div className="panel-body">
              {sideTab === "inspector" && <Inspector />}
              {sideTab === "subtitles" && <SubtitleEditor />}
              {sideTab === "assistant" && <Assistant />}
            </div>
          </aside>
          <section className="timeline-area">
            <Timeline />
          </section>
        </div>
      ) : (
        <NoProject />
      )}
      <Toasts />
    </div>
  );
}

function NoProject() {
  const projects = useStudio((s) => s.projects);
  return (
    <div className="splash">
      <h1>No project open</h1>
      {projects.length ? <p>Pick a project in the menu above, or create a new one.</p> : <p>Create a project with the New button above, or ask your agent to start one.</p>}
    </div>
  );
}
