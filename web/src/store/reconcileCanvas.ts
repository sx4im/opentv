import type { StoreApi } from 'zustand';
import type { AppState } from './useAppStore';
import type { CanvasDocument } from '@shared/types';
import { originals } from './canvasBase';

function equal(a: unknown, b: unknown) {
  return a === b || JSON.stringify(a) === JSON.stringify(b);
}

// Replay only locally changed fields. A prompt edit, for example, must not
// restore a previous take or remove output assets written by a job.
function mergeFields<T extends object>(base: T, local: T, remote: T): T {
  const merged = { ...remote };
  for (const key of new Set([...Object.keys(base), ...Object.keys(local)] as (keyof T)[])) {
    if (equal(base[key], local[key])) continue;
    if (Object.hasOwn(local, key)) merged[key] = local[key];
    else delete merged[key];
  }
  return merged;
}

function mergeItems<T extends { id: string }>(
  base: T[], local: T[], remote: T[], merge: (before: T, edit: T, latest: T) => T,
) {
  const before = new Map(base.map(item => [item.id, item]));
  const latest = new Map(remote.map(item => [item.id, item]));
  const result: T[] = [];
  for (const item of local) {
    const original = before.get(item.id);
    const server = latest.get(item.id);
    latest.delete(item.id);
    if (original && server) result.push(merge(original, item, server));
    else if (!original || !equal(original, item)) result.push(item);
  }
  for (const item of latest.values()) {
    if (!before.has(item.id)) result.push(item);
  }
  return result;
}

export function reconcileCanvas(local: CanvasDocument, remote: CanvasDocument, base = originals.get(local)) {
  if (!base) throw new Error('Missing original canvas for revision conflict');
  const nodes = mergeItems(base.nodes, local.nodes, remote.nodes, (before, edit, latest) => ({
    ...mergeFields(before, edit, latest),
    data: mergeFields(before.data, edit.data, latest.data),
  }));
  const ids = new Set(nodes.map(node => node.id));
  const edges = mergeItems(base.edges, local.edges, remote.edges, mergeFields)
    .filter(edge => ids.has(edge.source) && ids.has(edge.target));
  const merged = {
    ...remote, nodes, edges,
    name: local.name === base.name ? remote.name : local.name,
    viewport: equal(local.viewport, base.viewport) ? remote.viewport : local.viewport,
    consistencyLock: equal(local.consistencyLock, base.consistencyLock) ? remote.consistencyLock : local.consistencyLock,
  };
  originals.set(merged, remote);
  return merged;
}

// A 409 can follow a committed PUT whose response never arrived. In that
// case diff against the actual write, including a subsequent undo of it.
function reconcileConflict(current: CanvasDocument, latest: CanvasDocument, previous?: CanvasDocument) {
  const applied = previous && previous.revision === current.revision &&
    previous.name === latest.name && equal(previous.nodes, latest.nodes) &&
    equal(previous.edges, latest.edges) && equal(previous.consistencyLock, latest.consistencyLock);
  return reconcileCanvas(current, latest, applied ? previous : undefined);
}

export async function rebaseConflict({
  get, set, key, previous, unacknowledged, rebase, read,
}: {
  get: StoreApi<AppState>['getState'];
  set: StoreApi<AppState>['setState'];
  key: string;
  previous?: CanvasDocument;
  unacknowledged: Map<string, CanvasDocument>;
  rebase: (current: CanvasDocument, next: CanvasDocument) => void;
  read: () => Promise<CanvasDocument>;
}) {
  const latest = await read();
  const current = get().canvases[key];
  const merged = reconcileConflict(current, latest, previous);
  unacknowledged.delete(key);
  const { name, viewport, consistencyLock, nodes, edges } = latest;
  set(state => ({
    canvases: { ...state.canvases, [key]: merged },
    historyPast: { ...state.historyPast, [key]: [{ nodes, edges, fields: { name, viewport, consistencyLock } }] },
    historyFuture: { ...state.historyFuture, [key]: [] },
    ...(state.getActiveCanvas() === current && { canUndo: true, canRedo: false }),
  }));
  rebase(current, merged);
  return { current, merged };
}
