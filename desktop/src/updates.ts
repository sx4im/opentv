import type { UpdateStatus } from '../../shared/update-status.ts';
import type { MacLocation } from './macInstall.ts';
import type { AppUpdater, Logger } from 'electron-updater';
import { manualInstaller, requiresUpdate, type UpdateChannel } from './updatePolicy.ts';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { classifyTrackingError } from '../../shared/tracking-config.ts';
import type { UpdateErrorCategory, UpdateEvent, UpdateTrigger } from './updateTracking.ts';
import { notificationErrorCategory } from './notificationErrors.ts';

export { notificationErrorCategory };

type Report = (event: UpdateEvent) => void;

export function updateErrorCategory(error: unknown): Extract<UpdateStatus, { failure: string }>['failure'] {
  const { code, message, statusCode } = (error ?? {}) as NodeJS.ErrnoException & { statusCode?: number };
  const detail = `${code ?? ''} ${typeof error === 'string' ? error : message ?? ''}`;
  if (/checksum|sha(?:2|256|512).*mismatch|digest mismatch/i.test(detail)) return 'checksum';
  if (/signature|code ?sign|not signed|unsigned|signed incorrectly/i.test(detail)) return 'signature';
  if (/\b(ENOSPC|EDQUOT|EACCES|EPERM|EROFS|EIO)\b|no space|disk full|out of space/i.test(detail)) return 'disk';
  if (statusCode || /ECONN|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|ENET|EHOST|ERR_(?:PROXY|INTERNET|TUNNEL|CONNECTION|NETWORK|NAME_NOT_RESOLVED)|net::ERR_|offline|http error|socket hang up/i.test(detail)) return 'network';
  return ['network', 'timeout'].includes(classifyTrackingError(error)) ? 'network' : 'other';
}

function failure(error?: unknown) {
  return { outcome: 'failure', error_category: updateErrorCategory(error) } as const;
}

export type Updater = Pick<AppUpdater, 'logger' | 'allowDowngrade' | 'autoDownload' | 'autoInstallOnAppQuit' | 'disableWebInstaller' |
  'allowPrerelease' | 'isUpdateSupported' | 'setFeedURL' | 'once' | 'on' | 'checkForUpdates' | 'quitAndInstall'>;

interface InstallTracking {
  beforeRestart?: (version: string) => void;
  report: Report;
  flush: () => Promise<unknown> | undefined;
  staged: () => { updater: Updater; target: string } | undefined;
}

type QuitGuard = () => Promise<boolean>;

type InstallPreparation =
  | { status: 'ready' | 'withdrawn' | 'move' | 'cancelled' }
  | { status: 'offline' | 'failed'; error: unknown };

export function createShutdown(
  stop: () => Promise<void>, quit: (automatic?: ReturnType<InstallTracking['staged']> | null) => void, showInstallError: (reason?: InstallPreparation['status']) => void, tracking?: InstallTracking,
  prepareInstall?: (mode: 'quit' | 'restart', beforeNative?: QuitGuard) => Promise<InstallPreparation>,
) {
  let quitRequested = false;
  let state: 'running' | 'stopping' | 'stopped' = 'running';

  async function shutdown(restart?: Updater, version?: string, canQuit?: QuitGuard) {
    if (state !== 'running') return;
    state = 'stopping';
    quitRequested = false;
    const mode = restart ? 'restart' : 'quit';
    let failed = false;
    let prepared = !prepareInstall;
    let committed = false;
    const fail = async (error: unknown) => {
      if (failed) return;
      failed = true;
      state = 'stopped';
      if (restart) {
        // NSIS also listens for normal quit. A failed restart must not install.
        restart.autoInstallOnAppQuit = false;
        if (version) tracking?.report({ type: 'install_finished', target: version, mode, ...failure(error) });
        const flushed = tracking?.flush();
        showInstallError();
        await flushed;
      }
      quit();
    };
    try {
      if (prepareInstall) {
        const target = version ?? tracking?.staged()?.target;
        // Squirrel cannot undo a native handoff. For automatic Mac quits,
        // check for new work after the feed refresh and stop the service
        // before native verification can stage a ZIP.
        const result = await prepareInstall(mode, canQuit && (async () => {
          if (!await canQuit()) return false;
          committed = true; // Stopping aborts supervision even if cleanup rejects.
          await stop();
          return true;
        }));
        if (canQuit && !committed && !quitRequested) {
          state = 'running';
          return;
        }
        prepared = result.status === 'ready';
        if (!prepared) {
          if (target && 'error' in result && (restart || result.status !== 'offline')) {
            tracking?.report({ type: 'install_finished', target, mode, ...failure(result.error) });
          }
          if (restart) {
            restart.autoInstallOnAppQuit = false;
            state = 'running';
            showInstallError(result.status);
            return;
          }
        }
      }
      if (!committed) await stop();
      // A download can finish during shutdown. Use the pinned version, never
      // the metadata from a later scheduled check.
      const staged = restart || !prepared ? undefined : tracking?.staged();
      const target = version ?? staged?.target;
      if (target) tracking?.report({ type: 'install_started', target, mode });
      if (tracking) await tracking.flush();

      // Allow the final before-quit from Electron or Squirrel through.
      state = 'stopped';
      if (!restart) {
        if (staged) {
          // The native quit hook runs too late to await a network flush.
          staged.updater.once('error', error => tracking?.report({
            type: 'install_finished', target: staged.target, mode: 'quit', ...failure(error),
          }));
        }
        if (committed) return quit(staged ?? null);
        return quit();
      }

      // Squirrel can report an error after quitAndInstall returns.
      restart.on('error', fail);
      // NSIS needs silent mode plus explicit relaunch. Squirrel ignores both arguments.
      if (version) tracking?.beforeRestart?.(version);
      restart.quitAndInstall(true, true);
    } catch (error) {
      await fail(error);
    }
  }

  return {
    get active() { return state !== 'running'; },
    quit: (canQuit?: QuitGuard) => shutdown(undefined, undefined, canQuit),
    beforeQuit(event: { preventDefault(): void }) {
      if (state === 'stopped') return;
      event.preventDefault();
      if (state === 'stopping') quitRequested = true;
      void shutdown();
    },
    restartAndInstall: (updater: Updater, version: string) => shutdown(updater, version),
  };
}

