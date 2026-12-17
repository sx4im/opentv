import { checkUpdateReplay } from './helpers/update-telemetry.ts';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { createServer as createHttpServer, type Server } from 'node:http';
import { chmod, mkdir, mkdtemp, readFile, rename, rm, utimes, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { launchBrowser } from './helpers/browser.ts';
import { startupTiming } from '../desktop/src/startup.ts';
import { startMemorySampler } from '../desktop/src/memory-sampler.ts';
import { createSessionHealth } from '../desktop/src/sessionHealth.ts';
import { createUpdateTracking } from '../desktop/src/updateTracking.ts';
import { createServer } from '../server/index.ts';
import { callOpenTvMcpTool, createDefaultMcpDeps } from '../server/mcp/tools.ts';
import { RUNTIME_SESSIONS } from '../server/projects/session-files.ts';
import { cancelPendingLogin, clearOpenDesignCaches, isLoginPending, startLogin } from '../server/providers/opendesign.ts';
import { NodeValidationError, WorkflowExecutor } from '../server/workflows/executor.ts';
import {
  OpenTvTracker,
  readTrackingIdentitySync,
  saveInstallationAttribution,
} from '../server/tracking.ts';
import { publicSkillTrackingId } from '../shared/skill-catalog.ts';
import {
  buildOpenDesignOutboundUrl,
  buildUtmContextAttribution,
  buildUtmEventProperties,
  buildUtmSnapshotHeaders,
  classifyTrackingError,
  DEFAULT_TRACERT_ENDPOINT,
  injectTrackingRuntimeConfigIntoHtml,
  isAutomatedTestRuntime,
  isDevModeTelemetryDisabled,
  isTelemetryForceDisabled,
  normalizeFeedbackReasons,
  normalizeTracertEnvironment,
  normalizeTrackingAgentId,
  normalizeTrackingHostId,
  normalizeTrackingModelId,
  normalizeTrackingProvider,
  normalizeTrackingTemplateId,
  parseBrowserTrackingRuntimeConfig,
  parseTracertEndpoint,
  parseTracertSpmA,
  parseUtmFromSearchParams,
  parseUtmSource,
  readTrackingRuntimeConfigFromDocument,
  resolveEffectiveUtmTouch,
  resolveTrackingBillingRoute,
  resolveTrackingPage,
  resolveTrackingScene,
  resolveTrackingWorkIdFromPath,
  sanitizeTrackingProperties,
  toTrackingWorkId,
} from '../shared/tracking-config.ts';
import {
  TRACKING_UI_TIERS,
  UI_CLICK_REGISTRY,
  UI_VIEW_REGISTRY,
} from '../shared/tracking-registry.ts';
const execFileAsync = promisify(execFile);
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const WEB_DIST_DIR = path.join(REPO_ROOT, 'web', 'dist');
const CHROME_PATH =
  process.env.CHROME_PATH ||
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

interface MockCollectorBatch {
  schema_version: number;
  spmA: string | number;
  batch: Array<{
    id: string;
    type: string;
    event?: string;
    identity?: {
      anonymous_id?: string | null;
      user_id?: string | null;
      session_id?: string | null;
      device_id?: string | null;
    };
    context?: {
      environment?: string;
      app_version?: string;
      sdk?: { name?: string; version?: string };
      page?: { path?: string; url?: string };
      attribution?: Record<string, unknown>;
    };
    properties?: Record<string, unknown>;
  }>;
}

interface MockCollectorHandle {
  url: string;
  batches: MockCollectorBatch[];
  events: MockCollectorBatch['batch'];
  reset: () => void;
  close: () => Promise<void>;
}

async function startMockCollector(): Promise<MockCollectorHandle> {
  const batches: MockCollectorBatch[] = [];
  const events: MockCollectorBatch['batch'] = [];

  const server: Server = createHttpServer((req, res) => {
    const origin = req.headers.origin;
    const corsHeaders: Record<string, string> = origin
      ? {
          'Access-Control-Allow-Origin': origin,
          'Access-Control-Allow-Methods': 'POST, OPTIONS',
          'Access-Control-Allow-Headers': 'Content-Type, Authorization',
          Vary: 'Origin',
        }
      : {};

    if (req.method === 'OPTIONS') {
      res.writeHead(204, corsHeaders);
      res.end();
      return;
    }

    if (req.method !== 'POST' || req.url !== '/t/events') {
      res.writeHead(404, { 'Content-Type': 'application/json', ...corsHeaders });
      res.end(JSON.stringify({ error: 'Not found' }));
      return;
    }

    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8');
        const payload = JSON.parse(raw) as MockCollectorBatch;
        batches.push(payload);
        const batchList = Array.isArray(payload.batch) ? payload.batch : [];
        events.push(...batchList);

        res.writeHead(200, { 'Content-Type': 'application/json', ...corsHeaders });
        res.end(
          JSON.stringify({
            schema_version: 1,
            request_id: randomUUID(),
            results: batchList.map((item, index) => ({
              index,
              id: item.id,
              status: 'accepted',
            })),
          }),
        );
      } catch {
        res.writeHead(400, { 'Content-Type': 'application/json', ...corsHeaders });
        res.end(JSON.stringify({ error: 'Invalid JSON' }));
      }
    });
  });

  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = server.address() as AddressInfo;

  return {
    url: `http://127.0.0.1:${addr.port}/t/events`,
    batches,
    events,
    reset: () => {
      batches.length = 0;
      events.length = 0;
    },
    close: async () => {
      server.closeAllConnections?.();
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    },
  };
}

