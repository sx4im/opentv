import { randomUUID } from 'node:crypto';
import type { MacLocation } from './macInstall.ts';
import { readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createDesktopTracker, releaseVersion } from './desktopTracking.ts';
import { getUiClickSpec, getUiViewSpec } from '../../shared/tracking-registry.ts';

export type UpdateTrigger = 'startup' | 'scheduled' | 'manual';
const categories = [
  'network', 'checksum', 'signature', 'disk', 'other', 'not_applied',
  // Ready notifications only. Never forward Electron's raw failure text.
  'notification_disabled', 'platform_unavailable', 'dropped',
] as const;
export type UpdateErrorCategory = typeof categories[number];
type Check = { install_location?: MacLocation; trigger: UpdateTrigger; metadata_only: boolean };
type Install = { target: string; mode: 'quit' | 'restart' };
type Failure = { outcome: 'failure'; error_category: UpdateErrorCategory };
type Prompt = { target: string; prompt: 'restart' | 'release' | 'notification' | 'banner' | 'settings' };
export type UpdateEvent =
  | ({ type: 'check_started' } & Check)
  | ({ type: 'check_finished'; target?: string } & Check & ({ outcome: 'current' | 'available' } | Failure))
  | { type: 'download_started'; target?: string }
  | ({ type: 'download_finished'; target?: string; duration_ms: number; differential: boolean; transferred_bytes?: number; total_bytes?: number } & ({ outcome: 'success' } | Failure))
  | ({ type: 'prompt_shown' } & Prompt)
  | ({ type: 'prompt_choice'; choice: 'restart_install' | 'later' | 'open_download' | 'skip_version' } & Prompt)
  | ({ type: 'prompt_failed'; action: 'show' | 'open' | 'skip' } & Prompt & Failure)
  | { type: 'install_skipped'; target?: string; reason: 'offline' | 'withdrawn' | 'location'; install_location?: MacLocation }
  | ({ type: 'install_started' } & Install)
  | ({ type: 'install_finished' } & Install & ({ outcome: 'success' } | Failure));

// Multiple initializations sharing an SDK queue must not enqueue the same
// on-disk observations again while that queue is draining.
const sending = new WeakMap<object, string>();

// A shared SDK queue may remain pending after this specific event reached
// the collector. Reuse each event's UUID on replay for server deduplication.
function eventUuid(value?: unknown) {
  return typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value)
    ? value : randomUUID();
}

