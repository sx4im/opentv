import type { NativeLocale } from './i18n.ts';
import type { BrowserWindow, dialog } from 'electron';
import type { guardCanvasLeave } from './canvasLeave.ts';
import type { DesktopSidecarManager } from './sidecar.ts';
import { superviseSidecar } from './sidecarSupervisor.ts';
import { guardNavigation } from './window-security.ts';
import { guardRenderer } from './rendererGuard.ts';
import { showRecoveryPage, type Incident } from './recoveryPage.ts';
import type { startDiagnostics } from './observability.ts';

export function desktopRecovery(options: {
  tracker?: import('./startup.ts').DesktopTracker;
  diagnostics: Pick<ReturnType<typeof startDiagnostics>,
    'incidentId' | 'exportArchive' | 'openLogs' | 'rendererGone' | 'rendererLoadFailed' | 'rendererHung' | 'serviceUnhealthy'>;
  Window: typeof BrowserWindow;
  dialogs: typeof dialog;
  manager: DesktopSidecarManager;
  locale: () => NativeLocale;
  shuttingDown: () => boolean;
  publish: (url: string | null) => void;
  ready: () => void;
  rendererGone?: (reason: string) => void;
}) {
  const { diagnostics, Window, dialogs, locale, shuttingDown } = options;

  let abandonedBoot = false;
  let view: { canFlush(): boolean; resume(): void; unavailable(): void; reload(): void } | undefined;
  const service = superviseSidecar(options.manager, {
    offline(reason) {
      options.publish(null);
      // The manager captures the exit code and any fault IPC before notifying us.
      if (reason === 'health') diagnostics.serviceUnhealthy();
    },
    recovered() { view?.resume(); },
    exhausted() { view?.unavailable(); },
  });

  async function open(win: BrowserWindow, afterCanvasSave: ReturnType<typeof guardCanvasLeave>, {
    closing, initialUrl, launch, splash,
  }: {
    splash?: string;
    closing?: () => boolean;
    initialUrl?: (origin: string) => string;
    launch?: { sidecarReady(): void; loaded(): void; failed(error: unknown): void };
  } = {}) {
    const live = () => !shuttingDown() && !closing?.() && !win.isDestroyed();
    // Only the first window has a launch. Until both milestones, failStartup
    // owns failures even in builds where telemetry is disabled.
    let revealed = false;
    if (launch) win.once('ready-to-show', () => { revealed = true; });
    let page: BrowserWindow | undefined;
    let loadedUrl: string | undefined;
    const awaitingWorkspace = () => !revealed || !loadedUrl;
    let needsLoad = true;
    let paused = false;
    let retrying: Promise<void> | undefined;
    let navigation = 0;
    function dismiss() {
      const previous = page;
      // Retire the modal before destroy() can synchronously emit 'closed'.
      page = undefined;
      if (previous && !previous.isDestroyed()) previous.destroy();
    }
    function show(incident: Incident) {
      if (!live()) return;
      dismiss();
      options.publish(null);
      paused = true;
      const modal = showRecoveryPage(Window, dialogs, win, diagnostics, incident, locale(), retry, () => {
        if (!live() || page !== modal) return;
        if (needsLoad) {
          dispose();
          win.destroy();
        } else win.webContents.send('opentv:service-offline');
      });
      page = modal;
    }

    function unavailable() {
      if (!live()) return;
      if (launch && awaitingWorkspace()) return launch.failed(new Error('Local service unavailable'));
      show({ type: 'Sidecar', reason: 'unavailable' });
    }

    async function navigate(url: string, recovered: boolean) {
      const attempt = ++navigation;
      needsLoad = true;
      // Keep the route, never the old origin (including a //-prefixed pathname).
      const target = new URL(!loadedUrl && initialUrl ? initialUrl(url) : url);
      if (loadedUrl) {
        const source = new URL(win.webContents.getURL() || loadedUrl);
        if (source.origin === new URL(loadedUrl).origin) {
          target.pathname = source.pathname;
          target.search = source.search;
          target.hash = source.hash;
        }
      }
      // The preload can invoke main-process handlers before did-finish-load.
      options.publish(url);
      try {
        await win.loadURL(target.href);
      } catch (error) {
        // A crash or a concurrent service restart owns its own recovery path.
        if (live() && attempt === navigation && service.url === url && !paused) {
          if (launch && awaitingWorkspace()) return launch.failed(error);
          diagnostics.rendererLoadFailed();
          show({ type: 'Renderer', reason: 'load-failed' });
        }
        return;
      }
      if (!live() || attempt !== navigation) return;
      if (service.url !== url || paused) return;
      if (!loadedUrl) launch?.loaded();
      loadedUrl = url;
      needsLoad = false;
      options.ready();
      if (recovered) win.webContents.send('opentv:service-recovered');
    }

    function resume(recovered = true) {
      const url = service.url;
      if (!live() || !url || paused) return;
      if (needsLoad) void navigate(url, recovered);
      else if (loadedUrl === url) {
        options.publish(url);
        options.ready();
        win.webContents.send('opentv:service-recovered');
      } else {
        // A new port requires a real navigation. Respect Stay on a failed save.
        void afterCanvasSave('reload', () => {
          if (live() && service.url === url) void navigate(url, true);
        });
      }
    }

    function retry() {
      // Menu accelerators bypass the modal's busy flag.
      return retrying ??= restart().finally(() => { retrying = undefined; });
    }

    async function restart() {
      if (!live()) return;
      const restarting = !service.url;
      if (restarting) await service.retry();
      if (!live() || !service.url) return;
      dismiss();
      paused = false;
      resetBreaker();
      resume(restarting);
    }

    function reload() {
      if (paused) return void retry();
      if (!service.url) return;
      if (loadedUrl !== service.url) return resume();
      void afterCanvasSave('reload', () => {
        if (live() && loadedUrl === service.url) win.webContents.reload();
      });
    }

    const { dispose, resetBreaker } = guardRenderer(win, {
      dialogs, locale, afterCanvasSave, active: live,
      reload() {
        needsLoad = true;
        if (service.url && !paused) void navigate(service.url, false);
      },
      hung: diagnostics.rendererHung,
      crashed(reason, exitCode, pause) {
        diagnostics.rendererGone(reason, exitCode);
        if (launch && awaitingWorkspace()) return launch.failed(new Error('Renderer crashed'));
        options.rendererGone?.(reason);
        navigation++;
        needsLoad = true;
        if (pause) show({ type: 'Renderer', reason });
        else if (service.url && !paused) void navigate(service.url, false);
      },
    });
    guardNavigation(win, () => service.url);
    void import('./blank-window.ts').then(({ guardBlankWindow }) =>
      guardBlankWindow(win, () => live() && !paused && !needsLoad && service.url === loadedUrl ? loadedUrl : undefined,
        reload, options.tracker),
    ).catch(() => console.warn('Blank window probe unavailable'));
    win.on('closed', () => {
      if (launch && !loadedUrl) abandonedBoot = true;
      view = undefined;
      options.publish(null);
      dismiss();
    });

    if (splash) {
      // A close can interrupt the data URL. The splash has no editor to flush.
      await win.loadURL(splash).catch(() => {});
      if (!live() || paused) return;
    }
    let started;
    try {
      // Closing the initial window can leave a failed boot without a UI.
      // A deliberate reopen can retry it. Pending boots and restarts are shared.
      const retryBoot = abandonedBoot && service.paused;
      abandonedBoot = false;
      started = await (retryBoot ? service.retry() : service.start());
    } catch (error) {
      if (!live()) return;
      if (launch) return launch.failed(error);
    }
    if (!live()) return;
    // A live renderer can already have edits before the initial load resolves.
    view = {
      canFlush: () => live() && (!needsLoad ||
        (!!launch && awaitingWorkspace() && !win.webContents.getURL().startsWith('data:'))),
      resume, unavailable, reload,
    };
    if (!started) return unavailable();
    launch?.sidecarReady();
    await navigate(started.appUrl, false);
  }

  return {
    start: service.start,
    open,
    stop: service.stop,
    reload: () => view?.reload(),
    canFlush: () => view?.canFlush() ?? false,
  };
}