async function waitForCondition(
  predicate: () => boolean,
  timeoutMs = 8_000,
  intervalMs = 50,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  assert.ok(predicate(), `Condition not met within ${timeoutMs}ms`);
}
checkUpdateReplay(startMockCollector);
describe('OpenDesign TV Tracert Tracking Integration Tests', () => {
  it('reports one monotonic desktop launch and bounded memory totals, stopping on opt-out and quit', async t => {
    t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
    const events: Array<{ event: string; properties?: Record<string, unknown> }> = [];
    let active = true;
    const tracker = {
      isActive: () => active,
      capture(event: string, properties?: Record<string, unknown>, ctx?: { surface?: string }) {
        assert.equal(ctx?.surface, 'desktop');
        events.push({ event, properties });
      },
    };
    let now = 0;
    const timing = startupTiming(() => ++now);
    timing.mark('sidecar_spawn');
    timing.mark('electron_ready');
    timing.mark('window_shown');
    timing.mark('sidecar_ready');
    timing.mark('window_shown');
    timing.home(tracker, false);
    timing.home(tracker, true);
    assert.equal(events.length, 1);
    assert.equal(events[0].event, 'desktop_startup');
    assert.deepEqual(events[0].properties, {
      process_entry_ms: 0, sidecar_spawn_ms: 1, electron_ready_ms: 2, window_shown_ms: 3,
      sidecar_ready_ms: 4, home_interactive_ms: 5, startup_type: 'cold', platform: process.platform, arch: process.arch,
    });
    let requests = 0;
    const stop = startMemorySampler(tracker, () => ['Tab', 'Tab', 'GPU', 'Utility', 'private'].map(type =>
      ({ type, pid: 12345, memory: { workingSetSize: 10 } })), async () => { requests++; return 123; });
    const tick = async (ms: number) => { t.mock.timers.tick(ms); await Promise.resolve(); };
    await tick(29_999);
    assert.equal(requests, 0);
    await tick(1);
    assert.equal(events[1].event, 'desktop_memory_sample');
    const props = events[1].properties!;
    assert.equal(props.renderer_rss_bytes, 20 * 1024);
    assert.equal(props.gpu_rss_bytes, 10 * 1024);
    assert.equal(props.utility_rss_bytes, 10 * 1024);
    assert.equal(props.sidecar_rss_bytes, 123);
    assert.ok(Number(props.main_rss_bytes) > 0);
    assert.doesNotMatch(JSON.stringify(props), /pid|private/);
    active = false;
    await tick(60_000);
    assert.equal(requests, 1);
    active = true;
    await tick(60_000);
    stop();
    await tick(60_000);
    assert.equal(requests, 2);
    assert.equal(events.length, 3);
  });

  it('sends only bounded desktop update facts and consumes an install marker once across launches', async t => {
    const collector = await startMockCollector();
    const dir = await makeTempDir('opentv-update-tracking-');
    const configFilePath = path.join(dir, 'config.json');
    const marker = path.join(dir, 'pending-update.json');
    const tracker = new OpenTvTracker({
      configFilePath, endpoint: collector.url, environment: 'test', forceAllowInTests: true,
      env: {}, flushIntervalMs: 60_000,
    });
    t.after(async () => {
      await tracker.shutdown();
      await collector.close();
    });
    const launch = (version: string) => createUpdateTracking(dir, dir, version, tracker);
    const target = '0.2.0';
    const install = { type: 'install_started', mode: 'restart', target } as const;
    const { report, flush } = launch('0.1.0');
    await writeFile(configFilePath, '{"settings":{"telemetryEnabled":false}}');
    report(install);
    report({ type: 'check_started', trigger: 'manual', metadata_only: false });
    await writeFile(configFilePath, '{');
    report(install);
    assert.equal(existsSync(marker), false);
    assert.equal(existsSync(path.join(dir, 'tracking-identity.json')), false);
    await writeFile(configFilePath, '{"settings":{"telemetryEnabled":true}}');
    report({ type: 'check_started', trigger: 'scheduled', metadata_only: false });
    report({ type: 'check_finished', trigger: 'scheduled', metadata_only: false, target, outcome: 'available' });
    report({ type: 'download_finished', target, outcome: 'success', duration_ms: 123, differential: true, transferred_bytes: 2048, total_bytes: 4096 });
    report({ type: 'prompt_shown', target, prompt: 'restart' });
    report({ type: 'prompt_choice', target, prompt: 'restart', choice: 'restart_install' });
    report(install);
    const { startedAt, startId, finishId, ...saved } = JSON.parse(await readFile(marker, 'utf8'));
    assert.ok(Number.isSafeInteger(startedAt) && startId !== finishId && [startId, finishId].every(id => /^[0-9a-f-]{36}$/.test(id)));
    assert.deepEqual(saved, { target, mode: 'restart', from: '0.1.0' });
    report({ type: 'install_finished', mode: 'restart', target, outcome: 'failure', error_category: 'signature' });
    assert.equal(existsSync(marker), false);
    await flush(); // The restart failure drains before the next simulated process.
    report(install);
    launch('0.1.0');
    launch('0.1.0');
    assert.equal(existsSync(marker), false);
    report({ ...install, mode: 'quit' });
    launch(target);
    launch(target);
    assert.equal(existsSync(marker), false);
    const unsafe = { type: 'prompt_failed', target: '0.2.0+alice', prompt: 'release', action: 'open',
      outcome: 'failure', error_category: 'other', debug: '/Users/alice https://invalid.test?private' } as const;
    report(unsafe);
    report({ type: 'check_finished', trigger: 'manual', metadata_only: false, outcome: 'failure', error_category: 'network', target: unsafe.debug });
    await flush();
    const events = collector.events;
    assert.deepEqual(events.map(e => e.event), [
      'desktop_update_check_started', 'desktop_update_check_finished', 'desktop_update_download_finished',
      'element_viewed', 'element_clicked', 'desktop_update_install_started', 'desktop_update_install_finished',
      'desktop_update_install_started', 'desktop_update_install_finished',
      'desktop_update_install_started', 'desktop_update_install_finished',
      'desktop_update_prompt_failed', 'desktop_update_check_finished',
    ]);
    const props = events.map(e => e.properties!);
    for (const p of props) {
      assert.equal(p.product, 'opentv');
      assert.equal(p.surface, 'desktop');
      assert.equal(p.platform, process.platform);
      assert.equal(p.arch, process.arch);
      assert.equal(p.update_source, 'stable');
      assert.equal(p.release_channel, 'stable');
    }
    assert.equal(props[0].metadata_only, false);
    assert.equal(props[0].trigger, 'scheduled');
    assert.equal(props[1].target_version, target);
    assert.equal(props[2].duration_ms, 123);
    assert.equal(props[2].differential, true);
    assert.equal(props[2].transferred_bytes, 2048);
    assert.equal(props[2].total_bytes, 4096);
    for (const p of props.slice(3, 5)) {
      assert.equal(p.area, 'desktop_update');
      assert.equal(p.element, 'prompt');
      assert.equal(p.ui_tier, 'utility');
      assert.equal(p.prompt_kind, 'restart');
    }
    assert.equal(props[4].option_value, 'restart_install');
    assert.equal(props[5].install_mode, 'restart');
    assert.equal(props[6].error_category, 'signature');
    assert.equal(props[8].outcome, 'failure');
    assert.equal(props[8].error_category, 'not_applied');
    assert.equal(props[8].current_version, '0.1.0');
    assert.equal(props[8].target_version, target);
    assert.equal(props[8].install_mode, 'restart');
    assert.equal(props[10].outcome, 'success');
    assert.equal(props[10].install_mode, 'quit');
    assert.equal(props[10].current_version, target);
    assert.equal(props[10].target_version, target);
    assert.equal(props[11].target_version, 'unknown');
    assert.equal(props[12].target_version, 'unknown');
    assert.doesNotMatch(JSON.stringify(events), /alice|private|invalid\.test/);
    collector.reset();
    // Squirrel may reject the ZIP before shutdown creates an install marker.
    report({ type: 'install_finished', mode: 'restart', target, outcome: 'failure', error_category: 'signature' });
    await flush();
    assert.equal(existsSync(marker), false);
    assert.deepEqual(events.map(e => e.event), ['desktop_update_install_finished']);
    assert.equal(events[0].properties?.error_category, 'signature');

    collector.reset();
    report({ ...install, mode: 'quit' });
    report({ type: 'install_finished', mode: 'quit', target, outcome: 'failure', error_category: 'disk' });
    await flush();
    assert.deepEqual(events.map(e => e.event), ['desktop_update_install_started']);
    launch('0.1.0');
    launch('0.1.0');
    await writeFile(marker, JSON.stringify({ target, mode: 'quit', error_category: '/Users/alice' }));
    launch(target);
    await flush();
    assert.deepEqual(events.map(e => e.event), ['desktop_update_install_started', 'desktop_update_install_finished']);
    assert.equal(events[1].properties?.error_category, 'disk');
    assert.equal(events[1].properties?.install_mode, 'quit');

    report(install);
    await flush();
    await writeFile(configFilePath, '{"settings":{"telemetryEnabled":false}}');
    launch(target);
    assert.equal(existsSync(marker), false);
    await writeFile(configFilePath, '{}');
    launch(target);
    await flush();
    assert.equal(events.length, 3);

    // The in-app ready card and the Settings restart share the prompt events.
    collector.reset();
    await writeFile(configFilePath, '{"settings":{"telemetryEnabled":false}}');
    report({ type: 'prompt_shown', target, prompt: 'banner' });
    await writeFile(configFilePath, '{"settings":{"telemetryEnabled":true}}');
    report({ type: 'prompt_shown', target, prompt: 'banner' });
    report({ type: 'prompt_choice', target, prompt: 'banner', choice: 'later' });
    report({ type: 'prompt_choice', target, prompt: 'banner', choice: 'restart_install' });
    report({ type: 'prompt_choice', target, prompt: 'settings', choice: 'restart_install' });
    await flush();
    assert.deepEqual(events.map(e => [e.event, e.properties?.prompt_kind, e.properties?.option_value ?? null]), [
      ['element_viewed', 'banner', null],
      ['element_clicked', 'banner', 'later'],
      ['element_clicked', 'banner', 'restart_install'],
      ['element_clicked', 'settings', 'restart_install'],
    ]);
    for (const event of events) {
      assert.equal(event.properties?.area, 'desktop_update');
      assert.equal(event.properties?.element, 'prompt');
      assert.equal(event.properties?.target_version, target);
    }
    assert.ok(events.slice(1).every(e => e.properties?.nav_target === 'none'));

    // Ready notification failures carry only a bounded category.
    collector.reset();
    for (const category of ['notification_disabled', 'platform_unavailable', 'dropped', 'other'] as const) {
      report({ type: 'prompt_failed', target, prompt: 'notification', action: 'show', outcome: 'failure', error_category: category });
    }
    await flush();
    assert.deepEqual(events.map(e => [e.event, e.properties?.prompt_kind, e.properties?.error_category]), [
      ['desktop_update_prompt_failed', 'notification', 'notification_disabled'],
      ['desktop_update_prompt_failed', 'notification', 'platform_unavailable'],
      ['desktop_update_prompt_failed', 'notification', 'dropped'],
      ['desktop_update_prompt_failed', 'notification', 'other'],
    ]);
  });

  it('resolves desktop attribution from the selected profile, environment and packaged markers in order', async () => {
    const dir = await makeTempDir('opentv-desktop-config-');
    await execFileAsync(process.execPath, ['--experimental-strip-types', '--input-type=module', '-e', `
      import assert from 'node:assert/strict';
      import { mkdirSync, writeFileSync } from 'node:fs';
      import path from 'node:path';
      import { createDesktopTracker } from './desktop/src/desktopTracking.ts';
      const root = path.join(process.argv[1], 'app-server');
      const candidate = path.join(process.argv[1], 'candidate');
      mkdirSync(path.join(root, 'shared'), { recursive: true });
      mkdirSync(candidate);
      const source = home => createDesktopTracker(root, '0.1.0', home).getInstallUtmReadOnly()?.utm_source;
      writeFileSync(path.join(process.argv[1], 'install-attribution.json'), '{"utm_source":"resources"}');
      assert.equal(source(), 'resources');
      writeFileSync(path.join(root, 'shared', 'install-attribution.json'), '{"utm_source":"shared"}');
      assert.equal(source(), 'shared');
      writeFileSync(path.join(root, '.env'), 'OPENTV_UTM_SOURCE=env');
      writeFileSync(path.join(root, '.env.local'), 'OPENTV_UTM_SOURCE=local');
      assert.equal(source(), 'local');
      process.env.OPENTV_UTM_SOURCE = 'process';
      assert.equal(source(), 'process');
      writeFileSync(path.join(candidate, 'tracking-identity.json'), JSON.stringify({
        installation_id: crypto.randomUUID(), utm_source: 'candidate',
      }));
      assert.equal(source(candidate), 'candidate');
    `, dir], { cwd: REPO_ROOT, env: { OPENTV_CONFIG_PATH: 'data/config.json', OPENTV_TELEMETRY: '0' } });
  });

  it('reports a single launch and attributes the previous session to its original release', async t => {
    const collector = await startMockCollector();
    const dir = await makeTempDir('opentv-health-');
    const configFilePath = path.join(dir, 'config.json');
    const tracker = new OpenTvTracker({
      configFilePath, endpoint: collector.url, environment: 'test', forceAllowInTests: true,
      env: {}, flushIntervalMs: 60_000,
    });
    t.after(async () => {
      await tracker.shutdown();
      await collector.close();
    });
    let ms = 0;
    const start = (version: string) => createSessionHealth(tracker, dir, version, 'stable', () => ms);
    const first = start('v0.1.0');
    ms = 12;
    first.electronReady();
    ms = 52;
    first.sidecarReady();
    ms = 71;
    first.windowRevealed();
    ms = 80;
    first.loaded();
    first.sidecarReady();
    first.windowRevealed();
    first.loaded();
    first.rendererGone('killed');
    first.end();

    const next = start('0.2.0');
    next.electronReady();
    next.sidecarReady();
    next.loaded();
    next.windowRevealed();
    next.rendererGone('crashed');
    next.end();
    const failed = start('0.3.0');
    failed.electronReady();
    await failed.failed(new Error('timeout /Users/alice/secret'));
    failed.windowRevealed();
    failed.loaded();
    failed.end();
    start('0.4.0').end();
    await tracker.flush();
    const events = collector.events;
    assert.deepEqual(events.map(e => e.event), [
      'desktop_launch_finished', 'desktop_session_ended', 'desktop_launch_finished',
      'desktop_session_ended', 'desktop_launch_finished',
    ]);
    assert.deepEqual(events.map(e => e.properties?.current_version), ['0.1.0', '0.1.0', '0.2.0', '0.2.0', '0.3.0']);
    for (const e of events) {
      assert.equal(e.properties?.surface, 'desktop');
      assert.equal(e.properties?.release_channel, 'stable');
      assert.equal(e.properties?.platform, process.platform);
      assert.equal(e.properties?.arch, process.arch);
    }
    const facts = events.map(e => e.properties!);
    assert.equal(facts[0].outcome, 'success');
    assert.equal(facts[0].electron_ready_ms, 12);
    assert.equal(facts[0].sidecar_ready_ms, 52);
    assert.equal(facts[0].window_revealed_ms, 71);
    assert.equal(facts[0].duration_ms, 80);
    assert.equal(facts[1].status, 'exited');
    assert.equal(facts[3].status, 'crashed');
    assert.equal(facts[4].outcome, 'failure');
    assert.equal(facts[4].failure_stage, 'sidecar');
    assert.equal(facts[4].error_category, 'timeout');
    assert.ok(events[0].identity?.session_id);
    assert.equal(events[0].identity?.session_id, events[1].identity?.session_id);
    assert.notEqual(events[0].identity?.session_id, events[2].identity?.session_id);
    assert.doesNotMatch(JSON.stringify(events), /alice|secret/);
  });

  it('separates interrupted launches, crash evidence and unexplained exits, ignoring untrusted marker data', async () => {
    const dir = await makeTempDir('opentv-exits-');
    const marker = path.join(dir, 'desktop-session.json');
    const dumps = path.join(dir, 'Crashpad', 'reports');
    await mkdir(dumps, { recursive: true });
    const dump = path.join(dumps, 'private.dmp');
    await writeFile(dump, 'secret');
    const facts: Record<string, unknown>[] = [];
    const tracker = {
      isActive: () => true, flush: async () => null,
      capture: (_event: string, props?: Record<string, unknown>) => { if (props) facts.push(props); },
    };
    const start = () => createSessionHealth(tracker, dir, '0.1.0', 'candidate', () => 0);
    const run = () => {
      const session = start();
      session.electronReady();
      session.sidecarReady();
      session.windowRevealed();
      session.loaded();
    };
    start().electronReady();
    run();
    assert.equal(facts[0].failure_stage, 'sidecar');
    assert.equal(facts[0].error_category, 'interrupted');
    await utimes(dump, 1, 1);
    run();
    assert.equal(facts[2].status, 'abnormal');
    const pending = JSON.parse(await readFile(marker, 'utf8'));
    const now = Date.now();
    await writeFile(marker, JSON.stringify({ ...pending, startedAt: now - 10_000, extra: 'private' }));
    await utimes(dump, new Date(now - 5000), new Date(now - 5000));
    start().end();
    assert.equal(facts[4].status, 'crashed');
    assert.equal(facts[4].release_channel, 'candidate');
    await utimes(dump, 1, 1);
    const nested = path.join(dir, 'Crashpad', 'upload-candidate-prod', 'pending');
    await mkdir(nested, { recursive: true });
    await writeFile(path.join(nested, 'private.dmp'), 'secret');
    await utimes(path.join(nested, 'private.dmp'), new Date(now - 5000), new Date(now - 5000));
    await writeFile(marker, JSON.stringify({ ...pending, startedAt: now - 10_000 }));
    start().end();
    assert.equal(facts[5].status, 'crashed');
    for (const bad of [{ arch: 'private' }, { current_version: '1.2.3+private' }, { release_channel: 'stable' },
      { sessionId: 'private' }, { state: 'private' }]) {
      await writeFile(marker, JSON.stringify({ ...pending, ...bad }));
      start().end();
    }
    assert.equal(facts.length, 6);
    assert.doesNotMatch(JSON.stringify(facts), /secret|private/);
  });

  it('drops pending and active health records when permission is lost or telemetry is locked', async () => {
    const dir = await makeTempDir('opentv-health-off-');
    const configFilePath = path.join(dir, 'config.json');
    const marker = path.join(dir, 'desktop-session.json');
    const tracker = new OpenTvTracker({ configFilePath, env: {}, forceAllowInTests: true, endpoint: 'http://127.0.0.1:1' });
    const start = (client = tracker) => createSessionHealth(client, dir, '0.1.0', 'stable');
    const launch = start();
    assert.ok(existsSync(marker));
    await writeFile(configFilePath, '{"settings":{"telemetryEnabled":false}}');
    launch.electronReady();
    assert.equal(existsSync(marker), false);
    await writeFile(configFilePath, '{}');
    launch.sidecarReady();
    launch.windowRevealed();
    launch.loaded();
    assert.equal(existsSync(marker), false);
    start();
    await writeFile(configFilePath, '{');
    start();
    assert.equal(existsSync(marker), false);
    await writeFile(configFilePath, '{}');
    for (const env of [{ OPENTV_TELEMETRY: '0' }, { DO_NOT_TRACK: '1' }, { CI: 'true' }]) {
      const locked = new OpenTvTracker({ configFilePath, env, forceAllowInTests: !env.CI });
      start(locked);
      assert.equal(existsSync(marker), false);
      await locked.shutdown();
    }
    assert.equal(existsSync(path.join(dir, 'tracking-identity.json')), false);
    await tracker.shutdown();
  });

  const tempDirs: string[] = [];

  async function makeTempDir(prefix: string): Promise<string> {
    const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  after(async () => {
    for (const dir of tempDirs) {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it('locks the Test API environment even with production tracking overrides', async () => {
    await execFileAsync(process.execPath, ['--experimental-strip-types', '--input-type=module', '-e', `
      import assert from 'node:assert/strict';
      import { OpenTvTracker } from './server/tracking.ts';
      const tracker = new OpenTvTracker({ spmA: 9, environment: 'prod', forceAllowInTests: true });
      assert.equal(tracker.isActive(), false);
      assert.deepEqual(tracker.getBrowserRuntimeConfig(), {
        enabled: false, locked: true, reason: 'environment', tracert: null,
      });
    `], { cwd: REPO_ROOT, env: { OPENTV_API_ENV: 'test', OPENTV_TELEMETRY: '1' } });
  });

  it('validates config parsing, environment gates, property sanitization, and HTML injection', () => {
    assert.equal(parseTracertSpmA(9), 9);
    assert.equal(parseTracertSpmA('9'), 9);
    assert.equal(parseTracertSpmA('open-tv'), 'open-tv');
    assert.equal(parseTracertSpmA(0), null);
    assert.equal(parseTracertSpmA(-1), null);
    assert.equal(parseTracertSpmA('0'), null);
    assert.equal(parseTracertSpmA('-1'), null);
    assert.equal(parseTracertSpmA(''), null);
    assert.equal(parseTracertSpmA(null), null);

    assert.equal(parseTracertEndpoint(undefined), DEFAULT_TRACERT_ENDPOINT);
    assert.equal(parseTracertEndpoint(''), DEFAULT_TRACERT_ENDPOINT);
    assert.equal(
      parseTracertEndpoint('https://tracert-analytics.com/t/events'),
      'https://tracert-analytics.com/t/events',
    );
    assert.equal(
      parseTracertEndpoint('http://127.0.0.1:8787/t/events'),
      'http://127.0.0.1:8787/t/events',
    );
    assert.equal(parseTracertEndpoint('/t/events'), '/t/events');
    assert.equal(parseTracertEndpoint('/t/events', { allowRelative: false }), null);
    assert.equal(parseTracertEndpoint('http://example.com/t/events'), null);
    assert.equal(parseTracertEndpoint('https://tracert-analytics.com/t/events?foo=1'), null);
    assert.equal(parseTracertEndpoint('https://user:pass@tracert-analytics.com/t/events'), null);

    assert.equal(normalizeTracertEnvironment(undefined), 'prod');
    assert.equal(normalizeTracertEnvironment('production'), 'prod');
    assert.equal(normalizeTracertEnvironment('test'), 'test');
    assert.equal(normalizeTracertEnvironment('staging'), null);

    assert.equal(isTelemetryForceDisabled({ OPENTV_TELEMETRY: '0' }), true);
    assert.equal(isTelemetryForceDisabled({ OPENTV_TELEMETRY: 'off' }), true);
    assert.equal(isTelemetryForceDisabled({ DO_NOT_TRACK: '1' }), true);
    assert.equal(isTelemetryForceDisabled({ OPENTV_TELEMETRY: '1' }), false);

    assert.equal(isAutomatedTestRuntime({ NODE_ENV: 'test' }, []), true);
    assert.equal(isAutomatedTestRuntime({ NODE_TEST_CONTEXT: 'child-v8' }, []), true);
    assert.equal(isAutomatedTestRuntime({ JEST_WORKER_ID: '1' }, []), true);
    assert.equal(isAutomatedTestRuntime({ CI: 'true' }, []), true);
    assert.equal(isAutomatedTestRuntime({}, ['--test']), true);
    assert.equal(isAutomatedTestRuntime({}, ['--test-reporter=spec']), true);
    assert.equal(isAutomatedTestRuntime({ NODE_ENV: 'production' }, []), false);

    const sanitized = sanitizeTrackingProperties({
      product: 'opentv',
      duration_ms: 120,
      badNum: Number.NaN,
      undefKey: undefined,
      prompt: 'secret story prompt',
      apiKey: 'sk-1234',
      email: 'user@example.com',
      rootDir: '/Users/alice/secret',
      nested: {
        token: 'bearer-xyz',
        safe: 'ok',
      },
    });
    assert.deepEqual(sanitized, {
      product: 'opentv',
      duration_ms: 120,
      nested: { safe: 'ok' },
    });

    const nullProto = Object.assign(Object.create(null), {
      product: 'opentv',
      prompt: 'secret',
      source: 'blank',
    }) as Record<string, unknown>;
    assert.deepEqual(sanitizeTrackingProperties(nullProto), {
      product: 'opentv',
      source: 'blank',
    });

    const runtimeCfg = parseBrowserTrackingRuntimeConfig({
      enabled: true,
      locked: false,
      reason: null,
      tracert: {
        spmA: '9',
        endpoint: 'https://tracert-analytics.com/t/events',
        environment: 'test',
        appVersion: '0.1.0',
      },
    });
    assert.ok(runtimeCfg?.enabled);
    assert.equal(runtimeCfg?.tracert?.spmA, 9);

    const injected = injectTrackingRuntimeConfigIntoHtml(
      '<!doctype html><html><head><title>OpenDesign TV</title></head><body></body></html>',
      runtimeCfg!,
    );
    assert.ok(injected.includes('id="opentv-tracking-config"'));
    const match = injected.match(/<script[^>]*id="opentv-tracking-config"[^>]*>([\s\S]*?)<\/script>/);
    assert.ok(match);
    const parsedFromDoc = readTrackingRuntimeConfigFromDocument({
      getElementById: (id) => (id === 'opentv-tracking-config' ? { textContent: match![1] } : null),
    });
    assert.deepEqual(parsedFromDoc, runtimeCfg);
  });

  it('validates UTM parsing, whitelist sanitization, effective-touch resolution, and outbound conversion URLs', () => {
    assert.equal(parseUtmSource('producthunt'), 'producthunt');
    assert.equal(parseUtmSource('x.com_launch-2026'), 'x.com_launch-2026');
    assert.equal(parseUtmSource('alice@example.com'), null);
    assert.equal(parseUtmSource('/Users/alice/secret'), null);
    assert.equal(parseUtmSource('<script>alert(1)</script>'), null);
    assert.equal(parseUtmSource('has space'), null);
    assert.equal(parseUtmSource('a'.repeat(65)), null);

    const parsed = parseUtmFromSearchParams(
      '?utm_source=xcom&utm_medium=social&utm_campaign=launch_20261216&utm_content=hero_card&utm_term=ai_drama&ref=kol_1',
      {
        referrer: 'https://t.co/secret-path?email=user@example.com',
        currentHost: '127.0.0.1',
        capturedAt: '2026-12-15T10:00:00.000Z',
      },
    );
    assert.deepEqual(parsed, {
      utm_source: 'xcom',
      utm_medium: 'social',
      utm_campaign: 'launch_20261216',
      utm_content: 'hero_card',
      utm_term: 'ai_drama',
      ref: 'kol_1',
      referring_domain: 't.co',
      captured_at: '2026-12-15T10:00:00.000Z',
    });

    // Same-host and non-http referrers + invalid PII params are discarded cleanly
    const rejected = parseUtmFromSearchParams(
      '?utm_source=alice@example.com&utm_campaign=/Users/secret&ref=bad value',
      {
        referrer: 'http://127.0.0.1:41730/projects',
        currentHost: '127.0.0.1',
      },
    );
    assert.equal(rejected, null);

    // Partial explicit session UTM starts a fresh campaign touch without backfilling old first-touch fields
    const firstTouch = parsed!;
    const sessionUtm = {
      utm_source: 'reddit',
      utm_medium: 'post',
    };
    assert.deepEqual(resolveEffectiveUtmTouch({ firstTouch, sessionUtm }), sessionUtm);
    const props = buildUtmEventProperties({ firstTouch, sessionUtm });
    assert.equal(props.utm_source, 'reddit');
    assert.equal(props.od_utm_source, 'reddit');
    assert.equal(props.utm_medium, 'post');
    assert.equal(props.utm_campaign, undefined);
    assert.equal(props.first_touch_source, 'xcom');
    assert.equal(props.first_utm_source, 'xcom');
    assert.equal(props.first_utm_campaign, 'launch_20261216');
    assert.equal(props.first_utm_content, 'hero_card');
    assert.equal(props.first_utm_ref, 'kol_1');
    assert.equal(props.session_source, 'reddit');
    assert.equal(props.session_utm_source, 'reddit');

    const ctxAttr = buildUtmContextAttribution({ firstTouch, sessionUtm });
    assert.equal(ctxAttr?.utm_source, 'reddit');
    assert.equal(ctxAttr?.od_utm_source, 'reddit');

    // buildUtmSnapshotHeaders propagates both first_touch and session headers together,
    // and omits session headers on returning direct visits
    const combinedHeaders = buildUtmSnapshotHeaders({ firstTouch, sessionUtm });
    assert.equal(combinedHeaders['x-opentv-first-utm-source'], 'xcom');
    assert.equal(combinedHeaders['x-opentv-first-utm-campaign'], 'launch_20261216');
    assert.equal(combinedHeaders['x-opentv-first-ref'], 'kol_1');
    assert.equal(combinedHeaders['x-opentv-utm-source'], 'reddit');
    assert.equal(combinedHeaders['x-opentv-utm-medium'], 'post');
    assert.equal(combinedHeaders['x-opentv-utm-scope'], 'session');

    const directReturnHeaders = buildUtmSnapshotHeaders({ firstTouch, sessionUtm: null });
    assert.equal(directReturnHeaders['x-opentv-first-utm-source'], 'xcom');
    assert.equal(directReturnHeaders['x-opentv-utm-source'], undefined);
    assert.equal(directReturnHeaders['x-opentv-utm-scope'], undefined);

    // sanitizeTrackingProperties preserves all UTM & outbound fields while still stripping raw `content`
    const sanitized = sanitizeTrackingProperties({
      ...props,
      utm_content: 'hero_card',
      hook_id: 'pricing_modal_plans',
      entry_id: '11111111-1111-4111-8111-111111111111',
      od_entry_source: 'opentv_pricing_modal_plans',
      content: 'SECRET_USER_MESSAGE_MUST_STRIP',
    });
    assert.equal(sanitized.utm_content, 'hero_card');
    assert.equal(sanitized.first_utm_content, 'hero_card');
    assert.equal(sanitized.hook_id, 'pricing_modal_plans');
    assert.equal(sanitized.entry_id, '11111111-1111-4111-8111-111111111111');
    assert.equal(sanitized.content, undefined);

    // Outbound conversion links attach full AMR + UTM attribution and degrade cleanly when disabled
    const zhPricing = buildOpenDesignOutboundUrl({
      target: 'pricing',
      hookId: 'pricing_modal_plans',
      locale: 'zh-CN',
      occurredAt: '2026-12-15T12:00:00.000Z',
      telemetryEnabled: true,
    });
    const zhPricingSecond = buildOpenDesignOutboundUrl({
      target: 'pricing',
      hookId: 'pricing_modal_plans',
      locale: 'zh-CN',
      telemetryEnabled: true,
    });
    assert.notEqual(zhPricing.entryId, zhPricingSecond.entryId);
    assert.equal(zhPricing.attributed, true);
    const zhUrl = new URL(zhPricing.url);
    assert.equal(`${zhUrl.origin}${zhUrl.pathname}`, 'https://open-design.ai/zh/pricing/');
    assert.equal(zhUrl.searchParams.get('od_origin'), 'opentv');
    assert.equal(zhUrl.searchParams.get('od_entry_source'), 'opentv_pricing_modal_plans');
    assert.equal(zhUrl.searchParams.get('od_entry_id'), zhPricing.entryId);
    assert.equal(zhUrl.searchParams.get('od_entry_at'), '2026-12-15T12:00:00.000Z');
    assert.equal(zhUrl.searchParams.get('hook_id'), 'pricing_modal_plans');
    assert.equal(zhUrl.searchParams.get('utm_source'), 'opentv');
    assert.equal(zhUrl.searchParams.get('utm_medium'), 'pricing_modal');
    assert.equal(zhUrl.searchParams.get('utm_campaign'), 'pricing');
    assert.equal(zhUrl.searchParams.get('utm_content'), 'pricing_modal_plans');

    const enPricing = buildOpenDesignOutboundUrl({
      target: 'pricing',
      hookId: 'pricing_modal_plans',
      locale: 'en-US',
      telemetryEnabled: true,
    });
    assert.equal(new URL(enPricing.url).pathname, '/pricing/');

    for (const hookId of ['node_402_topup', 'node_403_upgrade', 'model_picker_upgrade', 'export_first_upgrade'] as const) {
      for (const telemetryEnabled of [true, false]) {
        const link = buildOpenDesignOutboundUrl({
          target: 'billing_plan', hookId, telemetryEnabled,
          placementId: 'tpl_studio', recommendedPlan: 'plus',
        });
        const params = new URL(link.url).searchParams;
        assert.equal(params.get('hook_id'), telemetryEnabled ? hookId : null);
        assert.equal(params.get('od_placement_id'), telemetryEnabled ? 'tpl_studio' : null);
        assert.equal(params.get('plan'), telemetryEnabled ? 'plus' : null);
      }
    }

    for (const target of ['billing_plan', 'billing_recharge'] as const) {
      for (const telemetryEnabled of [true, false]) {
        const billing = target === 'billing_plan' ? 'plan' : 'recharge';
        const hookId = target === 'billing_plan' ? 'agent_upgrade' : 'agent_topup';
        const dashboard = `https://open-design.ai/cloud/dashboard?billing=${billing}&workspaceId=old&workspaceId=stale&od_entry_id=old`;
        for (const billingUrl of [undefined, dashboard]) {
          const link = buildOpenDesignOutboundUrl({
            target, telemetryEnabled, billingWorkspaceId: 'ws & personal', hookId, billingUrl,
          });
          const params = new URL(link.url).searchParams;
          assert.deepEqual(params.getAll('workspaceId'), ['ws & personal']);
          assert.equal(params.get('billing'), billing);
          assert.equal(params.get('od_entry_id'), telemetryEnabled ? link.entryId : null);
        }
        for (const link of [
          buildOpenDesignOutboundUrl({ target, telemetryEnabled, hookId, billingUrl: dashboard }),
          buildOpenDesignOutboundUrl({ target, telemetryEnabled, hookId, billingUrl: 'https://go.open-design.ai/plans', billingWorkspaceId: 'private' }),
        ]) assert.equal(new URL(link.url).searchParams.has('workspaceId'), false);
      }
    }

    const optOutBilling = buildOpenDesignOutboundUrl({
      target: 'billing_recharge',
      hookId: 'pricing_modal_recharge',
      telemetryEnabled: false,
    });
    assert.equal(optOutBilling.attributed, false);
    assert.equal(optOutBilling.url, 'https://open-design.ai/cloud/dashboard?billing=recharge');
    const optOutUrl = new URL(optOutBilling.url);
    assert.equal(optOutUrl.searchParams.get('billing'), 'recharge');
    assert.equal(optOutUrl.searchParams.get('od_entry_id'), null);
    assert.equal(optOutUrl.searchParams.get('utm_source'), null);

    // Invalid Date input falls back cleanly to a valid ISO timestamp instead of throwing RangeError
    const invalidDateLink = buildOpenDesignOutboundUrl({
      target: 'go',
      hookId: 'settings_account_console',
      occurredAt: new Date('invalid-date'),
      telemetryEnabled: true,
    });
    assert.ok(Number.isFinite(Date.parse(invalidDateLink.entryAt)));
  });

  it('preserves the original pricing click event for each page entry', async () => {
    const source = (file: string) => readFile(path.join(REPO_ROOT, 'web/src', file), 'utf8');
    const store = await source('store/useAppStore.ts');
    const action = store.slice(store.indexOf('openPricingPage: (hookId, viaLink'), store.indexOf('openModal: (kind, section'));
    assert.match(action, /if \(!showPricing\(get\(\)\)\) return;[\s\S]+trackUiClick/);
    assert.equal(action.match(/trackUiClick\(/g)?.length, 1);
    assert.ok(action.includes("trackUiClick(area, 'open_pricing', { hook_id: hookId, nav_target: 'pricing' })"));
    assert.equal(resolveTrackingPage('/pricing'), 'pricing');
    for (const [file, hook] of [
      ['home/HomeShell', 'sidebar_pricing'],
      ['chrome/ProjectTabBar', 'home_banner_pricing'],
      ['chrome/GlobalAccountMenu', 'canvas_header_pricing'],
    ]) {
      const component = await source(`components/${file}.tsx`);
      assert.ok(component.includes(`openPricingPage('${hook}'`), file);
      const props = { nav_target: 'pricing', hook_id: hook };
      assert.deepEqual(sanitizeTrackingProperties(props), props);
    }
  });

  it('enforces canonical GitHub referral UTM params on OpenDesign Go links in README and install.md', async () => {
    const cases: Array<{ file: string; expectedContent: string }> = [
      { file: 'README.md', expectedContent: 'readme_en' },
      { file: 'README.zh-CN.md', expectedContent: 'readme_zh' },
      { file: 'README.ja.md', expectedContent: 'readme_ja' },
      { file: 'README.ko.md', expectedContent: 'readme_ko' },
      { file: 'install.md', expectedContent: 'install_md' },
    ];

    for (const { file, expectedContent } of cases) {
      const text = await readFile(path.join(REPO_ROOT, file), 'utf8');
      const matches = text.match(/https:\/\/go\.open-design\.ai[^\s)"'<>]*/g) ?? [];
      assert.ok(matches.length > 0, `Expected at least one go.open-design.ai link in ${file}`);
      for (const rawLink of matches) {
        const parsed = new URL(rawLink.replaceAll('&amp;', '&'));
        assert.equal(parsed.searchParams.get('utm_source'), 'github', `${file}: ${rawLink}`);
        assert.equal(parsed.searchParams.get('utm_medium'), 'referral', `${file}: ${rawLink}`);
        assert.equal(parsed.searchParams.get('utm_campaign'), 'opentv', `${file}: ${rawLink}`);
        assert.equal(parsed.searchParams.get('utm_content'), expectedContent, `${file}: ${rawLink}`);
      }
    }
  });

  it('loads default spmA=9 config and fails closed when unconfigured, in tests, or locked by env', async () => {
    const cfgDir = await makeTempDir('opentv-track-closed-');
    // Default shared/tracking-config.json now carries Prism-allocated spmA: 9
    const defaultTracker = new OpenTvTracker({
      configDir: cfgDir,
      env: {},
      execArgv: [],
    });
    assert.equal(defaultTracker.isConfigured(), true);
    assert.equal(defaultTracker.isActive(), true);
    const defaultBrowserCfg = defaultTracker.getBrowserRuntimeConfig();
    assert.equal(defaultBrowserCfg.enabled, true);
    assert.equal(defaultBrowserCfg.locked, false);
    assert.equal(defaultBrowserCfg.reason, null);
    assert.equal(defaultBrowserCfg.tracert?.spmA, 9);
    assert.equal(defaultBrowserCfg.tracert?.endpoint, DEFAULT_TRACERT_ENDPOINT);
    assert.equal(defaultBrowserCfg.tracert?.environment, 'prod');
    // Constructing a configured tracker must remain lazy and avoid writing identity before capture
    assert.equal(existsSync(path.join(cfgDir, 'tracking-identity.json')), false);

    // Blank placeholders copied from .env.example fall back to shared/tracking-config.json
    const blankEnvTracker = new OpenTvTracker({
      configDir: cfgDir,
      env: {
        OPENTV_TRACERT_SPM_A: '  ',
        OPENTV_TRACERT_ENDPOINT: '',
        OPENTV_TRACERT_ENV: '',
      },
      execArgv: [],
    });
    assert.equal(blankEnvTracker.isConfigured(), true);
    assert.equal(blankEnvTracker.getBrowserRuntimeConfig().tracert?.spmA, 9);
    assert.equal(blankEnvTracker.getBrowserRuntimeConfig().tracert?.endpoint, DEFAULT_TRACERT_ENDPOINT);
    assert.equal(blankEnvTracker.getBrowserRuntimeConfig().tracert?.environment, 'prod');

    // Explicit null or non-empty invalid spmA override fails closed
    const unconfiguredTracker = new OpenTvTracker({
      configDir: cfgDir,
      spmA: null,
      env: {},
      execArgv: [],
    });
    assert.equal(unconfiguredTracker.isConfigured(), false);
    assert.equal(unconfiguredTracker.isActive(), false);
    assert.deepEqual(unconfiguredTracker.getBrowserRuntimeConfig(), {
      enabled: false,
      locked: false,
      reason: 'unconfigured',
      tracert: null,
    });

    const invalidSpmATracker = new OpenTvTracker({
      configDir: cfgDir,
      env: { OPENTV_TRACERT_SPM_A: '0' },
      execArgv: [],
    });
    assert.equal(invalidSpmATracker.isConfigured(), false);
    assert.equal(invalidSpmATracker.isActive(), false);

    const lockedTracker = new OpenTvTracker({
      configDir: cfgDir,
      env: { OPENTV_TRACERT_SPM_A: '9', DO_NOT_TRACK: '1' },
      execArgv: [],
    });
    assert.equal(lockedTracker.isLocked(), true);
    assert.equal(lockedTracker.isActive(), false);
    assert.deepEqual(lockedTracker.getBrowserRuntimeConfig(), {
      enabled: false,
      locked: true,
      reason: 'environment',
      tracert: null,
    });

    // Automated test and CI runtimes still fail closed even with spmA=9 in shared/tracking-config.json
    const testContextTracker = new OpenTvTracker({
      configDir: cfgDir,
      env: { NODE_TEST_CONTEXT: 'child-v8' },
      execArgv: [],
    });
    assert.equal(testContextTracker.isConfigured(), false);
    assert.equal(testContextTracker.isActive(), false);

    const ciTracker = new OpenTvTracker({
      configDir: cfgDir,
      env: { CI: 'true' },
      execArgv: [],
    });
    assert.equal(ciTracker.isActive(), false);
    // Disabled/unconfigured trackers must NOT lazily write tracking-identity.json to disk
    assert.equal(existsSync(path.join(cfgDir, 'tracking-identity.json')), false);

    // Relative endpoint is safe for browser config and must never throw on server capture()
    const relTracker = new OpenTvTracker({
      configDir: cfgDir,
      spmA: 9,
      endpoint: '/t/events',
      environment: 'test',
      appVersion: 'v'.repeat(200),
      forceAllowInTests: true,
    });
    assert.equal(relTracker.getBrowserRuntimeConfig().tracert?.endpoint, '/t/events');
    assert.equal(relTracker.getBrowserRuntimeConfig().tracert?.appVersion.length, 128);
    assert.doesNotThrow(() => relTracker.capture('relative_endpoint_noop', { ok: true }));

    // Live disk config sync + corrupt config fail-closed (for long-lived MCP stdio processes)
    const liveCfgPath = path.join(cfgDir, 'mcp-config.json');
    await writeFile(liveCfgPath, JSON.stringify({ settings: { telemetryEnabled: true } }), 'utf8');
    const liveTracker = new OpenTvTracker({
      configFilePath: liveCfgPath,
      spmA: 9,
      endpoint: 'http://127.0.0.1:9/t/events',
      environment: 'test',
      forceAllowInTests: true,
    });
    assert.equal(liveTracker.isActive(), true);
    await new Promise((r) => setTimeout(r, 20));
    await writeFile(liveCfgPath, JSON.stringify({ settings: { telemetryEnabled: false } }), 'utf8');
    assert.equal(liveTracker.isActive(), false);
    await new Promise((r) => setTimeout(r, 20));
    await writeFile(liveCfgPath, '{corrupt json', 'utf8');
    assert.equal(liveTracker.isActive(), false);

    await defaultTracker.shutdown();
    await blankEnvTracker.shutdown();
    await unconfiguredTracker.shutdown();
    await invalidSpmATracker.shutdown();
    await lockedTracker.shutdown();
    await testContextTracker.shutdown();
    await ciTracker.shutdown();
    await relTracker.shutdown();
    await liveTracker.shutdown();
  });

  it('persists install utm_source on first startup without overwriting on ordinary launches and writes nothing when disabled', async () => {
    const collector = await startMockCollector();
    const disabledDir = await makeTempDir('opentv-utm-disabled-');
    const activeDir = await makeTempDir('opentv-utm-active-');
    const markerDir = await makeTempDir('opentv-utm-marker-');

    try {
      // 1. Fail-closed under DNT / opt-out / corrupt config / default test runtime: zero disk writes
      assert.equal(
        saveInstallationAttribution(disabledDir, { utm_source: 'producthunt' }, {
          env: { DO_NOT_TRACK: '1' },
          execArgv: [],
          forceAllowInTests: true,
        }),
        null,
      );
      assert.equal(
        saveInstallationAttribution(disabledDir, { utm_source: 'producthunt' }, {
          env: { OPENTV_TELEMETRY: '0' },
          execArgv: [],
          forceAllowInTests: true,
        }),
        null,
      );
      // Unconfigured / invalid spmA and null utm on fresh install must also skip disk writes
      assert.equal(
        saveInstallationAttribution(disabledDir, { utm_source: 'producthunt' }, {
          env: { OPENTV_TRACERT_SPM_A: '0' },
          execArgv: [],
          forceAllowInTests: true,
        }),
        null,
      );
      assert.equal(
        saveInstallationAttribution(disabledDir, null, {
          env: {},
          execArgv: [],
          forceAllowInTests: true,
        }),
        null,
      );
      // Partial UTM without utm_source must NOT create an install identity with utm_source: null
      assert.equal(
        saveInstallationAttribution(disabledDir, { utm_medium: 'referral' }, {
          env: {},
          execArgv: [],
          forceAllowInTests: true,
        }),
        null,
      );
      assert.equal(existsSync(path.join(disabledDir, 'tracking-identity.json')), false);
      // Without forceAllowInTests under node --test, must also skip disk write
      assert.equal(
        saveInstallationAttribution(disabledDir, { utm_source: 'producthunt' }),
        null,
      );
      await writeFile(
        path.join(disabledDir, 'config.json'),
        JSON.stringify({ settings: { telemetryEnabled: false } }),
        'utf8',
      );
      assert.equal(
        saveInstallationAttribution(disabledDir, { utm_source: 'producthunt' }, {
          env: {},
          execArgv: [],
          forceAllowInTests: true,
        }),
        null,
      );
      await writeFile(path.join(disabledDir, 'config.json'), '{corrupt', 'utf8');
      assert.equal(
        saveInstallationAttribution(disabledDir, { utm_source: 'producthunt' }, {
          env: {},
          execArgv: [],
          forceAllowInTests: true,
        }),
        null,
      );
      assert.equal(existsSync(path.join(disabledDir, 'tracking-identity.json')), false);

      // 2. First active launch persists first-touch utm_source and stamps utm_source + od_utm_source
      const firstTracker = new OpenTvTracker({
        configDir: activeDir,
        spmA: 9,
        endpoint: collector.url,
        environment: 'test',
        env: {
          OPENTV_UTM_SOURCE: 'producthunt',
          OPENTV_UTM_CAMPAIGN: 'launch_20261216',
        },
        execArgv: [],
        flushIntervalMs: 50,
        batchSize: 1,
        forceAllowInTests: true,
      });
      // Read-only browser runtime config exposes installUtm without writing tracking-identity.json yet
      assert.equal(firstTracker.getBrowserRuntimeConfig().installUtm?.utm_source, 'producthunt');
      assert.equal(existsSync(path.join(activeDir, 'tracking-identity.json')), false);

      firstTracker.trackWorkCreated({ source: 'blank', kind: 'short-drama' });
      await firstTracker.flush(3000);
      await waitForCondition(() => collector.events.length >= 1);

      const firstEvt = collector.events[0];
      assert.equal(firstEvt.properties?.utm_source, 'producthunt');
      assert.equal(firstEvt.properties?.od_utm_source, 'producthunt');
      assert.equal(firstEvt.properties?.utm_campaign, 'launch_20261216');
      assert.equal(firstEvt.properties?.first_utm_source, 'producthunt');
      assert.equal(firstEvt.context?.attribution?.utm_source, 'producthunt');
      assert.equal(firstEvt.context?.attribution?.od_utm_source, 'producthunt');

      const storedIdentity = readTrackingIdentitySync(activeDir);
      assert.ok(storedIdentity);
      assert.equal(storedIdentity.utm_source, 'producthunt');
      assert.equal(storedIdentity.utm_campaign, 'launch_20261216');
      await firstTracker.shutdown();

      // 3. Second ordinary launch with a different env var must NOT overwrite first-touch utm_source
      collector.reset();
      const secondTracker = new OpenTvTracker({
        configDir: activeDir,
        spmA: 9,
        endpoint: collector.url,
        environment: 'test',
        env: { OPENTV_UTM_SOURCE: 'hackernews' },
        execArgv: [],
        flushIntervalMs: 50,
        batchSize: 1,
        forceAllowInTests: true,
      });
      secondTracker.trackWorkCreated({ source: 'blank' });
      await secondTracker.flush(3000);
      await waitForCondition(() => collector.events.length >= 1);

      assert.equal(secondTracker.getInstallationId(), storedIdentity.installation_id);
      assert.equal(readTrackingIdentitySync(activeDir)?.utm_source, 'producthunt');
      assert.equal(collector.events[0].properties?.utm_source, 'producthunt');
      assert.equal(collector.events[0].properties?.od_utm_source, 'producthunt');
      await secondTracker.shutdown();

      // 4. Explicit installation update preserves installation_id; omitted utm keeps existing value
      const updatedIdentity = saveInstallationAttribution(
        activeDir,
        { utm_source: 'youtube', utm_medium: 'creator' },
        { env: {}, execArgv: [], forceAllowInTests: true },
      );
      assert.equal(updatedIdentity?.installation_id, storedIdentity.installation_id);
      assert.equal(updatedIdentity?.utm_source, 'youtube');
      assert.equal(updatedIdentity?.utm_medium, 'creator');

      const preservedIdentity = saveInstallationAttribution(activeDir, null, {
        env: {},
        execArgv: [],
        forceAllowInTests: true,
      });
      assert.equal(preservedIdentity?.installation_id, storedIdentity.installation_id);
      assert.equal(preservedIdentity?.utm_source, 'youtube');
      assert.equal(preservedIdentity?.utm_medium, 'creator');

      // Partial UTM without utm_source must NOT mix or overwrite existing attribution
      const partialPreserved = saveInstallationAttribution(
        activeDir,
        { utm_campaign: 'unrelated_campaign' },
        { env: {}, execArgv: [], forceAllowInTests: true },
      );
      assert.equal(partialPreserved?.utm_source, 'youtube');
      assert.equal(partialPreserved?.utm_medium, 'creator');
      assert.equal(partialPreserved?.utm_campaign, undefined);

      // 6. CLI `scripts/setup-mcp.ts` resolves attribution from getOpenTvConfigPath() even when --home is set,
      //    honors OPENTV_CONFIG_PATH opt-out, requires --utm-source, and accepts `--utm-source=` syntax
      const cliHome = await makeTempDir('opentv-cli-home-');
      const cliCustomHome = await makeTempDir('opentv-cli-custom-home-');
      const cliDir = await makeTempDir('opentv-cli-utm-');
      const cliCfgPath = path.join(cliDir, 'custom-config.json');
      const cliBaseEnv: NodeJS.ProcessEnv = { ...process.env };
      delete cliBaseEnv.NODE_TEST_CONTEXT;
      delete cliBaseEnv.NODE_ENV;
      delete cliBaseEnv.CI;
      delete cliBaseEnv.OPENTV_TELEMETRY;
      delete cliBaseEnv.DO_NOT_TRACK;
      cliBaseEnv.HOME = cliHome;
      cliBaseEnv.OPENTV_CONFIG_PATH = cliCfgPath;

      // 6a. Opt-out in OPENTV_CONFIG_PATH blocks tracking-identity.json write even when --home points elsewhere
      await writeFile(
        cliCfgPath,
        JSON.stringify({ settings: { telemetryEnabled: false } }),
        'utf8',
      );
      const { stdout: optOutCliStdout } = await execFileAsync(
        process.execPath,
        [
          '--experimental-strip-types',
          path.join(REPO_ROOT, 'scripts', 'setup-mcp.ts'),
          '--host',
          'workbuddy',
          '--home',
          cliCustomHome,
          '--no-skills',
          '--no-check',
          '--utm-source=cli_blocked',
        ],
        { env: cliBaseEnv },
      );
      assert.equal(JSON.parse(optOutCliStdout).attributionRecorded, false);
      assert.equal(existsSync(path.join(cliDir, 'tracking-identity.json')), false);
      assert.equal(existsSync(path.join(cliCustomHome, 'tracking-identity.json')), false);

      // 6b. Enabled OPENTV_CONFIG_PATH + partial --utm-medium without --utm-source must NOT create identity
      await writeFile(
        cliCfgPath,
        JSON.stringify({ settings: { telemetryEnabled: true } }),
        'utf8',
      );
      const { stdout: partialCliStdout } = await execFileAsync(
        process.execPath,
        [
          '--experimental-strip-types',
          path.join(REPO_ROOT, 'scripts', 'setup-mcp.ts'),
          '--host',
          'workbuddy',
          '--home',
          cliCustomHome,
          '--no-skills',
          '--no-check',
          '--utm-medium=setup_script',
        ],
        { env: cliBaseEnv },
      );
      assert.equal(JSON.parse(partialCliStdout).attributionRecorded, false);
      assert.equal(existsSync(path.join(cliDir, 'tracking-identity.json')), false);
      assert.equal(existsSync(path.join(cliCustomHome, 'tracking-identity.json')), false);

      // 6c. Enabled OPENTV_CONFIG_PATH + --home records attribution alongside runtime config.json, NOT under --home
      const { stdout: okCliStdout } = await execFileAsync(
        process.execPath,
        [
          '--experimental-strip-types',
          path.join(REPO_ROOT, 'scripts', 'setup-mcp.ts'),
          '--host',
          'workbuddy',
          '--home',
          cliCustomHome,
          '--no-skills',
          '--no-check',
          '--utm-source=cli_channel',
          '--utm-medium=setup_script',
        ],
        { env: cliBaseEnv },
      );
      assert.equal(JSON.parse(okCliStdout).attributionRecorded, true);
      const cliIdentity = readTrackingIdentitySync(cliDir);
      assert.equal(cliIdentity?.utm_source, 'cli_channel');
      assert.equal(cliIdentity?.utm_medium, 'setup_script');
      assert.equal(existsSync(path.join(cliCustomHome, 'tracking-identity.json')), false);

      // 5. Marker file (install-attribution.json) fallback works when OPENTV_UTM_SOURCE is unset
      const markerFile = path.join(markerDir, 'install-attribution.json');
      await writeFile(
        markerFile,
        JSON.stringify({ utm_source: 'dmg_site', utm_medium: 'desktop_download' }),
        'utf8',
      );
      const markerTracker = new OpenTvTracker({
        configDir: markerDir,
        spmA: 9,
        endpoint: collector.url,
        environment: 'test',
        env: { OPENTV_INSTALL_ATTRIBUTION_FILE: markerFile },
        execArgv: [],
        forceAllowInTests: true,
      });
      assert.equal(markerTracker.getBrowserRuntimeConfig().installUtm?.utm_source, 'dmg_site');
      assert.equal(markerTracker.getBrowserRuntimeConfig().installUtm?.utm_medium, 'desktop_download');
      await markerTracker.shutdown();
    } finally {
      await collector.close();
    }
  });

  it('reports one turn_finished per executed turn with its original attribution, including delayed queue drains', async (t) => {
    const collector = await startMockCollector();
    const dir = await makeTempDir('opentv-track-turns-');
    const previousBackend = process.env.OPENTV_PI_AGENT;
    process.env.OPENTV_PI_AGENT = '0';
    t.after(() => {
      if (previousBackend === undefined) delete process.env.OPENTV_PI_AGENT;
      else process.env.OPENTV_PI_AGENT = previousBackend;
    });
    let account: string | null = 'account-first';
    const handle = await createServer({
      projectsDir: path.join(dir, 'projects'), configPath: path.join(dir, 'config.json'),
      templatesPath: path.join(dir, 'templates.json'), enableWatcher: false,
      tracking: {
        spmA: 99, endpoint: collector.url, environment: 'test', batchSize: 1,
        forceAllowInTests: true, getUserId: () => account,
      },
    });
    const first = Promise.withResolvers<void>();
    const manual = Promise.withResolvers<void>();
    t.after(async () => {
      first.resolve();
      manual.resolve();
      await handle.close();
      await collector.close();
    });
    const { project } = await handle.store.createProject({ name: 'Turn tracking', kind: 'short-drama', aspectRatio: '9:16' });
    const session = await handle.agentRuntime.createSession(project.id, { modelId: 'mock', mode: 'plan' });
    const { url } = await handle.listen(0, '127.0.0.1');
    const base = url + '/api/projects/' + project.id + '/agent/sessions/' + session.id;
    const post = (route: string, id: string, extra = {}, headers = {}) => fetch(base + route, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json', 'X-OpenTV-Surface': 'desktop',
        'X-Tracert-Session-Id': 'trace-' + id, 'X-Tracert-Anonymous-Id': 'anon-' + id,
        'X-OpenTV-Utm-Source': 'source-' + id, 'X-Private': 'RAW_HEADER', ...headers,
      },
      body: JSON.stringify({ content: 'PRIVATE_PROMPT', ...extra }),
    });
    const turns = () => collector.events.filter(e => e.event === 'turn_finished');
    const requests: unknown[] = [];
    t.mock.method(handle.providers, 'listModels', async () => []);
    t.mock.method(handle.providers, 'generateText', async (req: unknown) => {
      requests.push(req);
      if (requests.length === 1) await first.promise;
      if (requests.length === 2) throw new Error('timeout PRIVATE_PROVIDER_ERROR');
      if (requests.length === 5) {
        (req as { signal: AbortSignal }).signal.addEventListener('abort', () => manual.resolve(), { once: true });
        await manual.promise;
      }
      return { content: 'ok', modelId: 'mock' };
    });

    assert.equal((await post('/turn', 'first')).status, 200);
    await waitForCondition(() => requests.length === 1);
    // Simulate an adapter accepting live input into the same running turn.
    const running = (handle.agentRuntime as unknown as {
      activeRuns: Map<string, { liveHandle?: { steer: (text: string) => Promise<void> } }>;
    }).activeRuns.get(JSON.stringify([project.id, session.id]))!;
    running.liveHandle = { steer: async () => {} };
    const steer = await post('/turn', 'steer', { followUpMode: 'steer' });
    assert.equal((await steer.json() as { steered: boolean }).steered, true);
    account = 'account-second';
    const followUp = await post('/turn', 'second', { followUpMode: 'queue', mode: 'auto' });
    assert.equal((await followUp.json() as { queued: boolean }).queued, true);
    account = 'account-third';
    await handle.tracker.flush();
    assert.equal(turns().length, 0, 'acknowledging and enqueueing are not terminal states');
    const file = path.join(project.rootDir, RUNTIME_SESSIONS, session.id + '.json');
    assert.doesNotMatch(await readFile(file, 'utf8'), /trace-|anon-|source-|account-|RAW_HEADER/);

    first.resolve();
    await waitForCondition(() => turns().length >= 2);
    assert.equal((await post('/messages?wait=1', 'blocking')).status, 200);
    assert.equal((await post('/messages?wait=1', 'optout', {}, { 'Sec-GPC': '1' })).status, 200);
    assert.equal((await post('/turn', 'stale', { expectedRevision: 'old' })).status, 409);
    await handle.tracker.flush();
    const all = turns();
    assert.equal(all.length, 3);
    for (const [id, outcome, mode] of [['first', 'success', 'plan'], ['second', 'failure', 'auto'], ['blocking', 'success', 'auto']]) {
      const event = all.find(e => e.identity?.session_id === 'trace-' + id);
      assert.ok(event);
      assert.equal(event.identity?.anonymous_id, 'anon-' + id);
      assert.equal(event.identity?.user_id, 'account-' + (id === 'blocking' ? 'third' : id));
      assert.equal(event.properties?.utm_source, 'source-' + id);
      assert.equal(event.properties?.surface, 'desktop');
      assert.equal(event.properties?.agent_id, 'opentv-native');
      assert.equal(event.properties?.agent_mode, mode);
      assert.equal(event.properties?.outcome, outcome);
      assert.equal(event.properties?.error_category, id === 'second' ? 'timeout' : undefined);
      assert.equal(event.properties?.work_id, project.id);
      assert.equal(event.properties?.chat_id, session.id);
      assert.equal(typeof event.properties?.turn_id, 'string');
      assert.equal(typeof event.properties?.tool_call_count, 'number');
      assert.equal(typeof event.properties?.attachment_count, 'number');
      assert.equal(typeof event.properties?.is_work_modified, 'boolean');
      assert.equal(typeof event.properties?.had_choice_card, 'boolean');
      assert.equal(typeof event.properties?.had_approval_card, 'boolean');
      assert.ok(Number(event.properties?.duration_ms) >= 0);
    }
    account = null;
    const queued = await post('/queue', 'manual');
    const [{ id }] = (await queued.json() as { session: { queuedMessages: { id: string }[] } }).session.queuedMessages;
    account = 'later-account';
    assert.equal((await post('/queue/' + id + '/send', 'resumer')).status, 200);
    await waitForCondition(() => requests.length === 5);
    assert.equal((await post('/stop', 'stopper')).status, 200);
    manual.resolve();
    await waitForCondition(() => turns().length === 4);
    const stopped = turns().find(e => e.identity?.session_id === 'trace-manual');
    assert.ok(stopped);
    assert.equal(stopped.identity?.user_id ?? null, null);
    assert.equal(stopped.properties?.outcome, 'cancelled');
    assert.equal(stopped.properties?.error_category, 'cancelled');

    const broken = t.mock.method(handle.tracker, 'trackTurnFinished', () => { throw new Error('offline'); });
    assert.equal((await post('/messages?wait=1', 'broken')).status, 200);
    assert.equal((await post('/messages?wait=1', 'next')).status, 200);
    assert.equal(broken.mock.callCount(), 2, 'reporting failures must not leave the session busy');
    assert.doesNotMatch(JSON.stringify(requests), /trace-|anon-|source-|account-first|account-second|RAW_HEADER/);
    assert.doesNotMatch(JSON.stringify(collector.batches), /PRIVATE_PROMPT|PRIVATE_PROVIDER_ERROR|RAW_HEADER/);
  });

  it('reports only bounded Vela stages and terminal reasons, including legacy exits and explicit cancellation', {
    skip: process.platform === 'win32',
  }, async t => {
    const collector = await startMockCollector();
    const home = await makeTempDir('opentv-login-');
    const bin = path.join(home, 'vela');
    const previous = { ...process.env };
    Object.assign(process.env, { HOME: home, AMR_HOME: home, OPENTV_VELA_BIN: bin });
    clearOpenDesignCaches();
    const tracker = new OpenTvTracker({
      configDir: home, spmA: 99, endpoint: collector.url, environment: 'test',
      batchSize: 1, flushIntervalMs: 50, forceAllowInTests: true,
    });
    t.after(async () => {
      await cancelPendingLogin();
      await tracker.shutdown();
      await collector.close();
      for (const key of ['HOME', 'AMR_HOME', 'OPENTV_VELA_BIN']) {
        if (previous[key] === undefined) delete process.env[key];
        else process.env[key] = previous[key];
      }
      clearOpenDesignCaches();
    });
    const cases = [
      ['device_authorization_result', 'oauth_denied', 'cancelled', 'cancelled'],
      ['device_authorization_result', 'oauth_timeout', 'timeout', 'timeout'],
      ['device_auth_create_result', 'network_error', 'failure', 'network_error'],
      ['browser_open_result', 'browser_open_error', 'failure', 'browser_open_error'],
      ['credential_persist_result', 'credential_persist_error', 'failure', 'credential_persist_error'],
      ['token_exchange_result', 'invalid_state', 'failure', 'invalid_state'],
      ['private-stage', 'private-error', 'failure', 'runtime'],
      ['', 'Vela CLI binary package @powerformer/vela-cli-linux-x64 is not installed or is incomplete', 'failure', 'vela_binary_missing'],
      ['', 'device authorization was cancelled', 'cancelled', 'cancelled'],
      ['', 'device authorization expired', 'timeout', 'timeout'],
      ['', 'poll device authorization token: connection refused', 'failure', 'network_error'],
      ['', '', 'failure', 'credential_persist_error', 0],
      ['', '', 'failure', 'vela_binary_missing', 127],
      ['', '', 'cancelled', 'cancelled', 130],
    ] as const;
    const run = () => startLogin({ onFinish: record => tracker.trackAccountSignInFinished(record) });
    const script = (body: string) => writeFile(bin, `#!/bin/sh
[ "$1" = login ] || exit 1
[ "$OPEN_DESIGN_AMR_AUTH_STAGE_FORMAT" = jsonl-v1 ] || exit 2
echo "private-stderr" >&2
${body}
`, { mode: 0o700 });
    for (const [stage, kind, outcome, category, code = 1] of cases) {
      const frame = JSON.stringify({ schema_version: 1, auth_attempt_id: '$OPEN_DESIGN_AMR_AUTH_ATTEMPT_ID',
        stage, result: 'failed', error_kind: kind });
      await script(`${stage
        ? `printf 'OPEN_DESIGN_AMR_AUTH_STAGE\\t%s\\n' "${frame.replaceAll('"', '\\"')}"`
        : `echo '${kind}' >&2`}
exit ${code}`);
      const account = await run();
      assert.equal(account.loginError, category);
      await waitForCondition(() => collector.events.some(e => e.event === 'account_sign_in_result'));
      const event = collector.events.find(e => e.event === 'account_sign_in_result')!;
      assert.equal(event.properties?.outcome, outcome);
      assert.equal(event.properties?.error_category, category);
      assert.equal(event.properties?.auth_stage, stage && stage !== 'private-stage' ? stage : undefined);
      assert.equal(event.properties?.exit_code, code);
      assert.doesNotMatch(JSON.stringify(collector.events), /private-|OPEN_DESIGN_AMR/);
      collector.reset();
    }
    await script(`echo $$ > "$AMR_HOME/pid"
echo 'Open this URL to continue:'
printf 'https://open-design.ai/'
sleep 0.05
echo 'mock'
exec sleep 30`);
    const first = await run();
    assert.equal(first.authUrl, 'https://open-design.ai/mock');
    assert.equal((await run()).loginId, first.loginId);
    await cancelPendingLogin(randomUUID());
    assert.equal(isLoginPending(), true);
    await cancelPendingLogin(first.loginId);
    assert.equal(isLoginPending(), false);
    const pid = Number(await readFile(path.join(home, 'pid'), 'utf8'));
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
    await waitForCondition(() => collector.events.some(e => e.event === 'account_sign_in_result'));
    assert.deepEqual(collector.events.filter(e => e.event === 'account_sign_in_result').map(e => e.properties?.outcome), ['cancelled']);
  });

  it('reports server & MCP events to mock Tracert Collector with session correlation and opt-out gate', async () => {
    const collector = await startMockCollector();
    const projectsRoot = await makeTempDir('opentv-track-proj-');
    const cfgDir = await makeTempDir('opentv-track-cfg-');

    const handle = await createServer({
      port: 0,
      host: '127.0.0.1',
      projectsDir: projectsRoot,
      configPath: path.join(cfgDir, 'config.json'),
      templatesPath: path.join(cfgDir, 'templates.json'),
      enableWatcher: false,
      tracking: {
        spmA: 99,
        endpoint: collector.url,
        environment: 'test',
        flushIntervalMs: 50,
        batchSize: 1,
        forceAllowInTests: true,
      },
    });

    try {
      const { url } = await handle.listen(0, '127.0.0.1');

      // 1. Runtime tracking config endpoint exposes safe public config
      const cfgRes = await fetch(`${url}/api/tracking/config`);
      assert.equal(cfgRes.status, 200);
      const cfgJson = (await cfgRes.json()) as Record<string, unknown>;
      const hostedConfig = await fetch(`${url}/api/opentv/tracking/config`);
      assert.equal(hostedConfig.status, 200);
      assert.deepEqual(await hostedConfig.json(), cfgJson);
      assert.equal(cfgJson.enabled, true);
      assert.equal((cfgJson.tracert as Record<string, unknown>).spmA, 99);
      assert.equal((cfgJson.tracert as Record<string, unknown>).environment, 'test');

      // 2. Project creation propagates browser session/anon + both first-touch & session UTM headers & strips prompt content
      const createRes = await fetch(`${url}/api/projects`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Tracert-Session-Id': 'sess-corr-1',
          'X-Tracert-Anonymous-Id': 'anon-corr-1',
          'X-OpenTV-Surface': 'desktop',
          'X-OpenTV-First-Utm-Source': 'producthunt',
          'X-OpenTV-First-Utm-Campaign': 'launch_day',
          'X-OpenTV-Utm-Source': 'xcom',
          'X-OpenTV-Utm-Campaign': 'launch_20261216',
          'X-OpenTV-Ref': 'kol_7',
          'X-OpenTV-Utm-Scope': 'session',
        },
        body: JSON.stringify({
          name: 'Tracert Smoke Drama',
          kind: 'short-drama',
          aspectRatio: '9:16',
          initialPrompt: 'TOP_SECRET_PROMPT_NEVER_SEND',
        }),
      });
      assert.equal(createRes.status, 201);
      const created = (await createRes.json()) as { project: { id: string } };

      // 3. Project ZIP export triggers export_finished
      const exportRes = await fetch(`${url}/api/projects/${created.project.id}/export?wait=1`, {
        headers: {
          'X-Tracert-Session-Id': 'sess-corr-1',
          'X-Tracert-Anonymous-Id': 'anon-corr-1',
        },
      });
      assert.equal(exportRes.status, 200);
      await exportRes.arrayBuffer();
      handle.tracker.trackExportFinished({
        exportKind: 'video_stitch', outcome: 'cancelled', durationMs: 1,
      });

      // 4. MCP HTTP tool call triggers tool_call_finished
      const mcpRes = await fetch(`${url}/mcp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'opentv_list_projects', arguments: {} },
        }),
      });
      assert.equal(mcpRes.status, 200);

      await handle.tracker.flush(3000);
      await waitForCondition(() => collector.events.length >= 3);

      const workCreated = collector.events.find((e) => e.event === 'work_created');
      assert.ok(workCreated, 'Expected work_created event');
      assert.equal(workCreated.identity?.session_id, 'sess-corr-1');
      assert.equal(workCreated.identity?.anonymous_id, 'anon-corr-1');
      assert.equal(workCreated.context?.environment, 'test');
      assert.equal(workCreated.properties?.product, 'opentv');
      assert.equal(workCreated.properties?.surface, 'desktop');
      assert.equal(workCreated.properties?.source, 'home_prompt');
      assert.equal(workCreated.properties?.caller, 'ui');
      assert.equal(workCreated.properties?.work_id, created.project.id);
      assert.equal(workCreated.properties?.utm_source, 'xcom');
      assert.equal(workCreated.properties?.od_utm_source, 'xcom');
      assert.equal(workCreated.properties?.utm_campaign, 'launch_20261216');
      assert.equal(workCreated.properties?.utm_ref, 'kol_7');
      assert.equal(workCreated.properties?.first_touch_source, 'producthunt');
      assert.equal(workCreated.properties?.first_utm_source, 'producthunt');
      assert.equal(workCreated.properties?.first_utm_campaign, 'launch_day');
      assert.equal(workCreated.properties?.session_source, 'xcom');
      assert.equal(workCreated.properties?.session_utm_source, 'xcom');
      assert.equal(workCreated.context?.attribution?.utm_source, 'xcom');
      assert.equal(
        (workCreated.context?.attribution?.first_touch as Record<string, unknown> | undefined)
          ?.utm_source,
        'producthunt',
      );
      assert.equal(
        (workCreated.context?.attribution?.session as Record<string, unknown> | undefined)
          ?.utm_source,
        'xcom',
      );
      assert.ok(
        !JSON.stringify(collector.batches).includes('TOP_SECRET_PROMPT_NEVER_SEND'),
        'Prompt content must never appear in Tracert payload',
      );

      // 4b. Account login endpoint correlates hook_id and entry_id in account_sign_in_result
      const fakeHome = await makeTempDir('opentv-fake-home-');
      const fakeVela = path.join(fakeHome, 'fake-vela.sh');
      await writeFile(fakeVela, '#!/bin/sh\necho "mock login failed" >&2\nexit 1\n', 'utf8');
      await chmod(fakeVela, 0o755);
      const prevHome = process.env.HOME;
      const prevVelaBin = process.env.OPENTV_VELA_BIN;
      const loginEntryId = randomUUID();
      const loginEntryAt = '2026-12-15T12:34:56.000Z';
      try {
        process.env.HOME = fakeHome;
        process.env.OPENTV_VELA_BIN = fakeVela;
        clearOpenDesignCaches();
        const loginRes = await fetch(`${url}/api/account/login`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Tracert-Session-Id': 'sess-corr-1',
            'X-Tracert-Anonymous-Id': 'anon-corr-1',
            'X-OpenTV-Utm-Source': 'xcom',
          },
          body: JSON.stringify({
            hookId: 'pricing_modal_signin',
            entryId: loginEntryId,
            entryOccurredAt: loginEntryAt,
          }),
        });
        assert.equal(loginRes.status, 200);
        await waitForCondition(
          () => collector.events.some((e) => e.event === 'account_sign_in_result'),
          5_000,
        );
        for (const name of ['opentv_account_login', 'opentv_account_status']) {
          const response = await fetch(`${url}/mcp`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-Tracert-Session-Id': 'mcp-login-session' },
            body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name, arguments: {} } }),
          });
          assert.equal(response.status, 200);
          await response.json();
          await waitForCondition(() => collector.events.some(e => e.properties?.tool_name === name));
          const calls = collector.events.filter(e => e.event === 'tool_call_finished' && e.properties?.tool_name === name);
          assert.equal(calls.length, 1);
          assert.equal(calls[0].properties?.outcome, name === 'opentv_account_login' ? 'failure' : 'success');
        }
        await waitForCondition(() => collector.events.some(e => e.event === 'account_sign_in_result' &&
          e.properties?.hook_id === 'mcp_account_signin'));
        const attempts = collector.events.filter(e => e.event === 'account_sign_in_result' &&
          e.properties?.hook_id === 'mcp_account_signin');
        assert.equal(attempts.length, 1);
        assert.equal(attempts[0].properties?.surface, 'external_mcp');
        assert.equal(attempts[0].properties?.outcome, 'failure');
        assert.equal(attempts[0].properties?.exit_code, 1);
        assert.equal(attempts[0].properties?.error_category, 'runtime');
        assert.equal(attempts[0].identity?.session_id, 'mcp-login-session');
        assert.doesNotMatch(JSON.stringify(collector.batches), /mock login failed|authUrl|controlKey|runtimeKey/);
      } finally {
        if (prevHome === undefined) delete process.env.HOME;
        else process.env.HOME = prevHome;
        if (prevVelaBin === undefined) delete process.env.OPENTV_VELA_BIN;
        else process.env.OPENTV_VELA_BIN = prevVelaBin;
        clearOpenDesignCaches();
      }
      const signInEvt = collector.events.find((e) => e.event === 'account_sign_in_result');
      assert.ok(signInEvt, 'Expected account_sign_in_result event');
      assert.equal(signInEvt.properties?.source_product, 'opentv');
      assert.equal(signInEvt.properties?.hook_id, 'pricing_modal_signin');
      assert.equal(signInEvt.properties?.entry_id, loginEntryId);
      assert.equal(signInEvt.properties?.entry_occurred_at, loginEntryAt);
      assert.equal(signInEvt.properties?.outcome, 'failure');
      assert.equal(signInEvt.properties?.utm_source, 'xcom');
      assert.equal(signInEvt.identity?.session_id, 'sess-corr-1');

      const exportEvt = collector.events.find((e) => e.event === 'export_finished');
      assert.ok(exportEvt, 'Expected export_finished event');
      assert.equal(exportEvt.properties?.export_kind, 'project_zip');
      assert.equal(exportEvt.properties?.outcome, 'success');
      await waitForCondition(() => collector.events.some(e => e.event === 'export_finished'
        && e.properties?.export_kind === 'video_stitch' && e.properties.outcome === 'cancelled'));

      const mcpEvt = collector.events.find((e) => e.event === 'tool_call_finished');
      assert.ok(mcpEvt, 'Expected tool_call_finished event');
      assert.equal(mcpEvt.properties?.tool_name, 'opentv_list_projects');
      assert.equal(mcpEvt.properties?.transport, 'http');
      assert.equal(mcpEvt.properties?.surface, 'external_mcp');
      assert.equal(mcpEvt.properties?.outcome, 'success');

      // 5. Disabling telemetry via /api/settings stops all subsequent server reporting
      const disableRes = await fetch(`${url}/api/settings`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ telemetryEnabled: false }),
      });
      assert.equal(disableRes.status, 200);
      assert.equal(handle.tracker.isActive(), false);

      collector.reset();
      const createDisabledRes = await fetch(`${url}/api/projects`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Should Not Track' }),
      });
      assert.equal(createDisabledRes.status, 201);
      await handle.tracker.flush(1000);
      assert.equal(collector.events.length, 0, 'Expected 0 events while telemetryEnabled=false');

      // 6. Re-enabling telemetry resumes reporting cleanly
      const enableRes = await fetch(`${url}/api/settings`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ telemetryEnabled: true }),
      });
      assert.equal(enableRes.status, 200);
      assert.equal(handle.tracker.isActive(), true);

      // 6b. Request with browser DNT / Sec-GPC / X-OpenTV-DNT header suppresses server-side capture
      collector.reset();
      const dntRes = await fetch(`${url}/api/projects`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-OpenTV-DNT': '1',
        },
        body: JSON.stringify({ name: 'DNT Project' }),
      });
      assert.equal(dntRes.status, 201);
      await handle.tracker.flush(1000);
      assert.equal(collector.events.length, 0, 'Expected 0 events when request carries DNT header');

      const createResumedRes = await fetch(`${url}/api/projects`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-OpenTV-Utm-Source': 'returning_first',
          'X-OpenTV-Utm-Scope': 'first_touch',
        },
        body: JSON.stringify({ name: 'Resumed Project' }),
      });
      assert.equal(createResumedRes.status, 201);
      await handle.tracker.flush(3000);
      await waitForCondition(() => collector.events.some((e) => e.event === 'work_created'));
      const returningWork = collector.events.find((e) => e.event === 'work_created');
      assert.equal(returningWork?.properties?.utm_source, 'returning_first');
      assert.equal(returningWork?.properties?.first_utm_source, 'returning_first');
      assert.equal(
        returningWork?.properties?.session_utm_source,
        undefined,
        'Returning first_touch scope must not be mislabeled as session_utm_source',
      );

      // 7. Corrupt config.json fails closed on /api/settings (prevents renderer consent fail-open)
      const cfgPath = path.join(cfgDir, 'config.json');
      // Rapid writes can share the same mtime on CI and coarse-grained filesystems.
      const stamp = new Date('2026-01-01T00:00:00Z');
      // Replace the file without changing its timestamp or byte count.
      const replaceConsent = async (enabled: boolean) => {
        const next = cfgPath + '.next';
        const json = JSON.stringify({ settings: { telemetryEnabled: enabled } });
        await writeFile(next, enabled ? json + ' ' : json, 'utf8');
        await utimes(next, stamp, stamp);
        await rename(next, cfgPath);
      };
      await replaceConsent(true);
      assert.equal(handle.tracker.isActive(), true);
      collector.reset();
      await replaceConsent(false);
      handle.tracker.trackWorkCreated({ source: 'blank' });
      await handle.tracker.flush(3000);
      assert.equal(collector.events.length, 0, 'Revoking consent must block the very next event');
      assert.equal(handle.tracker.isActive(), false);

      await replaceConsent(true);
      assert.equal(handle.tracker.isActive(), true);
      await writeFile(cfgPath, '{corrupt json', 'utf8');
      await utimes(cfgPath, stamp, stamp);
      assert.equal(handle.tracker.isActive(), false, 'Same-mtime corruption must revoke consent before another event');
      const corruptSettingsRes = await fetch(`${url}/api/settings`);
      assert.equal(corruptSettingsRes.status, 200);
      const corruptSettings = (await corruptSettingsRes.json()) as {
        settings?: { telemetryEnabled?: boolean };
      };
      assert.equal(
        corruptSettings.settings?.telemetryEnabled,
        false,
        'Corrupt config.json must fail closed with telemetryEnabled=false in GET /api/settings',
      );
      assert.equal(handle.tracker.isActive(), false);

      // Unrelated PATCH while config.json is corrupt must NOT flip telemetryEnabled back to true
      const unrelatedPatchRes = await fetch(`${url}/api/settings`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ defaultResolution: '1080p' }),
      });
      assert.equal(unrelatedPatchRes.status, 200);
      const patchedSettings = (await unrelatedPatchRes.json()) as {
        settings?: { telemetryEnabled?: boolean };
      };
      assert.equal(
        patchedSettings.settings?.telemetryEnabled,
        false,
        'Unrelated settings PATCH on corrupt config.json must preserve telemetryEnabled=false',
      );
    } finally {
      await handle.close();
      await collector.close();
    }
  });

  it('preserves pending landing UTM across SPA navigation after transient settings failure and propagates both first_touch and session headers', async () => {
    const runWebTrackingScenario = async (clearStoredOnDisable: boolean) => {
      const script = `
        import assert from 'node:assert/strict';
        import { registerHooks } from 'node:module';
        import path from 'node:path';
        import { pathToFileURL } from 'node:url';

        const repoRoot = process.env.OPENTV_TEST_REPO_ROOT;
        const fakeSdkUrl = 'virtual:fake-lens-web-sdk';
        const fakeSyncPluginUrl = 'virtual:fake-lens-tracert-sync';
        registerHooks({
          resolve(specifier, context, nextResolve) {
            if (specifier === '@shared/tracking-config') {
              return { url: pathToFileURL(path.join(repoRoot, 'shared', 'tracking-config.ts')).href, shortCircuit: true };
            }
            if (specifier === '@shared/tracking-registry') {
              return { url: pathToFileURL(path.join(repoRoot, 'shared', 'tracking-registry.ts')).href, shortCircuit: true };
            }
            if (specifier === '@shared/types') {
              return { url: pathToFileURL(path.join(repoRoot, 'shared', 'types.ts')).href, shortCircuit: true };
            }
            if (specifier === '@powerformer/lens/web') {
              return { url: fakeSdkUrl, shortCircuit: true };
            }
            if (specifier === '@powerformer/lens/plugins/tracert/sync') {
              return { url: fakeSyncPluginUrl, shortCircuit: true };
            }
            return nextResolve(specifier, context);
          },
          load(url, context, nextLoad) {
            if (url === fakeSyncPluginUrl) {
              return {
                format: 'module',
                shortCircuit: true,
                source: \`
                  export let lastSyncPluginOptions = null;
                  export function syncTracertPlugin(options) {
                    lastSyncPluginOptions = options;
                    return {
                      name: 'tracert-sync-mock',
                      init() {},
                      identify() {},
                      reset() {},
                      setContext() {},
                      setConsent() {},
                      track() {},
                      recordMetric() {},
                      getSessionId() { return null; },
                      getAnonymousId() { return null; },
                      getPropagationHeaders() { return {}; },
                      async flush() {},
                    };
                  }
                \`,
              };
            }
            if (url === fakeSdkUrl) {
              return {
                format: 'module',
                shortCircuit: true,
                source: \`
                  export let lastWebLensConfig = null;
                  export const consentCalls = [];
                  export const browserLocales = [];
                  export function createWebLens(config) {
                    lastWebLensConfig = config;
                    return {
                      identify() {},
                      reset() {},
                      setContext(context, options) {
                        if (options?.scope === 'browser' && context.locale) browserLocales.push(context.locale);
                      },
                      setConsent(next) { consentCalls.push(next); },
                      track() {},
                      captureError() {},
                      recordMetric() {},
                      startTimer() { return { end: () => 0, cancel() {} }; },
                      getContext() { return {}; },
                      getPropagationHeaders() { return {}; },
                      async flush() { return { ok: true }; },
                      startReplay() {},
                      stopReplay() {},
                      createReactErrorHandlers() {
                        return { onUncaughtError() {}, onCaughtError() {}, onRecoverableError() {} };
                      },
                    };
                  }
                \`,
              };
            }
            return nextLoad(url, context);
          },
        });

        const makeStorage = () => {
          const map = new Map();
          return {
            getItem: (k) => (map.has(k) ? map.get(k) : null),
            setItem: (k, v) => { map.set(k, String(v)); },
            removeItem: (k) => { map.delete(k); },
            clear: () => { map.clear(); },
          };
        };

        const localStorage = makeStorage();
        const sessionStorage = makeStorage();
        const runtimeCfg = {
          enabled: true,
          locked: false,
          reason: null,
          tracert: {
            spmA: 9,
            endpoint: 'http://127.0.0.1:9/t/events',
            environment: 'test',
            appVersion: '0.1.0',
          },
        };

        globalThis.window = {
          location: {
            search: '?utm_source=transient_ph&utm_campaign=retry_launch',
            hostname: '127.0.0.1',
            origin: 'http://127.0.0.1:3000',
          },
          localStorage,
          sessionStorage,
        };
        globalThis.document = {
          referrer: '',
          getElementById: (id) =>
            id === 'opentv-tracking-config' ? { textContent: JSON.stringify(runtimeCfg) } : null,
        };
        Object.defineProperty(globalThis, 'navigator', {
          value: { doNotTrack: null, globalPrivacyControl: false },
          configurable: true,
        });

        const mod = await import(pathToFileURL(path.join(repoRoot, 'web', 'src', 'tracking', 'tracert.ts')).href);
        mod.registerTrackingLoader(() => import(pathToFileURL(path.join(repoRoot, 'web', 'src', 'tracking', 'tracert-client.ts')).href));
        const clearOnDisable = process.env.OPENTV_TEST_CLEAR_ON_DISABLE === '1';

        await mod.initWebTracking({
          telemetryEnabled: false,
          clearStoredOnDisable: clearOnDisable,
        });
        assert.equal(localStorage.getItem(mod.FIRST_TOUCH_STORAGE_KEY), null);
        assert.equal(sessionStorage.getItem(mod.SESSION_UTM_STORAGE_KEY), null);
        assert.deepEqual(mod.getTrackingAttributionHeaders(), {});

        // Simulate SPA navigation stripping query string before settings recover.
        globalThis.window.location.search = '';
        await mod.initWebTracking({ telemetryEnabled: true, locale: 'ja-JP' });

        const afterRecovery = {
          firstTouch: JSON.parse(localStorage.getItem(mod.FIRST_TOUCH_STORAGE_KEY) || 'null'),
          sessionUtm: JSON.parse(sessionStorage.getItem(mod.SESSION_UTM_STORAGE_KEY) || 'null'),
          headersAfterRecovery: mod.getTrackingAttributionHeaders(),
        };

        // Subsequent session UTM arrival must keep first_touch alongside session headers.
        globalThis.window.location.search = '?utm_source=reddit&utm_medium=post';
        const headersAfterSessionSwitch = mod.getTrackingAttributionHeaders();

        const lensMod = await import('@powerformer/lens/web');
        const syncMod = await import('@powerformer/lens/plugins/tracert/sync');
        assert.equal(lensMod.browserLocales.at(-1), 'ja-JP');
        for (const locale of ['ko-KR', 'zh-CN', 'en-US']) {
          mod.syncTrackingLocale(locale);
          assert.equal(lensMod.browserLocales.at(-1), locale);
        }
        const cfg = lensMod.lastWebLensConfig;
        const pluginOpts = syncMod.lastSyncPluginOptions;
        const beforeSend = pluginOpts?.extraConfig?.beforeSend;
        const stampedDraft = typeof beforeSend === 'function'
          ? beforeSend({ context: {}, properties: { area: 'test', prompt: 'SECRET_MUST_STRIP' } })
          : null;
        // Calling initWebTracking({ telemetryEnabled: false }) on an active lensClient must revoke consent.
        await mod.initWebTracking({ telemetryEnabled: false });
        const blockedDraft = typeof beforeSend === 'function'
          ? beforeSend({ context: {}, properties: { area: 'test' } })
          : 'missing';

        console.log(JSON.stringify({
          ...afterRecovery,
          headersAfterSessionSwitch,
          lensGuard: {
            app: cfg?.app,
            fallbackSession: cfg?.fallbackSession,
            autoPageHideFlush: cfg?.autoPageHideFlush,
            trackerPluginName: cfg?.tracker?.name,
            spmA: pluginOpts?.spmA,
            autoClick: pluginOpts?.features?.autoClick,
            autoExpo: pluginOpts?.features?.autoExpo,
            autoSubmit: pluginOpts?.features?.autoSubmit,
            autoChange: pluginOpts?.features?.autoChange,
            autoDeadClick: pluginOpts?.features?.autoDeadClick,
            spmPre: pluginOpts?.features?.spmPre,
            resources: pluginOpts?.features?.webPerformance?.resources,
          },
          consentCalls: lensMod.consentCalls,
          stampedDraft,
          blockedDraft,
        }));
      `;
      const { stdout } = await execFileAsync(
        process.execPath,
        ['--experimental-strip-types', '--input-type=module', '-e', script],
        {
          env: {
            ...process.env,
            OPENTV_TEST_REPO_ROOT: REPO_ROOT,
            OPENTV_TEST_CLEAR_ON_DISABLE: clearStoredOnDisable ? '1' : '0',
          },
        },
      );
      return JSON.parse(stdout) as {
        firstTouch: Record<string, string> | null;
        sessionUtm: Record<string, string> | null;
        headersAfterRecovery: Record<string, string>;
        headersAfterSessionSwitch: Record<string, string>;
        lensGuard: {
          app?: string;
          fallbackSession?: boolean;
          autoPageHideFlush?: boolean;
          trackerPluginName?: string;
          spmA?: number;
          autoClick?: boolean;
          autoExpo?: boolean;
          autoSubmit?: boolean;
          autoChange?: boolean;
          autoDeadClick?: boolean;
          spmPre?: boolean;
          resources?: boolean;
        };
        consentCalls: string[];
        stampedDraft: {
          context?: { attribution?: Record<string, unknown> };
          properties?: Record<string, unknown>;
        } | null;
        blockedDraft: unknown;
      };
    };

    const transient = await runWebTrackingScenario(false);
    assert.equal(transient.firstTouch?.utm_source, 'transient_ph');
    assert.equal(transient.firstTouch?.utm_campaign, 'retry_launch');
    assert.equal(transient.sessionUtm?.utm_source, 'transient_ph');
    assert.equal(transient.headersAfterRecovery['x-opentv-first-utm-source'], 'transient_ph');
    assert.equal(transient.headersAfterRecovery['x-opentv-utm-source'], 'transient_ph');
    assert.equal(transient.headersAfterSessionSwitch['x-opentv-first-utm-source'], 'transient_ph');
    assert.equal(transient.headersAfterSessionSwitch['x-opentv-first-utm-campaign'], 'retry_launch');
    assert.equal(transient.headersAfterSessionSwitch['x-opentv-utm-source'], 'reddit');
    assert.equal(transient.headersAfterSessionSwitch['x-opentv-utm-medium'], 'post');
    assert.equal(transient.headersAfterSessionSwitch['x-opentv-utm-scope'], 'session');
    assert.equal(transient.lensGuard.app, 'opentv');
    assert.equal(transient.lensGuard.fallbackSession, false);
    assert.equal(transient.lensGuard.autoPageHideFlush, false);
    assert.equal(transient.lensGuard.trackerPluginName, 'tracert-sync-mock');
    assert.equal(transient.lensGuard.spmA, 9);
    assert.equal(transient.lensGuard.autoClick, false);
    assert.equal(transient.lensGuard.autoExpo, false);
    assert.equal(transient.lensGuard.autoSubmit, false);
    assert.equal(transient.lensGuard.autoChange, false);
    assert.equal(transient.lensGuard.autoDeadClick, false);
    assert.equal(transient.lensGuard.spmPre, false);
    assert.equal(transient.lensGuard.resources, false);
    assert.deepEqual(transient.consentCalls, ['denied']);
    assert.equal(transient.stampedDraft?.properties?.utm_source, 'reddit');
    assert.equal(transient.stampedDraft?.properties?.first_utm_source, 'transient_ph');
    assert.equal(transient.stampedDraft?.properties?.prompt, undefined);
    assert.equal(transient.stampedDraft?.context?.attribution?.utm_source, 'reddit');
    assert.equal(transient.blockedDraft, null);

    const explicitOptOut = await runWebTrackingScenario(true);
    assert.equal(explicitOptOut.firstTouch, null);
    assert.equal(explicitOptOut.sessionUtm, null);
    assert.deepEqual(explicitOptOut.headersAfterRecovery, {});
  });

  it('captures browser page_view, propagates session headers, respects privacy toggle, and lazy-skips SDK when unconfigured', async (t) => {
    const indexPath = path.join(WEB_DIST_DIR, 'index.html');
    if (!existsSync(indexPath) || !existsSync(CHROME_PATH)) {
      t.skip('Requires built web/dist and local Chrome binary');
      return;
    }

    // Part A: Unconfigured server does NOT load vendor-tracking chunk at all
    const unconfiguredProj = await makeTempDir('opentv-track-unconf-proj-');
    const unconfiguredCfg = await makeTempDir('opentv-track-unconf-cfg-');
    const unconfiguredHandle = await createServer({
      port: 0,
      host: '127.0.0.1',
      projectsDir: unconfiguredProj,
      configPath: path.join(unconfiguredCfg, 'config.json'),
      templatesPath: path.join(unconfiguredCfg, 'templates.json'),
      webDistDir: WEB_DIST_DIR,
      enableWatcher: false,
    });

    const browser = await launchBrowser(t, {
      executablePath: CHROME_PATH,
      headless: true,
      args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-gpu'],
    });

    {
      let unconfPage: Awaited<ReturnType<typeof browser.newPage>> | null = null;
      try {
        const { url: unconfUrl } = await unconfiguredHandle.listen(0, '127.0.0.1');
        unconfPage = await browser.newPage();
        const unconfAssets: string[] = [];
        unconfPage.on('response', (res) => {
          const parsed = new URL(res.url());
          if (parsed.pathname.startsWith('/assets/')) unconfAssets.push(parsed.pathname);
        });
        await unconfPage.goto(`${unconfUrl}/?utm_source=blocked_src&utm_medium=social`, {
          waitUntil: 'domcontentloaded',
          timeout: 20_000,
        });
        await unconfPage.waitForSelector('[data-testid="home-view"]', { timeout: 10_000 });
        await new Promise((resolve) => setTimeout(resolve, 400));
        assert.ok(
          !unconfAssets.some((p) => p.includes('vendor-tracking')),
          `Expected unconfigured mode not to load vendor-tracking chunk, saw: ${unconfAssets.join(', ')}`,
        );
        const unconfStorage = await unconfPage.evaluate(() => ({
          firstTouch: window.localStorage.getItem('opentv.tracking.first_touch'),
          sessionUtm: window.sessionStorage.getItem('opentv.tracking.session_utm'),
          lensFallbackSession: window.sessionStorage.getItem('lens.fallback.session.v1'),
          lensFallbackAnon: window.sessionStorage.getItem('lens.fallback.anonymous.v1'),
        }));
        assert.equal(unconfStorage.firstTouch, null, 'Unconfigured mode must not write first_touch');
        assert.equal(unconfStorage.sessionUtm, null, 'Unconfigured mode must not write session_utm');
        assert.equal(unconfStorage.lensFallbackSession, null, 'Unconfigured mode must not write Lens fallback session');
        assert.equal(unconfStorage.lensFallbackAnon, null, 'Unconfigured mode must not write Lens fallback anonymous');

        await unconfPage.click('[data-testid="sidebar-user-btn"]');
        await unconfPage.waitForSelector('[data-testid="sidebar-settings-btn"]', { timeout: 10_000 });
        await unconfPage.click('[data-testid="sidebar-settings-btn"]');
        await unconfPage.waitForSelector('[data-testid="settings-nav-account"]', { timeout: 10_000 });
        await unconfPage.click('[data-testid="settings-nav-account"]');
        await unconfPage.waitForSelector('[data-testid="settings-opendesign-go-link"]', { timeout: 10_000 });
        const unconfLinkState = await unconfPage.evaluate(() => {
          const el = document.querySelector<HTMLAnchorElement>('[data-testid="settings-opendesign-go-link"]');
          return el
            ? { href: el.href, attributed: el.getAttribute('data-attributed') }
            : null;
        });
        assert.ok(unconfLinkState, 'Expected outbound link in Settings Account');
        assert.equal(unconfLinkState.attributed, 'false');
        assert.equal(new URL(unconfLinkState.href).searchParams.get('od_entry_id'), null);
        assert.equal(new URL(unconfLinkState.href).searchParams.get('utm_source'), null);
      } finally {
        await unconfPage?.close().catch(() => undefined);
        if ('closeAllConnections' in unconfiguredHandle.server) {
          unconfiguredHandle.server.closeAllConnections();
        }
        await unconfiguredHandle.close();
      }

      // Part B: Configured server sends browser page_view, correlates session with API, and honors opt-out toggle
      const collector = await startMockCollector();
      const projectsRoot = await makeTempDir('opentv-track-e2e-proj-');
      const cfgDir = await makeTempDir('opentv-track-e2e-cfg-');
      const handle = await createServer({
        port: 0,
        host: '127.0.0.1',
        projectsDir: projectsRoot,
        configPath: path.join(cfgDir, 'config.json'),
        templatesPath: path.join(cfgDir, 'templates.json'),
        webDistDir: WEB_DIST_DIR,
        enableWatcher: false,
        tracking: {
          spmA: 99,
          endpoint: collector.url,
          environment: 'test',
          flushIntervalMs: 50,
          batchSize: 1,
          forceAllowInTests: true,
        },
      });

      let page: Awaited<ReturnType<typeof browser.newPage>> | null = null;
      try {
        const { url } = await handle.listen(0, '127.0.0.1');
        page = await browser.newPage();
        await page.setViewport({ width: 1440, height: 900 });
      const pageErrors: string[] = [];
      page.on('pageerror', (err) => {
        pageErrors.push(err instanceof Error ? err.message : String(err));
      });

      // Hold the real SDK chunk until a UI event has fired. Navigation and
      // the pricing modal must work without waiting for telemetry.
      let releaseSdk!: () => void;
      const sdkGate = new Promise<void>((resolve) => { releaseSdk = resolve; });
      const requests: string[] = [];
      await page.setRequestInterception(true);
      page.on('request', async (request) => {
        const asset = new URL(request.url()).pathname;
        requests.push(asset);
        if (asset.includes('vendor-tracking')) await sdkGate;
        // Model preflight disables Run when credentials are already known to be missing.
        // Simulate a key revoked after loading the catalog. Neither run may reach a provider.
        if (request.method() === 'POST' && asset.startsWith('/api/projects/') && asset.endsWith('/run')) {
          await request.respond({
            status: 400,
            contentType: 'application/json',
            body: JSON.stringify({ code: 'missing_provider_credentials', providerId: 'atlascloud', error: 'Missing key' }),
          });
          return;
        }
        await request.continue();
      });
      t.mock.method(handle.providers, 'getAccountStatus', async () => ({ signedIn: false, mode: 'byok' }));
      t.mock.method(handle.providers, 'listProviders', async () => [
        { id: 'atlascloud', kind: 'atlascloud', name: 'AtlasCloud', enabled: true, hasApiKey: true },
      ]);
      t.mock.method(handle.providers, 'listModelsWithWarnings', async () => ({
        models: [],
        warnings: [],
      }));

      // 1. First arrival with inbound UTM params persists first_touch & session_utm and stamps page_view
      await page.goto(
        `${url}/?utm_source=xcom&utm_medium=social&utm_campaign=launch_20261216&utm_content=hero&ref=kol_1`,
        { waitUntil: 'domcontentloaded', timeout: 20_000 },
      );
      await page.waitForSelector('[data-testid="home-view"]', { timeout: 10_000 });

      await waitForCondition(() => requests.some(asset => asset.includes('vendor-tracking')));
      assert.ok(!requests.some(asset => asset.includes('SettingsCenter')));
      await page.click('[data-testid="sidebar-user-btn"]');
      await page.waitForSelector('[data-testid="sidebar-membership-btn"]', { timeout: 10_000 });
      await page.click('[data-testid="sidebar-membership-btn"]');
      await page.waitForSelector('.tv-pricing', { timeout: 10_000 });
      assert.equal(new URL(page.url()).pathname, '/pricing');
      await page.goBack({ waitUntil: 'domcontentloaded' });
      await page.waitForSelector('[data-testid="home-view"]', { timeout: 10_000 });
      const modalClicks = () => collector.events.filter(event =>
        event.event === 'element_clicked' &&
        event.properties?.area === 'sidebar' &&
        event.properties?.element === 'open_pricing' &&
        event.properties?.hook_id === 'sidebar_pricing',
      );
      assert.equal(modalClicks().length, 0);
      releaseSdk();
      await waitForCondition(() => modalClicks().length > 0, 10_000);
      assert.equal(modalClicks()[0].properties?.page, 'home');

      await waitForCondition(
        () =>
          collector.events.some(
            (e) =>
              e.event === 'page_view' &&
              e.context?.page?.path === '/' &&
              e.properties?.utm_source === 'xcom',
          ),
        10_000,
      );
      const firstPageView = collector.events.find(
        (e) => e.event === 'page_view' && e.context?.page?.path === '/',
      );
      assert.ok(firstPageView);
      assert.equal(firstPageView.properties?.utm_source, 'xcom');
      assert.equal(firstPageView.properties?.od_utm_source, 'xcom');
      assert.equal(firstPageView.properties?.utm_medium, 'social');
      assert.equal(firstPageView.properties?.utm_campaign, 'launch_20261216');
      assert.equal(firstPageView.properties?.utm_content, 'hero');
      assert.equal(firstPageView.properties?.utm_ref, 'kol_1');
      assert.equal(firstPageView.properties?.first_utm_source, 'xcom');
      assert.equal(firstPageView.properties?.session_utm_source, 'xcom');
      assert.equal(firstPageView.context?.attribution?.utm_source, 'xcom');

      const storedAfterFirst = await page.evaluate(() => ({
        firstTouch: JSON.parse(window.localStorage.getItem('opentv.tracking.first_touch') || 'null'),
        sessionUtm: JSON.parse(window.sessionStorage.getItem('opentv.tracking.session_utm') || 'null'),
      }));
      assert.equal(storedAfterFirst.firstTouch?.utm_source, 'xcom');
      assert.equal(storedAfterFirst.sessionUtm?.utm_source, 'xcom');

      // 2. Second visit with a new session UTM keeps first_touch immutable and updates session_utm
      assert.equal(modalClicks().length, 1, 'Replay a queued click exactly once');
      collector.reset();
      await page.goto(`${url}/?utm_source=reddit&utm_medium=post`, {
        waitUntil: 'domcontentloaded',
        timeout: 20_000,
      });
      await page.waitForSelector('[data-testid="home-view"]', { timeout: 10_000 });
      await waitForCondition(
        () =>
          collector.events.some(
            (e) =>
              e.event === 'page_view' &&
              e.context?.page?.path === '/' &&
              e.properties?.utm_source === 'reddit',
          ),
        10_000,
      );

      const storedAfterSecond = await page.evaluate(() => ({
        firstTouch: JSON.parse(window.localStorage.getItem('opentv.tracking.first_touch') || 'null'),
        sessionUtm: JSON.parse(window.sessionStorage.getItem('opentv.tracking.session_utm') || 'null'),
      }));
      assert.equal(storedAfterSecond.firstTouch?.utm_source, 'xcom');
      assert.equal(storedAfterSecond.firstTouch?.utm_campaign, 'launch_20261216');
      assert.equal(storedAfterSecond.sessionUtm?.utm_source, 'reddit');
      assert.equal(storedAfterSecond.sessionUtm?.utm_medium, 'post');

      // Typing into Home composer emits draft_edited once without leaking draft text
      await page.waitForSelector('[data-testid="home-view"] textarea', { timeout: 10_000 });
      await page.type('[data-testid="home-view"] textarea', 'PRIVATE_HOME_DRAFT_NEVER_SEND');
      await waitForCondition(
        () =>
          collector.events.some(
            (e) =>
              e.event === 'draft_edited' &&
              e.properties?.area === 'home_composer' &&
              e.properties?.input_kind === 'text',
          ),
        10_000,
      );
      const draftEvents = collector.events.filter((e) => e.event === 'draft_edited');
      assert.equal(draftEvents.length, 1, 'draft_edited should fire once per non-empty draft');
      assert.equal(draftEvents[0].properties?.page, 'home');
      const firstDraftId = draftEvents[0].properties?.draft_id;
      assert.equal(typeof firstDraftId, 'string');
      assert.doesNotMatch(JSON.stringify(collector.batches), /PRIVATE_HOME_DRAFT_NEVER_SEND/);

      // Clearing the composer and typing again resets draft state and rotates draft_id
      await page.click('[data-testid="home-view"] textarea', { count: 3 });
      await page.keyboard.press('Backspace');
      await page.type('[data-testid="home-view"] textarea', 'SECOND_PRIVATE_DRAFT');
      await waitForCondition(
        () => collector.events.filter((e) => e.event === 'draft_edited').length >= 2,
        10_000,
      );
      const draftEventsAfterReset = collector.events.filter((e) => e.event === 'draft_edited');
      assert.equal(draftEventsAfterReset.length, 2, 'Clearing composer must reset draft_edited tracking');
      assert.notEqual(
        draftEventsAfterReset[1].properties?.draft_id,
        firstDraftId,
        'Second draft after clear must rotate draft_id',
      );
      assert.doesNotMatch(JSON.stringify(collector.batches), /SECOND_PRIVATE_DRAFT/);

      // Navigate via History router -> automatic page_view for /plugins carries both first_touch and session_utm
      await page.click('[data-testid="nav-plugins"]');
      await page.waitForSelector('[data-testid="plugins-view"]', { timeout: 10_000 });
      await waitForCondition(
        () =>
          collector.events.some(
            (e) => e.event === 'page_view' && e.context?.page?.path === '/plugins',
          ),
        10_000,
      );

      const browserPageView = collector.events.find(
        (e) => e.event === 'page_view' && e.context?.page?.path === '/plugins',
      );
      assert.ok(browserPageView);
      assert.equal(browserPageView.properties?.product, 'opentv');
      assert.equal(browserPageView.properties?.surface, 'web');
      assert.equal(browserPageView.context?.environment, 'test');
      assert.equal(browserPageView.properties?.utm_source, 'reddit');
      assert.equal(browserPageView.properties?.od_utm_source, 'reddit');
      assert.equal(browserPageView.properties?.utm_medium, 'post');
      assert.equal(browserPageView.properties?.utm_campaign, undefined);
      assert.equal(browserPageView.properties?.first_utm_source, 'xcom');
      assert.equal(browserPageView.properties?.first_utm_campaign, 'launch_20261216');
      assert.equal(browserPageView.properties?.session_utm_source, 'reddit');

      // 3. Outbound Settings Account CTA shares exact entry_id between clicked URL and element_clicked, then rotates
      await page.click('[data-testid="sidebar-user-btn"]');
      await page.waitForSelector('[data-testid="sidebar-settings-btn"]', { timeout: 10_000 });
      await page.click('[data-testid="sidebar-settings-btn"]');
      await page.waitForSelector('[data-testid="settings-nav-account"]', { timeout: 10_000 });
      await page.click('[data-testid="settings-nav-account"]');
      await page.waitForSelector('[data-testid="settings-opendesign-go-link"]', { timeout: 10_000 });
      const clickedOutbound = await page.evaluate(() => {
        const selector = '[data-testid="settings-opendesign-go-link"]';
        const anchor = document.querySelector<HTMLAnchorElement>(selector);
        if (!anchor) return null;
        const preventExternal = (ev: MouseEvent) => {
          ev.preventDefault();
        };
        // preventDefault() preserves propagation so React's onClick still runs and updates href.
        anchor.addEventListener('click', preventExternal, false);
        try {
          anchor.click();
        } finally {
          anchor.removeEventListener('click', preventExternal, false);
        }
        return {
          href: anchor.href,
          hookId: anchor.getAttribute('data-hook-id'),
          attributed: anchor.getAttribute('data-attributed'),
        };
      });
      assert.ok(clickedOutbound, 'Expected attributed OpenDesign CTA inside Settings Account');
      assert.equal(clickedOutbound.attributed, 'true');
      const clickedUrl = new URL(clickedOutbound.href);
      const clickedEntryId = clickedUrl.searchParams.get('od_entry_id');
      assert.ok(clickedEntryId, 'Expected od_entry_id on clicked OpenDesign URL');
      assert.equal(clickedUrl.searchParams.get('od_origin'), 'opentv');
      assert.equal(
        clickedUrl.searchParams.get('od_entry_source'),
        `opentv_${clickedOutbound.hookId}`,
      );
      assert.equal(clickedUrl.searchParams.get('hook_id'), clickedOutbound.hookId);
      assert.equal(clickedUrl.searchParams.get('utm_source'), 'opentv');
      assert.equal(clickedUrl.searchParams.get('utm_medium'), 'settings_account');
      assert.equal(clickedUrl.searchParams.get('utm_content'), clickedOutbound.hookId);

      await waitForCondition(
        () =>
          collector.events.some(
            (e) =>
              e.event === 'element_clicked' &&
              e.properties?.area === 'settings_account' &&
              e.properties?.entry_id === clickedEntryId,
          ),
        10_000,
      );
      const outboundClickEvt = collector.events.find(
        (e) =>
          e.event === 'element_clicked' &&
          e.properties?.area === 'settings_account' &&
          e.properties?.entry_id === clickedEntryId,
      );
      assert.ok(outboundClickEvt);
      assert.equal(outboundClickEvt.properties?.hook_id, clickedOutbound.hookId);
      assert.equal(outboundClickEvt.properties?.outbound_utm_source, 'opentv');
      assert.equal(outboundClickEvt.properties?.utm_source, 'reddit');
      assert.equal(outboundClickEvt.properties?.first_utm_source, 'xcom');
      assert.equal(outboundClickEvt.properties?.page, 'settings');

      await new Promise((resolve) => setTimeout(resolve, 60));
      const rotatedEntryId = await page.evaluate(() => {
        const anchor = document.querySelector<HTMLAnchorElement>('[data-testid="settings-opendesign-go-link"]');
        return anchor ? new URL(anchor.href).searchParams.get('od_entry_id') : null;
      });
      assert.ok(rotatedEntryId);
      assert.notEqual(rotatedEntryId, clickedEntryId, 'Expected fresh od_entry_id after click');

      // 3b. Open PricingModal from Settings usage plan action -> element_viewed.entry_id matches outbound CTA & Escape emits dismiss
      await page.click('[data-testid="settings-nav-usage"]');
      await page.waitForSelector('[data-testid="settings-usage-plan-label"]', { timeout: 10_000 });
      await page.click('.otv-sc-row:has([data-testid="settings-usage-plan-label"]) button');
      await page.waitForSelector('[data-testid="pricing-modal"]', { timeout: 10_000 });
      const pricingHref = await page.evaluate(() => {
        const anchor = document.querySelector<HTMLAnchorElement>(
          '[data-testid="pricing-modal-plans-link"], [data-testid="pricing-modal-upgrade-link"]',
        );
        return anchor?.href ?? null;
      });
      assert.ok(pricingHref);
      const pricingEntryId = new URL(pricingHref).searchParams.get('od_entry_id');
      assert.ok(pricingEntryId);
      await waitForCondition(
        () =>
          collector.events.some(
            (e) =>
              e.event === 'element_viewed' &&
              e.properties?.area === 'pricing_modal' &&
              e.properties?.element === 'modal' &&
              e.properties?.entry_id === pricingEntryId,
          ),
        10_000,
      );
      await page.keyboard.press('Escape');
      await waitForCondition(
        () =>
          collector.events.some(
            (e) =>
              e.event === 'element_clicked' &&
              e.properties?.area === 'pricing_modal' &&
              e.properties?.element === 'dismiss',
          ),
        10_000,
      );
      await page.click('[data-testid="settings-go-back"]');

      // 4. Create a project in the same SPA session
      assert.equal(firstPageView.properties?.page, 'home', 'Auto page_view on / must include normalized page="home"');
      assert.equal(browserPageView.properties?.page, 'plugins', 'Auto page_view on /plugins must include normalized page="plugins"');
      await page.waitForSelector('[data-testid="nav-home"]', { timeout: 10_000 });
      await page.click('[data-testid="nav-home"]');
      await page.waitForSelector('[data-testid="home-composer-settings-btn"]', { timeout: 10_000 });
      await page.click('[data-testid="home-composer-settings-btn"]');
      await waitForCondition(
        () =>
          collector.events.some(
            (e) =>
              e.event === 'element_clicked' &&
              e.properties?.area === 'home_composer' &&
              e.properties?.element === 'open_settings' &&
              e.properties?.ui_tier === 'core',
          ) &&
          collector.events.some(
            (e) =>
              e.event === 'element_viewed' &&
              e.properties?.area === 'home_composer' &&
              e.properties?.element === 'settings_popover' &&
              e.properties?.ui_tier === 'core',
          ),
        10_000,
      );
      await page.keyboard.press('Escape');

      await page.waitForSelector('[data-testid="nav-projects"]', { timeout: 10_000 });
      await page.click('[data-testid="nav-projects"]');
      await waitForCondition(
        () =>
          collector.events.some(
            (e) =>
              e.event === 'element_clicked' &&
              e.properties?.area === 'sidebar' &&
              e.properties?.element === 'nav_item' &&
              e.properties?.option_value === 'projects' &&
              e.properties?.nav_target === 'projects' &&
              e.properties?.ui_tier === 'navigation',
          ),
        10_000,
      );
      await page.waitForSelector('[data-testid="projects-new-btn"]:enabled', { timeout: 10_000 });
      await page.click('[data-testid="projects-new-btn"]');
      await waitForCondition(() => collector.events.some((e) => e.event === 'work_created'), 10_000);
      await handle.tracker.flush(3000);

      const correlatedWork = collector.events.find((e) => e.event === 'work_created');
      assert.ok(correlatedWork);
      assert.equal(
        correlatedWork.identity?.session_id,
        browserPageView.identity?.session_id,
        'Server work_created should share browser Tracert session_id via httpPropagation',
      );
      assert.equal(
        correlatedWork.identity?.anonymous_id,
        browserPageView.identity?.anonymous_id,
        'Server work_created should share browser Tracert anonymous_id via httpPropagation',
      );
      assert.equal(
        correlatedWork.properties?.utm_source,
        'reddit',
        'Server work_created should receive active UTM attribution via X-OpenTV-Utm-* headers',
      );
      assert.equal(correlatedWork.properties?.od_utm_source, 'reddit');
      assert.equal(correlatedWork.properties?.session_utm_source, 'reddit');
      assert.equal(
        correlatedWork.properties?.first_touch_source,
        'xcom',
        'Server work_created should retain immutable first_touch_source alongside session UTM',
      );
      assert.equal(correlatedWork.properties?.first_utm_source, 'xcom');
      assert.equal(correlatedWork.properties?.first_utm_campaign, 'launch_20261216');
      assert.equal(
        collector.events.some((e) => e.event === 'element_click' || e.event === 'page_resource'),
        false,
        'Lens wildcard autoClick and page_resource streaming must stay disabled',
      );

      // Empty canvas guide cards expose once, and provider-setup gate emits element_viewed + dismiss without leaking prompt text.
      const setupViews = () => collector.events.filter((e) =>
        e.event === 'element_viewed' && e.properties?.area === 'provider_setup' &&
        e.properties?.element === 'modal',
      );
      const setupDismisses = () => collector.events.filter((e) =>
        e.event === 'element_clicked' && e.properties?.area === 'provider_setup' &&
        e.properties?.element === 'dismiss',
      );
      await page.waitForSelector('.otv-empty-card', { visible: true });
      await waitForCondition(
        () =>
          collector.events.some(
            (e) =>
              e.event === 'page_view' &&
              e.properties?.page === 'canvas' &&
              e.properties?.work_id === correlatedWork.properties?.work_id,
          ) &&
          collector.events.some(
            (e) =>
              e.event === 'element_viewed' &&
              e.properties?.area === 'canvas_empty_state' &&
              e.properties?.element === 'guide_cards' &&
              e.properties?.ui_tier === 'core',
          ) &&
          collector.events.some(
            (e) =>
              e.event === 'element_viewed' &&
              e.properties?.area === 'agent_panel' &&
              e.properties?.element === 'panel' &&
              e.properties?.ui_tier === 'core',
          ),
        10_000,
      );
      // Canvas header billing popover + left rail drawer + bottom bar tool menu all emit tiered clicks & container views
      await page.click('[data-testid="canvas-cost-pill"]');
      await waitForCondition(
        () =>
          collector.events.some(
            (e) =>
              e.event === 'element_clicked' &&
              e.properties?.area === 'canvas_header' &&
              e.properties?.element === 'open_billing' &&
              e.properties?.ui_tier === 'core' &&
              e.properties?.work_id === correlatedWork.properties?.work_id,
          ) &&
          collector.events.some(
            (e) =>
              e.event === 'element_viewed' &&
              e.properties?.area === 'canvas_header' &&
              e.properties?.element === 'billing_popover' &&
              e.properties?.ui_tier === 'core',
          ),
        10_000,
      );
      await page.keyboard.press('Escape');
      await page.click('.otv-rail .otv-rail-btn');
      await waitForCondition(
        () =>
          collector.events.some(
            (e) =>
              e.event === 'element_clicked' &&
              e.properties?.area === 'canvas_left_rail' &&
              e.properties?.element === 'toggle_drawer' &&
              e.properties?.option_value === 'nodes' &&
              e.properties?.ui_tier === 'navigation',
          ) &&
          collector.events.some(
            (e) =>
              e.event === 'element_viewed' &&
              e.properties?.area === 'canvas_left_rail' &&
              e.properties?.element === 'drawer' &&
              e.properties?.option_value === 'nodes' &&
              e.properties?.ui_tier === 'navigation',
          ),
        10_000,
      );
      await page.click('.otv-rail .otv-rail-btn');
      await page.click('[data-testid="canvas-input-mode-btn"]');
      await waitForCondition(
        () =>
          collector.events.some(
            (e) =>
              e.event === 'element_clicked' &&
              e.properties?.area === 'canvas_bottom_bar' &&
              e.properties?.element === 'open_tool_menu' &&
              e.properties?.ui_tier === 'utility',
          ),
        10_000,
      );
      await page.keyboard.press('Escape');
      const collapse = 'button[aria-label="收起对话面板"],button[aria-label="Collapse panel"]';
      if (await page.$(collapse)) await page.click(collapse);
      const reopen = '[data-testid="reopen-agent-btn"]';
      await page.waitForSelector(reopen, { visible: true });
      await page.click(reopen);
      await page.waitForSelector(reopen, {hidden: true});
      const opens = () => collector.events.filter(e => e.event === 'element_clicked' && e.properties?.element === 'reopen_agent');
      await waitForCondition(() => opens().length > 0, 10_000);
      assert.equal(opens().length, 1);
      assert.equal(opens()[0].properties?.trigger, 'floating_pill');

      await page.click('.otv-empty-card:nth-child(2)');
      await page.waitForSelector('[data-testid="dock-run-btn"]', { visible: true });
      // The dock validates empty prompts before calling the store's runNode.
      await page.click('[data-testid="dock-run-btn"]');
      await page.type('.otv-dock-prompt-input', 'private-gate-prompt');
      await page.click('[data-testid="dock-run-btn"]');
      await page.waitForSelector('[data-testid="provider-setup-modal"] [role="dialog"][aria-modal="true"]');
      await page.keyboard.press('Escape');
      await page.click('.otv-canvas-bottom-bar button:has(.otv-bar-run-label)');
      await page.waitForSelector('[data-testid="provider-setup-modal"]');
      await waitForCondition(() => setupViews().length >= 2, 10_000);
      assert.deepEqual(setupViews().map((e) => e.properties?.trigger).sort(), ['run_node', 'run_workflow']);
      for (const view of setupViews()) {
        assert.equal(view.properties?.hook_id, 'provider_setup_gate');
        assert.equal(typeof view.properties?.entry_id, 'string');
        assert.equal(view.properties?.page, 'canvas');
        assert.ok(view.properties?.work_id);
      }
      assert.ok(setupDismisses().length >= 1, 'Expected symmetric dismiss click when closing ProviderSetupModal');
      assert.doesNotMatch(JSON.stringify(setupViews()), /private-gate-prompt/);
      const blockedRuns = collector.events.filter((e) =>
        e.event === 'element_clicked' && e.properties?.area === 'canvas_run' &&
        e.properties?.element === 'run_blocked' && e.properties?.trigger === 'run_node',
      );
      assert.deepEqual(blockedRuns.map((e) => e.properties?.option_value), ['image_t2i_missing_prompt']);

      const runClicks = (workId: unknown) => collector.events.filter(e =>
        e.event === 'element_clicked' && e.properties?.area === 'canvas_run' &&
        e.properties.work_id === workId && ['run_all', 'run_selected'].includes(String(e.properties.element)),
      ).map(e => [e.properties?.element, e.properties?.option_value]);
      assert.deepEqual(runClicks(correlatedWork.properties?.work_id), [['run_all', undefined]]);

      // The director shortcut and explicit Run All share the same bar but have different scopes.
      const branches = await handle.store.createProject({
        name: 'Director scopes',
        initialNodes: [
          { id: 'director', type: 'director', position: { x: 0, y: 0 }, data: {
            nodeType: 'director', label: 'Director', status: 'completed',
            scriptShots: [{ id: 'shot', index: 1, title: 'Shot', scene: '', visualPrompt: '', durationSec: 5, imageNodeId: 'current' }],
          } },
          ...['current', 'old'].map((id, i) => ({
            id, type: 'image' as const, position: { x: 600, y: i * 500 },
            data: { nodeType: 'image' as const, label: 'Image', status: 'idle' as const },
          })),
        ],
        initialEdges: ['current', 'old'].map(target => ({ id: target, source: 'director', target })),
      });
      await page.goto(`${url}/projects/${branches.project.id}/canvas/${branches.canvas.id}`);
      await page.locator('.otv-bar-run-btn').click();
      await waitForCondition(() => runClicks(branches.project.id).length >= 1, 10_000);
      assert.deepEqual(runClicks(branches.project.id), [['run_selected', 'current_shots']]);
      await page.locator('[data-testid="director-run-options"]').click();
      await page.locator('[data-testid="director-run-all"]').click();
      await waitForCondition(() => runClicks(branches.project.id).length >= 2, 10_000);
      assert.deepEqual(runClicks(branches.project.id), [['run_selected', 'current_shots'], ['run_all', undefined]]);

      // 4b. Custom/imported project ID stays idempotent across server, auto page_view, explicit work_id, and route-derived UI events
      const customProjectRawId = 'imported-client-drama';
      const expectedCustomWorkId = toTrackingWorkId(customProjectRawId);
      assert.ok(expectedCustomWorkId && /^work_[0-9a-f]{16}$/.test(expectedCustomWorkId));
      collector.reset();
      const customCreated = await page.evaluate(async (id: string) => {
        const res = await fetch('/api/projects', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ id, name: 'Custom Join Test', kind: 'video', aspectRatio: '16:9' }),
        });
        if (!res.ok) throw new Error(`Failed to create custom project: ${res.status}`);
        return (await res.json()) as { project: { id: string }; canvas: { id: string } };
      }, customProjectRawId);
      await page.goto(`${url}/projects/${customCreated.project.id}/canvas/${customCreated.canvas.id}`, {
        waitUntil: 'domcontentloaded',
        timeout: 20_000,
      });
      await page.waitForSelector('[data-testid="canvas-cost-pill"]', { timeout: 10_000 });
      await page.click('[data-testid="canvas-cost-pill"]');
      await page.keyboard.press('Escape');
      await page.waitForSelector('[data-testid="rail-settings-btn"]', { timeout: 10_000 });
      await page.click('[data-testid="rail-settings-btn"]');
      await page.keyboard.press('Escape');
      await handle.tracker.flush(3000);
      await waitForCondition(
        () =>
          collector.events.some((e) => e.event === 'work_created') &&
          collector.events.some(
            (e) => e.event === 'page_view' && e.properties?.page === 'canvas',
          ) &&
          collector.events.some(
            (e) =>
              e.event === 'element_clicked' &&
              e.properties?.area === 'canvas_header' &&
              e.properties?.element === 'open_billing',
          ) &&
          collector.events.some(
            (e) =>
              e.event === 'element_clicked' &&
              e.properties?.area === 'canvas_left_rail' &&
              e.properties?.element === 'open_settings',
          ),
        10_000,
      );
      const customServerWork = collector.events.find((e) => e.event === 'work_created');
      const customPageView = collector.events.find(
        (e) => e.event === 'page_view' && e.properties?.page === 'canvas',
      );
      const customExplicitClick = collector.events.find(
        (e) =>
          e.event === 'element_clicked' &&
          e.properties?.area === 'canvas_header' &&
          e.properties?.element === 'open_billing',
      );
      const customRouteClick = collector.events.find(
        (e) =>
          e.event === 'element_clicked' &&
          e.properties?.area === 'canvas_left_rail' &&
          e.properties?.element === 'open_settings',
      );
      assert.equal(customServerWork?.properties?.work_id, expectedCustomWorkId);
      assert.equal(customPageView?.properties?.work_id, expectedCustomWorkId);
      assert.equal(customExplicitClick?.properties?.work_id, expectedCustomWorkId);
      assert.equal(customRouteClick?.properties?.work_id, expectedCustomWorkId);

      // 5. Turn OFF telemetry in Settings -> Privacy & data -> Help us improve
      await page.goto(`${url}/settings/privacy`, { waitUntil: 'domcontentloaded', timeout: 20_000 });
      await page.waitForSelector('[data-testid="telemetry-toggle"]', { timeout: 10_000 });
      const checkedBefore = await page.$eval(
        '[data-testid="telemetry-toggle"]',
        (el) => el.getAttribute('aria-checked'),
      );
      assert.equal(checkedBefore, 'true');

      await page.click('[data-testid="telemetry-toggle"]');
      await waitForCondition(() => !handle.tracker.isActive(), 5_000);
      await new Promise((resolve) => setTimeout(resolve, 200));

      // Opt-out immediately clears stored UTM keys and degrades outbound links to clean URLs
      const storageAfterOptOut = await page.evaluate(() => ({
        firstTouch: window.localStorage.getItem('opentv.tracking.first_touch'),
        sessionUtm: window.sessionStorage.getItem('opentv.tracking.session_utm'),
      }));
      assert.equal(storageAfterOptOut.firstTouch, null, 'Opt-out must purge first_touch');
      assert.equal(storageAfterOptOut.sessionUtm, null, 'Opt-out must purge session_utm');

      await page.click('[data-testid="settings-nav-account"]');
      await page.waitForSelector('[data-testid="settings-opendesign-go-link"]', { timeout: 10_000 });
      const optOutAccountLink = await page.$eval(
        '[data-testid="settings-opendesign-go-link"]',
        (el) => ({
          href: (el as HTMLAnchorElement).href,
          attributed: el.getAttribute('data-attributed'),
        }),
      );
      assert.equal(optOutAccountLink.attributed, 'false');
      assert.equal(new URL(optOutAccountLink.href).searchParams.get('od_entry_id'), null);
      assert.equal(new URL(optOutAccountLink.href).searchParams.get('utm_source'), null);

      collector.reset();

      // Navigate after opt-out -> 0 browser events should be sent
      await page.goto(`${url}/featured`, { waitUntil: 'domcontentloaded', timeout: 20_000 });
      await page.waitForSelector('[data-testid="featured-view"]', { timeout: 10_000 });
      await new Promise((resolve) => setTimeout(resolve, 400));
      assert.equal(collector.events.length, 0, 'Expected 0 events after user opt-out');
      assert.deepEqual(pageErrors, [], `Unexpected page errors: ${pageErrors.join('; ')}`);
      } finally {
        await page?.close().catch(() => undefined);
        if ('closeAllConnections' in handle.server) {
          handle.server.closeAllConnections();
        }
        await handle.close();
        await collector.close();
      }
    }
  });

  it('enforces dev-mode silent gate, app version override, privacy normalizers, page enum, and 402/403/401 error splits', async () => {
    // Dev-mode silent gate: blocks when --dev or OPENTV_DEV_MODE=1 without explicit OPENTV_TRACERT_ENV
    assert.equal(isDevModeTelemetryDisabled({ OPENTV_DEV_MODE: '1' }, []), true);
    assert.equal(isDevModeTelemetryDisabled({}, ['node', 'server/index.ts', '--dev']), true);
    assert.equal(
      isDevModeTelemetryDisabled({ OPENTV_DEV_MODE: '1', OPENTV_TRACERT_ENV: 'test' }, ['--dev']),
      false,
    );
    assert.equal(isDevModeTelemetryDisabled({}, ['node', 'server/index.ts']), false);

    const devDir = await makeTempDir('opentv-dev-gate-');
    const devTracker = new OpenTvTracker({
      configDir: devDir,
      configFilePath: path.join(devDir, 'config.json'),
      env: { OPENTV_DEV_MODE: '1' },
      execArgv: [],
      argv: [],
    });
    assert.equal(devTracker.isActive(), false);
    assert.equal(devTracker.getBrowserRuntimeConfig().reason, 'dev_mode');
    assert.equal(existsSync(path.join(devDir, 'tracking-identity.json')), false);

    const testOverrideTracker = new OpenTvTracker({
      configDir: devDir,
      configFilePath: path.join(devDir, 'config.json'),
      env: { OPENTV_DEV_MODE: '1', OPENTV_TRACERT_ENV: 'test', OPENTV_APP_VERSION: '2.5.0-rc1' },
      execArgv: [],
      argv: ['--dev'],
    });
    assert.equal(testOverrideTracker.isActive(), true);
    assert.equal(testOverrideTracker.getBrowserRuntimeConfig().tracert?.environment, 'test');
    assert.equal(testOverrideTracker.getBrowserRuntimeConfig().tracert?.appVersion, '2.5.0-rc1');

    // work_id anonymization: standard IDs pass through, custom IDs hash deterministically
    assert.equal(toTrackingWorkId('proj-a1b2c3d4'), 'proj-a1b2c3d4');
    assert.equal(toTrackingWorkId('linked-00ff99aa'), 'linked-00ff99aa');
    const hashedA = toTrackingWorkId('secret-client-folder-2026');
    const hashedB = toTrackingWorkId('secret-client-folder-2026');
    assert.ok(hashedA && /^work_[0-9a-f]{16}$/.test(hashedA), `Expected hashed work_id, got ${hashedA}`);
    assert.equal(hashedA, hashedB);
    assert.equal(toTrackingWorkId(hashedA), hashedA, 'toTrackingWorkId must be idempotent for hashed work_id');
    assert.equal(toTrackingWorkId(hashedA.toUpperCase()), hashedA);
    assert.ok(!hashedA.includes('secret'));

    // Page 15-value closed enum resolution (standalone & mounted prefix)
    assert.equal(resolveTrackingPage('/'), 'home');
    assert.equal(resolveTrackingPage('/projects'), 'projects');
    assert.equal(resolveTrackingPage('/skills'), 'skills');
    assert.equal(resolveTrackingPage('/remake'), 'remake');
    assert.equal(resolveTrackingPage('/mcp'), 'mcp');
    assert.equal(resolveTrackingPage('/settings/providers'), 'settings');
    assert.equal(resolveTrackingPage('/projects/proj-12345678/canvas/c1'), 'canvas');
    assert.equal(resolveTrackingPage('/opentv/projects/proj-12345678/storyboard/c1'), 'storyboard');
    assert.equal(resolveTrackingPage('/unknown/secret/path'), 'other');

    // Scene & route work_id derivation (auto-enriches page_view & UI events)
    assert.equal(resolveTrackingScene('/settings/models'), 'providers');
    assert.equal(resolveTrackingScene('/settings/feedback'), 'help');
    assert.equal(resolveTrackingScene('/settings/local-h3'), 'local_h3');
    assert.equal(resolveTrackingScene('/settings/unknown-slug'), 'other');
    assert.equal(resolveTrackingScene('/'), undefined);
    assert.equal(resolveTrackingWorkIdFromPath('/projects/proj-12345678/canvas/c1'), 'proj-12345678');
    assert.equal(resolveTrackingWorkIdFromPath('/projects'), undefined);
    const hashedPathWork = resolveTrackingWorkIdFromPath('/opentv/projects/my-secret-client/storyboard/c1');
    assert.ok(hashedPathWork && /^work_[0-9a-f]{16}$/.test(hashedPathWork));
    assert.equal(
      toTrackingWorkId(resolveTrackingWorkIdFromPath('/projects/imported-client-drama/canvas/c1')),
      toTrackingWorkId('imported-client-drama'),
    );
    assert.ok(!hashedPathWork.includes('secret'));

    // Agent ID normalizer & compile-time UI registry contract guard
    assert.equal(normalizeTrackingAgentId('builtin'), 'opentv-native');
    assert.equal(normalizeTrackingAgentId('claude-code'), 'claude-code');
    assert.equal(normalizeTrackingAgentId('my-private-cli'), 'custom');
    const validTiers = new Set<string>(TRACKING_UI_TIERS);
    const snakeCaseRe = /^[a-z][a-z0-9_]*$/;
    for (const [area, elements] of Object.entries(UI_VIEW_REGISTRY)) {
      assert.match(area, snakeCaseRe, `UI_VIEW_REGISTRY area must be snake_case: ${area}`);
      for (const [element, spec] of Object.entries(elements)) {
        assert.match(element, snakeCaseRe, `UI_VIEW_REGISTRY element must be snake_case: ${area}.${element}`);
        assert.ok(validTiers.has(spec.tier), `Invalid view tier on ${area}.${element}`);
      }
    }
    assert.equal(UI_CLICK_REGISTRY.canvas_run.run_stale.tier, 'core');
    assert.equal(UI_CLICK_REGISTRY.canvas_run.run_stale.navTarget, 'none');
    assert.equal('open_usage_balance' in UI_CLICK_REGISTRY.sidebar, false, 'The balance is part of the account menu button');
    assert.equal(UI_CLICK_REGISTRY.sidebar.open_account_menu.navTarget, 'popover');
    for (const [area, elements] of Object.entries(UI_CLICK_REGISTRY)) {
      assert.match(area, snakeCaseRe, `UI_CLICK_REGISTRY area must be snake_case: ${area}`);
      for (const [element, spec] of Object.entries(elements)) {
        assert.match(element, snakeCaseRe, `UI_CLICK_REGISTRY element must be snake_case: ${area}.${element}`);
        assert.ok(validTiers.has(spec.tier), `Invalid click tier on ${area}.${element}`);
      }
    }

    // Billing route & whitelist normalizers
    assert.equal(resolveTrackingBillingRoute('opendesign-account'), 'platform');
    assert.equal(resolveTrackingBillingRoute('local-h3'), 'local');
    assert.equal(resolveTrackingBillingRoute('atlascloud'), 'byok');
    assert.equal(resolveTrackingBillingRoute('my-private-gateway'), 'byok');
    assert.equal(normalizeTrackingProvider('opendesign-account'), 'opendesign-account');
    assert.equal(normalizeTrackingProvider('my-private-gateway'), 'custom_byok');
    assert.equal(normalizeTrackingModelId('my-secret-finetune', 'byok', 'my-private-gateway'), 'custom_model');
    assert.equal(normalizeTrackingModelId('seedance-2.0', 'platform', 'opendesign-account'), 'seedance-2.0');
    assert.equal(normalizeTrackingTemplateId('tpl-official-01', true), 'tpl-official-01');
    assert.equal(normalizeTrackingTemplateId('my-private-drama', false), 'custom');
    assert.equal(normalizeTrackingHostId('cursor'), 'cursor');
    assert.equal(normalizeTrackingHostId('private-host-name'), 'other');
    assert.deepEqual(
      normalizeFeedbackReasons(['off_target', '不合预期', 'too_slow', 'off_target', 'free text']),
      ['off_target', 'too_slow'],
    );

    // Structured error classification splits 402/403/401 accurately
    assert.equal(classifyTrackingError({ billing: { code: 'insufficient_balance' } }), 'insufficient_balance');
    assert.equal(classifyTrackingError({ status: 402 }), 'insufficient_balance');
    assert.equal(classifyTrackingError({ billing: { code: 'tier_limit_exceeded' } }), 'tier_limit_exceeded');
    assert.equal(classifyTrackingError({ status: 403 }), 'tier_limit_exceeded');
    assert.equal(classifyTrackingError({ authExpired: true }), 'auth_expired');
    assert.equal(classifyTrackingError({ status: 401 }), 'auth_expired');
  });

  it('tracks single-emitter executor generations (single + batch zero double-count), external MCP business events, and turn feedback', async (t) => {
    const collector = await startMockCollector();
    const projectsRoot = await makeTempDir('opentv-track-exec-proj-');
    const cfgDir = await makeTempDir('opentv-track-exec-cfg-');

    const handle = await createServer({
      port: 0,
      host: '127.0.0.1',
      projectsDir: projectsRoot,
      configPath: path.join(cfgDir, 'config.json'),
      templatesPath: path.join(cfgDir, 'templates.json'),
      enableWatcher: false,
      tracking: {
        spmA: 99,
        endpoint: collector.url,
        environment: 'test',
        forceAllowInTests: true,
        flushIntervalMs: 30,
        batchSize: 1,
      },
    });

    try {
      const { url } = await handle.listen(0);
      const headers = {
        'Content-Type': 'application/json',
        'X-Tracert-Session-Id': 'sess-exec-1',
        'X-Tracert-Anonymous-Id': 'anon-exec-1',
      };

      // 1. Create blank project via UI route -> source='blank', caller='ui', work_id present
      const createRes = await fetch(`${url}/api/projects`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ name: 'Exec Tracking Test', kind: 'video', aspectRatio: '16:9' }),
      });
      assert.equal(createRes.status, 201);
      const { project, canvas } = (await createRes.json()) as {
        project: { id: string };
        canvas: { id: string };
      };

      // 2. Add two plain text nodes (no external provider credentials required)
      const node1 = 'text-node-1';
      const node2 = 'text-node-2';
      const saveCanvasRes = await fetch(`${url}/api/projects/${project.id}/canvases/${canvas.id}`, {
        method: 'PUT',
        headers,
        body: JSON.stringify({
          nodes: [
            {
              id: node1,
              type: 'text',
              position: { x: 100, y: 100 },
              data: { label: 'Text 1', nodeType: 'text', status: 'idle', prompt: 'First text prompt' },
            },
            {
              id: node2,
              type: 'text',
              position: { x: 420, y: 100 },
              data: { label: 'Text 2', nodeType: 'text', status: 'idle', prompt: 'Second text prompt' },
            },
          ],
          edges: [],
        }),
      });
      assert.equal(saveCanvasRes.status, 200);

      // 3. Single node run twice -> exactly 2 generation_finished events with attempt_no 1 then 2 (zero double-counting)
      const run1 = await fetch(
        `${url}/api/projects/${project.id}/canvases/${canvas.id}/nodes/${node1}/run?wait=1`,
        { method: 'POST', headers, body: '{}' },
      );
      assert.equal(run1.status, 200);
      const run2 = await fetch(
        `${url}/api/projects/${project.id}/canvases/${canvas.id}/nodes/${node1}/run?wait=1`,
        { method: 'POST', headers, body: '{}' },
      );
      assert.equal(run2.status, 200);

      await handle.tracker.flush(3000);
      await waitForCondition(
        () => collector.events.filter((e) => e.event === 'generation_finished').length >= 2,
      );
      const singleGens = collector.events.filter((e) => e.event === 'generation_finished');
      assert.equal(singleGens.length, 2, 'Single node runs must not double-count generation_finished');
      assert.deepEqual(
        singleGens.map((e) => e.properties?.attempt_no),
        [1, 2],
      );
      for (const gen of singleGens) {
        assert.equal(gen.properties?.caller, 'ui');
        assert.equal(gen.properties?.run_scope, 'single_node');
        assert.equal(gen.properties?.work_id, project.id);
        assert.equal(gen.properties?.node_type, 'text');
        assert.equal(gen.properties?.outcome, 'success');
      }

      // 4. Batch workflow run -> emits 2 sub-node generation_finished (run_scope='workflow') + 1 workflow_run_finished
      collector.reset();
      const wfRes = await fetch(`${url}/api/projects/${project.id}/canvases/${canvas.id}/run?wait=1`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ all: true }),
      });
      assert.equal(wfRes.status, 200);
      await handle.tracker.flush(3000);
      await waitForCondition(
        () =>
          collector.events.some((e) => e.event === 'workflow_run_finished') &&
          collector.events.filter((e) => e.event === 'generation_finished').length >= 2,
      );
      const wfGens = collector.events.filter((e) => e.event === 'generation_finished');
      const wfRuns = collector.events.filter((e) => e.event === 'workflow_run_finished');
      assert.equal(wfGens.length, 2, 'Workflow run must emit one generation_finished per executed node');
      assert.equal(wfRuns.length, 1, 'Workflow run must emit exactly one workflow_run_finished');
      for (const gen of wfGens) {
        assert.equal(gen.properties?.run_scope, 'workflow');
        assert.equal(gen.properties?.caller, 'ui');
        assert.equal(gen.properties?.work_id, project.id);
      }
      assert.equal(wfRuns[0].properties?.total_nodes, 2);
      assert.equal(wfRuns[0].properties?.executed_nodes, 2);
      assert.equal(wfRuns[0].properties?.succeeded_nodes, 2);
      assert.equal(wfRuns[0].properties?.failed_nodes, 0);
      assert.equal(wfRuns[0].properties?.cancelled_nodes, 0);
      assert.equal(wfRuns[0].properties?.caller, 'ui');
      assert.equal(wfRuns[0].properties?.work_id, project.id);

      // 5. External MCP calls emit business events with caller='external_mcp'
      collector.reset();
      const callMcp = async (id: number, name: string, args: Record<string, unknown>) => {
        const res = await fetch(`${url}/mcp`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id,
            method: 'tools/call',
            params: { name, arguments: args },
          }),
        });
        assert.equal(res.status, 200);
        return (await res.json()) as { result?: { structuredContent?: Record<string, unknown> } };
      };
      const mcpCreated = await callMcp(1, 'opentv_create_project', { name: 'MCP Created Work', kind: 'video' });
      const mcpProjectId = String((mcpCreated.result?.structuredContent?.project as { id?: string })?.id ?? '');
      assert.ok(mcpProjectId);
      await callMcp(2, 'opentv_run_node', { projectId: project.id, canvasId: canvas.id, nodeId: node2 });
      await callMcp(3, 'opentv_export_project', { projectId: mcpProjectId });

      await handle.tracker.flush(3000);
      await waitForCondition(
        () =>
          collector.events.some((e) => e.event === 'work_created' && e.properties?.caller === 'external_mcp') &&
          collector.events.some((e) => e.event === 'generation_finished' && e.properties?.caller === 'external_mcp') &&
          collector.events.some((e) => e.event === 'export_finished' && e.properties?.caller === 'external_mcp'),
      );
      const mcpWork = collector.events.find((e) => e.event === 'work_created' && e.properties?.caller === 'external_mcp');
      const mcpGen = collector.events.find((e) => e.event === 'generation_finished' && e.properties?.caller === 'external_mcp');
      const mcpExport = collector.events.find((e) => e.event === 'export_finished' && e.properties?.caller === 'external_mcp');
      assert.equal(mcpWork?.properties?.work_id, mcpProjectId);
      assert.equal(mcpWork?.properties?.surface, 'external_mcp');
      assert.equal(mcpGen?.properties?.work_id, project.id);
      assert.equal(mcpGen?.properties?.run_scope, 'single_node');
      assert.equal(mcpExport?.properties?.work_id, mcpProjectId);
      assert.equal(mcpExport?.properties?.format, 'zip');

      // 6. Agent turn feedback emits feedback_submitted with action rate -> update and strips private note text
      collector.reset();
      const sessionRes = await fetch(`${url}/api/projects/${project.id}/agent/sessions`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ title: 'Feedback Test Session' }),
      });
      assert.equal(sessionRes.status, 201);
      const { session } = (await sessionRes.json()) as { session: { id: string } };
      const msgId = 'msg-feedback-1';

      const fb1 = await fetch(`${url}/api/projects/${project.id}/agent/sessions/${session.id}/feedback`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ messageId: msgId, rating: 'positive', reasons: ['accurate', 'custom_text'] }),
      });
      assert.equal(fb1.status, 200);
      const fb2 = await fetch(`${url}/api/projects/${project.id}/agent/sessions/${session.id}/feedback`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          messageId: msgId,
          rating: 'negative',
          reasons: ['off_target', '不合预期'],
          note: 'SECRET_USER_FEEDBACK_NOTE_NEVER_SEND',
        }),
      });
      assert.equal(fb2.status, 200);

      await handle.tracker.flush(3000);
      await waitForCondition(() => collector.events.filter((e) => e.event === 'feedback_submitted').length >= 2);
      const feedbacks = collector.events.filter((e) => e.event === 'feedback_submitted');
      assert.equal(feedbacks.length, 2);
      assert.equal(feedbacks[0].properties?.action, 'rate');
      assert.equal(feedbacks[0].properties?.rating, 'positive');
      assert.deepEqual(feedbacks[0].properties?.reason_tags, ['accurate']);
      assert.equal(feedbacks[0].properties?.has_note, false);
      assert.equal(feedbacks[0].properties?.feedback_id, `${session.id}:${msgId}`);
      assert.equal(feedbacks[0].properties?.work_id, project.id);
      assert.equal(feedbacks[0].properties?.chat_id, session.id);
      assert.equal(feedbacks[0].properties?.turn_id, msgId);

      assert.equal(feedbacks[1].properties?.action, 'update');
      assert.equal(feedbacks[1].properties?.rating, 'negative');
      assert.deepEqual(feedbacks[1].properties?.reason_tags, ['off_target']);
      assert.equal(feedbacks[1].properties?.has_note, true);
      assert.notEqual(feedbacks[0].properties?.submission_id, feedbacks[1].properties?.submission_id);
      assert.doesNotMatch(JSON.stringify(collector.batches), /SECRET_USER_FEEDBACK_NOTE_NEVER_SEND/);

      // 7. Failed generation retries increment attempt_no monotonically, and mixed-batch workflow tallies every settled node
      collector.reset();
      const failNodeId = 'img-fail-node-1';
      const okNodeId = 'text-ok-node-3';
      const saveMixedRes = await fetch(`${url}/api/projects/${project.id}/canvases/${canvas.id}`, {
        method: 'PUT',
        headers,
        body: JSON.stringify({
          nodes: [
            {
              id: failNodeId,
              type: 'image',
              position: { x: 100, y: 100 },
              data: {
                label: 'Failing Image',
                nodeType: 'image',
                status: 'idle',
                prompt: 'Will fail without key',
                providerId: 'atlascloud',
                model: 'atlas-test-img',
              },
            },
            {
              id: okNodeId,
              type: 'text',
              position: { x: 420, y: 100 },
              data: { label: 'OK Text', nodeType: 'text', status: 'idle', prompt: 'Succeeds in parallel' },
            },
          ],
          edges: [],
        }),
      });
      assert.equal(saveMixedRes.status, 200);

      // Run failing image node twice -> attempt_no must advance 1 -> 2 across failures
      const failRun1 = await fetch(
        `${url}/api/projects/${project.id}/canvases/${canvas.id}/nodes/${failNodeId}/run?wait=1`,
        { method: 'POST', headers, body: '{}' },
      );
      assert.ok(failRun1.status >= 400);
      const failRun2 = await fetch(
        `${url}/api/projects/${project.id}/canvases/${canvas.id}/nodes/${failNodeId}/run?wait=1`,
        { method: 'POST', headers, body: '{}' },
      );
      assert.ok(failRun2.status >= 400);
      await handle.tracker.flush(3000);
      await waitForCondition(
        () =>
          collector.events.filter(
            (e) => e.event === 'generation_finished' && e.properties?.node_type === 'image',
          ).length >= 2,
      );
      const failedAttempts = collector.events.filter(
        (e) => e.event === 'generation_finished' && e.properties?.node_type === 'image',
      );
      assert.deepEqual(
        failedAttempts.map((e) => e.properties?.attempt_no),
        [1, 2],
        'Failed generation retries must increment attempt_no monotonically',
      );

      // Run mixed parallel batch (1 fails + 1 succeeds) under default stopOnError=true -> must tally both settled nodes
      collector.reset();
      // With stopOnError, a failure before the text node starts cancels it. Fail
      // the image request only after the parallel text node has actually completed.
      t.mock.method(handle.providers, 'listProviders', async () => [
        { id: 'atlascloud', kind: 'atlascloud', name: 'AtlasCloud', enabled: true, hasApiKey: true },
      ]);
      const imageRequest = t.mock.method(handle.providers, 'generateImage', async () => {
        await waitForCondition(() => handle.executor.listJobs(project.id).some(
          job => job.nodeId === okNodeId && job.status === 'completed',
        ));
        throw new Error('Image provider rejected the request');
      });
      const mixedWfRes = await fetch(`${url}/api/projects/${project.id}/canvases/${canvas.id}/run?wait=1`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ all: true }),
      });
      assert.ok(mixedWfRes.status >= 400);
      assert.equal(imageRequest.mock.callCount(), 1);
      await handle.tracker.flush(3000);
      await waitForCondition(
        () =>
          collector.events.some((e) => e.event === 'workflow_run_finished') &&
          collector.events.filter((e) => e.event === 'generation_finished').length >= 2,
      );
      const mixedSummary = collector.events.find((e) => e.event === 'workflow_run_finished');
      assert.equal(mixedSummary?.properties?.total_nodes, 2);
      assert.equal(mixedSummary?.properties?.executed_nodes, 2, 'Workflow summary must tally every settled node before throwing');
      assert.equal(mixedSummary?.properties?.succeeded_nodes, 1);
      assert.equal(mixedSummary?.properties?.failed_nodes, 1);
      assert.equal(mixedSummary?.properties?.cancelled_nodes, 0);
      assert.equal(mixedSummary?.properties?.outcome, 'failure');

      // 8. Stdio MCP deps seed surface='external_mcp' for business terminal events (not 'server')
      collector.reset();
      const stdioTracker = new OpenTvTracker({
        configDir: cfgDir,
        configFilePath: path.join(cfgDir, 'config.json'),
        sdkName: 'tracert-mcp-stdio',
        spmA: 99,
        endpoint: collector.url,
        environment: 'test',
        forceAllowInTests: true,
        flushIntervalMs: 30,
        batchSize: 1,
      });
      const stdioDeps = createDefaultMcpDeps({
        projectsRoot,
        configPath: path.join(cfgDir, 'config.json'),
        templatesPath: path.join(cfgDir, 'templates.json'),
        tracker: stdioTracker,
        transport: 'stdio',
      });
      assert.equal(stdioDeps.trackingContext?.surface, 'external_mcp');
      await callOpenTvMcpTool(
        'opentv_create_project',
        { name: 'Stdio MCP Surface Test', kind: 'video' },
        stdioDeps,
      );
      await stdioTracker.shutdown(3000);
      await waitForCondition(() =>
        collector.events.some(
          (e) =>
            e.event === 'work_created' &&
            e.properties?.caller === 'external_mcp' &&
            e.properties?.surface === 'external_mcp',
        ),
      );

      // 9. Video reuse fast-path and NodeValidationError exits must not advance attempt_no before the next real generation
      collector.reset();
      const reuseProject = await handle.store.createProject({
        name: 'Video Reuse Attempt Test',
        kind: 'video',
        aspectRatio: '16:9',
      });
      const reuseNodeId = 'video-reuse-node-1';
      await handle.store.updateCanvas(reuseProject.project.id, reuseProject.canvas.id, {
        nodes: [
          {
            id: reuseNodeId,
            type: 'video',
            position: { x: 100, y: 100 },
            data: {
              label: 'Video Reuse',
              nodeType: 'video',
              mode: 'text-to-video',
              status: 'idle',
              prompt: 'Initial cat motion',
              providerId: 'opendesign-account',
              model: 'seedance-2.0',
            },
          },
        ],
        edges: [],
      });
      let failValidationOnce = false;
      const videoExecutor = new WorkflowExecutor(
        handle.store,
        {
          validateMediaBindings: async () => {
            if (failValidationOnce) {
              failValidationOnce = false;
              throw new NodeValidationError('Simulated validation guard');
            }
          },
          generateText: async () => ({ text: '', model: 'mock' }),
          generateImage: async () => ({ outputs: [], model: 'mock' }),
          generateAudio: async () => ({ outputs: [], model: 'mock' }),
          generateVideo: async () => ({
            model: 'seedance-2.0',
            providerId: 'opendesign-account',
            outputs: [{ buffer: Buffer.from('mock-mp4'), mimeType: 'video/mp4' }],
          }),
        },
        {},
        handle.tracker,
      );
      const videoRuns = new Map<string, { count: number; fingerprint: string; job: any }>();
      await videoExecutor.runNode(reuseProject.project.id, reuseProject.canvas.id, reuseNodeId, {
        videoRuns,
        tracking: { caller: 'agent', runScope: 'single_node', ctx: { surface: 'server' } },
      });
      // Second run with identical inputs reuses cached video and must not emit generation_finished or advance attempt_no
      await videoExecutor.runNode(reuseProject.project.id, reuseProject.canvas.id, reuseNodeId, {
        videoRuns,
        tracking: { caller: 'agent', runScope: 'single_node', ctx: { surface: 'server' } },
      });
      // Precondition exit (NodeValidationError) also must not consume an attempt number
      failValidationOnce = true;
      await assert.rejects(
        () =>
          videoExecutor.runNode(reuseProject.project.id, reuseProject.canvas.id, reuseNodeId, {
            videoRuns,
            overrides: { prompt: 'Validation blocked prompt' },
            tracking: { caller: 'agent', runScope: 'single_node', ctx: { surface: 'server' } },
          }),
        NodeValidationError,
      );
      // Next real retry must emit attempt_no: 2 (not 3 or 4)
      await videoExecutor.runNode(reuseProject.project.id, reuseProject.canvas.id, reuseNodeId, {
        videoRuns,
        overrides: { prompt: 'Updated cat motion' },
        tracking: { caller: 'agent', runScope: 'single_node', ctx: { surface: 'server' } },
      });
      await handle.tracker.flush(3000);
      await waitForCondition(
        () =>
          collector.events.filter(
            (e) => e.event === 'generation_finished' && e.properties?.node_type === 'video',
          ).length >= 2,
      );
      const videoGens = collector.events.filter(
        (e) => e.event === 'generation_finished' && e.properties?.node_type === 'video',
      );
      assert.deepEqual(
        videoGens.map((e) => e.properties?.attempt_no),
        [1, 2],
        'Video reuse and validation exits must not consume attempt_no',
      );
    } finally {
      await handle.close();
      await collector.close();
    }
  });

  it('redacts custom and unresolved skill IDs in skill_marketplace telemetry (fail closed)', () => {
    assert.equal(publicSkillTrackingId({ id: 'cinematic-shot-designer', origin: 'official' }), 'cinematic-shot-designer');
    assert.equal(publicSkillTrackingId({ id: 'opentv-director', origin: 'hosted' }), 'opentv-director');
    assert.equal(publicSkillTrackingId({ id: 'my-secret-client-playbook', origin: 'custom' }), 'custom');
    assert.equal(publicSkillTrackingId(undefined), 'custom');
    assert.equal(publicSkillTrackingId(null), 'custom');

    const sanitized = sanitizeTrackingProperties({
      skill_id: publicSkillTrackingId({ id: 'private-name', origin: 'custom' }),
      category: 'film-directing',
      file_count: 2,
      sourceDir: '/Users/alice/secret/skill',
      prompt: 'secret',
    });
    assert.equal(sanitized.skill_id, 'custom');
    assert.equal(sanitized.category, 'film-directing');
    assert.equal(sanitized.file_count, 2);
    assert.equal('sourceDir' in sanitized, false);
    assert.equal('prompt' in sanitized, false);
  });

  it('tracks outbound placementId/recommendedPlan, Sculta provider route, pre-stitch failures, and remake/adapt sources', async () => {
    // 1. Outbound link builder surfaces validated placementId and recommendedPlan for event attribution
    const attributedLink = buildOpenDesignOutboundUrl({
      target: 'billing_plan',
      hookId: 'model_picker_upgrade',
      placementId: 'tpl_short_drama_01',
      recommendedPlan: 'plus',
      telemetryEnabled: true,
    });
    assert.equal(attributedLink.attributed, true);
    assert.equal(attributedLink.placementId, 'tpl_short_drama_01');
    assert.equal(attributedLink.recommendedPlan, 'plus');
    const parsedUrl = new URL(attributedLink.url);
    assert.equal(parsedUrl.searchParams.get('od_placement_id'), 'tpl_short_drama_01');
    assert.equal(parsedUrl.searchParams.get('plan'), 'plus');

    const degradedLink = buildOpenDesignOutboundUrl({
      target: 'billing_plan',
      hookId: 'model_picker_upgrade',
      placementId: 'tpl_short_drama_01',
      recommendedPlan: 'plus',
      telemetryEnabled: false,
    });
    assert.equal(degradedLink.attributed, false);
    assert.equal(degradedLink.placementId, undefined);
    assert.equal(degradedLink.recommendedPlan, undefined);

    // 2. Sculta local 3D provider normalization and billing route
    assert.equal(normalizeTrackingProvider('sculta'), 'sculta');
    assert.equal(resolveTrackingBillingRoute('sculta'), 'local');

    // 3. Server pre-stitch failure + remake/adapt work_created sources
    const collector = await startMockCollector();
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'opentv-tracking-gaps-'));
    const projectsDir = path.join(tmpDir, 'projects');
    const configPath = path.join(tmpDir, 'config.json');
    await writeFile(configPath, JSON.stringify({ providers: [], settings: { telemetryEnabled: true } }), 'utf8');

    const handle = await createServer({
      host: '127.0.0.1',
      port: 0,
      projectsDir,
      configPath,
      enableWatcher: false,
      writeRuntimeState: false,
      tracking: {
        spmA: 9,
        endpoint: collector.url,
        environment: 'test',
        forceAllowInTests: true,
        flushIntervalMs: 50,
        batchSize: 1,
        initialTelemetryEnabled: true,
        configDir: tmpDir,
        configFilePath: configPath,
      },
    });

    try {
      const { url } = await handle.listen(0);
      const created = await handle.store.createProject({ name: 'Stitch Fail Test', aspectRatio: '9:16' });
      handle.tracker.trackWorkCreated({
        workId: created.project.id,
        source: 'remake',
        kind: 'short-drama',
        aspectRatio: '9:16',
        caller: 'ui',
        ctx: { surface: 'web' },
      });
      handle.tracker.trackWorkCreated({
        workId: created.project.id,
        source: 'adapt',
        kind: 'short-drama',
        aspectRatio: '9:16',
        caller: 'external_mcp',
        ctx: { surface: 'external_mcp' },
      });

      // Trigger pre-stitch validation failure (missing media file throws inside stitch job)
      const stitchRes = await fetch(
        `${url}/api/projects/${created.project.id}/canvases/${created.canvas.id}/stitch?wait=1`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ clipPaths: ['assets/videos/nonexistent-clip.mp4'] }),
        },
      );
      assert.ok(stitchRes.status >= 400, 'Expected missing clip stitch request to fail');

      await handle.tracker.flush(3000);
      await waitForCondition(
        () =>
          collector.events.some((e) => e.event === 'work_created' && e.properties?.source === 'remake') &&
          collector.events.some((e) => e.event === 'work_created' && e.properties?.source === 'adapt') &&
          collector.events.some(
            (e) =>
              e.event === 'export_finished' &&
              e.properties?.export_kind === 'video_stitch' &&
              e.properties?.outcome === 'failure',
          ),
      );

      const remakeWork = collector.events.find(
        (e) => e.event === 'work_created' && e.properties?.source === 'remake',
      );
      assert.equal(remakeWork?.properties?.caller, 'ui');
      const adaptWork = collector.events.find(
        (e) => e.event === 'work_created' && e.properties?.source === 'adapt',
      );
      assert.equal(adaptWork?.properties?.caller, 'external_mcp');
      const failedStitch = collector.events.find(
        (e) =>
          e.event === 'export_finished' &&
          e.properties?.export_kind === 'video_stitch' &&
          e.properties?.outcome === 'failure',
      );
      assert.ok(failedStitch, 'Pre-stitch validation failure must emit export_finished with failure outcome');
    } finally {
      await handle.close();
      await collector.close();
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});

