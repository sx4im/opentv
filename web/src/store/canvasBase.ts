import type { CanvasDocument } from '@shared/types';

// Local snapshots are immutable copies carrying the last server revision.
// Keep the matching original without retaining evicted canvases.
export const originals = new WeakMap<CanvasDocument, CanvasDocument>();

export function rememberCanvasBase(previous: CanvasDocument | undefined, current: CanvasDocument) {
  if (!current.revision || originals.has(current)) return;
  const base = previous?.revision === current.revision ? originals.get(previous) ?? previous : current;
  originals.set(current, base);
}

export function canvasBase(canvas: CanvasDocument) {
  return originals.get(canvas);
}
