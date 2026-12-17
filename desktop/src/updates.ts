import type { RuntimeConfig } from '../../shared/runtime-config.ts';
import type { AppUpdater, Logger } from 'electron-updater';
import { feedUrl, manualInstaller, requiresUpdate, trustedUpdateUrl, validPayload, type UpdateChannel } from './updatePolicy.ts';
import { once } from 'node:events';
import { execFile } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

import { classifyTrackingError } from '../../shared/tracking-config.ts';
import type { UpdateErrorCategory, UpdateEvent, UpdateTrigger } from './updateTracking.ts';
import { notificationErrorCategory } from './notificationErrors.ts';

export { notificationErrorCategory };

type Report = (event: UpdateEvent) => void;

function updateErrorCategory(error: unknown): UpdateErrorCategory {
  const { code, message, statusCode } = (error ?? {}) as NodeJS.ErrnoException & { statusCode?: number };
  const detail = `${code ?? ''} ${typeof error === 'string' ? error : message ?? ''}`;
  if (/checksum|sha(?:2|256|512).*mismatch|digest mismatch/i.test(detail)) return 'checksum';
  if (/signature|code ?sign|not signed|unsigned|signed incorrectly/i.test(detail)) return 'signature';
  if (/\b(ENOSPC|EDQUOT|EACCES|EPERM|EROFS|EIO)\b|no space|disk full|out of space/i.test(detail)) return 'disk';
  if (statusCode || /ECONN|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|ENET|EHOST|net::ERR_|offline|http error|socket hang up/i.test(detail)) return 'network';
  return ['network', 'timeout'].includes(classifyTrackingError(error)) ? 'network' : 'other';
}

function failure(error?: unknown) {
  return { outcome: 'failure', error_category: updateErrorCategory(error) } as const;
}

// electron-updater 6.8 exposes no mode in downloadPromise. Observe the
// range transfer and full fallback locally. Only the final boolean leaves here.
function observeDownloadMode(logger: Logger, setDifferential: (value: boolean) => void): Logger {
  return {
    info(message) {
      if (typeof message === 'string' && message.startsWith('Differential download:')) setDifferential(true);
      logger.info(message);
    },
    error(message) {
      if (typeof message === 'string' && message.startsWith('Cannot download differentially,')) setDifferential(false);
      logger.error(message);
    },
    warn: logger.warn.bind(logger),
    debug: logger.debug?.bind(logger),
  };
}

type Updater = Pick<AppUpdater, 'logger' | 'allowDowngrade' | 'autoDownload' | 'autoInstallOnAppQuit' | 'disableWebInstaller' |
  'allowPrerelease' | 'isUpdateSupported' | 'setFeedURL' | 'once' | 'on' | 'checkForUpdates' | 'quitAndInstall'>;

interface InstallTracking {
  report: Report;
  flush: () => Promise<unknown> | undefined;
  staged: () => { updater: Updater; target: string } | undefined;
}

type InstallPreparation =
  | { status: 'ready' | 'withdrawn' }
  | { status: 'offline' | 'failed'; error: unknown };

export function createShutdown(
  stop: () => Promise<void>, quit: () => void, showInstallError: (reason?: InstallPreparation['status']) => void, tracking?: InstallTracking,
  prepareInstall?: (mode: 'quit' | 'restart') => Promise<InstallPreparation>,
) {
  let state: 'running' | 'stopping' | 'stopped' = 'running';

  async function shutdown(restart?: Updater, version?: string) {
    if (state !== 'running') return;
    state = 'stopping';
    const mode = restart ? 'restart' : 'quit';
    let failed = false;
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
        const result = await prepareInstall(mode);
        if (result.status !== 'ready') {
          if (target && 'error' in result) {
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
      await stop();
      // A download can finish during shutdown. Use the pinned version, never
      // the metadata from a later scheduled check.
      const staged = restart ? undefined : tracking?.staged();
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
        return quit();
      }

      // Squirrel can report an error after quitAndInstall returns.
      restart.on('error', fail);
      // NSIS needs silent mode plus explicit relaunch. Squirrel ignores both arguments.
      restart.quitAndInstall(true, true);
    } catch (error) {
      await fail(error);
    }
  }

  return {
    get active() { return state !== 'running'; },
    quit: () => shutdown(),
    beforeQuit(event: { preventDefault(): void }) {
      if (state === 'stopped') return;
      event.preventDefault();
      void shutdown();
    },
    restartAndInstall: (updater: Updater, version: string) => shutdown(updater, version),
  };
}

