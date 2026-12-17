import type { UpdateStatus } from '../../shared/update-status.ts';
import { resolveRuntimeStatePath } from '../../server/mcp/runtime-path.ts';
import { formatStorage, storageGroups, storageText, type StorageCommand, type StorageGroup } from '../../shared/storage.ts';
import { createInventory } from './storage.ts';
import { findActivation, parseLink, type Activation } from './activation.ts';
import { nativeStrings, resolveNativeLocale } from './i18n.ts';
import { uploadBundle } from './import-bundle.ts';
import { API_ENV, desktopEnvironment } from '../../shared/api-environment.ts';
import { isUiUrl, secureWindow } from './window-security.ts';
import { app, session, safeStorage, autoUpdater, BrowserWindow, Notification, dialog, ipcMain, Menu, nativeTheme, powerMonitor, shell, type BrowserWindowConstructorOptions, type MessageBoxOptions } from 'electron';
import { existsSync, mkdirSync } from 'node:fs';
import { flushCompileCache } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { DesktopAppInfo, DesktopMenuAction, DesktopPlatform } from './preload.ts';
import { parseUiLocale, type UiLocale } from '../../shared/ui-preferences.ts';
import { isAllowedExternalUrl } from '../../shared/external-urls.ts';
import { updateReadiness, type UpdateChannel } from './updatePolicy.ts';
import { prepareInstallUnlessRelaunching, stopThenRelaunch, type PendingRelaunch } from './relaunch.ts';
import { desktopTargetRoute, parseOpenTargetArgs, type DesktopOpenTarget } from './relaunchRoute.ts';
import { createDesktopUpdates, createShutdown, updateErrorCategory } from './updates.ts';
import { ownsUpdateProtocol, toastRequest, updateProtocolFor } from './windowsUpdateToast.ts';
import { createDesktopTracker } from './desktopTracking.ts';
import { createSessionHealth } from './sessionHealth.ts';
import { observeHome, splashUrl, startupTiming } from './startup.ts';
import { startMemorySampler } from './memory-sampler.ts';
import { cacheDirectory, pruneOldCaches } from './compile-cache.ts';
import type { createUpdateTracking } from './updateTracking.ts';
import type { UpdateBanner } from './updateBanner.ts';
import { guardCanvasLeave } from './canvasLeave.ts';
import { startDiagnostics } from './observability.ts';
import { resolveIsolatedDesktopHome } from '../../server/config-path.ts';
import { resolveDesktopConfigPath, readPersistedDesktopPreferences, resolveDesktopStartupTheme } from './preferences.ts';
import { desktopRecovery } from './desktopRecovery.ts';
import { DesktopSidecarManager } from './sidecar.ts';
import type { PermissionIpcHost } from './permissionGuide.ts';

// OpenSkydive permission code stays out of the startup bundle.
type PermissionGuide = typeof import('./permissionGuide.ts');
let permissionGuide: Promise<PermissionGuide> | undefined;
let guideModule: PermissionGuide | undefined;
const loadPermissionGuide = () => permissionGuide ??= import('./permissionGuide.ts').then(mod => guideModule = mod);

// Keep the launch setting for sidecar restarts. Remove it before Electron
// creates windows or the main process starts any other children.
const extraCa = process.env.OPENTV_EXTRA_CA_CERTS;
delete process.env.OPENTV_EXTRA_CA_CERTS;

const __filename = fileURLToPath(import.meta.url);
const srcDir = path.dirname(__filename);

function normalizePlatform(raw: NodeJS.Platform = process.platform): DesktopPlatform {
  if (raw === 'darwin' || raw === 'win32') return raw;
  return 'linux';
}

const platform = normalizePlatform(process.platform);
const candidate = desktopEnvironment?.candidate;
declare const __OPENTV_UPDATE_CHANNEL__: UpdateChannel;
const updateChannel = typeof __OPENTV_UPDATE_CHANNEL__ === 'undefined' ? 'none' : __OPENTV_UPDATE_CHANNEL__;

// Pin the 0.1.0 profile before the singleton lock, session or updater can read it.
const isolated = Boolean(candidate) || updateChannel === 'test';
const profileName = isolated ? 'OpenTV Test' : 'OpenTV';
const profile = path.join(app.getPath('appData'), profileName);
const crashDumps = path.join(profile, 'Crashpad');
const logs = platform === 'darwin'
  ? path.join(app.getPath('home'), 'Library', 'Logs', profileName)
  : path.join(profile, 'logs');
// Recursive creation also prepares the profile on first launch.
mkdirSync(crashDumps, { recursive: true, mode: 0o700 });
try { mkdirSync(logs, { recursive: true, mode: 0o700 }); } catch { /* fail-open: logging is best effort. */ }
app.setPath('userData', profile);
app.setPath('sessionData', profile);
app.setPath('crashDumps', crashDumps);
if (existsSync(logs)) app.setPath('logs', logs);

// Electron 43 takes the macOS Keychain service and Linux password store name
// from app.name during PostCreateMainMessageLoop, before ready.
if (platform !== 'win32') app.setName(profileName);
if (platform === 'win32' && app.isPackaged) app.setAppUserModelId(isolated ? 'io.opentv.desktop.candidate' : 'io.opentv.desktop');

function resolveAppRoot(): string {
  const resourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  const packagedRoot = resourcesPath ? path.join(resourcesPath, 'app-server') : '';
  if (app.isPackaged && packagedRoot) {
    return packagedRoot;
  }
  return path.resolve(srcDir, '..', '..');
}

function resolveProjectsDir(): string {
  return process.env.OPENTV_PROJECTS_DIR?.trim() || path.join(os.homedir(), 'OpenTVProjects');
}

// SSE and video ranges can occupy all six HTTP/1.1 slots on the app origin.
app.commandLine.appendSwitch('ignore-connections-limit', '127.0.0.1,localhost');
const initialArgs = process.argv.slice(1);
const toastLaunch = platform === 'win32' ? toastRequest(initialArgs) : undefined;
const singleLock = toastLaunch ? app.requestSingleInstanceLock(toastLaunch) : app.requestSingleInstanceLock();
// Only an existing instance can own this card. Exit after forwarding even
// if we acquired the lock, before creating a sidecar, window or updater.
if (!singleLock || toastLaunch) {
  app.quit();
  process.exit(0);
}

