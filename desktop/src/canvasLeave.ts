import type { BrowserWindow } from 'electron';

// Keep the sidecar alive until the renderer finishes. Only the main process
// prompts, so a late renderer reply cannot display another dialog or discard edits.
export function guardCanvasLeave(
  win: BrowserWindow,
  shuttingDown: () => boolean,
  confirmDiscard: () => Promise<boolean>,
  { canFlush = () => true, onCloseApproved }: {
    canFlush?: () => boolean;
    onCloseApproved?: () => void;
  } = {},
) {
  let checking = false;
  let closing = false;
  let reloading = false;

  async function evaluate(script: string, timeout: number) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        win.webContents.executeJavaScript(script),
        new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), timeout); }),
      ]);
    } catch {
      // fail-open: a crashed renderer cannot respond. Leave its draft available for recovery.
      return undefined;
    } finally {
      clearTimeout(timer);
    }
  }

  async function afterCanvasSave(action: 'close' | 'reload' | 'quit', proceed: () => void | Promise<void | false>) {
    if (checking || closing || shuttingDown() || win.isDestroyed()) return;
    checking = true;
    try {
      // There is nothing to flush before the first load or after a renderer crash.
      const saved = !canFlush() || await evaluate('window.flushCanvasSaves?.() ?? true', 7500);
      const unresponsive = saved === undefined;
      if (win.isDestroyed()) return;
      if (!saved && canFlush() && (!await confirmDiscard() || win.isDestroyed())) return;
      if (action === 'reload') reloading = true;
      else closing = true;
      // A hung renderer may never dispatch beforeunload. Start shutdown first
      // so window-all-closed cannot race the updater's quitAndInstall.
      try {
        if (action === 'close') onCloseApproved?.();
        if (!unresponsive || action !== 'close') {
          // Final update validation can abort an approved restart.
          if (await proceed() === false) closing = false;
        }
      } catch (error) {
        closing = reloading = false;
        throw error;
      }
      if (unresponsive && closing && !win.isDestroyed()) {
        // A hung PUT can outlive the deadline in a responsive renderer.
        // destroy() skips pagehide, so record the approved discard first.
        await evaluate('window.discardCanvasDrafts?.()', 300);
        if (!win.isDestroyed()) win.destroy();
      }
    } finally {
      checking = false;
    }
  }

  win.on('close', event => {
    if (closing || shuttingDown()) return;
    event.preventDefault();
    void afterCanvasSave('close', () => win.close());
  });
  win.webContents.on('will-prevent-unload', event => {
    // Electron uses preventDefault here to override a renderer veto.
    if (closing || reloading || shuttingDown()) event.preventDefault();
  });
  win.webContents.on('did-finish-load', () => { reloading = false; });
  win.webContents.on('did-fail-load', () => { reloading = false; });
  return afterCanvasSave;
}
