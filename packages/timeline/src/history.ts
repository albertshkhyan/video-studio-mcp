import type { VideoProject } from "@video-studio/project-schema";

export interface HistoryEntry {
  label: string;
  at: string;
  /** The project state this entry restores. */
  snapshot: VideoProject;
}

export interface HistoryState {
  undo: HistoryEntry[];
  redo: HistoryEntry[];
  limit: number;
}

export function emptyHistory(limit = 100): HistoryState {
  return { undo: [], redo: [], limit };
}

/** Record `before` so the edit that produced the next state can be undone. */
export function recordEdit(state: HistoryState, before: VideoProject, label: string, at: string): HistoryState {
  const undo = [...state.undo, { label, at, snapshot: before }];
  while (undo.length > state.limit) undo.shift();
  return { ...state, undo, redo: [] };
}

export interface HistoryStep {
  project: VideoProject;
  state: HistoryState;
  label: string;
}

/**
 * Restore the previous state. The restored project gets a new, higher revision
 * so edit plans computed against the undone state are detected as stale.
 */
export function undo(state: HistoryState, current: VideoProject, at: string): HistoryStep | undefined {
  const entry = state.undo[state.undo.length - 1];
  if (!entry) return undefined;
  const project = { ...structuredClone(entry.snapshot), revision: current.revision + 1, updatedAt: at };
  return {
    project,
    label: entry.label,
    state: {
      ...state,
      undo: state.undo.slice(0, -1),
      redo: [...state.redo, { label: entry.label, at, snapshot: current }]
    }
  };
}

export function redo(state: HistoryState, current: VideoProject, at: string): HistoryStep | undefined {
  const entry = state.redo[state.redo.length - 1];
  if (!entry) return undefined;
  const project = { ...structuredClone(entry.snapshot), revision: current.revision + 1, updatedAt: at };
  return {
    project,
    label: entry.label,
    state: {
      ...state,
      redo: state.redo.slice(0, -1),
      undo: [...state.undo, { label: entry.label, at, snapshot: current }]
    }
  };
}

export function describeHistory(state: HistoryState): { canUndo: boolean; canRedo: boolean; undoLabels: string[]; redoLabels: string[] } {
  return {
    canUndo: state.undo.length > 0,
    canRedo: state.redo.length > 0,
    undoLabels: state.undo.map((e) => e.label).reverse().slice(0, 20),
    redoLabels: state.redo.map((e) => e.label).reverse().slice(0, 20)
  };
}
