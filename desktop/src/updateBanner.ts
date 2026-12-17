import { readFileSync, writeFileSync } from 'node:fs';
import type { UpdateEvent } from './updateTracking.ts';

// Shared with the preload bridge and the renderer. `dismissed` hides the
// in-app notice only. Settings keeps offering the restart.
export interface UpdateReadyState { version: string; dismissed: boolean; exhausted?: true }
export type UpdateBannerSource = 'banner' | 'settings';

const snoozeMs = 24 * 60 * 60 * 1000;
// Total exposures per version, across launches. Settings remains afterwards.
export const reminderLimit = 3;

interface Options {
  send: (state: UpdateReadyState | null) => void;
  report: (event: UpdateEvent) => void;
  // A JSON file holding only the latest staged version and its exposure count.
  store?: string;
  now?: () => number;
  // Timers pause while a Mac sleeps. Callers also refresh on focus and resume.
  setTimer?: (run: () => void, ms: number) => unknown;
  clearTimer?: (timer: unknown) => void;
}

function readCount(store: string | undefined) {
  try {
    const { version, count } = JSON.parse(readFileSync(store!, 'utf8'));
    if (typeof version === 'string' && version.length <= 64 && Number.isSafeInteger(count) && count > 0) return { version, count };
  } catch { /* fail-open: no readable counter means a fresh reminder budget. */ }
}

export function createUpdateBanner({
  send, report, store, now = () => Date.now(),
  setTimer = (run, ms) => setTimeout(run, ms).unref(),
  clearTimer = timer => clearTimeout(timer as ReturnType<typeof setTimeout>),
}: Options) {
  let ready: string | undefined;
  // Later applies to one version for 24 hours or until the next launch.
  let snoozed: { version: string; until: number } | undefined;
  // The version whose current period of visibility was already counted.
  let announced: string | undefined;
  let shownCount = readCount(store);
  let published = 'null';
  let timer: unknown;

  const exhausted = (version: string) => shownCount?.version === version && shownCount.count >= reminderLimit;

  function state(): UpdateReadyState | null {
    if (!ready) return null;
    const dismissed = (snoozed?.version === ready && now() < snoozed.until) || (exhausted(ready) && announced !== ready);
    return { version: ready, dismissed, ...(dismissed && exhausted(ready) && { exhausted: true as const }) };
  }

  function publish() {
    if (!ready || (snoozed?.version === ready && now() < snoozed.until)) announced = undefined;
    const current = state();
    clearTimer(timer);
    timer = undefined;
    if (current?.dismissed && snoozed && !exhausted(current.version)) {
      // Clamp to the snooze length. A clock set back by weeks would otherwise
      // overflow setTimeout, which Node turns into a 1 ms busy loop.
      timer = setTimer(publish, Math.min(snoozeMs, Math.max(0, snoozed.until - now())));
    }
    const next = JSON.stringify(current);
    if (next === published) return;
    published = next;
    send(current);
  }

  return {
    state,
    // Called with the staged version, or undefined when it is withdrawn,
    // replaced, fails verification or a minimum version takes over.
    sync(version: string | undefined) {
      ready = version;
      publish();
    },
    refresh: publish,
    // Each period of visibility counts one exposure, not each renderer paint.
    shown(version: string) {
      const current = state();
      if (!current || current.dismissed || current.version !== version || announced === version) return;
      announced = version;
      shownCount = { version, count: shownCount?.version === version ? shownCount.count + 1 : 1 };
      try {
        if (store) writeFileSync(store, JSON.stringify(shownCount), { mode: 0o600 });
      } catch { /* fail-open: use the in-memory count for this launch. */ }
      report({ type: 'prompt_shown', target: version, prompt: 'banner' });
    },
    later(version: string) {
      const current = state();
      if (!current || (current.dismissed && !current.exhausted) || current.version !== version) return;
      snoozed = { version, until: now() + snoozeMs };
      report({ type: 'prompt_choice', target: version, prompt: 'banner', choice: 'later' });
      publish();
    },
    // Returns whether the caller may start the existing restart path.
    restart(version: string, source: UpdateBannerSource) {
      if (state()?.version !== version) return false;
      report({ type: 'prompt_choice', target: version, prompt: source, choice: 'restart_install' });
      return true;
    },
    dispose() {
      clearTimer(timer);
      timer = undefined;
    },
  };
}

export type UpdateBanner = ReturnType<typeof createUpdateBanner>;