function displayVersion(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > 64) return;
  return /^v?\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?(?:\+[a-zA-Z0-9.-]+)?$/.test(value) ? value : undefined;
}

async function hasDeveloperId(): Promise<boolean> {
  // Squirrel.Mac needs a real signature. Ad-hoc arm64 signatures do not count.
  const bundle = path.resolve(process.execPath, '../../..');
  const requirement = 'anchor apple generic and certificate leaf[field.1.2.840.113635.100.6.1.13] exists';
  try {
    await promisify(execFile)('/usr/bin/codesign', [
      '--verify', '--strict', '-R=' + requirement, bundle,
    ], { timeout: 15000 });
    return true;
  } catch {
    return false;
  }
}

// isUpdateSupported runs before autoDownload. Only accept version-relative
// artifacts from the packaged generic feed. electron-updater verifies SHA-512
// and checks the NSIS signer against publisherName in app-update.yml.
function restrictDownloads(updater: Updater, platform: NodeJS.Platform, arch: NodeJS.Architecture) {
  const supported = updater.isUpdateSupported;
  updater.disableWebInstaller = true;
  updater.isUpdateSupported = info => {
    const { version, files } = info;
    if (!displayVersion(version) || 'packages' in info || !Array.isArray(files) || !files.length ||
        !files.every(file => validPayload(file.url, version, platform, arch) &&
          typeof file.sha512 === 'string' && /^[A-Za-z0-9+/]{86}==$/.test(file.sha512) &&
          !file.isAdminRightsRequired)) {
      throw new Error('Invalid desktop update metadata');
    }
    return supported(info);
  };
}

async function verifyMacUpdate(native: UpdateOptions['nativeMacUpdater']) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 120_000);
  try {
    const { signal } = controller;
    const outcome = Promise.race([
      once(native, 'update-downloaded', { signal }).then(() => true),
      once(native, 'update-not-available', { signal }).then(() => false),
    ]);
    const [verified] = await Promise.all([outcome, Promise.resolve().then(() => native.checkForUpdates!())]);
    return verified;
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}

type UpdateNotice = 'development' | 'unsupported' | 'current' | 'failed' | 'download' | 'open';

interface UpdateOptions {
  logger?: Logger;
  notify: (notice: UpdateNotice) => Promise<void>;
  packaged: boolean;
  channel?: UpdateChannel;
  currentVersion?: string;
  invalidated?: () => void;
  // The staged version or the minimum-version requirement changed.
  changed?: () => void;
  required?: (version: string, ready: boolean, url: string) => Promise<'retry' | 'wait' | 'quit' | 'restart' | undefined>;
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
  signed?: () => Promise<boolean>;
  load?: () => Promise<Updater>;
}

