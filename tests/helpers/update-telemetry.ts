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
