import type { StoreApi } from 'zustand';
import type { AppState } from './useAppStore';
import { getTranslations } from '../i18n';

export function confirmAmbiguousSave(locale: AppState['locale']) {
  return window.confirm(getTranslations(locale).canvasDraft.ambiguous);
}

export function discardCanvas(
  store: StoreApi<AppState>,
  signal: AbortSignal,
  canvasKey: (projectId: string, canvasId: string) => string,
  refreshRemoteCanvas: (projectId: string, canvasId: string, discard: boolean) => void,
) {
  if (signal.aborted) return false;
  const state = store.getState();
  const { hasUnsavedChanges } = state.canvasSaves;
  if (!hasUnsavedChanges()) return true;
  if (state.canvasSaves.status() !== 'error') return false;
  if (!window.confirm(getTranslations(state.locale).canvasDraft.confirmDiscard)) return false;

  // Closing another project tab can reactivate this one directly from cache.
  // Clear the undo history immediately, but evict the active snapshot only on departure.
  const { activeProjectId, activeCanvasId } = state;
  const canvases = { ...state.canvases };
  const historyPast = { ...state.historyPast };
  const historyFuture = { ...state.historyFuture };
  for (const key of Object.keys(canvases)) {
    if (!hasUnsavedChanges(key)) continue;
    if (activeProjectId && activeCanvasId && key === canvasKey(activeProjectId, activeCanvasId)) {
      // Creating/linking the next workspace can fail. Keep the editor mounted
      // until a reload replaces this snapshot or navigation actually commits.
      const discarded = canvases[key];
      const unsubscribe = store.subscribe(next => {
        if (next.canvases[key] !== discarded) {
          unsubscribe();
        } else if (next.route !== 'workspace' || next.activeProjectId !== activeProjectId || next.activeCanvasId !== activeCanvasId) {
          unsubscribe();
          const remaining = { ...next.canvases };
          delete remaining[key];
          store.setState({ canvases: remaining });
        }
      });
      queueMicrotask(() => refreshRemoteCanvas(activeProjectId, activeCanvasId, true));
    } else {
      delete canvases[key];
    }
    delete historyPast[key];
    delete historyFuture[key];
  }
  store.setState({ canvases, historyPast, historyFuture, canUndo: false, canRedo: false });
  return true;
}
