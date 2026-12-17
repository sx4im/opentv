import type { UpdateStatus } from '../../shared/update-status.ts';
import type { MacLocation } from './macInstall.ts';
import type { AppUpdater, Logger } from 'electron-updater';
import type { UpdateChannel } from './updatePolicy.ts';

import { classifyTrackingError } from '../../shared/tracking-config.ts';
import type { UpdateEvent, UpdateTrigger } from './updateTracking.ts';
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

export function failure(error?: unknown) {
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

export type QuitGuard = () => Promise<boolean>;

export type InstallPreparation =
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
        if (committed) return quit(null);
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
        if (canQuit && !committed && !quitRequested) {
          state = 'running';
          return;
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
      committed = true;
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

export type UpdateNotice = 'move' | 'development' | 'unsupported' | 'current' | 'failed' | 'download' | 'open';

export interface UpdateOptions {
  initialize?: () => Promise<void> | undefined;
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

// Register the timers synchronously, but keep download and install code out
// of the startup graph. A manual click can join even the first module load.
export function createDesktopUpdates(options: UpdateOptions, loadEngine = () => import('./updateEngine.ts')) {
  const { packaged, channel, random = Math.random, status, notify } = options;
  const enabled = packaged && channel !== 'none';
  let engine: ReturnType<typeof import('./updateEngine.ts').createUpdateEngine> | undefined;
  let startup: ReturnType<typeof setTimeout> | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let pending: Promise<void> | undefined;
  let manual = false;
  let stopped = false;

  async function run(source: UpdateTrigger) {
    if (!enabled) return 'development' as const;
    const [module] = await Promise.all([engine ? undefined : loadEngine(), options.initialize?.()]);
    if (stopped) return;
    if (module) {
      engine = module.createUpdateEngine(options, () => manual, delay => {
        retry = setTimeout(() => { void check('scheduled'); }, delay);
        retry.unref();
      });
    }
    return engine!.run(source);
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
      .catch(error => {
        options.logger?.error('update_check_failed');
        status?.({ failure: updateErrorCategory(error) });
        return 'failed' as const;
      })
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
    check, start,
    prepareInstall(mode: 'quit' | 'restart' = 'restart', beforeNative?: QuitGuard): Promise<InstallPreparation> {
      if (engine) return engine.prepareInstall(mode, beforeNative);
      if (mode === 'quit') stopped = true;
      return Promise.resolve({ status: 'withdrawn' });
    },
    prepareRelaunch() {
      stopped = true;
      engine?.prepareRelaunch();
    },
    get mandatory() { return engine?.mandatory ?? false; },
    get manual() { return manual; },
    get staged() { return engine?.staged; },
  };
}
