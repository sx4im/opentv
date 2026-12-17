import type { DesktopTracker } from './startup.ts';

type Listener = { on(event: string, listener: () => void): unknown };
type WindowProbe = Listener & {
  isDestroyed(): boolean;
  isVisible(): boolean;
  isMinimized(): boolean;
  webContents: Listener & { getURL(): string; executeJavaScript(code: string): Promise<boolean> };
};

const sampled = Math.random();
let lastReport = -Infinity;

// The renderer returns a boolean only. Never read canvas contents or take screenshots.
const check = `(() => {
  const root = document.getElementById('root');
  return document.readyState === 'complete' && !document.hidden && !!root &&
    !root.firstElementChild && !root.textContent.trim() && !window.flushCanvasSaves;
})()`;

export function guardBlankWindow(
  win: WindowProbe, current: () => string | undefined, reload: () => void,
  tracker?: DesktopTracker, sample = sampled,
) {
  if (win.isDestroyed()) return;
  const contents = win.webContents;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let generation = 0;
  let done = false;
  function reset() {
    generation++;
    clearTimeout(timer);
  }
  function schedule() {
    reset();
    if (done) return;
    const attempt = generation;
    timer = setTimeout(() => void probe(attempt), 15_000);
    timer.unref();
  }
  async function probe(attempt: number, previousUrl?: string) {
    try {
      const origin = current();
      if (done || !origin || win.isDestroyed() || !win.isVisible() || win.isMinimized()) return;
      const url = contents.getURL();
      if (previousUrl && previousUrl !== url) return;
      if (new URL(url).origin !== new URL(origin).origin || !await contents.executeJavaScript(check)) return;
      if (generation !== attempt || current() !== origin || win.isDestroyed() || !win.isVisible() ||
          win.isMinimized() || contents.getURL() !== url) return;
      if (!previousUrl) {
        timer = setTimeout(() => void probe(attempt, url), 5000);
        timer.unref();
        return;
      }
      done = true;
      reload();
      const now = performance.now();
      if (sample < 0.05 && now - lastReport >= 60_000 && tracker?.isActive()) {
        lastReport = now;
        tracker.capture('desktop_recovery_event', { reason: 'blank_screen', action: 'reload' }, { surface: 'desktop' });
      }
    } catch {
      // A navigation can destroy the JS context. Only positive checks warrant a reload.
      if (generation === attempt) reset();
    }
  }
  contents.on('did-finish-load', schedule);
  contents.on('did-start-loading', reset);
  win.on('show', schedule);
  win.on('restore', schedule);
  win.on('closed', () => { done = true; reset(); });
  schedule();
}