const appRoot = resolveAppRoot();
const projectsDir = resolveProjectsDir();
const inventory = createInventory({
  home: os.homedir(), temp: os.tmpdir(), profile, logs,
  projects: path.resolve(appRoot, projectsDir),
  cache: path.resolve(appRoot, process.env.OPENTV_TEMPLATE_CACHE_DIR?.trim() || path.join(os.homedir(), '.opentv', 'cache'),
    API_ENV === 'test' ? 'test' : '.'),
  runtime: resolveRuntimeStatePath(),
});

let relaunchRoute: string | undefined;
let relaunch: typeof import('./updateRelaunch.ts') | undefined;
let pendingOpenTarget: DesktopOpenTarget | null = parseOpenTargetArgs(initialArgs);

const timing = startupTiming();
const cacheDir = cacheDirectory(profile, app.getVersion());
const warmProfile = existsSync(path.join(profile, 'Preferences'));
const isCandidate = Boolean(candidate) || updateChannel !== 'stable';
const isolatedHome = resolveIsolatedDesktopHome(desktopEnvironment);
const tracker = app.isPackaged ? createDesktopTracker(appRoot, app.getVersion(), isolatedHome) : undefined;
let startupFailed = false;
let shutdown: ReturnType<typeof createShutdown>;
const diagnostics = startDiagnostics({
  tracker, logs, crashDumps, dist: srcDir, channel: isCandidate ? 'candidate-' + API_ENV : 'stable',
  config: resolveDesktopConfigPath({ candidateHome: isolatedHome, apiEnv: API_ENV, appRoot, env: process.env }),
  locale: currentLocale, window: () => mainWindow, stopping: () => startupFailed || !!shutdown?.active,
  archive: client => sidecar.archive(client),
});
const sidecar: DesktopSidecarManager = new DesktopSidecarManager({
  extraCa,
  diagnostics: diagnostics.sidecar,
  storage: safeStorage,
  cacheDir,
  onSpawn: () => timing.mark('sidecar_spawn'),
  resolveProxy: async url => {
    // Port selection and OS proxy reads can start before Electron's session exists.
    await app.whenReady();
    return session.defaultSession.resolveProxy(url);
  },
  appRoot,
  packaged: app.isPackaged,
  projectsDir,
  appVersion: app.getVersion(),
  isPackaged: app.isPackaged,
  onFocusStudio: (payload) => {
    const { projectId, canvasId, view } = payload;
    const target = projectId || view ? { projectId, canvasId, view } : null;
    if (shutdown.active) {
      reopenRequested = true;
      if (target) enqueue({ route: desktopTargetRoute(target) });
      return;
    }
    if (mainWindow && !mainWindow.isDestroyed()) {
      focusMainWindow(mainWindow);
      // If SSE was paused/disconnected (e.g. hidden tab), navigate directly.
      if (target && payload.activeClients === 0) {
        enqueue({ route: desktopTargetRoute(target) });
      }
    } else if (app.isReady()) {
      if (target) pendingOpenTarget = target;
      void openMainWindow();
    }
  },
});

function readDesktopPreferences() {
  return readPersistedDesktopPreferences({ candidateHome: isolatedHome, apiEnv: API_ENV, appRoot, env: process.env });
}

// Match the renderer's first-run default before its preference sync is available.
const startupPreferences = readDesktopPreferences();
let nativeLocale: UiLocale = startupPreferences.locale ?? 'zh-CN';

function currentLocale() {
  return resolveNativeLocale(nativeLocale, () => app.getLocale());
}

function strings() {
  return nativeStrings[currentLocale()];
}

let mainWindow: BrowserWindow | null = null;
let currentTheme: 'light' | 'dark' = 'dark';
let sidecarAppUrl: string | null = null;
const pending: Activation[] = [];
const initial = pendingOpenTarget ? undefined : findActivation(initialArgs, isolated);
if (initial) pending.push(initial);
let draining = false;
let opening: Promise<void> | undefined;

function enqueue(activation: Activation) {
  pending.push(activation);
  if (!app.isReady() || opening || shutdown.active) return;
  if (!mainWindow) void openMainWindow();
  else void drainActivations();
}

async function navigateTo(win: BrowserWindow, route: string) {
  focusMainWindow(win);
  let loading: Promise<void> | undefined;
  await afterCanvasSave('reload', () => {
    if (!win.isDestroyed() && sidecarAppUrl) loading = win.loadURL(sidecarAppUrl + route);
  });
  await loading;
}

async function drainActivations(): Promise<void> {
  if (draining) return;
  draining = true;
  try {
    while (pending.length && sidecarAppUrl && mainWindow && !mainWindow.isDestroyed() && !shutdown.active) {
      const activation = pending.shift()!;
      try {
        if ('route' in activation) {
          await navigateTo(mainWindow, activation.route);
          continue;
        }
        const payload = await uploadBundle(sidecarAppUrl, activation.file) as {
          project?: { id?: string; activeCanvasId?: string };
          canvas?: { id?: string };
        };
        const projectId = payload.project?.id;
        if (projectId && mainWindow && !mainWindow.isDestroyed()) {
          const canvasId = payload.canvas?.id || payload.project?.activeCanvasId;
          const route = `/projects/${encodeURIComponent(projectId)}/canvas`;
          await navigateTo(mainWindow, canvasId ? `${route}/${encodeURIComponent(canvasId)}` : route);
        }
      } catch (err) {
        const t = strings();
        const message = err instanceof Error ? err.message : String(err);
        dialog.showErrorBox('OpenDesign TV', 'route' in activation ? t.openFailed(message) : t.importFailed(message));
      }
    }
  } finally {
    draining = false;
  }
}
// Installation errors can arrive after the sidecar has exited.
const health = tracker && createSessionHealth(tracker, profile, app.getVersion(), isCandidate ? 'candidate' : 'stable');
app.on('quit', () => health?.end());
// Launch health and performance are independent of lazy update tracking.
const performanceTracker = !candidate && updateChannel === 'stable' ? tracker : undefined;
let updateTracking: ReturnType<typeof createUpdateTracking> | undefined;
let loadingTracking: Promise<void> | undefined;
function initializeUpdates() {
  if (!tracker || updateChannel === 'none' || API_ENV === 'test' || updateTracking) return;
  return loadingTracking ??= import('./updateTracking.ts').then(({ createUpdateTracking }) => {
    updateTracking = createUpdateTracking(appRoot, profile, app.getVersion(), tracker, updateChannel);
  }).catch(() => {
    loadingTracking = undefined;
    diagnostics.logger.log('updater', 'warn', 'tracking_load_failed');
  });
}

