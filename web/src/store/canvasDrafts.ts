import type { AccountStatus, CanvasDocument } from '@shared/types';
import type { CanvasHistorySnapshot } from './useAppStore';

// The sidecar issues a new accountScope on restart. Only use that transient
// identifier if the provider has no stable identity.
export function draftScope(account: AccountStatus | null) {
  if (!account) return;
  if (!account.signedIn) return 'local';
  const user = account.userId || account.email || account.accountScope;
  if (user) return JSON.stringify([user, account.workspaceId]);
}

export type DraftKey = [scope: string, root: string, project: string, canvas: string, writer: string];
export interface CanvasDraft {
  canvas: CanvasDocument;
  base?: CanvasDocument;
  past: CanvasHistorySnapshot[];
  future: CanvasHistorySnapshot[];
}

export function draftMatches(key: DraftKey, scope: string | undefined, root: string | undefined, doc: CanvasDocument) {
  return key[0] === scope && key[1] === root && key[2] === doc.projectId && key[3] === doc.id;
}

const maxBytes = 8 * 1024 * 1024;
const historyDepth = 5;
const snapshots = new WeakMap<CanvasHistorySnapshot, string>();

// History snapshots are immutable. Avoid serializing the same large graph
// on every keystroke. Prefer the current document over its base and history.
export function encodeDraft(canvas: CanvasDocument, past: CanvasHistorySnapshot[], future: CanvasHistorySnapshot[], base?: CanvasDocument) {
  const doc = JSON.stringify(canvas);
  let remaining = maxBytes - new Blob([doc]).size - 64;
  if (remaining < 0) return;
  function fits(json: string) {
    const size = new Blob([json]).size + 1;
    if (size > remaining) return false;
    remaining -= size;
    return true;
  }
  const original = base && base !== canvas ? JSON.stringify(base) : undefined;
  const before = original && fits(original) ? ',"base":' + original : '';
  function recent(items: CanvasHistorySnapshot[]) {
    const values: string[] = [];
    for (const item of items) {
      const json = snapshots.get(item) ?? JSON.stringify(item);
      if (!fits(json)) break;
      snapshots.set(item, json);
      values.push(json);
    }
    return values;
  }
  const undo = recent(past.slice(-historyDepth).reverse()).reverse();
  const redo = recent(future.slice(0, historyDepth));
  return '{"canvas":' + doc + before + ',"past":[' + undo.join(',') + '],"future":[' + redo.join(',') + ']}';
}

function validGraph(graph: CanvasHistorySnapshot) {
  return Array.isArray(graph?.nodes) && Array.isArray(graph.edges) &&
    graph.nodes.every(n => typeof n?.id === 'string' && typeof n.type === 'string' &&
      n.data && typeof n.data === 'object' && Number.isFinite(n.position?.x) && Number.isFinite(n.position?.y)) &&
    graph.edges.every(e => typeof e?.id === 'string' && typeof e.source === 'string' && typeof e.target === 'string');
}

export function decodeDraft(key: DraftKey, payload: string): CanvasDraft | undefined {
  if (typeof payload !== 'string' || new Blob([payload]).size > maxBytes) return;
  try {
    const draft: CanvasDraft = JSON.parse(payload);
    const valid = (doc: CanvasDocument) => validGraph(doc) && draftMatches(key, key[0], key[1], doc) && typeof doc.name === 'string';
    if (valid(draft.canvas) && (!draft.base || (valid(draft.base) && draft.base.revision === draft.canvas.revision)) &&
        [draft.past, draft.future].every(items => Array.isArray(items) && items.length <= historyDepth && items.every(validGraph))) {
      return draft;
    }
  } catch {
    // fail-open: damaged local data must never block opening the saved canvas.
    return undefined;
  }
}
