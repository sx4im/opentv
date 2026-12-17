import { app, crashReporter, dialog, shell, type BrowserWindow, type MessageBoxOptions, type SaveDialogOptions } from 'electron';
import { writeFile } from 'node:fs/promises';
import { mkdirSync, watchFile, unwatchFile } from 'node:fs';
import path from 'node:path';
import type { OpenTvTracker } from '../../server/tracking.ts';
import { faultSummary, rendererFaults, sidecarFaults, validatedFault } from '../../shared/desktop-fault.ts';
import { createDesktopArchive, dumps, gpuSnapshot, incidentId } from './diagnostics.ts';
import { nativeStrings, type NativeLocale } from './i18n.ts';
import { DesktopLogger } from './logger.ts';
import { createReporter, endpoints, type Role } from './sentry.ts';
import { isRecoveryPage } from './recoveryPage.ts';
import { readRecord } from './sentry-session.ts';

declare const __OPENTV_SENTRY_DSN__: string;
declare const __OPENTV_NATIVE_REPORTS__: boolean;

type Marker = { incidentId: string; reason: string; role: Role; timestamp: string };
function previousMarker(value: Marker | null): Marker | undefined {
  if (!value || !/^[A-Z2-9]{4}-[A-Z2-9]{4}$/.test(value.incidentId) ||
      !/^(?:[a-z_-]{1,40}|SIG[A-Z0-9]{1,20})$/.test(value.reason) || !Number.isFinite(Date.parse(value.timestamp)) ||
      !['main', 'sidecar', 'renderer', 'gpu', 'child'].includes(value.role)) return;
  return { incidentId: value.incidentId, reason: value.reason, role: value.role, timestamp: new Date(value.timestamp).toISOString() };
}

