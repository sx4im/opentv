import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { it } from 'node:test';
import { createUpdateTracking } from '../../desktop/src/updateTracking.ts';
import { OpenTvTracker } from '../../server/tracking.ts';

it('uses bounded test versions and measures the interval between download and install', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'update-channel-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const events: Record<string, unknown>[] = [];
  const tracker = new OpenTvTracker({ spmA: null });
  tracker.isActive = () => true;
  tracker.capture = (event, props) => events.push({ event, ...props });
  const launch = (version: string) => createUpdateTracking(dir, dir, version, tracker, 'test');
  const { report } = launch('0.1.3-test.3');
  const target = '0.1.3-test.4';
  report({ type: 'check_started', trigger: 'startup', metadata_only: false, install_location: 'applications' });
  report({ type: 'download_finished', target, outcome: 'success', duration_ms: 25, differential: false });
  report({ type: 'install_skipped', target, reason: 'offline' });
  report({ type: 'install_started', target, mode: 'restart' });
  launch(target);
  launch(target);
  assert.equal(events.length, 5);
  assert.ok(events.every(event => event.release_channel === 'test' && event.update_source === 'test'));
  assert.equal(events[0].install_location, 'applications');
  assert.equal(events[0].current_version, '0.1.3-test.3');
  assert.equal(events[2].reason, 'offline');
  assert.ok(Number.isSafeInteger(events[3].time_since_download_ms));
  assert.equal(events[4].outcome, 'success');
  assert.equal(events[4].target_version, target);
  launch('1.0.0-private').report({ type: 'install_skipped', target: '1.0.2-private', reason: 'withdrawn' });
  assert.doesNotMatch(JSON.stringify(events), /private/);
});

it('observes connection results without changing host responses or forwarding identifiers', async () => {
  const { observeConnection } = await import('../../server/connection-tracking.ts');
  const events: Record<string, unknown>[] = [];
  const tracker = new OpenTvTracker({ spmA: null });
  tracker.capture = (event, props, ctx) => events.push({ event, ...props, surface: ctx?.surface });
  const request = new Request('http://localhost/', { headers: { 'X-OpenTV-Surface': 'desktop' } });
  const result = { ok: false, message: 'private' };
  const run = () => Promise.resolve(result);
  assert.equal(await observeConnection(tracker, request, 'mcp_check', run, value => value.ok), result);
  await assert.rejects(observeConnection(tracker, request, 'inspect', async () => {
    throw new Error('private');
  }, () => true), /private/);
  await observeConnection(tracker, new Request(request, { headers: { DNT: '1' } }), 'mcp_setup', run, () => true);
  await observeConnection(tracker, undefined, 'auto_connect', run, () => undefined);
  assert.equal(events.length, 2);
  assert.ok(events.every(e => e.event === 'agent_connect_finished' && e.surface === 'desktop' && e.outcome === 'failure'));
  assert.doesNotMatch(JSON.stringify(events), /private/);
});