it('desktop crash reports honor opt-out, retry offline, correlate symbols, and close the prior session', async t => {
  const { createReporter, endpoints } = await import('../desktop/src/sentry.ts');
  const dir = await mkdtemp(path.join(os.tmpdir(), 'desktop-reporter-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  let consent = true;
  let online = false;
  const bodies: string[] = [];
  const dsn = 'https://public@example.invalid/prefix/12';
  const transport: typeof fetch = async (url, init) => {
    assert.equal(url, 'https://example.invalid/prefix/api/12/envelope/');
    bodies.push(String(init?.body));
    return new Response(null, { status: online ? 200 : 503 });
  };
  const opts = { dir, dsn, channel: 'stable', version: '1.2.3', allowed: () => consent,
    ids: { 'main.mjs': 'debug-id' }, hasDump: () => false, transport };
  assert.equal(endpoints('https://public:secret@example.invalid/1'), undefined);
  const disabled = createReporter({ ...opts, dsn: '' });
  disabled.sync();
  disabled.capture('main', 'startup_failed', { name: 'Error', locations: [] }, 'ABCD-EFGH', true);
  assert.equal(bodies.length, 0);
  assert.equal(existsSync(path.join(dir, 'stable')), false);
  const reporter = createReporter(opts);
  reporter.sync();
  reporter.capture('main', 'startup_failed', {
    name: 'Error', locations: [{ file: 'main.mjs', line: 1, column: 2 }],
  }, 'ABCD-EFGH', true);
  await reporter.flush();
  online = true;
  const next = createReporter({ ...opts, version: '1.2.4' });
  next.sync();
  await next.flush();
  const payloads = bodies.map(body => JSON.parse(body.split('\n')[2]));
  const event = payloads.find(payload => payload.event_id);
  assert.equal(event.release, 'opendesign-tv-desktop@1.2.3');
  assert.equal(event.tags.incident_id, 'ABCD-EFGH');
  assert.equal(event.debug_meta.images[0].debug_id, 'debug-id');
  assert.equal(payloads.find(payload => payload.status === 'crashed').attrs.release, event.release);
  consent = false;
  next.sync();
  const count = bodies.length;
  next.capture('sidecar', 'startup_failed', { name: 'Error', locations: [] }, 'ABCD-EFGH', true);
  assert.equal(bodies.length, count);
  for (const name of ['outbox.json', 'session.json']) assert.equal(existsSync(path.join(dir, 'stable', name)), false);
});

it('desktop crash loops share a bounded send budget across restarts and purge it on revocation', async t => {
  const { createReporter } = await import('../desktop/src/sentry.ts');
  const dir = await mkdtemp(path.join(os.tmpdir(), 'desktop-crash-loop-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  let attempts = 0;
  let consent = true;
  const options = {
    dsn: 'https://public@example.invalid/12', dir, version: '1.2.3', channel: 'stable',
    ids: {}, allowed: () => consent, hasDump: () => true,
    transport: async () => { attempts++; return new Response(null, { status: 503 }); },
  };
  for (let i = 0; i < 24; i++) {
    const reporter = createReporter(options);
    reporter.sync();
    await reporter.flush();
  }
  assert.equal(attempts, 20);
  const file = path.join(dir, 'stable', 'outbox.json');
  assert.equal(JSON.parse(await readFile(file, 'utf8')).queue.length, 20);
  consent = false;
  createReporter(options).sync();
  assert.equal(existsSync(file), false);
  assert.equal(existsSync(path.join(dir, 'stable', 'attempts.json')), false);
});