function displayVersion(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > 64) return;
  return /^v?\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?(?:\+[a-zA-Z0-9.-]+)?$/.test(value) ? value : undefined;
}

type UpdateNotice = 'move' | 'development' | 'unsupported' | 'current' | 'failed' | 'download' | 'open';

interface UpdateOptions {
  logger?: Logger;
  notify: (notice: UpdateNotice) => Promise<void>;
  packaged: boolean;
  channel?: UpdateChannel;
  currentVersion?: string;
  invalidated?: () => void;
  // The staged version or the minimum-version requirement changed.
  changed?: () => void;
  required?: (version: string, ready: boolean, url: string, move?: boolean) => Promise<'retry' | 'wait' | 'quit' | 'restart' | undefined>;
  userData: string;
  report?: Report;
  promptRelease: (version: string, shown: () => void) => Promise<'open' | 'skip' | 'later' | undefined>;
  openExternal: (url: string) => Promise<void>;
  nativeMacUpdater: NodeJS.EventEmitter & { checkForUpdates?: () => void };
  showReady: (version: string, restart: () => void, shown: () => void, failed: (error?: unknown) => void) => void | Promise<void>;
  confirmRestart: (version: string, shown: () => void) => Promise<boolean | undefined>;
  restartAndInstall: (updater: Updater, version: string) => Promise<void>;
  platform?: NodeJS.Platform;
  arch?: NodeJS.Architecture;
  env?: NodeJS.ProcessEnv;
  status?: (state: UpdateStatus) => void;
  macLocation?: () => Promise<MacLocation>;
  random?: () => number;
  signed?: () => Promise<boolean>;
  load?: () => Promise<Updater>;
}

