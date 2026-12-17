import type { StoreApi } from 'zustand';
import type { CanvasDocument } from '@shared/types';
import { api, ApiError } from '../api/client';
import type { AppState } from './useAppStore';
import { getTranslations } from '../i18n';
import { captureDraft, draftMatches, draftScope, recoverDraft, recoveryHistory, type DraftKey } from './canvasDrafts';
import { canvasBase, reconcileCanvas, rememberCanvasBase } from './reconcileCanvas';

interface Context {
  get: StoreApi<AppState>['getState'];
  set: StoreApi<AppState>['setState'];
  signal: AbortSignal;
  canvasSaves: AppState['canvasSaves'];
  clientSaveId: string;
  deletingCanvases: Set<string>;
  acknowledged: WeakMap<CanvasDocument, CanvasDocument>;
  hosted: boolean;
  canvasKey: (projectId: string, canvasId: string) => string;
}

export function canvasPersistence({
  get, set, signal, canvasSaves, clientSaveId, deletingCanvases, acknowledged, hosted, canvasKey,
}: Context): Pick<AppState, 'saveCanvas' | 'saveActiveCanvas' | 'restoreCanvasDraft'> {
  const { hasUnsavedChanges } = canvasSaves;
  const rebased = new WeakMap<CanvasDocument, CanvasDocument>();
  const slots = new WeakMap<CanvasDocument, DraftKey>();
  // A PUT may already be on disk even if its response never arrives. Until
  // the ACK, a subsequent edit cannot safely be diffed against the old base.
  // Omit it so a revision change requires the explicit replacement prompt.
  const unacknowledged = new Set<string>();
  let warned = false;
  function warnDraft() {
    if (warned || signal.aborted) return;
    warned = true;
    const state = get();
    state.pushToast(getTranslations(state.locale).canvasDraft.unavailable, 'error');
  }

  function persist(doc: CanvasDocument, slot: DraftKey) {
    slots.set(doc, slot);
    const state = get();
    const key = canvasKey(doc.projectId, doc.id);
    return captureDraft(slot, {
      canvas: doc, base: unacknowledged.has(key) ? undefined : canvasBase(doc),
      past: state.historyPast[key] ?? [], future: state.historyFuture[key] ?? [],
    }, warnDraft);
  }

  function rebase(current: CanvasDocument, next: CanvasDocument) {
    rebased.set(current, next);
    // An ACK can make an apparent no-op (e.g. add then undo) a real edit.
    // Advance its durable base too, keeping the enqueue-time account.
    const slot = slots.get(current);
    if (slot) persist(next, slot);
  }

  return {
    restoreCanvasDraft: (draftKey, draft, expected) => {
      const state = get();
      const key = canvasKey(expected.projectId, expected.id);
      const scope = draftScope(state.accountStatus);
      const root = state.getActiveProject()?.rootDir;
      if (signal.aborted || hosted || state.getActiveCanvas() !== expected || hasUnsavedChanges(key) ||
          deletingCanvases.has(key) || !draftMatches(draftKey, scope, root, expected) ||
          !draftMatches(draftKey, scope, root, draft.canvas)) return false;
      const { canvas, past, future } = recoverDraft(draft, expected);
      rememberCanvasBase(expected, canvas);
      set({
        canvases: { ...state.canvases, [key]: canvas },
        historyPast: { ...state.historyPast, [key]: past },
        historyFuture: { ...state.historyFuture, [key]: future },
        canUndo: past.length > 0, canRedo: future.length > 0,
        selectedNodeIds: [], selectedNodeId: null, selectedEdgeIds: [],
      });
      void get().saveActiveCanvas();
      return true;
    },

    saveActiveCanvas: async (immediate = false) => {
      const { activeProjectId, activeCanvasId } = get();
      if (activeProjectId && activeCanvasId) await get().saveCanvas(activeProjectId, activeCanvasId, immediate);
    },

    saveCanvas: async (activeProjectId, activeCanvasId, immediate = false) => {
      const key = canvasKey(activeProjectId, activeCanvasId);
      const doc = get().canvases[key];
      if (signal.aborted || !doc || deletingCanvases.has(key)) return;
      const state = get();
      const scope = !hosted && draftScope(state.accountStatus);
      const root = state.projects.find(project => project.id === activeProjectId)?.rootDir;
      const retireDraft = scope && root && doc.projectId === activeProjectId && doc.id === activeCanvasId
        ? persist(doc, [scope, root, activeProjectId, activeCanvasId, clientSaveId])
        : undefined;
      let queued = doc;
      canvasSaves.enqueue(key, async () => {
        // An earlier PUT may have advanced the revision since enqueue. Read
        // the latest snapshot only when this write reaches the head of the queue.
        let sent = get().canvases[key];
        // Never replay a failed write against a reloaded or replaced document.
        if (sent !== queued && rebased.get(queued) !== sent) return;
        queued = sent;
        unacknowledged.add(key);
        let saved: CanvasDocument;
        try {
          saved = await api.saveCanvas(activeProjectId, sent, clientSaveId);
        } catch (error) {
          if (!(error instanceof ApiError) || error.status !== 409 || !sent.revision) throw error;
          const latest = await api.getCanvas(activeProjectId, activeCanvasId, AbortSignal.timeout(6000));
          const current = get().canvases[key];
          const merged = reconcileCanvas(current, latest);
          unacknowledged.delete(key);
          set(state => ({
            canvases: { ...state.canvases, [key]: merged },
            historyPast: { ...state.historyPast, [key]: recoveryHistory(latest) },
            historyFuture: { ...state.historyFuture, [key]: [] },
            ...(state.getActiveCanvas() === current && { canUndo: true, canRedo: false }),
          }));
          rebase(current, merged);
          // A newer queued write owns the merged snapshot. Otherwise retry once
          // immediately, leaving further conflicts to the bounded backoff.
          if (current !== sent) throw error;
          queued = sent = merged;
          unacknowledged.add(key);
          saved = await api.saveCanvas(activeProjectId, sent, clientSaveId);
        }
        unacknowledged.delete(key);
        set(state => {
          const current = state.canvases[key];
          if (current === sent) {
            if (queued === doc) acknowledged.set(doc, saved);
            return { canvases: { ...state.canvases, [key]: saved } };
          }
          if (!current || saved === sent) return state;
          const next = reconcileCanvas(current, saved, sent);
          rebase(current, next);
          return { canvases: { ...state.canvases, [key]: next } };
        });
      }, retireDraft);
      if (immediate) await canvasSaves.flush(key);
    },
  };
}