let observedHome = false;
async function reportHome(win: BrowserWindow) {
  if (observedHome || !performanceTracker?.isActive()) return;
  if (!await observeHome(win) || win.isDestroyed() || shutdown.active || startupFailed) return;
  observedHome = true;
  if (performanceTracker.isActive()) timing.home(performanceTracker, warmProfile);
}

let relaunchAfterStop: PendingRelaunch | undefined;
const recovery = desktopRecovery({
  diagnostics, Window: BrowserWindow, dialogs: dialog, manager: sidecar,
  locale: currentLocale, shuttingDown: () => startupFailed || shutdown.active,
  rendererGone: reason => { health?.rendererGone(reason); },
  publish: url => { sidecarAppUrl = url; },
  ready() {
    diagnostics.logger.log('main', 'info', 'window_loaded');
    if (mainWindow) void reportHome(mainWindow).catch(() => {});
    void drainActivations();
  },
});
shutdown = createShutdown(
  async () => {
    // Shutdown has been approved. Stopping the sidecar can reject startup
    // before Electron emits quit, while the final telemetry flush is pending.
    health?.cancelLaunch();
    await stopThenRelaunch(() => recovery.stop(), () => relaunchAfterStop,
      () => diagnostics.logger.log('main', 'warn', 'relaunch_after_failed_sidecar_stop'));
  },
  automatic => {
    if (automatic !== undefined && relaunch && (reopenRequested || pending.length)) {
      return relaunch.afterCommit(profile, app, automatic, pending);
    }
    app.quit();
  },
  reason => {
    const t = strings();
    const detail = reason === 'move' ? t.move : reason === 'withdrawn' ? t.withdrawn : reason === 'offline' ? t.offline :
      reason === 'failed' ? t.verificationFailed : t.installFailed;
    dialog.showErrorBox('OpenDesign TV', detail);
  },
  {
    report: event => updateTracking?.report(event),
    beforeRestart: target => relaunch?.saveRestart(profile, target, pending, mainWindow, sidecarAppUrl),
    flush: () => updateTracking?.flush(),
    staged: () => relaunchAfterStop ? undefined : updates?.staged,
  },
  async (mode, beforeNative) => {
    if (!relaunchAfterStop && updates?.staged) relaunch ??= await import('./updateRelaunch.ts');
    return prepareInstallUnlessRelaunching(() => Boolean(relaunchAfterStop), () => updates)(mode, beforeNative);
  },
);

// open() joins this supervised launch and handles any failure with the window.
void recovery.start().then(started => {
  if (started) timing.mark('sidecar_ready');
}, () => {});

let afterCanvasSave: ReturnType<typeof guardCanvasLeave>;
async function requestRelaunch(win: BrowserWindow | null, beforeRelaunch?: () => void) {
  const proceed = () => {
    relaunchAfterStop = { afterFailedStop: !beforeRelaunch, run() { beforeRelaunch?.(); app.relaunch(); } };
    if (win && !win.isDestroyed()) win.hide();
    void shutdown.quit();
  };
  if (!shutdown.active) await (win && !win.isDestroyed() ? afterCanvasSave('quit', proceed) : proceed());
  return Boolean(relaunchAfterStop);
}

async function confirmDiscard(win: BrowserWindow) {
  const t = strings();
  const result = await dialog.showMessageBox(win, {
    title: 'OpenDesign TV',
    type: 'info',
    message: t.saveFailed,
    detail: t.leaveWarning,
    buttons: t.leaveButtons,
    defaultId: 0,
    cancelId: 0,
  });
  return result.response === 1;
}

function resolveDesktopIconPath(): string | undefined {
  const candidates = [
    path.resolve(srcDir, '..', 'build', 'icon.png'),
    path.resolve(appRoot, 'web', 'dist', 'icon-512.png'),
  ];
  return candidates.find((p) => existsSync(p));
}

function buildWindowOptions(preloadPath: string): BrowserWindowConstructorOptions {
  const backgroundColor = currentTheme === 'light' ? '#f7f7f8' : '#080808';
  const iconPath = resolveDesktopIconPath();
  const base: BrowserWindowConstructorOptions = {
    width: 1440,
    height: 920,
    minWidth: 960,
    minHeight: 620,
    show: true,
    title: 'OpenDesign TV',
    ...(iconPath ? { icon: iconPath } : {}),
    backgroundColor,
    webPreferences: {
      backgroundThrottling: true,
      preload: preloadPath,
      ...(candidate ? { partition: 'persist:opentv-candidate-' + API_ENV } : {}),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
      v8CacheOptions: 'bypassHeatCheck',
    },
  };

  if (platform === 'darwin') {
    return {
      ...base,
      titleBarStyle: 'hiddenInset',
      trafficLightPosition: { x: 16, y: 14 },
    };
  }

  if (platform === 'win32') {
    return {
      ...base,
      titleBarStyle: 'hidden',
      titleBarOverlay: {
        color: backgroundColor,
        symbolColor: currentTheme === 'light' ? '#111111' : '#f5f5f5',
        height: 40,
      },
    };
  }

  return base;
}