export function startDiagnostics(options: {
  tracker?: Pick<OpenTvTracker, 'isActive'>;
  logs: string; crashDumps: string; config: string; dist: string; channel: string;
  locale: () => NativeLocale; window: () => BrowserWindow | null;
  archive: (client?: unknown) => Promise<Buffer | undefined>; stopping: () => boolean;
}) {
  const { logs, crashDumps, config, channel, locale } = options;
  const logger = new DesktopLogger(logs);
  const version = app.getVersion();
  const id = incidentId();
  const dsn = typeof __OPENTV_SENTRY_DSN__ === 'string' ? __OPENTV_SENTRY_DSN__ : '';
  const ids = readRecord(path.join(options.dist, 'debug-ids.json')) ?? {};
  const target = endpoints(dsn);
  const gate = target && app.isPackaged && channel !== 'candidate-test'
    ? options.tracker : undefined;
  // Raw memory needs a separately approved build and consent at launch.
  // Enabling sharing later must never upload an earlier local-only dump.
  let native = typeof __OPENTV_NATIVE_REPORTS__ !== 'undefined' && __OPENTV_NATIVE_REPORTS__
    && gate?.isActive() && readRecord(config)?.settings?.telemetryEnabled === true ? target : undefined;
  if (native) {
    // Never point an uploading handler at the local-only or another channel's database.
    const dir = path.join(crashDumps, 'upload-' + channel);
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      app.setPath('crashDumps', dir);
    } catch { native = undefined; }
  }
  let uploading = Boolean(native);
  try {
    crashReporter.start({
      productName: 'OpenDesign TV', uploadToServer: uploading, compress: uploading, rateLimit: true,
      ...(native && { submitURL: native.minidump }),
      globalExtra: {
        'sentry[release]': 'opendesign-tv-desktop@' + version, 'sentry[environment]': channel,
        'sentry[tags][release_channel]': channel, 'sentry[tags][incident_id]': id,
        'sentry[tags][host_platform]': process.platform, 'sentry[tags][host_arch]': process.arch,
        'sentry[tags][shell_version]': version,
      },
    });
  } catch { logger.log('main', 'warn', 'crashpad_unavailable'); }
  const reporter = createReporter({
    dsn, version, channel, dir: path.join(logs, 'sentry'), ids,
    allowed: () => gate?.isActive() === true, hasDump: time => dumps(crashDumps).some(d => d.time >= time),
  });
  function refreshConsent() {
    if (uploading && (!gate?.isActive() || readRecord(config)?.settings?.telemetryEnabled !== true)) {
      try { crashReporter.setUploadToServer(false); uploading = false; }
      catch { logger.log('main', 'error', 'crashpad_opt_out_failed'); }
    }
    reporter.sync();
  }
  refreshConsent();
  if (gate) watchFile(config, { persistent: false, interval: 500 }, refreshConsent);
  let marker = previousMarker(readRecord(path.join(logs, 'crash-marker.json')));
  const last = readRecord(path.join(logs, 'session-state.json'));
  if (!last?.active && marker?.incidentId !== last?.incidentId) marker = undefined;
  if (last?.active && /^[A-Z2-9]{4}-[A-Z2-9]{4}$/.test(last.incidentId) && marker?.incidentId !== last.incidentId) {
    marker = { incidentId: last.incidentId, role: 'main', reason: 'unclean_exit', timestamp: new Date().toISOString() };
    logger.state('crash-marker.json', marker);
  }
  logger.state('session-state.json', { active: true, incidentId: id });
  logger.log('main', 'info', 'launch', { version, channel, incidentId: id, previousUnclean: last?.active === true });
  let gpu: ReturnType<typeof gpuSnapshot> | undefined;
  let exporting = false;
  let processCrashRecorded = false;

  function capture(role: Role, reason: string, error: unknown, fatal = true, code?: number | null) {
    if (fatal && (role === 'renderer' || role === 'sidecar')) processCrashRecorded = true;
    const fault = validatedFault(error, ids);
    logger.log(role === 'renderer' || role === 'sidecar' ? role : 'main', 'error', reason, { role, code, ...fault, incidentId: id });
    if (fatal || !marker || marker.incidentId !== id) {
      marker = { incidentId: id, role, reason, timestamp: new Date().toISOString() };
      logger.state('crash-marker.json', marker);
    }
    reporter.capture(role, reason, fault, id, fatal);
  }

  function showMessage(message: MessageBoxOptions, win = options.window()) {
    return win && !win.isDestroyed() && win.isVisible() ? dialog.showMessageBox(win, message) : dialog.showMessageBox(message);
  }

  function showSaveDialog(save: SaveDialogOptions, win = options.window()) {
    return win && !win.isDestroyed() && win.isVisible() ? dialog.showSaveDialog(win, save) : dialog.showSaveDialog(save);
  }

  async function exportArchive(client?: unknown, parent?: BrowserWindow) {
    if (exporting) return;
    exporting = true;
    const t = nativeStrings[locale()];
    try {
      const snapshot = marker;
      const incident = snapshot?.incidentId ?? id;
      let includeMemory = false;
      if (dumps(crashDumps).length) {
        const choice = await showMessage({
          type: 'info', message: t.includeDumps,
          detail: t.dumpWarning,
          buttons: [t.redactedOnly, t.withDumps, t.cancel],
          defaultId: 0, cancelId: 2,
        }, parent);
        if (parent?.isDestroyed() || choice.response === 2) return;
        includeMemory = choice.response === 1;
      }
      const result = await showSaveDialog({
        defaultPath: 'OpenDesign-TV-' + incident + (includeMemory ? '-private' : '') + '.zip',
        filters: [{ name: 'ZIP', extensions: ['zip'] }],
      }, parent);
      if (result.canceled || !result.filePath) return;
      const sidecar = await options.archive(client).catch(() => undefined);
      const shipIt = process.platform === 'darwin' ? path.join(app.getPath('home'), 'Library', 'Caches',
        channel === 'stable' ? 'io.opentv.desktop.ShipIt' : 'io.opentv.desktop.candidate.ShipIt', 'ShipIt_stderr.log') : undefined;
      const data = await createDesktopArchive({ shipIt, logs, crashDumps, includeMemory, incidentId: incident, version, channel, gpu, marker: snapshot, sidecar });
      await writeFile(result.filePath, data, { mode: 0o600 });
    } catch {
      if (!parent?.isDestroyed()) dialog.showErrorBox('OpenDesign TV', t.saveDiagnosticsFailed);
    } finally { exporting = false; }
  }

  async function openLogs() {
    if (await shell.openPath(logs).catch(() => 'failed')) {
      dialog.showErrorBox('OpenDesign TV', nativeStrings[locale()].openLogsFailed);
    }
  }

  async function showStartupFailure() {
    const t = nativeStrings[locale()];
    const result = await showMessage({
      type: 'info', title: 'OpenDesign TV',
      message: t.startFailed,
      detail: t.incidentId + ' ' + id,
      buttons: [t.quit, t.exportDiagnostics + '…', t.openLogs],
      defaultId: 0, cancelId: 0,
    });
    if (result.response === 1) await exportArchive();
    if (result.response === 2) await openLogs();
  }

  function uncaught(error: Error) {
    if ((typeof error?.message === 'string' && error.message.includes('setTypeOfService EINVAL')) || (options.stopping() && error?.name === 'AbortError')) return;
    process.removeListener('uncaughtException', uncaught);
    setImmediate(() => { throw error; });
    capture('main', 'uncaught_exception', faultSummary(error));
  }
  function rejection(error: unknown) {
    if (options.stopping() && error instanceof Error && error.name === 'AbortError') return;
    capture('main', 'unhandled_rejection', faultSummary(error), false);
  }
  process.on('uncaughtException', uncaught);
  process.on('unhandledRejection', rejection);
  app.on('render-process-gone', (_event, contents, details) => {
    // The renderer guard handles the workspace, including intentional reloads.
    // Electron emits both notifications for the same process.
    if (contents === options.window()?.webContents || options.stopping() ||
        details.reason === 'clean-exit' || details.reason === 'killed') return;
    if (isRecoveryPage(contents)) {
      logger.log('renderer', 'warn', 'recovery_page_failed', { reason: details.reason, code: details.exitCode });
      return;
    }
    capture('renderer', details.reason, null, true, details.exitCode);
  });
  app.on('child-process-gone', (_event, details) => {
    if (options.stopping() || details.reason === 'clean-exit' || details.reason === 'killed') return;
    capture(details.type === 'GPU' ? 'gpu' : 'child', details.reason, null, true, details.exitCode);
  });
  app.on('will-quit', () => {
    process.removeListener('uncaughtException', uncaught);
    process.removeListener('unhandledRejection', rejection);
    if (gate) unwatchFile(config, refreshConsent);
    reporter.end();
    logger.state('session-state.json', { active: false, incidentId: id });
    logger.log('main', 'info', 'quit');
  });

  let lastError = 0;
  // A fault IPC, exit notification and failed restart attempts can all
  // describe one outage. Preserve the first cause until a healthy boot.
  let sidecarFault = false;
  function sidecarFailure(reason: string, fault: unknown = null, code?: number | null) {
    if (options.stopping()) return;
    if (sidecarFault) {
      logger.log('sidecar', 'warn', 'recovery_pending', { reason, code });
      return;
    }
    sidecarFault = true;
    capture('sidecar', reason, fault, true, code);
  }
  return {
    logger, incidentId: id, exportArchive, openLogs,
    sidecar: {
      logger,
      ready() { sidecarFault = false; },
      message(message: unknown) {
        const entry = message as { type: string; reason: string; fault: unknown; scope: string; category: string; status?: number };
        if (message === 'opentv:consent-changed') refreshConsent();
        if (entry?.type === 'fault' && sidecarFaults.some(reason => reason === entry.reason)) {
          sidecarFailure(entry.reason, entry.fault);
        }
        if (entry?.type === 'diagnostic' && /^[a-z_]{1,24}$/.test(entry.scope) && /^[a-z_]{1,32}$/.test(entry.category)) {
          logger.log('sidecar', 'warn', entry.scope, {
            category: entry.category, status: Number.isInteger(entry.status) ? entry.status : undefined,
          });
        }
      },
      exited(code: number | null, signal: NodeJS.Signals | null) {
        sidecarFailure(signal ?? 'unexpected_exit', null, code);
      },
    },
    serviceUnhealthy() { sidecarFailure('health_check_failed'); },
    rendererHung() { logger.log('renderer', 'warn', 'unresponsive'); },
    rendererLoadFailed() {
      // A failed recovery navigation is a symptom, not another process crash.
      if (marker?.incidentId === id) logger.log('renderer', 'warn', 'load-failed');
      else capture('renderer', 'load-failed', null, false);
    },
    rendererGone(reason: string, exitCode: number) {
      capture('renderer', reason, null, true, exitCode);
    },
    rendererError(reason: unknown, fault: unknown) {
      if (typeof reason !== 'string' || !rendererFaults.some(item => item === reason) || Date.now() - lastError < 250) return;
      lastError = Date.now();
      capture('renderer', reason, fault, false);
    },
    ready() {
      void app.getGPUInfo('basic').catch(() => undefined).then(info => {
        gpu = gpuSnapshot(app.getGPUFeatureStatus(), info);
        logger.state('gpu-info.json', gpu);
      }).catch(() => logger.log('main', 'warn', 'gpu_info_unavailable'));
    },
    async startupFailed(error: unknown) {
      // A failed health check or navigation can be a consequence of an
      // already recorded process crash. Retain that original role and stack.
      if (!processCrashRecorded) {
        capture('main', 'startup_failed', faultSummary(error));
      }
      await Promise.race([reporter.flush(), new Promise(resolve => setTimeout(resolve, 3500).unref())]);
      await showStartupFailure();
    },
  };
}
