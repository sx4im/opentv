import type { StoreApi } from 'zustand';
import type { CanvasDocument } from '@shared/types';
import type { AppState } from './useAppStore';
import { rememberCanvasBase } from './canvasBase';
import { api, ApiError } from '../api/client';

interface WriteContext {
  activeProjectId: string;
  get: StoreApi<AppState>['getState'];
  set: StoreApi<AppState>['setState'];
  key: string;
  clientSaveId: string;
  unacknowledged: Map<string, CanvasDocument[]>;
  rebase: (current: CanvasDocument, next: CanvasDocument) => void;
}

export async function finishCanvasWrite({
  activeProjectId, get, set, key, clientSaveId, unacknowledged, rebase,
}: WriteContext, cursor: { current: CanvasDocument }, response?: { saved: CanvasDocument } | { error: unknown }) {
  let sent = cursor.current;
  function recordFailure(error: unknown) {
    const attempts = unacknowledged.get(key)!;
    // A client error rejected this attempt. A transport failure may hide a commit.
    if (error instanceof ApiError && error.status < 500) {
      if (!attempts.length) unacknowledged.delete(key);
    } else if (sent.revision && attempts.at(-1) !== sent) {
      attempts.push(sent);
    }
  }
  let saved: CanvasDocument;
  if (response && 'saved' in response) {
    saved = response.saved;
  } else {
    if (response) {
      const { error } = response;
      recordFailure(error);
      if (!(error instanceof ApiError) || error.status !== 409 || !sent.revision) throw error;
    }
    // Read disk before another PUT would evict evidence of a lost ACK.
    const { rebaseConflict } = await import('./reconcileCanvas');
    const { confirmAmbiguousSave } = await import('./discardCanvas');
    const merged = await rebaseConflict({ get, set, key, unacknowledged, rebase }, sent, confirmAmbiguousSave, api.getCanvas);
    if (!merged) return;
    cursor.current = sent = merged;
    unacknowledged.set(key, []);
    try {
      saved = await api.saveCanvas(activeProjectId, sent, clientSaveId);
    } catch (error) {
      recordFailure(error);
      throw error;
    }
  }
  if (get().canvases[key] === sent) {
    rememberCanvasBase(undefined, saved);
    set(state => ({ canvases: { ...state.canvases, [key]: saved } }));
  } else if (saved !== sent) {
    const { rebasePending } = await import('./reconcileCanvas');
    rebasePending({ get, set, key, unacknowledged, rebase }, saved, sent);
  }
}