it('recovers unconfirmed starts before the first launch result and reads legacy install markers', async t => {
  const { writeFile } = await import('node:fs/promises');
  const dir = await mkdtemp(path.join(os.tmpdir(), 'opentv-replay-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const tracker = new OpenTvTracker({ spmA: null });
  const events: Record<string, unknown>[] = [];
  tracker.isActive = () => true;
  tracker.capture = (event, props) => events.push({ event, ...props });
  tracker.flush = async () => ({ accepted: 0, duplicate: 0, dropped: 0, rejected: 0, pending: 1, status: 'pending' });
  const launch = (version: string) => createUpdateTracking(dir, dir, version, tracker);
  const source = launch('0.1.3');
  source.report({ type: 'install_started', target: '0.1.4', mode: 'quit' });
  await source.flush();
  events.length = 0;
  tracker.flush = async () => ({ accepted: 2, duplicate: 0, dropped: 0, rejected: 0, pending: 0, status: 'confirmed' });
  launch('0.1.4');
  assert.deepEqual(events.map(e => e.event), ['desktop_update_install_started', 'desktop_update_install_finished']);
  assert.equal(events[0].current_version, '0.1.3');
  await writeFile(path.join(dir, 'pending-update.json'), JSON.stringify({ target: '0.1.3', mode: 'quit' }));
  launch('0.1.3');
  assert.equal(events.at(-1)?.from_version, 'unknown');
  assert.equal(events.at(-1)?.outcome, 'success');
});

it('a rejected MCP setup preview preserves the rejection without counting a connection', async () => {
  const { observeConnection } = await import('../../server/connection-tracking.ts');
  const tracker = new OpenTvTracker({ spmA: null });
  tracker.capture = () => assert.fail('dry runs must not emit telemetry');
  const conflict = new Error('configuration conflict');
  await assert.rejects(observeConnection(tracker, undefined, undefined, async () => {
    throw conflict;
  }, () => true), conflict);
});

it('pins the first offline observation and retires replay after a confirmed shutdown flush', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'opentv-offline-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  t.mock.timers.enable({ apis: ['Date'], now: 10000 });
  const events: Record<string, unknown>[] = [];
  const tracker = new OpenTvTracker({ spmA: null });
  tracker.isActive = () => true;
  tracker.capture = (event, props) => events.push({ event, ...props });
  let offline = true;
  tracker.flush = async () => ({ accepted: 0, rejected: 0, dropped: 0, duplicate: 0,
    pending: offline ? 1 : 0, status: offline ? 'pending' : 'confirmed' });
  const launch = (version: string) => createUpdateTracking(dir, dir, version, tracker);
  launch('0.1.3').report({ type: 'install_started', target: '0.1.4', mode: 'restart' });
  t.mock.timers.tick(2000);
  await launch('0.1.4').flush();
  t.mock.timers.tick(86400000);
  const retry = launch('0.1.5');
  await new Promise(resolve => setImmediate(resolve));
  const replay = events.at(-1);
  assert.equal(replay?.current_version, '0.1.4');
  assert.equal(replay?.duration_ms, 2000);
  assert.equal(replay?.outcome, 'success');
  offline = false;
  await retry.flush();
  launch('0.1.5');
  assert.equal(events.length, 3);
});

it('an offline preflight cannot erase an earlier install confirmation awaiting delivery', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'opentv-pending-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const tracker = new OpenTvTracker({ spmA: null });
  const events: Record<string, unknown>[] = [];
  tracker.isActive = () => true;
  tracker.capture = (event, props) => events.push({ event, ...props });
  tracker.flush = async () => ({ accepted: 0, duplicate: 0, dropped: 0, rejected: 0, pending: 1, status: 'pending' });
  const launch = (version: string) => createUpdateTracking(dir, dir, version, tracker);
  launch('0.1.3').report({ type: 'install_started', target: '0.1.4', mode: 'quit' });
  const next = launch('0.1.4');
  await next.flush();
  next.report({ type: 'install_finished', mode: 'restart', target: '0.1.5', outcome: 'failure', error_category: 'network' });
  events.length = 0;
  await launch('0.1.4').flush();
  assert.equal(events[0]?.target_version, '0.1.4');
  assert.equal(events[0]?.outcome, 'success');
});

it('retains a pending first-launch receipt across a second update in the same session', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'opentv-sequential-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const tracker = new OpenTvTracker({ spmA: null });
  const events: Record<string, unknown>[] = [];
  tracker.isActive = () => true;
  tracker.capture = (event, props) => events.push({ event, ...props });
  tracker.flush = async () => ({ accepted: 0, duplicate: 0, dropped: 0, rejected: 0, pending: 1, status: 'pending' });
  const launch = (version: string) => createUpdateTracking(dir, dir, version, tracker);
  launch('0.1.3').report({ type: 'install_started', target: '0.1.4', mode: 'quit' });
  const next = launch('0.1.4');
  await next.flush();
  next.report({ type: 'install_started', target: '0.1.5', mode: 'restart' });
  await next.flush();
  events.length = 0;
  tracker.flush = async () => ({ accepted: 3, duplicate: 0, dropped: 0, rejected: 0, pending: 0, status: 'confirmed' });
  await launch('0.1.5').flush();
  assert.deepEqual(events.filter(e => e.event === 'desktop_update_install_finished').map(e => e.current_version), ['0.1.4', '0.1.5']);
});

