import type { StoreApi } from 'zustand';
import type { CanvasDocument } from '@shared/types';
import { api } from '../api/client';
import type { AppState } from './useAppStore';
import { captureDraft, draftMatches, draftScope, draftWriter, recoverDraft, type DraftKey } from './canvasDrafts';
import { canvasBase, rememberCanvasBase } from './canvasBase';

declare const __OPENTV_MOUNTED__: boolean;
const mounted = typeof __OPENTV_MOUNTED__ !== 'undefined' && __OPENTV_MOUNTED__;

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
  const unacknowledged = new Map<string, CanvasDocument[]>();
  let warned = false;
  function warnDraft() {
    if (warned || signal.aborted) return;
    warned = true;
    void import('../i18n').then(({ getTranslations }) => {
      if (!signal.aborted) get().pushToast(getTranslations(get().locale).canvasDraft.unavailable, 'error');
    }).catch(() => {
      if (!signal.aborted) console.warn('Canvas draft warning unavailable');
    });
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
    if (mounted) return;
    const slot = slots.get(current);
    if (slot) persist(next, slot);
  }

  return {
    restoreCanvasDraft: (draftKey, draft, expected) => {
      if (mounted) return false;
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
      const scope = !mounted && !hosted && draftScope(get().accountStatus);
      const root = scope && get().projects.find(project => project.id === activeProjectId)?.rootDir;
      let retireDraft: ReturnType<typeof persist>;
      if (!mounted && !hosted) {
        try {
          if (scope && root && doc.projectId === activeProjectId && doc.id === activeCanvasId) {
            retireDraft = persist(doc, [scope, root, activeProjectId, activeCanvasId, draftWriter()]);
          } else if (get().bootstrapped) warnDraft();
        } catch {
          // Insecure contexts may lack crypto.randomUUID. The ordinary save
          // and leave guard must work independently of local backup support.
          warnDraft();
        }
      }
      const cursor = { current: doc };
      canvasSaves.enqueue(key, async () => {
        // Start the PUT synchronously so a subsequent edit cannot retarget
        // this flush. Only response handling waits for the mounted chunk.
        // A non-persistent UI update (such as upload progress) may have
        // replaced the visible snapshot. Send only the queued edit. If the
        // document itself was replaced, retain the pending edit and draft.
        const sent = cursor.current = rebased.get(cursor.current) ?? cursor.current;
        const current = get().canvases[key];
        if (current !== sent && (!canvasBase(sent) || canvasBase(current) !== canvasBase(sent))) throw new Error();
        const attempts = unacknowledged.get(key) ?? [];
        unacknowledged.set(key, attempts);
        let response;
        if (attempts.length < 5) {
          try {
            const saved = await api.saveCanvas(activeProjectId, sent, clientSaveId);
            if (get().canvases[key] === sent) {
              rememberCanvasBase(undefined, saved);
              if (sent === doc) acknowledged.set(doc, saved);
              set(state => ({ canvases: { ...state.canvases, [key]: saved } }));
              return;
            }
            response = { saved };
          } catch (error) {
            response = { error };
          }
        }
        const { finishCanvasWrite } = await import('./writeCanvas');
        await finishCanvasWrite({
          activeProjectId, get, set, key, clientSaveId, unacknowledged, rebase,
        }, cursor, response);
      }, retireDraft, () => unacknowledged.delete(key));
      if (immediate) await canvasSaves.flush(key);
    },
  };
}
