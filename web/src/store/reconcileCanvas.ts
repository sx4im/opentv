import type { StoreApi } from 'zustand';
import type { AppState } from './useAppStore';
import type { CanvasDocument } from '@shared/types';
import { originals } from './canvasBase';

function equal(a: unknown, b: unknown) {
  return a === b || JSON.stringify(a) === JSON.stringify(b);
}

// Replay only locally changed fields. A prompt edit, for example, must not
// restore a previous take or remove output assets written by a job.
function mergeFields<T extends object>(base: T, local: T, remote: T, prior?: T): T {
  const merged = { ...remote };
  for (const key of new Set([...Object.keys(base), ...Object.keys(local), ...Object.keys(prior ?? {})] as (keyof T)[])) {
    const before = prior && equal(prior[key], remote[key]) ? prior : base;
    if (equal(before[key], local[key])) continue;
    if (Object.hasOwn(local, key)) merged[key] = local[key];
    else delete merged[key];
  }
  return merged;
}

function mergeItems<T extends { id: string }>(
  base: T[], local: T[], remote: T[], prior: T[] | undefined, merge: (before: T, edit: T, latest: T, sent?: T) => T,
) {
  const before = new Map(base.map(item => [item.id, item]));
  const attempted = prior && new Map(prior.map(item => [item.id, item]));
  const latest = new Map(remote.map(item => [item.id, item]));
  const result: T[] = [];
  for (const item of local) {
    const sent = attempted?.get(item.id);
    const server = latest.get(item.id);
    // An attempted addition is a merge base only if it reached disk.
    const original = before.get(item.id) ?? (server && sent);
    latest.delete(item.id);
    if (original && server) result.push(merge(original, item, server, sent));
    else if (!original || !equal(original, item) || (attempted && !sent)) result.push(item);
  }
  for (const item of latest.values()) {
    if (!before.has(item.id) && !attempted?.has(item.id)) result.push(item);
  }
  return result;
}

export function reconcileCanvas(local: CanvasDocument, remote: CanvasDocument, base = originals.get(local), prior?: CanvasDocument) {
  if (!base) throw new Error('Missing original canvas for revision conflict');
  const nodes = mergeItems(base.nodes, local.nodes, remote.nodes, prior?.nodes, (before, edit, latest, sent) => ({
    ...mergeFields(before, edit, latest, sent),
    data: mergeFields(before.data, edit.data, latest.data, sent?.data),
  }));
  const ids = new Set(nodes.map(node => node.id));
  const edges = mergeItems(base.edges, local.edges, remote.edges, prior?.edges, mergeFields)
    .filter(edge => ids.has(edge.source) && ids.has(edge.target));
  function fields({ name, viewport, consistencyLock }: CanvasDocument) {
    return { name, viewport, consistencyLock };
  }
  const merged = {
    ...remote, nodes, edges,
    ...mergeFields(fields(base), fields(local), fields(remote), prior && fields(prior)),
  };
  originals.set(merged, remote);
  return merged;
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
  // A lost response may be followed by independent job output. Use the
  // attempted write only where its individual effects are visible on disk.
  const prior = previous?.revision === current.revision ? previous : undefined;
  const merged = reconcileCanvas(current, latest, undefined, prior);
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