it('persists the first observed outcome before draining and survives a null SDK flush', async t => {
  const { readFile } = await import('node:fs/promises');
  const dir = await mkdtemp(path.join(os.tmpdir(), 'opentv-ack-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const tracker = new OpenTvTracker({ spmA: null });
  tracker.isActive = () => true;
  tracker.capture = () => {};
  const blocked = Promise.withResolvers<null>();
  tracker.flush = () => blocked.promise;
  createUpdateTracking(dir, dir, '0.1.3', tracker).report({ type: 'install_started', mode: 'quit', target: '0.1.4' });
  const first = createUpdateTracking(dir, dir, '0.1.4', tracker);
  const receipts = path.join(dir, 'pending-update-results.json');
  const pending = await readFile(receipts, 'utf8');
  assert.equal(JSON.parse(pending)[0].observed, '0.1.4');
  blocked.resolve(null);
  await first.flush();
  assert.equal(await readFile(receipts, 'utf8'), pending);
  const events: Record<string, unknown>[] = [];
  tracker.capture = (event, props) => events.push({ event, ...props });
  tracker.flush = async () => ({ accepted: 1, duplicate: 0, dropped: 0, rejected: 0, pending: 0, status: 'confirmed' });
  await createUpdateTracking(dir, dir, '0.1.5', tracker).flush();
  assert.equal(events[0]?.current_version, '0.1.4');
  await assert.rejects(readFile(receipts), { code: 'ENOENT' });
});

export function checkUpdateReplay(startCollector: () => Promise<{
  url: string; events: { id: string; event?: string }[]; close(): Promise<void>;
}>) {
  it('reuses SDK event IDs after an acknowledged install shares a pending batch', async t => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'opentv-retry-id-'));
    const collector = await startCollector();
    const tracker = new OpenTvTracker({ configDir: dir, endpoint: collector.url, environment: 'test',
      forceAllowInTests: true, env: {}, flushIntervalMs: 60_000 });
    t.after(async () => {
      await tracker.shutdown();
      await collector.close();
      await rm(dir, { recursive: true, force: true });
    });
    const flush = tracker.flush.bind(tracker);
    tracker.flush = async () => {
      await flush();
      return { status: 'pending', pending: 1, accepted: 1, duplicate: 0, dropped: 0, rejected: 0 };
    };
    const launch = (version: string) => createUpdateTracking(dir, dir, version, tracker);
    const first = launch('0.1.3');
    first.report({ type: 'install_started', mode: 'restart', target: '0.1.4' });
    await first.flush();
    await launch('0.1.4').flush();
    tracker.flush = flush;
    await launch('0.1.4').flush();
    const ids = (type: string) => collector.events.filter(e => e.event === type).map(e => e.id);
    const starts = ids('desktop_update_install_started');
    const finishes = ids('desktop_update_install_finished');
    assert.ok(starts.length > 1 && finishes.length > 1);
    assert.equal(new Set(starts).size, 1);
    assert.equal(new Set(finishes).size, 1);
    assert.notEqual(starts[0], finishes[0]);
  });
}

