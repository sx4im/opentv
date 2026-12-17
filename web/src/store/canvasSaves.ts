import { getHost, nativeCanvasFlush } from '../host.ts';

declare const __OPENTV_MOUNTED__: boolean;
const mounted = typeof __OPENTV_MOUNTED__ !== 'undefined' && __OPENTV_MOUNTED__;

type Save = {
  write: () => Promise<unknown>;
  retireDraft?: (departing?: boolean) => void;
  finished?: () => void;
  timer?: ReturnType<typeof setTimeout>;
  inFlight?: Promise<void>;
  failures: number;
};

const backoff = [1000, 2000, 4000];

export function createCanvasSaves() {
  const pending = new Map<string, Save>();
  const listeners = new Set<() => void>();
  const notify = () => listeners.forEach(listener => listener());

  function schedule(key: string, save: Save, delay: number) {
    clearTimeout(save.timer);
    save.timer = setTimeout(() => void flush(key), delay);
  }

  async function drain(key: string, save: Save) {
    // Each closure captures one immutable document. Only its own acknowledgement
    // can clear it. A newer edit supersedes even a failed write.
    while (true) {
      const write = save.write;
      try {
        await write();
      } catch {
        if (write !== save.write) continue;
        save.inFlight = undefined;
        const delay = backoff[save.failures++];
        if (delay !== undefined) schedule(key, save, delay);
        notify();
        return;
      }
      if (write !== save.write) continue;
      save.finished?.();
      if (!mounted) save.retireDraft?.();
      pending.delete(key);
      notify();
      return;
    }
  }

  function flush(key: string) {
    const save = pending.get(key);
    if (!save) return;
    clearTimeout(save.timer);
    return save.inFlight ??= drain(key, save);
  }

  function enqueue(key: string, write: Save['write'], retireDraft?: Save['retireDraft'], finished?: () => void) {
    const save = pending.get(key) ?? { write, failures: 0 };
    save.write = write;
    if (!mounted && retireDraft) save.retireDraft = retireDraft;
    save.finished = finished;
    save.failures = 0;
    pending.set(key, save);
    if (!save.inFlight) schedule(key, save, 250);
    notify();
  }

  async function flushAll() {
    // Include edits made on other canvases while awaiting a slow request.
    do {
      await Promise.all(Array.from(pending.keys(), flush));
    } while ([...pending.values()].some(save => save.inFlight || !save.failures));
    return pending.size === 0;
  }

  async function canLeave(confirmDiscard: () => boolean | Promise<() => boolean>) {
    if (await flushAll()) return true;
    const confirm = confirmDiscard();
    if (typeof confirm === 'boolean') {
      if (!confirm) return false;
    } else {
      const decide = await confirm;
      // A backoff retry or new edit may have started while loading the dialog.
      for (const save of pending.values()) if (save.inFlight || !save.failures) return false;
      if (!pending.size) return true;
      if (!decide()) return false;
    }
    for (const save of pending.values()) {
      clearTimeout(save.timer);
      save.finished?.();
      if (!mounted) save.retireDraft?.();
    }
    pending.clear();
    notify();
    return true;
  }

  // Electron confirms discard outside the renderer. A cancelled dialog or a
  // renderer crash never reaches pagehide. Keep edits made after the dialog.
  const nativeLeave = new Map<string, Save['write']>();
  async function flushForNativeLeave() {
    if (mounted) return flushAll();
    nativeLeave.clear();
    // The main process can time out before a PUT resolves.
    for (const [key, save] of pending) nativeLeave.set(key, save.write);
    return flushAll();
  }

  function nativePageHide() {
    if (mounted) return;
    for (const [key, save] of pending) {
      if (nativeLeave.get(key) === save.write) save.retireDraft?.(true);
    }
    nativeLeave.clear();
  }

  function beforeUnload(event: BeforeUnloadEvent) {
    if (!pending.size) return;
    // Browsers cannot await a PUT in beforeunload. Protect unacknowledged
    // edits with the native prompt while starting any debounced writes.
    // Electron already flushed before its native dialog. A second PUT here
    // could save the very version the user just elected to discard.
    if (!getHost().available(nativeCanvasFlush)) void flushAll();
    event.preventDefault();
    event.returnValue = true;
  }

  return {
    enqueue, flush, flushAll, canLeave, beforeUnload, flushForNativeLeave, nativePageHide,
    async dispose() {
      // The shell awaits unmount. Drain the final edits before disconnecting
      // the transport, and never let a retry reach a later mount.
      if (await flushAll()) return;
      for (const save of pending.values()) clearTimeout(save.timer);
      throw new Error('Failed to save canvas changes before unmount');
    },
    hasUnsavedChanges: (key?: string) => key === undefined ? pending.size > 0 : pending.has(key),
    status: () => {
      for (const save of pending.values()) if (save.failures) return 'error';
      return pending.size ? 'syncing' : 'synced';
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  } as const;
}

// Shared with embedded hosts. Subscribe and re-read hasUnsavedChanges on change.
export const canvasSaves = createCanvasSaves();
export const { hasUnsavedChanges, subscribe: subscribeCanvasSaves, flushAll: flushCanvasSaves } = canvasSaves;
