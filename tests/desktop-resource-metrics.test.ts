import assert from 'node:assert/strict';
import { test } from 'node:test';

test('sidecar heap sample checks consent at each tick, caps volume and stops on shutdown', async t => {
  const { monitorHeap } = await import('../server/desktop-watchdog.ts');
  t.mock.timers.enable({ apis: ['setInterval'] });
  let active = false;
  const events: unknown[] = [];
  const tracker = { isActive: () => active, capture: (...args: unknown[]) => { events.push(args); } };
  const read = () => ({ used_heap_size: 75, heap_size_limit: 100 });
  monitorHeap(tracker, 0.05, read);
  const stop = monitorHeap(tracker, 0.01, read);
  t.mock.timers.tick(60_000);
  active = true;
  t.mock.timers.tick(59_999);
  assert.deepEqual(events, []);
  t.mock.timers.tick(1);
  assert.deepEqual(events, [['daemon-health', {
    heap_used_bytes: 75, heap_limit_bytes: 100, heap_usage_pct: 75,
  }, { surface: 'desktop' }]]);
  active = false;
  t.mock.timers.tick(60_000);
  stop();
  active = true;
  t.mock.timers.tick(60_000);
  assert.equal(events.length, 1);
});

test('desktop FPS measures short visible windows only, cancels on revoke and never resamples on grant', async t => {
  const { sampleFps } = await import('../web/src/tracking/fps.ts');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let active = true;
  let frame: FrameRequestCallback | undefined;
  let sync = () => {};
  const events: unknown[] = [];
  const doc = Object.assign(new EventTarget(), { hidden: false });
  const host = { document: doc, requestAnimationFrame(callback: FrameRequestCallback) { frame = callback; return 1; },
    cancelAnimationFrame() { frame = undefined; } };
  const start = (sample: number) => sampleFps(() => active, cb => { sync = cb; },
    (...args) => events.push(args), sample, host);
  start(0.05);
  t.mock.timers.tick(60_000);
  assert.equal(typeof frame, 'undefined');
  start(0.01);
  t.mock.timers.tick(60_000);
  const tick = (now: number) => { const cb = frame; frame = undefined; cb?.(now); };
  for (let ms = 0; ms <= 2000; ms += 20) tick(ms);
  assert.deepEqual(events, [['desktop_fps_sample', { fps: 50 }]]);
  t.mock.timers.tick(59_999);
  assert.equal(typeof frame, 'undefined');
  t.mock.timers.tick(1);
  tick(100);
  doc.hidden = true;
  doc.dispatchEvent(new Event('visibilitychange'));
  assert.equal(typeof frame, 'undefined');
  doc.hidden = false;
  doc.dispatchEvent(new Event('visibilitychange'));
  t.mock.timers.tick(60_000);
  tick(200);
  active = false;
  sync();
  assert.equal(typeof frame, 'undefined');
  t.mock.timers.tick(120_000);
  assert.equal(events.length, 1);
  active = true;
  sync();
  t.mock.timers.tick(60_000);
  assert.equal(typeof frame, 'function');
});

test('a persistent blank workspace requests one guarded reload, independent of sampling and consent', async t => {
  const { guardBlankWindow } = await import('../desktop/src/blank-window.ts');
  const { EventEmitter } = await import('node:events');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const tick = async (ms: number) => {
    t.mock.timers.tick(ms);
    await new Promise(resolve => setImmediate(resolve));
  };
  const events: unknown[] = [];
  const origin = 'http://127.0.0.1:4500';
  let blank = true;
  let url = origin + '/private';
  let reloads = 0;
  let active = true;
  const create = (sample: number) => {
    const webContents = Object.assign(new EventEmitter(), { getURL: () => url, executeJavaScript: async () => blank });
    const win = Object.assign(new EventEmitter(), {
      webContents, isDestroyed: () => false, isVisible: () => true, isMinimized: () => false,
    });
    guardBlankWindow(win, () => origin, () => { reloads++; },
      { isActive: () => active, capture: (...args: unknown[]) => { events.push(args); } }, sample);
    webContents.emit('did-finish-load');
    return win;
  };
  const win = create(0);
  await tick(15_000);
  assert.equal(reloads, 0);
  blank = false;
  await tick(5000);
  assert.equal(reloads, 0);
  blank = true;
  win.webContents.emit('did-finish-load');
  await tick(15_000);
  url = 'https://example.invalid/';
  await tick(5000);
  assert.equal(reloads, 0);
  url = origin;
  win.webContents.emit('did-finish-load');
  await tick(15_000);
  await tick(5000);
  assert.equal(reloads, 1);
  assert.deepEqual(events, [['desktop_recovery_event', { reason: 'blank_screen', action: 'reload' }, { surface: 'desktop' }]]);
  win.webContents.emit('did-finish-load');
  await tick(15_000);
  await tick(5000);
  assert.equal(reloads, 1);
  active = false;
  create(0);
  create(0.9);
  create(0).emit('closed');
  await tick(15_000);
  await tick(5000);
  assert.equal(reloads, 3);
  assert.equal(events.length, 1);
});

test('white-screen confirmation cannot cross a route change or reload an editor with a save hook', async t => {
  const { guardBlankWindow } = await import('../desktop/src/blank-window.ts');
  const { runInNewContext } = await import('node:vm');
  const { EventEmitter } = await import('node:events');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const tick = async (ms: number) => {
    t.mock.timers.tick(ms);
    await new Promise(resolve => setImmediate(resolve));
  };
  const origin = 'http://localhost:10000';
  let url = origin;
  let reloads = 0;
  const window = { flushCanvasSaves: undefined as undefined | (() => void) };
  const root = { firstElementChild: null, textContent: '' };
  const document = { readyState: 'complete', hidden: false, getElementById: (id: string) => id === 'root' && root };
  const webContents = Object.assign(new EventEmitter(), {
    getURL: () => url, executeJavaScript: async (code: string) => runInNewContext(code, { document, window }),
  });
  guardBlankWindow(Object.assign(new EventEmitter(), {
    webContents, isDestroyed: () => false, isVisible: () => true, isMinimized: () => false,
  }), () => origin, () => { reloads++; });
  await tick(15_000);
  url += '/other';
  await tick(5000);
  assert.equal(reloads, 0);
  webContents.emit('did-finish-load');
  window.flushCanvasSaves = () => {};
  await tick(15_000);
  await tick(5000);
  assert.equal(reloads, 0);
  window.flushCanvasSaves = undefined;
  webContents.emit('did-finish-load');
  await tick(15_000);
  await tick(5000);
  assert.equal(reloads, 1);
});