it('commits result IDs before capture and handles a crash between result save and marker removal', async t => {
  const { readFileSync, writeFileSync } = await import('node:fs');
  const dir = await mkdtemp(path.join(os.tmpdir(), 'opentv-marker-crash-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const tracker = new OpenTvTracker({ spmA: null });
  tracker.isActive = () => true;
  tracker.flush = async () => null;
  tracker.capture = () => {};
  const launch = (version: string) => createUpdateTracking(dir, dir, version, tracker);
  launch('0.1.3').report({ type: 'install_started', mode: 'quit', target: '0.1.4' });
  const marker = path.join(dir, 'pending-update.json');
  const original = readFileSync(marker);
  const ids: string[] = [];
  tracker.capture = (event, _props, ctx) => {
    if (event !== 'desktop_update_install_finished') return;
    const [receipt] = JSON.parse(readFileSync(path.join(dir, 'pending-update-results.json'), 'utf8'));
    assert.equal(receipt.finishId, ctx?.eventUuid);
    ids.push(receipt.finishId);
  };
  await launch('0.1.4').flush();
  writeFileSync(marker, original);
  await launch('0.1.5').flush();
  assert.equal(ids.length, 2);
  assert.equal(ids[0], ids[1]);
});

it('measures a synchronous quit failure at the error instead of next launch', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'opentv-quit-error-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  t.mock.timers.enable({ apis: ['Date'], now: 1000 });
  const tracker = new OpenTvTracker({ spmA: null });
  const events: Record<string, unknown>[] = [];
  tracker.isActive = () => true;
  tracker.capture = (event, props) => events.push({ event, ...props });
  const launch = () => createUpdateTracking(dir, dir, '0.1.3', tracker);
  const { report } = launch();
  report({ type: 'install_started', mode: 'quit', target: '0.1.4' });
  t.mock.timers.tick(20);
  report({ type: 'install_finished', mode: 'quit', target: '0.1.4', outcome: 'failure', error_category: 'disk' });
  t.mock.timers.tick(86_400_000);
  await launch().flush();
  assert.equal(events.at(-1)?.duration_ms, 20);
});

it('replays an unconfirmed restart failure with the original start and finish IDs', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'opentv-restart-error-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const tracker = new OpenTvTracker({ spmA: null });
  const events: Record<string, unknown>[] = [];
  tracker.isActive = () => true;
  tracker.capture = (event, props, ctx) => events.push({ event, id: ctx?.eventUuid, ...props });
  tracker.flush = async () => ({ accepted: 0, duplicate: 0, dropped: 0, rejected: 0, pending: 1, status: 'pending' });
  const launch = (version: string) => createUpdateTracking(dir, dir, version, tracker);
  const source = launch('0.1.3');
  const attempt = { mode: 'restart', target: '0.1.4' } as const;
  source.report({ type: 'install_started', ...attempt });
  await source.flush();
  source.report({ type: 'install_finished', ...attempt, outcome: 'failure', error_category: 'disk' });
  await source.flush();
  tracker.flush = async () => ({ accepted: 2, duplicate: 0, dropped: 0, rejected: 0, pending: 0, status: 'confirmed' });
  await launch('0.1.4').flush();
  await launch('0.1.5').flush();
  assert.equal(events.length, 4);
  assert.ok(events[0].id && events[1].id && events[0].id !== events[1].id);
  assert.deepEqual(events.slice(2), events.slice(0, 2));
  assert.equal(events[3].error_category, 'disk');
});

it('a blocked receipt file preserves event IDs and only clears the confirmed attempt', async t => {
  const { mkdir, readFile } = await import('node:fs/promises');
  const dir = await mkdtemp(path.join(os.tmpdir(), 'opentv-full-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(path.join(dir, 'pending-update-results.json.tmp'));
  const marker = path.join(dir, 'pending-update.json');
  const tracker = new OpenTvTracker({ spmA: null });
  const events: Record<string, unknown>[] = [];
  tracker.isActive = () => true;
  tracker.capture = (event, props, ctx) => { if (event.endsWith('_finished')) events.push({ id: ctx?.eventUuid, ...props }); };
  const launch = (version: string) => createUpdateTracking(dir, dir, version, tracker);
  const attempt = { type: 'install_started', target: '0.1.4', mode: 'quit' } as const;
  launch('0.1.3').report(attempt);
  tracker.flush = async () => null;
  await launch('0.1.4').flush();
  tracker.flush = async () => ({ accepted: 1, duplicate: 0, dropped: 0, rejected: 0, pending: 0, status: 'confirmed' });
  await launch('0.1.5').flush();
  await launch('0.1.6').flush();
  assert.equal(events.length, 2);
  assert.deepEqual(events[1], events[0]);
  await assert.rejects(readFile(marker), { code: 'ENOENT' });
  launch('0.1.3').report(attempt);
  const next = launch('0.1.4');
  next.report({ ...attempt, target: '0.1.5' });
  await next.flush();
  assert.equal(JSON.parse(await readFile(marker, 'utf8')).target, '0.1.5');
});