function dispatchMenuAction(action: DesktopMenuAction): void {
  if (action === 'reload-app' && mainWindow && !mainWindow.isDestroyed()) {
    recovery.reload();
    return;
  }
  if (mainWindow && !mainWindow.isDestroyed()) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
    mainWindow.webContents.send('opentv:menu-action', action);
  }
}

let updates: ReturnType<typeof createDesktopUpdates>;
let updateStatus: UpdateStatus = null;
function sendUpdateStatus() {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('opentv:update-checking', updates.manual);
    mainWindow.webContents.send('opentv:update-status', updateStatus);
  }
}

// The in-app notice works without notification permission. Load it only once
// an update is staged, and never while a minimum version is enforced.
let updateBanner: UpdateBanner | undefined;
let loadingBanner: Promise<void> | undefined;
function syncUpdateBanner() {
  const staged = updates?.staged;
  const ready = staged && !updates.mandatory ? staged.target : undefined;
  if (updateBanner || !ready) return updateBanner?.sync(ready);
  loadingBanner ??= import('./updateBanner.ts').then(({ createUpdateBanner }) => {
    updateBanner = createUpdateBanner({
      send(state) {
        if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('opentv:update-ready', state);
      },
      report: event => updateTracking?.report(event),
      store: path.join(app.getPath('userData'), 'update-reminders.json'),
    });
    app.on('will-quit', updateBanner.dispose);
  });
  void loadingBanner.then(syncUpdateBanner, () => {});
}

function checkForUpdates() {
  if (shutdown.active) return;
  if (updates.manual) return updates.check('manual');
  const check = updates.check('manual');
  sendUpdateStatus();
  return check.finally(sendUpdateStatus);
}