export function createDesktopUpdates({
  packaged, channel = 'stable', currentVersion = '', invalidated, changed, required, userData, promptRelease, openExternal, confirmRestart, restartAndInstall, notify,
  showReady, nativeMacUpdater, report, logger, macLocation, status, random = Math.random,
  platform = process.platform, arch = process.arch, env = process.env, signed = async () => (await import('./macInstall.ts')).hasDeveloperId(),
  load = async () => (await import('./updateDownloads.ts')).loadUpdater(platform, env, channel),
}: UpdateOptions) {
  let developerId: Promise<boolean> | undefined;
  let startup: ReturnType<typeof setTimeout> | undefined;
  let updater: Updater | undefined;
  let pending: Promise<void> | undefined;
  let manual = false;
  let downloaded: string | undefined;
  let payloads: string | undefined;

  let differential = false;
  let transferred: number | undefined;
  let total: number | undefined;
  let closing = false;
  let mandatoryTarget: string | undefined;
  const prompted = new Set<string>();
  const enabled = packaged && channel !== 'none';
  const installer = manualInstaller(channel, platform, arch);
  let retry: ReturnType<typeof setTimeout> | undefined;

  function payloadIdentity(info: { files?: { url: string; sha512: string }[] }) {
    return JSON.stringify(info.files?.map(file => [file.url, file.sha512]));
  }

  function invalidate() {
    if (updater) updater.autoInstallOnAppQuit = false;
    downloaded = undefined;
    payloads = undefined;
    invalidated?.();
    changed?.();
  }

  // Never hand a ZIP to ShipIt until shutdown. Once Squirrel has staged it,
  // changing autoInstallOnAppQuit cannot withdraw it. NSIS consults this flag
  // from its quit hook, so disarm it while refreshing the feed.
  async function prepareInstall(mode: 'quit' | 'restart' = 'restart', beforeNative?: QuitGuard): Promise<InstallPreparation> {
    closing = true;
    const ready = updater;
    let armed = false;
    let cancelled = false;
    let offline = false;
    let reason: 'withdrawn' | 'location' | 'offline' | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      if (!ready) return { status: 'withdrawn' };
      ready.autoInstallOnAppQuit = false;
      ready.autoDownload = false;
      ready.allowDowngrade = false;
      if (!downloaded) return { status: 'withdrawn' };
      const fresh = await Promise.race([
        ready.checkForUpdates(),
        new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), 3000).unref(); }),
      ]);
      if (!fresh) {
        offline = true;
        reason = 'offline';
        return { status: 'offline', error: new Error('Update check offline') };
      }
      if (!fresh.isUpdateAvailable || fresh.updateInfo.version !== downloaded || payloadIdentity(fresh.updateInfo) !== payloads) {
        reason = 'withdrawn';
        return { status: 'withdrawn' };
      }
      if (platform === 'darwin') {
        const location = await macLocation?.();
        if (location && location !== 'applications') {
          reason = 'location';
          return { status: 'move' };
        }
        const { verifyMacUpdate } = await import('./macInstall.ts');
        if (beforeNative && !await beforeNative()) {
          cancelled = true;
          return { status: 'cancelled' };
        }
        if (!await verifyMacUpdate(nativeMacUpdater)) {
          reason = 'withdrawn';
          return { status: 'withdrawn' };
        }
      }
      ready.autoInstallOnAppQuit = true;
      armed = true;
      return { status: 'ready' };
    } catch (error) {
      offline = updateErrorCategory(error) === 'network';
      if (offline) reason = 'offline';
      return { status: offline ? 'offline' : 'failed', error };
    } finally {
      clearTimeout(timer);
      if (!armed) {
        if (mode === 'restart' || beforeNative) closing = false;
        if (reason) report?.({ type: 'install_skipped', target: downloaded, reason });
        if (downloaded && !offline && !cancelled) invalidate();
      }
    }
  }

  // A plain relaunch keeps a downloaded update for a later quit. Stop further
  // checks and disarm the NSIS quit hook now, even for a download that is still
  // in progress and finishes during shutdown, so no installer races app.relaunch().
  function prepareRelaunch() {
    closing = true;
    if (updater) updater.autoInstallOnAppQuit = false;
  }

  async function enforce(target: string, move = false) {
    if (!required || closing) return;
    const choice = move ? await required(target, false, installer, true) : await required(target, downloaded === target, installer);
    if (choice === 'quit' || !choice || closing) return;
    if (choice === 'restart' && updater && downloaded === target) await restartAndInstall(updater, target);
    // End this check before retrying. A cancelled canvas save or an aborted
    // install must leave the updater usable and the requirement in force.
    if (!closing && mandatoryTarget) {
      retry = setTimeout(() => { void check('scheduled'); }, choice === 'retry' ? 1000 : 30_000);
      retry.unref();
    }
  }

  async function offerRestart(ready: Updater, target: string) {
    const prompt = { target, prompt: 'restart' } as const;
    let restart;
    try {
      restart = await confirmRestart(target, () => report?.({ type: 'prompt_shown', ...prompt }));
    } catch (error) {
      report?.({ type: 'prompt_failed', ...prompt, action: 'show', ...failure(error) });
      return 'failed' as const;
    }
    if (restart === undefined) return;
    report?.({ type: 'prompt_choice', ...prompt, choice: restart ? 'restart_install' : 'later' });
    if (restart) await restartAndInstall(ready, target);
  }

  async function notifyReady(ready: Updater, target: string) {
    const prompt = { target, prompt: 'notification' } as const;
    let clicked = false;
    const restart = () => {
      if (clicked || closing || downloaded !== target) return;
      clicked = true;
      report?.({ type: 'prompt_choice', ...prompt, choice: 'restart_install' });
      void restartAndInstall(ready, target);
    };
    const failed = (error?: unknown) => report?.({
      type: 'prompt_failed', ...prompt, action: 'show', outcome: 'failure', error_category: notificationErrorCategory(error),
    });
    try {
      await showReady(target, restart, () => report?.({ type: 'prompt_shown', ...prompt }), failed);
    } catch (error) {
      failed(error);
    }
  }

  async function run(trigger: UpdateTrigger): Promise<UpdateNotice | void | 'refresh'> {
    if (!enabled) return 'development';
    const portable = platform === 'win32' && Boolean(env.PORTABLE_EXECUTABLE_FILE || env.PORTABLE_EXECUTABLE_DIR);
    const canInstall = (platform === 'darwin' && await (developerId ??= signed())) || (platform === 'win32' && !portable);
    if (!canInstall && !portable && !(platform === 'linux' && env.APPIMAGE)) return 'unsupported';

    const location = platform === 'darwin' ? await macLocation?.() : undefined;
    // An unsupported location blocks the payload, never the minimum-version policy.
    const blocked = location && location !== 'applications';
    if (blocked && downloaded) invalidate();
    const check = { trigger, ...(location && { install_location: location }), metadata_only: !canInstall || Boolean(blocked || downloaded) };
    report?.({ type: 'check_started', ...check });
    let result;
    try {
      if (!updater) {
        const { restrictDownloads, observeDownloadMode } = await import('./updateDownloads.ts');
        updater = await load();
        if (logger) updater.logger = logger;
        updater.on('error', () => {});
        updater.allowPrerelease = channel === 'test';
        updater.on('download-progress', progress => {
          transferred = progress.transferred;
          total = progress.total;
          if (Number.isFinite(progress.percent)) status?.({ percent: Math.max(0, Math.min(100, Math.floor(progress.percent))) });
        });
        if (canInstall) restrictDownloads(updater, platform, arch, displayVersion);
        if (canInstall && updater.logger && report) {
          updater.logger = observeDownloadMode(updater.logger, value => {
            differential = value;
            if (!value) {
              transferred = total = undefined;
              status?.({ percent: 0 });
            }
          });
        }
      }
      if (closing) return;
      // NSIS registers its exit hook during download. Mac remains unarmed.
      updater.autoInstallOnAppQuit = !check.metadata_only && platform === 'win32';
      transferred = total = undefined;
      differential = false;
      // Channel changes in electron-updater can re-enable downgrades.
      updater.allowDowngrade = false;
      updater.autoDownload = !check.metadata_only;
      result = await updater.checkForUpdates();
    } catch (error) {
      if (updater && !downloaded) updater.autoInstallOnAppQuit = false;
      status?.({ failure: updateErrorCategory(error) });
      report?.({ type: 'check_finished', ...check, ...failure(error) });
      if (mandatoryTarget) return enforce(mandatoryTarget, blocked);
      return 'failed';
    }
    const version = displayVersion(result?.updateInfo?.version);
    const checked = { type: 'check_finished', ...check, target: version } as const;
    if (!result || (result.isUpdateAvailable && !version)) {
      status?.({ failure: 'other' });
      report?.({ ...checked, ...failure() });
    } else {
      report?.({ ...checked, outcome: result.isUpdateAvailable ? 'available' : 'current' });
    }
    if (closing) return;
    if (!result?.isUpdateAvailable) updater.autoInstallOnAppQuit = false;
    if (downloaded && result && (!result.isUpdateAvailable || downloaded !== version || payloadIdentity(result.updateInfo) !== payloads)) {
      invalidate();
      if (result.isUpdateAvailable && version) return 'refresh';
    }
    if (result && version) {
      const floor = (result.updateInfo as { minVersion?: unknown }).minVersion;
      const previous = mandatoryTarget;
      mandatoryTarget = requiresUpdate(currentVersion, version, floor)
        ? (result.isUpdateAvailable ? version : String(floor)) : undefined;
      if (previous !== mandatoryTarget) changed?.();
    }
    if (blocked) {
      if (result?.isUpdateAvailable && version) {
        report?.({ type: 'install_skipped', target: version, reason: 'location', install_location: location });
      }
      if (mandatoryTarget) return enforce(mandatoryTarget, true);
      if (!result || (result.isUpdateAvailable && !version)) return 'failed';
      return result.isUpdateAvailable ? 'move' : 'current';
    }
    if (downloaded) return mandatoryTarget ? enforce(mandatoryTarget) : manual ? offerRestart(updater, downloaded) : undefined;
    if (mandatoryTarget && !result?.isUpdateAvailable) return enforce(mandatoryTarget);
    if (!result) return 'failed';
    if (!result.isUpdateAvailable) return 'current';
    if (canInstall) {
      const start = performance.now();
      const metrics = () => ({
        type: 'download_finished', target: version, duration_ms: Math.round(performance.now() - start), differential,
        transferred_bytes: transferred, total_bytes: total,
      } as const);
      try {
        report?.({ type: 'download_started', target: version });
        if (!result.downloadPromise) throw new Error('Missing download');
        status?.({ percent: 0 });
        await result.downloadPromise;
        status?.(null);
        report?.({ ...metrics(), outcome: 'success' });
        if (closing) return;
        downloaded = version;
        payloads = payloadIdentity(result.updateInfo);
        changed?.();
      } catch (error) {
        updater.autoInstallOnAppQuit = false;
        status?.({ failure: updateErrorCategory(error) });
        report?.({ ...metrics(), ...failure(error) });
        return mandatoryTarget ? enforce(mandatoryTarget) : 'download';
      }
    }
    if (mandatoryTarget) return enforce(mandatoryTarget);
    if (!version) return 'failed';
    if (canInstall) {
      if (manual) return offerRestart(updater, version);
      return notifyReady(updater, version);
    }

    if (!manual && prompted.has(version)) return;
    const prompt = { target: version, prompt: 'release' } as const;
    const shown = () => report?.({ type: 'prompt_shown', ...prompt });
    let action: 'show' | 'open' | 'skip' = 'show';
    try {
      const file = path.join(userData, 'skipped-release.txt');
      const skipped = await readFile(file, 'utf8').catch(() => '');
      if (!manual && skipped === version) return;
      const choice = await promptRelease(version, shown);
      if (!choice) return;
      prompted.add(version);
      report?.({ type: 'prompt_choice', ...prompt,
        choice: choice === 'skip' ? 'skip_version' : choice === 'open' ? 'open_download' : 'later' });
      if (choice === 'later') return;
      action = choice;
      if (choice === 'skip') await writeFile(file, version, 'utf8');
      if (choice === 'open') await openExternal(installer);
    } catch (error) {
      report?.({ type: 'prompt_failed', ...prompt, action, ...failure(error) });
      return action === 'open' ? 'open' : 'failed';
    }
  }

  function check(source: UpdateTrigger) {
    // A click can join a background check, including its download and prompt.
    clearTimeout(startup);
    if (source === 'manual') manual = true;
    if (pending) return pending;
    clearTimeout(retry);
    status?.(null);
    pending = run(source)
      .then(async result => {
        // One metadata-only check can invalidate an older download. The
        // second check runs without a staged package and can fetch the new one.
        if (result === 'refresh') result = await run(source);
        return result === 'refresh' ? 'failed' as const : result;
      })
      .catch(() => 'failed' as const)
      .then(notice => {
        if (notice === 'move' && source === 'startup') return notify(notice);
        if (manual && notice) return notify(notice);
      })
      .finally(() => {
        pending = undefined;
        manual = false;
      });
    return pending;
  }

  function start(monitor: Pick<typeof import('electron').powerMonitor, 'on' | 'removeListener'>) {
    if (!enabled) return () => {};
    startup = setTimeout(() => { void check('startup').catch(() => {}); }, 12_000);
    const recheck = () => { void check('scheduled').catch(() => {}); };
    const schedule = (): ReturnType<typeof setTimeout> => setTimeout(() => {
      interval = schedule();
      recheck();
    }, (240 + (random() - 0.5) * 30) * 60_000);
    let interval = schedule();
    let wake: ReturnType<typeof setTimeout> | undefined;
    const resume = () => {
      clearTimeout(wake);
      wake = setTimeout(recheck, 30_000);
    };
    monitor.on('resume', resume);
    return () => {
      clearTimeout(startup);
      clearTimeout(interval);
      clearTimeout(retry);
      clearTimeout(wake);
      monitor.removeListener('resume', resume);
    };
  }

  return {
    check, start, prepareInstall, prepareRelaunch,
    get mandatory() { return Boolean(mandatoryTarget); },
    get manual() { return manual; },
    get staged() {
      return downloaded && updater ? { target: downloaded, updater } : undefined;
    },
  };
}
