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
