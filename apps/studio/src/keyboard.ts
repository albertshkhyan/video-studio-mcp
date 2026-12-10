import { useEffect } from "react";
import { addMarker, deleteSelected, splitSelected } from "./components/Timeline";
import { parseRate } from "./format";
import { useStudio } from "./store";

/** Editor shortcuts. Ignored while typing in a field. */
export function useKeyboard(): void {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (target && (target.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName))) return;
      const state = useStudio.getState();
      if (!state.projectId || !state.timeline) return;
      const mod = e.metaKey || e.ctrlKey;
      const fps = parseRate(state.timeline.settings.frame_rate);
      const key = e.key.toLowerCase();
      if (mod && key === "z") {
        e.preventDefault();
        void state.edit(e.shiftKey ? "redo" : "undo", {}, { checkRevision: false });
      } else if (mod && key === "y") {
        e.preventDefault();
        void state.edit("redo", {}, { checkRevision: false });
      } else if (mod) {
        return;
      } else if (e.key === " ") {
        e.preventDefault();
        window.dispatchEvent(new Event("studio:toggle-play"));
      } else if (key === "s") {
        splitSelected();
      } else if (key === "m") {
        addMarker();
      } else if (e.key === "Delete" || e.key === "Backspace") {
        e.preventDefault();
        deleteSelected(e.shiftKey);
      } else if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
        e.preventDefault();
        state.setPlaying(false);
        const frames = (e.shiftKey ? 10 : 1) * (e.key === "ArrowLeft" ? -1 : 1);
        state.setPlayhead(state.playhead + frames / fps);
      } else if (e.key === "Home") {
        state.setPlaying(false);
        state.setPlayhead(0);
      } else if (e.key === "End") {
        state.setPlaying(false);
        state.setPlayhead(state.timeline.duration_seconds);
      } else if (e.key === "=" || e.key === "+") {
        state.setZoom(state.pxPerSecond * 1.25);
      } else if (e.key === "-") {
        state.setZoom(state.pxPerSecond / 1.25);
      } else if (e.key === "Escape") {
        state.select(null);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
}