export function createDesktopUpdates({
  packaged, channel = 'stable', currentVersion = '', invalidated, changed, required, userData, promptRelease, openExternal, confirmRestart, restartAndInstall, notify,
  showReady, nativeMacUpdater, report, logger,
  platform = process.platform, arch = process.arch, env = process.env, signed = hasDeveloperId,
  load = async () => {
    const { autoUpdater } = (await import('electron-updater')).default;
    if (platform === 'win32' && !env.PORTABLE_EXECUTABLE_FILE && !env.PORTABLE_EXECUTABLE_DIR) {
      // Never widen the transport boundary on an NSIS installation that
      // would silently skip Authenticode verification.
      const { verifyUpdatePublisher } = await import('./updatePublisher.ts');
      verifyUpdatePublisher(await readFile(path.join(process.resourcesPath!, 'app-update.yml'), 'utf8'));
    }
    autoUpdater.netSession.webRequest.onBeforeRequest(({ url }, done) => {
      done({ cancel: !trustedUpdateUrl(url, channel) });
    });
    autoUpdater.setFeedURL({ provider: 'generic', url: feedUrl(channel), channel: 'latest', useMultipleRangeRequest: false });
    return autoUpdater;
  },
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
  let nativeHandoff = false;
  let mandatoryTarget: string | undefined;
  let feedTarget: string | undefined;
  let minimum: string | undefined;
  let recommended: string | undefined;
  let background = true;
  let started = false;
  let policyCheck = false;
  let recheckTransfer: (() => void) | undefined;
  let backgroundCheck = false;
  const prompted = new Set<string>();
  const enabled = packaged && channel !== 'none';
  const installer = manualInstaller(channel, platform, arch);
  let retry: ReturnType<typeof setTimeout> | undefined;

  function belowMinimum(version: string) {
    return minimum && !requiresUpdate(currentVersion, version, minimum);
  }

  function updateRequirement() {
    const target = minimum && (!feedTarget || belowMinimum(feedTarget)) ? minimum : feedTarget;
    if (mandatoryTarget !== target) {
      mandatoryTarget = target;
      changed?.();
    }
  }

  function applyRuntimeConfig(config: Pick<RuntimeConfig, 'minAppVersion' | 'recommendedMinVersion' | 'killSwitches'>) {
    if (!enabled) return;
    const needed = (value?: string) => value && requiresUpdate(currentVersion, value, value) ? value : undefined;
    const next = needed(config.minAppVersion);
    const suggestion = needed(config.recommendedMinVersion);
    const recheck = (next && next !== minimum) || (suggestion && suggestion !== recommended);
    minimum = next;
    recommended = suggestion;
    background = config.killSwitches?.autoUpdateDownload !== false;
    if (!background && backgroundCheck && updater) {
      updater.autoDownload = updater.autoInstallOnAppQuit = false;
    }
    recheckTransfer?.();
    if (!nativeHandoff && downloaded && belowMinimum(downloaded)) invalidate();
    updateRequirement();
    if (!mandatoryTarget) clearTimeout(retry);
    if (started && recheck) policyCheck = true;
    resumePolicyCheck();
  }

  // A policy change can arrive after an ordinary dialog has opened or during
  // the final metadata check. Retry once the running app owns the updater again.
  function resumePolicyCheck() {
    if (!started || !policyCheck || closing || pending) return;
    policyCheck = false;
    if (minimum || recommended) void check('scheduled');
  }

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
  async function prepareInstall(mode: 'quit' | 'restart' = 'restart'): Promise<InstallPreparation> {
    closing = true;
    const ready = updater;
    let armed = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      if (!ready) return { status: 'withdrawn' };
      ready.autoInstallOnAppQuit = false;
      ready.autoDownload = false;
      ready.allowDowngrade = false;
      if (!downloaded) return { status: 'withdrawn' };
      const fresh = await Promise.race([
        ready.checkForUpdates(),
        new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), 8000).unref(); }),
      ]);
      if (!fresh) return { status: 'offline', error: new Error('Update check offline') };
      if (!fresh.isUpdateAvailable || fresh.updateInfo.version !== downloaded || payloadIdentity(fresh.updateInfo) !== payloads) {
        return { status: 'withdrawn' };
      }
      if (platform === 'darwin') {
        // Once Squirrel takes ownership, a later policy applies on next launch.
        nativeHandoff = true;
        if (!await verifyMacUpdate(nativeMacUpdater)) return { status: 'withdrawn' };
      }
      ready.autoInstallOnAppQuit = true;
      armed = true;
      return { status: 'ready' };
    } catch (error) {
      return { status: updateErrorCategory(error) === 'network' ? 'offline' : 'failed', error };
    } finally {
      clearTimeout(timer);
      if (!armed) {
        nativeHandoff = false;
        if (mode === 'restart') closing = false;
        if (downloaded) invalidate();
        resumePolicyCheck();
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

  async function enforce(target: string) {
    if (!required || closing) return;
    policyCheck = false;
    if (downloaded && !belowMinimum(downloaded)) target = downloaded;
    const choice = await required(target, downloaded === target, installer);
    if (choice === 'quit' || !choice || closing || !mandatoryTarget) return;
    if (choice === 'restart' && updater && downloaded === target) await restartAndInstall(updater, target);
    // End this check before retrying. A cancelled canvas save or an aborted
    // install must leave the updater usable and the requirement in force.
    if (!closing && mandatoryTarget) {
      retry = setTimeout(() => { void check(choice === 'retry' ? 'manual' : 'scheduled'); }, choice === 'retry' ? 1000 : 30_000);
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
    if (restart && downloaded === target) await restartAndInstall(ready, target);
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
    if (!canInstall && !portable && !(platform === 'linux' && env.APPIMAGE)) {
      return mandatoryTarget ? enforce(mandatoryTarget) : 'unsupported';
    }

    backgroundCheck = trigger !== 'manual';
    const blocked = () => backgroundCheck && !background;
    const check = { trigger, metadata_only: !canInstall || Boolean(downloaded) || blocked() };
    report?.({ type: 'check_started', ...check });
    let result;
    try {
      if (!updater) {
        updater = await load();
        if (logger) updater.logger = logger;
        updater.on('error', () => {});
        updater.allowPrerelease = channel === 'test';
        updater.on('download-progress', progress => {
          transferred = progress.transferred;
          total = progress.total;
        });
        if (canInstall) restrictDownloads(updater, platform, arch);
        if (canInstall && updater.logger && report) {
          updater.logger = observeDownloadMode(updater.logger, value => { differential = value; });
        }
      }
      if (closing) return;
      if (blocked()) check.metadata_only = true;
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
      report?.({ type: 'check_finished', ...check, ...failure(error) });
      if (mandatoryTarget) return enforce(mandatoryTarget);
      return 'failed';
    }
    const version = displayVersion(result?.updateInfo?.version);
    const checked = { type: 'check_finished', ...check, target: version } as const;
    if (!result || (result.isUpdateAvailable && !version)) {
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
      feedTarget = requiresUpdate(currentVersion, version, floor)
        ? (result.isUpdateAvailable ? version : String(floor)) : undefined;
      updateRequirement();
    }
    if (downloaded) return mandatoryTarget ? enforce(mandatoryTarget) : manual ? offerRestart(updater, downloaded) : undefined;
    if (mandatoryTarget && !result?.isUpdateAvailable) return enforce(mandatoryTarget);
    if (!result) return 'failed';
    if (!result.isUpdateAvailable) return 'current';
    if (canInstall && check.metadata_only) {
      if (manual && backgroundCheck) return 'refresh';
      return mandatoryTarget ? enforce(mandatoryTarget) : undefined;
    }
    if (canInstall) {
      const start = performance.now();
      const metrics = () => ({
        type: 'download_finished', target: version, duration_ms: Math.round(performance.now() - start), differential,
        transferred_bytes: transferred, total_bytes: total,
      } as const);
      let cancelled = false;
      const token = result.cancellationToken;
      try {
        recheckTransfer = () => {
          if (cancelled || (!blocked() && (!version || !belowMinimum(version)))) return;
          cancelled = true;
          updater!.autoInstallOnAppQuit = false;
          token?.cancel();
        };
        recheckTransfer();
        if (!result.downloadPromise) throw new Error('Missing download');
        await result.downloadPromise;
        if (closing) return;
        if (cancelled || !version || belowMinimum(version)) {
          updater.autoInstallOnAppQuit = false;
          if (cancelled && manual && backgroundCheck) return 'refresh';
          return mandatoryTarget ? enforce(mandatoryTarget) : undefined;
        }
        downloaded = version;
        payloads = payloadIdentity(result.updateInfo);
        report?.({ ...metrics(), outcome: 'success' });
        changed?.();
      } catch (error) {
        updater.autoInstallOnAppQuit = false;
        report?.({ ...metrics(), ...failure(error) });
        if (cancelled && manual && backgroundCheck) return 'refresh';
        return mandatoryTarget ? enforce(mandatoryTarget) : 'download';
      } finally {
        recheckTransfer = undefined;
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
    pending = run(source)
      .then(async result => {
        // One metadata-only check can invalidate an older download. The
        // second check runs without a staged package and can fetch the new one.
        if (result === 'refresh') result = await run(manual ? 'manual' : source);
        return result === 'refresh' ? 'failed' as const : result;
      })
      .catch(() => 'failed' as const)
      .then(notice => {
        if (manual && notice) return notify(notice);
      })
      .finally(() => {
        pending = undefined;
        backgroundCheck = false;
        manual = false;
        resumePolicyCheck();
      });
    return pending;
  }

  function start(monitor: Pick<typeof import('electron').powerMonitor, 'on' | 'removeListener'>) {
    if (!enabled) return () => {};
    started = true;
    startup = setTimeout(() => { void check('startup').catch(() => {}); }, 12_000);
    const recheck = () => { void check('scheduled').catch(() => {}); };
    const interval = setInterval(recheck, 4 * 60 * 60 * 1000);
    let wake: ReturnType<typeof setTimeout> | undefined;
    const resume = () => {
      clearTimeout(wake);
      wake = setTimeout(recheck, 30_000);
    };
    monitor.on('resume', resume);
    return () => {
      clearTimeout(startup);
      started = false;
      clearInterval(interval);
      clearTimeout(retry);
      clearTimeout(wake);
      monitor.removeListener('resume', resume);
    };
  }

  return {
    check, start, prepareInstall, prepareRelaunch, applyRuntimeConfig,
    get mandatory() { return Boolean(mandatoryTarget); },
    get manual() { return manual; },
    get staged() {
      return downloaded && updater ? { target: downloaded, updater } : undefined;
    },
  };
}