export function createUpdateTracking(
  appRoot: string, userData: string, version: string,
  tracker = createDesktopTracker(appRoot, version), channel: 'stable' | 'test' = 'stable',
) {
  const receipts = path.join(userData, 'pending-update-results.json');
  const marker = path.join(userData, 'pending-update.json');
  const updateVersion = (value?: string) => channel === 'test' && typeof value === 'string' &&
    /^v?\d{1,9}\.\d{1,9}\.\d{1,9}-test\.\d{1,9}$/.test(value) ? value.replace(/^v/, '') : releaseVersion(value);
  const current = updateVersion(version);
  let checkStart: number | undefined;
  let install: { target: string; mode: Install['mode']; from: string; startedAt: number; startId: string; finishId: string; retryStart?: boolean } | undefined;
  let downloaded: { target: string; at: number } | undefined;

  function capture(event: UpdateEvent, from = current, startedAt = install?.startedAt, observed = current, observedAt = Date.now(), eventUuid?: string) {
    if (event.type === 'check_started') checkStart = performance.now();
    const target = updateVersion('target' in event ? event.target : undefined);
    const common = {
      current_version: observed ?? 'unknown', target_version: target ?? 'unknown',
      platform: process.platform, arch: process.arch, update_source: channel, release_channel: channel,
    };
    const ctx = { surface: 'desktop', eventUuid } as const;
    if (event.type === 'prompt_shown' || event.type === 'prompt_choice') {
      const area = 'desktop_update';
      const element = 'prompt';
      const ui = { ...common, page: 'other', area, element, prompt_kind: event.prompt };
      if (event.type === 'prompt_shown') {
        tracker.capture('element_viewed', { ...ui, ui_tier: getUiViewSpec(area, element).tier }, ctx);
      } else {
        tracker.capture('element_clicked', {
          ...ui, ui_tier: getUiClickSpec(area, element).tier, option_value: event.choice,
          nav_target: event.choice === 'open_download' ? 'external' : 'none',
        }, ctx);
      }
      return;
    }
    tracker.capture('desktop_update_' + event.type, {
      ...common,
      ...(event.type === 'check_finished' && checkStart !== undefined &&
        { duration_ms: Math.max(0, Math.round(performance.now() - checkStart)) }),
      ...(event.type === 'install_finished' && {
        from_version: from ?? 'unknown',
        ...(startedAt !== undefined && { duration_ms: Math.max(0, observedAt - startedAt) }),
      }),
      ...('install_location' in event && { install_location: event.install_location }),
      ...(event.type === 'install_skipped' && { reason: event.reason }),
      ...(event.type === 'install_started' && downloaded && downloaded.target === target &&
        { time_since_download_ms: Math.max(0, Math.round(performance.now() - downloaded.at)) }),
      ...('trigger' in event && { trigger: event.trigger, metadata_only: event.metadata_only }),
      ...('mode' in event && { install_mode: event.mode }),
      ...('outcome' in event && { outcome: event.outcome }),
      ...('error_category' in event && { error_category: event.error_category }),
      ...(event.type === 'download_finished' && {
        duration_ms: event.duration_ms, differential: event.differential,
        ...(Number.isSafeInteger(event.transferred_bytes) && event.transferred_bytes! >= 0 && { transferred_bytes: event.transferred_bytes }),
        ...(Number.isSafeInteger(event.total_bytes) && event.total_bytes! >= 0 && { total_bytes: event.total_bytes }),
      }),
      ...(event.type === 'prompt_failed' && { prompt_kind: event.prompt, action: event.action }),
    }, ctx);
  }

  function save(value: object, file = marker) {
    try {
      const temp = file + '.tmp';
      writeFileSync(temp, JSON.stringify(value), { mode: 0o600 });
      renameSync(temp, file);
      return true;
    } catch {
      // fail-open: keep the previous marker if the profile is read-only.
      return false;
    }
  }

  function remove(file = marker) {
    try {
      unlinkSync(file);
    } catch { /* fail-open: there may be no pending install. */ }
  }

  function report(event: UpdateEvent) {
    if (event.type === 'download_finished' && event.outcome === 'success' && event.target && tracker.isActive()) {
      downloaded = { target: updateVersion(event.target) ?? '', at: performance.now() };
    }
    if (event.type === 'install_started') {
      const target = updateVersion(event.target);
      install = target && tracker.isActive()
        ? { target, mode: event.mode, from: current ?? 'unknown', startedAt: Date.now(), startId: randomUUID(), finishId: randomUUID() } : undefined;
      if (install) save(install);
      else remove();
    }
    if (event.type === 'install_finished') {
      // An NSIS error inside the synchronous quit hook has to wait until next launch.
      if (event.mode === 'quit' && event.outcome === 'failure' && install && tracker.isActive()) {
        save({ ...install, observedAt: Date.now(), error_category: event.error_category });
        return;
      }
      if (install && install.target === updateVersion(event.target) && install.mode === event.mode) {
        if (event.outcome === 'failure' && tracker.isActive()) {
          const observedAt = Date.now();
          const { finishId } = install;
          backlog.push({ ...install, observed: current, observedAt, finishId, error_category: event.error_category });
          persistResults();
          capture(event, current, install.startedAt, current, observedAt, finishId);
          install = undefined;
          return;
        }
        remove();
      }
    }
    if (event.type === 'install_started' && install) {
      capture(event, current, install.startedAt, current, install.startedAt, install.startId);
    } else capture(event);
    if (event.type === 'install_finished') install = undefined;
  }

  // The SDK can return pending (for example during retry backoff). Only
  // extend shutdown for an actual install. Never wait forever on a proxy.
  async function drain() {
    const result = await tracker.flush(3000);
    return result?.status === 'pending' && tracker.isActive() ? tracker.flush(1500) : result;
  }

  // Consume the old marker once. Pin the first-launch outcome if the collector
  // is offline so a later manual upgrade cannot turn a failure into a success.
  function read(file: string) {
    try {
      const data = readFileSync(file, 'utf8');
      return JSON.parse(data);
    } catch {
      // fail-open: a missing or malformed marker does not affect startup.
      return undefined;
    }
  }

  const inFlight = sending.get(tracker) === receipts;
  const saved = inFlight ? undefined : read(receipts);
  const backlog: object[] = [];
  const attempts = Array.isArray(saved) ? saved.slice(-8) : [];
  const pendingInstall = read(marker);
  const submit: (() => void)[] = [];
  // A crash can leave the same attempt in both files.
  if (!pendingInstall?.startId || !attempts.some(item => item?.startId === pendingInstall.startId)) attempts.push(pendingInstall);
  for (const pending of attempts) {
    if (!pending || typeof pending !== 'object') continue;
    const target = updateVersion(pending.target);
    const mode = pending.mode;
    const from = updateVersion(pending.from) ?? 'unknown';
    const startedAt = Number.isSafeInteger(pending.startedAt) && pending.startedAt > 0 ? pending.startedAt : undefined;
    const category = categories.find(value => value === pending.error_category);
    const observedAt = Number.isSafeInteger(pending.observedAt) && pending.observedAt > 0 ? pending.observedAt : Date.now();
    const observed = pending.observed === undefined ? current : updateVersion(pending.observed);
    if (tracker.isActive() && target && (mode === 'restart' || mode === 'quit') &&
        (category || (pending.error_category === undefined && observed))) {
      const retryStart = pending.retryStart === true && from !== 'unknown';
      const startId = eventUuid(pending.startId);
      const finishId = eventUuid(pending.finishId);
      const error = category ?? (target !== observed ? 'not_applied' : undefined);
      submit.push(() => {
        if (retryStart) capture({ type: 'install_started', mode, target }, from, startedAt, from, startedAt, startId);
        capture(error
          ? { type: 'install_finished', mode, target, outcome: 'failure', error_category: error }
          : { type: 'install_finished', mode, target, outcome: 'success' }, from, startedAt, observed, observedAt, finishId);
      });
      backlog.push({ target, mode, from, startedAt, observed, observedAt, retryStart, startId, finishId, error_category: error });
    }
  }

  // Keep completed observations separate from the next install attempt.
  let fallback: string | undefined;
  function persistResults() {
    if (save(backlog.slice(-8), receipts)) remove();
    else if (read(marker)) {
      // Pin the observed outcome in the original marker when possible. Match
      // its exact contents on acknowledgement in case a new attempt started.
      save(backlog.at(-1)!);
      fallback = JSON.stringify(read(marker));
    }
  }
  function clearReceipts() {
    if (fallback && JSON.stringify(read(marker)) === fallback) remove();
    fallback = undefined;
    backlog.length = 0;
    remove(receipts);
  }
  let confirming: Promise<void> | undefined;
  if (backlog.length) {
    // Commit the observed version and time before discarding the original
    // attempt. A crash or a null SDK result must not lose the observation.
    persistResults();
    sending.set(tracker, receipts);
    for (const send of submit) send();
    confirming = drain().then(result => {
      if (result?.status === 'confirmed' || !tracker.isActive()) clearReceipts();
      sending.delete(tracker);
    });
  } else {
    if (pendingInstall) remove();
    if (saved) remove(receipts);
  }

  async function flush() {
    await confirming;
    if (!tracker.isActive()) {
      if (install) remove();
      if (backlog.length) clearReceipts();
      return;
    }
    const result = await (install ? drain() : tracker.flush(1000));
    const active = tracker.isActive();
    if (backlog.length && (result?.status === 'confirmed' || !active)) clearReceipts();
    if (install && !active) remove();
    else if (install && (!result || result.status === 'pending')) {
      install.retryStart = true;
      save(install);
    }
    return result;
  }

  return { report, flush };
}
