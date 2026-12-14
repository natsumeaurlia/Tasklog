import type { Scene } from '../../spec/diagrams/scene.ts';

export interface EditorState {
  scene: Scene;
  pageId: string;
  selected: string[];
}

// A drag, pen stroke or IME session submits one immutable transaction. Unchanged
// pages and shapes are shared. Viewport changes never become document history.
export function editorHistory(limit = 80) {
  const past: EditorState[] = [];
  const future: EditorState[] = [];

  function step(from: EditorState[], to: EditorState[], current: EditorState) {
    const next = from.pop();
    if (next) to.push(current);
    return next;
  }

  return {
    record(current: EditorState) {
      past.push(current);
      if (past.length > limit) past.shift();
      future.length = 0;
    },
    undo: (current: EditorState) => step(past, future, current),
    redo: (current: EditorState) => step(future, past, current),
    get canUndo() {
      return past.length > 0;
    },
    get canRedo() {
      return future.length > 0;
    },
    clear() {
      past.length = 0;
      future.length = 0;
    },
  };
}