function registerIpc(): void {
  const fromMain = ({ sender, senderFrame: frame }: Pick<Electron.IpcMainInvokeEvent, 'sender' | 'senderFrame'>) => {
    const win = mainWindow;
    return win && !win.isDestroyed() && sidecarAppUrl && sender === win.webContents && frame &&
      frame === win.webContents.mainFrame && isUiUrl(frame.url, sidecarAppUrl) ? win : undefined;
  };
  function handle<Args extends unknown[]>(channel: string, run: (win: BrowserWindow, ...args: Args) => unknown) {
    ipcMain.handle(channel, (event, ...args: Args) => {
      const win = fromMain(event);
      if (win) return run(win, ...args);
    });
  }

  handle('opentv:storage', async (win, command: StorageCommand, group: StorageGroup) => {
    const frame = win.webContents.mainFrame;
    // Recheck after asynchronous scans and the native confirmation dialog.
    const trusted = () => win === mainWindow && !win.isDestroyed() &&
      frame === win.webContents.mainFrame && isUiUrl(frame.url, sidecarAppUrl);
    if (command === 'scan') return inventory.scan();
    if (!storageGroups.includes(group)) throw new Error('Invalid storage group');
    if (command === 'reveal') {
      const dir = await inventory.folder(group);
      if (!dir || !trusted() || await shell.openPath(dir)) throw new Error('Folder unavailable');
      return [];
    }
    if (command !== 'clean') throw new Error('Invalid storage command');
    await inventory.clean(group, async bytes => {
      if (!trusted()) return false;
      const locale = currentLocale();
      const t = storageText[locale];
      const action = group === 'models' ? t.remove : t.clean;
      const result = await dialog.showMessageBox(win, {
        title: 'OpenDesign TV', type: 'info',
        message: `${action} · ${t[group]} (${formatStorage(bytes, locale)})`,
        detail: group === 'models' ? t.modelWarning : t.warning,
        buttons: [t.cancel, action], defaultId: 0, cancelId: 0,
      });
      return result.response === 1 && Boolean(trusted());
    });
    return inventory.scan();
  });

  handle('opentv:check-for-updates', () => checkForUpdates());
  handle('opentv:update-ready-state', () => updateBanner?.state() ?? null);
  handle('opentv:update-ready-action', (_win, action: unknown, version: unknown, source: unknown) => {
    if (!updateBanner || typeof version !== 'string' || shutdown.active) return;
    if (action === 'shown') return updateBanner.shown(version);
    if (action === 'later') return updateBanner.later(version);
    const staged = updates.staged;
    if (action === 'restart' && staged?.target === version &&
        updateBanner.restart(version, source === 'settings' ? 'settings' : 'banner')) {
      // The shared path saves the canvas and refuses to stop running jobs.
      void restartAndInstall(staged.updater, version);
    }
  });
  handle('opentv:export-diagnostics', (_win, client: unknown) => diagnostics.exportArchive(client));
  handle('opentv:open-logs-dir', () => diagnostics.openLogs());
  handle('opentv:renderer-error', (_win, reason: unknown, fault: unknown) => diagnostics.rendererError(reason, fault));

  if (candidate) {
    handle('opentv:switch-api-environment', async (win, next: unknown) => {
      if ((next !== 'prod' && next !== 'test') || next === API_ENV || shutdown.active) return;
      const t = strings();
      const { response } = await dialog.showMessageBox(win, {
        title: 'OpenDesign TV', type: 'info',
        message: t.switchTo(next.toUpperCase()),
        detail: (next === 'prod' ? t.charges : '') + t.tasksStop,
        buttons: t.switchButtons,
        defaultId: 0, cancelId: 0,
      });
      if (response === 1 && win === mainWindow) await requestRelaunch(win, () => candidate.saveSelection(next));
    });
  }

  handle('opentv:select-folder', async parent => {
    const t = strings();
    const options = {
      title: t.folderTitle,
      buttonLabel: t.selectFolder,
      defaultPath: projectsDir,
      properties: ['openDirectory', 'createDirectory'] as Array<'openDirectory' | 'createDirectory'>,
    };
    const result = await dialog.showOpenDialog(parent, options);
    if (result.canceled || result.filePaths.length === 0) return null;
    return result.filePaths[0] ?? null;
  });

  handle('opentv:get-app-info', (): DesktopAppInfo => ({
    isDesktop: true,
    platform,
    arch: process.arch,
    appVersion: app.getVersion(),
    electronVersion: process.versions.electron ?? '',
    chromeVersion: process.versions.chrome ?? '',
    nodeVersion: process.versions.node ?? '',
    isPackaged: app.isPackaged,
    projectsDir,
  }));

  handle('opentv:set-locale', (_win, value: unknown) => {
    const next = parseUiLocale(value);
    if (!next || next !== value) return;
    nativeLocale = next;
    // Electron's system locale may already have changed since the last menu was built.
    if (strings() !== menuStrings) installMenu();
  });

  // Permission guide IPC is validated and served by the lazily loaded guide module; main-only channels stay restricted.
  const guideAllowed = (event: Electron.IpcMainInvokeEvent | Electron.IpcMainEvent, name: string) =>
    fromMain(event) || !['get-native-permissions', 'capture-window', 'cursor-overlay'].includes(name) && guideModule?.isPermissionGuideSender(event.sender);
  const guideHost: PermissionIpcHost = {
    mainWindow: () => mainWindow,
    fromMain,
    preloadPath: path.join(srcDir, 'preload.cjs'),
    iconPath: resolveDesktopIconPath,
    focusMain: focusMainWindow,
  };
  for (const name of ['get-native-permissions', 'open-permission-guide', 'close-permission-guide', 'relaunch-app', 'capture-window', 'cursor-overlay']) {
    ipcMain.handle('opentv:' + name, (event, ...args) => guideAllowed(event, name) ? loadPermissionGuide().then<unknown>(mod => name !== 'relaunch-app'
      ? mod.handlePermissionIpc(guideHost, name, event, args) : (mod.closePermissionGuideWindow(), requestRelaunch(mainWindow))) : undefined);
  }
  ipcMain.on?.('opentv:start-app-drag', event => {
    if (guideAllowed(event, 'start-app-drag')) void loadPermissionGuide().then(mod => mod.handlePermissionIpc(guideHost, 'start-app-drag', event, []));
  });

  handle(
    'opentv:set-theme',
    (_win, theme: 'light' | 'dark', themeSource?: 'light' | 'dark' | 'system') => {
      if (themeSource === 'system') {
        // Restore OS theme tracking before reading shouldUseDarkColors so window chrome matches OS immediately.
        nativeTheme.themeSource = 'system';
        currentTheme = nativeTheme.shouldUseDarkColors ? 'dark' : 'light';
      } else {
        currentTheme = theme === 'light' ? 'light' : 'dark';
        nativeTheme.themeSource = currentTheme;
      }
      if (mainWindow && !mainWindow.isDestroyed()) {
        const bg = currentTheme === 'light' ? '#f7f7f8' : '#080808';
        try {
          mainWindow.setBackgroundColor(bg);
        } catch {
          // Ignore on unsupported Electron platforms.
        }
        if (platform === 'win32') {
          try {
            mainWindow.setTitleBarOverlay({
              color: bg,
              symbolColor: currentTheme === 'light' ? '#111111' : '#f5f5f5',
              height: 40,
            });
          } catch {
            // fail-open: setBackgroundColor is unsupported on some Electron platforms.
          }
        }
      }
    },
  );

  handle('opentv:open-external', async (_win, url: string) => {
    if (!isAllowedExternalUrl(url)) {
      return { ok: false, error: 'Unsupported external URL protocol' };
    }
    try {
      await shell.openExternal(url);
      return { ok: true };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  });

  handle('opentv:window-minimize', win => win.minimize());
  handle('opentv:window-toggle-maximize', win => {
    if (win.isMaximized()) win.unmaximize();
    else win.maximize();
  });
  handle('opentv:window-close', win => win.close());
}

// Preserve the passive restart command across locale changes, including with no open window.
let menuUpdateVersion: string | undefined;
let menuStrings: ReturnType<typeof strings>;
function installMenu(): void {
  const readyVersion = menuUpdateVersion;
  const t = strings();
  const checkItem = {
    label: t.check,
    enabled: app.isPackaged && updateChannel !== 'none',
    click: () => { void checkForUpdates()?.catch(() => diagnostics.logger.log('updater', 'warn', 'check_failed')); },
  };
  const template: Array<Record<string, unknown>> = [
    ...(platform === 'darwin'
      ? [{
          label: 'OpenDesign TV',
          submenu: [
            { role: 'about', label: t.about },
            checkItem,
            ...(readyVersion ? [{
              label: t.restartToInstall(readyVersion),
              click: () => {
                const staged = updates.staged;
                if (staged?.target === readyVersion) void restartAndInstall(staged.updater, readyVersion);
              },
            }] : []),
            { type: 'separator' },
            { label: t.settings, accelerator: 'CmdOrCtrl+,', click: () => dispatchMenuAction('open-settings') },
            { type: 'separator' },
            { role: 'hide', label: t.hide },
            { role: 'hideOthers', label: t.hideOthers },
            { role: 'unhide', label: t.showAll },
            { type: 'separator' },
            { role: 'quit', label: t.quitApp },
          ],
        }]
      : []),
    {
      label: t.file,
      submenu: [
        // On Windows/Linux the renderer checks focus and dialogs before handling these shortcuts.
        {
          label: t.newProject,
          accelerator: 'CmdOrCtrl+N',
          registerAccelerator: platform === 'darwin',
          click: () => dispatchMenuAction('new-project'),
        },
        {
          label: t.connect,
          accelerator: 'CmdOrCtrl+O',
          registerAccelerator: platform === 'darwin',
          click: () => dispatchMenuAction('link-folder'),
        },
        { type: 'separator' },
        ...(platform === 'darwin'
          ? [{ role: 'close', label: t.close }]
          : [{ role: 'quit', label: t.quit }]),
      ],
    },
    {
      label: t.edit,
      submenu: [
        { role: 'undo', label: t.undo },
        { role: 'redo', label: t.redo },
        { type: 'separator' },
        { role: 'cut', label: t.cut },
        { role: 'copy', label: t.copy },
        { role: 'paste', label: t.paste },
        { role: 'selectAll', label: t.selectAll },
      ],
    },
    {
      label: t.view,
      submenu: [
        { label: t.reload, accelerator: 'CmdOrCtrl+R', click: () => dispatchMenuAction('reload-app') },
        { role: 'toggleDevTools', label: t.devTools },
        { type: 'separator' },
        { role: 'togglefullscreen', label: t.fullscreen },
      ],
    },
    ...(platform === 'darwin' ? [{
      role: 'windowMenu',
      label: t.window,
      submenu: [
        { role: 'minimize', label: t.minimize },
        { role: 'zoom', label: t.zoom },
        { type: 'separator' },
        { role: 'front', label: t.front },
      ],
    }] : []),
    // Windows uses a hidden title bar with an overlay. Settings exposes About & Updates.
    {
      label: t.help,
      submenu: [
        ...(platform === 'linux' ? [checkItem] : []),
        { label: t.exportDiagnostics + '…', accelerator: 'CmdOrCtrl+Shift+D', click: () => void diagnostics.exportArchive() },
        { label: t.openLogs, click: () => void diagnostics.openLogs() },
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
  menuStrings = t;
}

function openMainWindow(preferences = readDesktopPreferences(), initial = false): Promise<void> {
  if (startupFailed || shutdown.active) return Promise.resolve();
  if (mainWindow) return opening ?? Promise.resolve();
  // A Mac window can close before its service is ready. Its pending launch
  // must neither block a reopen nor drain activations for the replacement.
  const task = createMainWindow(preferences, initial).finally(() => {
    if (opening !== task) return;
    opening = undefined;
    void drainActivations();
  });
  return opening = task;
}

async function createMainWindow(preferences: typeof startupPreferences, initial: boolean): Promise<void> {
  const preloadPath = path.join(srcDir, 'preload.cjs');

  const savedTheme = preferences.theme;
  if (savedTheme === 'system' || savedTheme === undefined) {
    // Set themeSource to 'system' before sampling shouldUseDarkColors so reopened windows reflect live OS theme.
    nativeTheme.themeSource = 'system';
  }
  const startupTheme = resolveDesktopStartupTheme(
    savedTheme,
    Boolean(nativeTheme.shouldUseDarkColors),
  );
  currentTheme = startupTheme.resolved;
  nativeTheme.themeSource = startupTheme.themeSource;

  const win = new BrowserWindow(buildWindowOptions(preloadPath));
  timing.mark('window_shown');
  secureWindow(win, () => sidecarAppUrl, session.defaultSession, url => shell.openExternal(url), {
    onPermissionRequest: (permission, callback) =>
      void loadPermissionGuide().then(mod => mod.answerMediaPermission(permission, callback), () => callback(false)),
    onDisplayMediaRequest: (_request, callback) =>
      void loadPermissionGuide().then(mod => mod.pickDisplaySource(callback), () => callback({})),
  });
  mainWindow = win;
  win.webContents.on('did-finish-load', sendUpdateStatus);
  void win.webContents.setVisualZoomLevelLimits(1, 1);

  let closing = false;
  win.on('session-end', () => health?.end());
  win.once('ready-to-show', () => {
    if (closing || startupFailed || shutdown.active) return;
    health?.windowRevealed();
    if (platform === 'darwin' && typeof win.setWindowButtonPosition === 'function') {
      try {
        win.setWindowButtonPosition({ x: 16, y: 14 });
      } catch {
        // Ignore on unsupported Electron states.
      }
    }
  });

  // On macOS closing a window can abort navigation before 'closed' without
  // quitting the app. A cancelled save prompt must leave startup untouched.
  afterCanvasSave = guardCanvasLeave(win, () => startupFailed || shutdown.active, () => confirmDiscard(win), {
    canFlush: recovery.canFlush,
    onCloseApproved() {
      closing = true;
      health?.cancelLaunch();
    },
  });

  win.on('closed', () => {
    if (mainWindow === win) {
      mainWindow = null;
      opening = undefined;
      health?.cancelLaunch();
    }
  });

  await recovery.open(win, afterCanvasSave, {
    splash: splashUrl(currentTheme === 'light', currentLocale()),
    closing: () => closing,
    initialUrl(origin) {
      const target = pendingOpenTarget;
      pendingOpenTarget = null;
      const route = target ? desktopTargetRoute(target) : !pending.length && relaunchRoute;
      relaunchRoute = undefined;
      return route ? new URL(route, origin).href : origin;
    },
    launch: initial ? {
      sidecarReady: () => health?.sidecarReady(),
      loaded: () => health?.loaded(),
      failed: failStartup,
    } : undefined,
  });
}

app.on('open-url', (event, url) => {
  event.preventDefault();
  const link = parseLink(url, isolated);
  if (link) enqueue(link);
});

app.on('open-file', (event, filePath) => {
  const activation = findActivation([filePath], isolated);
  if (!activation || !('file' in activation)) return;
  event.preventDefault();
  enqueue(activation);
});

function focusMainWindow(win: BrowserWindow): void {
  if (win.isDestroyed()) return;
  const wasMinimized = win.isMinimized();
  const applyFocus = () => {
    if (win.isDestroyed()) return;
    if (platform === 'darwin') {
      app.focus?.({ steal: true });
    }
    if (!win.isVisible()) win.show();
    if (typeof win.moveTop === 'function') win.moveTop();
    win.focus();
    win.webContents.focus?.();
  };
  if (wasMinimized) {
    win.once('restore', () => {
      applyFocus();
    });
    win.restore();
    applyFocus();
    if (platform === 'darwin') {
      // macOS deminiaturize animation can settle after restore() returns and drop key window focus.
      setTimeout(() => applyFocus(), 150);
    }
    return;
  }
  applyFocus();
}

// Retain the Electron object too, so GC cannot detach live banner events.
let windowsUpdateToast: { notification: Notification; uri?: string; restart: () => void } | undefined;

app.on('second-instance', (_event, argv, cwd, data) => {
  const args = argv.slice(1);
  const request = platform === 'win32' ? toastRequest(args, data) : undefined;
  if (request) {
    if (request.updateToast && request.updateToast === windowsUpdateToast?.uri) windowsUpdateToast.restart();
    return;
  }
  const target = parseOpenTargetArgs(args);
  const activation = target ? { route: desktopTargetRoute(target) } : findActivation(args, isolated, cwd);
  if (activation) enqueue(activation);
  else if (mainWindow && !mainWindow.isDestroyed()) focusMainWindow(mainWindow);
  else if (shutdown.active) reopenRequested = true;
  else if (app.isReady()) void openMainWindow();
});

let reopenRequested = false;
app.on('window-all-closed', () => {
  if (platform !== 'darwin') {
    app.quit();
  } else if (updates?.staged && !shutdown.active && !startupFailed) {
    const target = updates.staged.target;
    void updateReadiness(sidecar.origin).then(async state => {
      if (state !== 'idle' || shutdown.active || mainWindow || draining || pending.length || updates.staged?.target !== target) return;
      reopenRequested = false;
      await shutdown.quit(async () => await updateReadiness(sidecar.origin) === 'idle' &&
        !reopenRequested && !mainWindow && !draining && !pending.length);
      if (!shutdown.active && (reopenRequested || pending.length)) void openMainWindow();
      if (!shutdown.active && !updates.staged) void updates.check('scheduled').catch(() => diagnostics.logger.log('updater', 'warn', 'check_failed'));
    });
  }
});

app.on('activate', () => {
  if (shutdown.active) {
    reopenRequested = true;
    return;
  }
  if (!mainWindow && app.isReady()) {
    void openMainWindow();
  } else if (mainWindow && !mainWindow.isDestroyed()) {
    focusMainWindow(mainWindow);
  }
});

app.on('before-quit', event => {
  if (startupFailed || !mainWindow || mainWindow.isDestroyed() || shutdown.active) return shutdown.beforeQuit(event);
  event.preventDefault();
  const win = mainWindow;
  void afterCanvasSave('quit', async () => {
    if (updates?.mandatory && await updateReadiness(sidecar.origin) === 'busy') {
      const t = strings();
      const { response } = await dialog.showMessageBox(win, {
        type: 'warning', message: t.stopTasks,
        buttons: t.stopButtons,
        defaultId: 0, cancelId: 0,
      });
      if (response !== 1) return false as const;
    }
    win.hide();
    shutdown.beforeQuit(event);
  });
});

const restartAndInstall: typeof shutdown.restartAndInstall = async (updater, version) => {
  if (updates.staged?.target !== version) return;
  if (await updateReadiness(sidecar.origin) !== 'idle') {
    if (!updates.mandatory) dialog.showErrorBox('OpenDesign TV', strings().waitForTasks);
    return;
  }
  const win = mainWindow;
  if (!win || win.isDestroyed()) return shutdown.restartAndInstall(updater, version).finally(() => {
    if (!shutdown.active && (reopenRequested || pending.length)) void openMainWindow();
  });
  await afterCanvasSave('quit', async () => {
    // Never hide the window or stop the service until the final check succeeds.
    win.setEnabled(false);
    try {
      await shutdown.restartAndInstall(updater, version);
      if (!shutdown.active) return false as const;
    } finally {
      if (!shutdown.active && !win.isDestroyed()) win.setEnabled(true);
    }
  });
  if (!shutdown.active && pending.length) void drainActivations();
};

function createUpdates() {
  let waitingForJobs: string | undefined;
  // The macOS application menu remains available after closing the last window.
  function show(options: MessageBoxOptions) {
    options.title = 'OpenDesign TV';
    return mainWindow && !mainWindow.isDestroyed()
      ? dialog.showMessageBox(mainWindow, options)
      : dialog.showMessageBox(options);
  }

  return createDesktopUpdates({
    initialize: initializeUpdates,
    logger: diagnostics.logger.updater,
    macLocation: async () => (await import('./macInstall.ts')).macInstallEligibility(process.execPath, () => (app as typeof app & { isInApplicationsFolder(): boolean }).isInApplicationsFolder()),
    report(event) {
      diagnostics.logger.log('updater', 'error_category' in event ? 'warn' : 'info', event.type, {
        outcome: 'outcome' in event ? event.outcome : undefined,
        category: 'error_category' in event ? event.error_category : undefined,
      });
      updateTracking?.report(event);
    },
    packaged: app.isPackaged,
    channel: updateChannel,
    currentVersion: app.getVersion(),
    changed: syncUpdateBanner,
    status(value) {
      updateStatus = value;
      if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('opentv:update-status', value);
    },
    invalidated() {
      windowsUpdateToast = undefined;
      if (menuUpdateVersion) {
        menuUpdateVersion = undefined;
        installMenu();
      }
    },
    async required(version, ready, url, move) {
      const t = strings();
      const state = await updateReadiness(sidecar.origin);
      if (shutdown.active) return;
      const message = t.required(version);
      if (state === 'busy') {
        // Leave the canvas usable so the user can inspect or cancel stuck work.
        if (waitingForJobs !== version && Notification.isSupported()) {
          waitingForJobs = version;
          const notice = new Notification({
            title: message, silent: true,
            body: t.waiting,
          });
          notice.show();
        }
        return 'wait';
      }
      waitingForJobs = undefined;
      const install = state === 'idle' && ready;
      const { response } = await show({
        type: 'warning', message,
        detail: move ? t.move : state === 'unavailable' ? t.paused : install ? t.unsupportedVersion : t.retryRequired,
        buttons: [install ? t.saveRestart : t.recheck, t.downloadManually, t.quit + '…'],
        defaultId: 0, cancelId: 2,
      });
      if (shutdown.active) return;
      if (response === 0) return install ? 'restart' : 'retry';
      if (response === 1) {
        await shell.openExternal(url).catch(() => dialog.showErrorBox('OpenDesign TV', url));
      } else {
        // Escape also reaches this path. Never exit or launch a browser implicitly.
        const confirm = await show({
          type: 'question', message: t.confirmQuit,
          buttons: [t.cancel, t.quit], defaultId: 0, cancelId: 0,
        });
        if (confirm.response === 1) app.quit();
      }
      return 'wait';
    },
    async notify(notice) {
      if (shutdown.active) return;
      const t = strings();
      const details = {
        move: t.move,
        current: t.current(app.getVersion()),
        development: t.development,
        unsupported: t.unsupported,
        failed: t.failed,
        download: t.download,
        open: t.open,
      };
      await show({
        type: 'info',
        message: notice === 'current'
          ? t.upToDate
          : t.checkFailed,
        detail: details[notice],
        buttons: [t.ok],
        defaultId: 0,
        cancelId: 0,
      });
    },
    userData: app.getPath('userData'),
    openExternal: url => shell.openExternal(url),
    async promptRelease(version, shown) {
      if (shutdown.active || (!updates.manual && (!mainWindow || mainWindow.isDestroyed()))) return;
      const t = strings();
      const dialog = show({
        type: 'info',
        message: t.available(version),
        detail: t.manual,
        buttons: t.downloadButtons,
        defaultId: 1,
        cancelId: 1,
      });
      shown();
      const { response } = await dialog;
      if (response === 0) return 'open';
      return response === 2 ? 'skip' : 'later';
    },
    nativeMacUpdater: autoUpdater,
    async showReady(version, restart, shown, failed) {
      if (shutdown.active) return;
      // On macOS isSupported() can be true even when the user hasn't granted
      // permission. Keep a passive command available even with no window open.
      if (platform === 'darwin') {
        menuUpdateVersion = version;
        installMenu();
      }
      if (!Notification.isSupported()) return;
      const t = strings();
      const notification = new Notification({
        title: t.ready(version),
        body: t.automatic,
        silent: true,
        ...(platform === 'darwin' ? { actions: [{ type: 'button' as const, text: t.restart }] } : {}),
      });
      let activate = restart;
      if (platform === 'win32') {
        // Use Windows protocol activation for both the banner and its retained
        // card. Electron generates a fresh UUID for each Notification. Only
        // this running instance can match it to the current staged update.
        const updateProtocol = updateProtocolFor(isolated);
        const useProtocol = await ownsUpdateProtocol(app, process.execPath, updateProtocol);
        if (shutdown.active || updates.staged?.target !== version) return;
        const launch = useProtocol ? `${updateProtocol}://restart/${notification.id}` : `type=click&tag=${notification.id}`;
        activate = () => {
          if (windowsUpdateToast?.notification === notification &&
              !shutdown.active && updates.staged?.target === version) restart();
        };
        windowsUpdateToast = { notification, uri: useProtocol ? launch : undefined, restart: activate };
        const xml = (text: string) => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
        notification.toastXml = `<toast activationType="${useProtocol ? 'protocol' : 'foreground'}" launch="${xml(launch)}">` +
          `<visual><binding template="ToastGeneric"><text>${xml(notification.title)}</text>` +
          `<text>${xml(notification.body)}</text></binding></visual><audio silent="true"/></toast>`;
        // Keep Electron's COM path for installs without our protocol handler.
        Notification.handleActivation(details => {
          if (details.type === 'click' && details.arguments === launch) activate();
        });
      }
      notification.once('show', shown);
      notification.once('failed', (_event, error) => failed(error));
      notification.once('click', activate);
      notification.once('action', activate);
      notification.show();
    },
    async confirmRestart(version, shown) {
      if (shutdown.active) return;
      const t = strings();
      const dialog = show({
        type: 'info',
        message: t.confirm(version),
        detail: t.later,
        buttons: t.restartButtons,
        defaultId: 1,
        cancelId: 1,
      });
      shown();
      const result = await dialog;
      if (!shutdown.active) return result.response === 0;
    },
    restartAndInstall,
  });
}

void app.whenReady().then(async () => {
  timing.mark('electron_ready');
  health?.electronReady();
  if (platform !== 'win32') powerMonitor.on('shutdown', () => health?.end());
  app.setName('OpenDesign TV');

  if (platform === 'darwin') autoUpdater.on('error', error => {
    diagnostics.logger.log('updater', 'warn', 'native_error', { category: updateErrorCategory(error) });
  });
  if (existsSync(path.join(profile, 'relaunch-route.json'))) {
    relaunch = await import('./updateRelaunch.ts');
    relaunchRoute = relaunch.consume(profile, app.getVersion(), isolated, pending, Boolean(pendingOpenTarget));
  }
  updates = createUpdates();
  diagnostics.ready();
  registerIpc();
  installMenu();
  if (performanceTracker) {
    app.on('will-quit', startMemorySampler(performanceTracker, () => app.getAppMetrics(), () => sidecar.readRss()));
  }
  // Only cross-version confirmations need tracking before the first check.
  const pendingUpdate = ['pending-update.json', 'pending-update-results.json'].some(file => existsSync(path.join(profile, file)));
  await Promise.all([openMainWindow(startupPreferences, true), pendingUpdate && initializeUpdates()]);
  if (startupFailed || shutdown.active) return;
  if (cacheDir) {
    flushCompileCache();
    void pruneOldCaches(cacheDir).catch(() => {});
  }
  app.on('browser-window-focus', () => {
    sidecar.refreshProjects();
    updateBanner?.refresh();
  });
  powerMonitor.on('resume', () => {
    sidecar.refreshProjects();
    updateBanner?.refresh();
  });
  const stopUpdates = updates.start(powerMonitor);
  app.on('will-quit', stopUpdates);
}).catch(failStartup);

// A renderer crash can also reject loadURL, or arrive after it resolves but
// before the first paint. Report and shut down once for either ordering.
async function failStartup(error: unknown) {
  if (startupFailed || shutdown.active) return;
  startupFailed = true;
  try {
    // Both reporters have bounded flushes. A telemetry failure must never
    // prevent local recovery or trigger a second launch report.
    await Promise.allSettled([health?.failed(error), diagnostics.startupFailed(error)]);
  } finally {
    // The failed window cannot service a canvas save request.
    await shutdown.quit();
  }
}
