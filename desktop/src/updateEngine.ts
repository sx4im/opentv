import type { MacLocation } from './macInstall.ts';
import type { UpdateTrigger } from './updateTracking.ts';
import { manualInstaller, requiresUpdate } from './updateFeed.ts';
import { failure, updateErrorCategory, type InstallPreparation, type QuitGuard, type UpdateNotice, type UpdateOptions, type Updater } from './updates.ts';

function displayVersion(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > 64) return;
  return /^v?\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?(?:\+[a-zA-Z0-9.-]+)?$/.test(value) ? value : undefined;
}

export function createUpdateEngine({
  packaged, channel = 'stable', currentVersion = '', invalidated, changed, required, userData, promptRelease, openExternal, confirmRestart, restartAndInstall,
  showReady, nativeMacUpdater, report, logger, macLocation, status,
  platform = process.platform, arch = process.arch, env = process.env, signed = async () => (await import('./macInstall.ts')).hasDeveloperId(),
  load = async () => (await import('./updateDownloads.ts')).loadUpdater(platform, env, channel),
}: UpdateOptions, manual: () => boolean, retry: (delay: number) => void) {
  let developerId: Promise<boolean> | undefined;
  let updater: Updater | undefined;
  let downloaded: string | undefined;
  let payloads: string | undefined;

  let differential = false;
  let transferred: number | undefined;
  let total: number | undefined;
  let closing = false;
  let mandatoryTarget: string | undefined;
  let prompts: ReturnType<typeof import('./updatePrompts.ts').createUpdatePrompts> | undefined;
  const enabled = packaged && channel !== 'none';
  const installer = manualInstaller(channel, platform, arch);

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

  // electron-updater coalesces in-flight checks. A timed-out response must
  // never authorize an install requested later. Wait within the same deadline
  // for the old request to settle, then ask for fresh metadata.
  let checking: Promise<void> | undefined;
  function readFeed(client: Updater) {
    const request = client.checkForUpdates();
    const clear = () => { checking = undefined; };
    checking = request.then(clear, clear);
    return request;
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
    let checked = false;
    let location: MacLocation | undefined;
    let reason: 'withdrawn' | 'location' | 'offline' | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      if (!ready) return { status: 'withdrawn' };
      ready.autoInstallOnAppQuit = false;
      ready.autoDownload = false;
      ready.allowDowngrade = false;
      if (!downloaded) return { status: 'withdrawn' };
      const fresh = await Promise.race([
        (async () => {
          if (checking) await checking;
          return offline ? null : readFeed(ready);
        })(),
        new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), 3000).unref(); }),
      ]);
      if (!fresh) {
        offline = true;
        reason = 'offline';
        return { status: 'offline', error: new Error('Update check offline') };
      }
      checked = true;
      if (!fresh.isUpdateAvailable || fresh.updateInfo.version !== downloaded || payloadIdentity(fresh.updateInfo) !== payloads) {
        reason = 'withdrawn';
        return { status: 'withdrawn' };
      }
      if (platform === 'darwin') {
        location = await macLocation?.();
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
      offline = !checked && updateErrorCategory(error) === 'network';
      if (offline) reason = 'offline';
      return { status: offline ? 'offline' : 'failed', error };
    } finally {
      clearTimeout(timer);
      if (!armed) {
        if (mode === 'restart' || beforeNative) closing = false;
        if (reason && !(mode === 'restart' && reason === 'offline')) report?.({ type: 'install_skipped', target: downloaded, reason, ...(reason === 'location' && { install_location: location }) });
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
      retry(choice === 'retry' ? 1000 : 30_000);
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
        const { restrictDownloads, observeDownloadMode, createUpdatePrompts } = await import('./updateDownloads.ts');
        prompts = createUpdatePrompts({
          userData, promptRelease, openExternal, showReady, confirmRestart, restartAndInstall, installer, report, failure,
          manual, current: target => !closing && downloaded === target,
        });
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
      result = await readFeed(updater);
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
    if (downloaded) return mandatoryTarget ? enforce(mandatoryTarget) : manual() ? prompts!.offerRestart(updater, downloaded) : undefined;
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
      if (manual()) return prompts!.offerRestart(updater, version);
      return prompts!.notifyReady(updater, version);
    }

    return prompts!.offerRelease(version);
  }

  return {
    run, prepareInstall, prepareRelaunch,
    get mandatory() { return Boolean(mandatoryTarget); },
    get staged() {
      return downloaded && updater ? { target: downloaded, updater } : undefined;
    },
  };
}
