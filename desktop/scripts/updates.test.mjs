import './recovery.test.mjs';
import './permissionGuide.test.mjs';
import { testDesktopPolicy } from './runtime-updates.test.mjs';
import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { createHash } from 'node:crypto';
import { createServer, request } from 'node:http';
import { MacUpdater } from 'electron-updater/out/MacUpdater.js';
import { NsisUpdater } from 'electron-updater/out/NsisUpdater.js';
import { ElectronHttpExecutor } from 'electron-updater/out/electronHttpExecutor.js';
import { existsSync, statSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { configureTestChannel, updateChannel } from './update-channel.mjs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { describe, test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { transformSync } from 'esbuild';
import { createClient } from 'electron-updater/out/providerFactory.js';
import { parse } from 'yaml';
import JSZip from 'jszip';
import { guardCanvasLeave } from '../src/canvasLeave.ts';
import { DesktopSidecarManager, resolveSidecarRuntimeBinary } from '../src/sidecar.ts';
import { feedUrl, manualInstaller, requirePublisher, requiresUpdate, trustedUpdateUrl, updateReadiness, validPayload } from '../src/updatePolicy.ts';
import { createDesktopUpdates, createShutdown, notificationErrorCategory } from '../src/updates.ts';
import { createUpdateBanner } from '../src/updateBanner.ts';
import { prepareInstallUnlessRelaunching } from '../src/relaunch.ts';
import { ownsUpdateProtocol, toastRequest } from '../src/windowsUpdateToast.ts';
const toastId = '4b2fa79e-7624-412d-a5bb-1a62063932e8';
const toastUri = 'opentv-update://restart/' + toastId;
// second-instance on NexuWin after a Notification Center click.
const nexuWinArgv = ['C:\\Open TV\\OpenTV.exe', '--allow-file-access-from-files', '--source-app-id', '--', toastUri];

const stable = 'https://releases.open-design.ai/opentv/desktop/stable/';

test('the sidecar uses the current Helper under either installed bundle name', () => {
  for (const bundle of ['OpenTV.app', 'OpenDesign TV.app', 'Renamed.app']) {
    const contents = path.resolve(bundle, 'Contents');
    const execPath = path.join(contents, 'MacOS', 'OpenTV');
    const helper = name => path.join(contents, 'Frameworks', name + ' Helper.app', 'Contents', 'MacOS', name + ' Helper');
    const resolve = paths => resolveSidecarRuntimeBinary({
      platform: 'darwin', execPath, env: {}, exists: candidate => paths.includes(candidate),
    });
    assert.equal(resolve([helper('OpenTV'), helper('OpenDesign TV')]), helper('OpenDesign TV'));
    assert.equal(resolve([helper('OpenTV')]), helper('OpenTV'));
  }
});

test('the packaged provider checks stable R2 feeds and resolves both Mac blockmaps', async () => {
  const { publish } = parse(await readFile(new URL('../electron-builder.yml', import.meta.url), 'utf8'));
  assert.deepEqual(publish, { provider: 'generic', url: stable, channel: 'latest', useMultipleRangeRequest: false });
  const zip = version => `${version}/OpenDesign-TV-${version}-mac-arm64.zip`;
  for (const [platform, manifest] of [['win32', 'latest.yml'], ['darwin', 'latest-mac.yml']]) {
    const provider = createClient(publish, {}, {
      platform,
      executor: {
        async request({ protocol, hostname, path }) {
          assert.equal(protocol + '//' + hostname + path, stable + manifest);
          const url = platform === 'darwin' ? zip('0.1.0') : '0.1.0/OpenDesign-TV-0.1.0-win-x64-setup.exe';
          return JSON.stringify({ version: '0.1.0', files: [{ url, sha512: 'digest' }] });
        },
      },
    });
    const info = await provider.getLatestVersion();
    if (platform === 'darwin') {
      const [file] = provider.resolveFiles(info);
      assert.equal(file.url.href, stable + zip('0.1.0'));
      assert.equal(provider.isUseMultipleRangeRequest, false);
      const maps = await provider.getBlockMapFiles(file.url, '0.0.9', info.version);
      assert.deepEqual(maps.map(url => url.href), ['0.0.9', '0.1.0'].map(v => stable + zip(v) + '.blockmap'));
    }
  }
});

async function nsisFixture(t, signatureError = null) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'opentv-nsis-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const appUpdateConfigPath = path.join(dir, 'app-update.yml');
  const { publish, nsis, win } = parse(await readFile(new URL('../electron-builder.yml', import.meta.url), 'utf8'));
  assert.equal(nsis.perMachine, false);
  const publisherName = win.signtoolOptions?.publisherName;
  requirePublisher(publisherName);
  await writeFile(appUpdateConfigPath, JSON.stringify({ ...publish, publisherName, updaterCacheDirName: 'cache' }));
  const contents = Buffer.from('offline installer fixture');
  const url = '1.2.3/OpenDesign-TV-1.2.3-win-x64-setup.exe';
  const sha512 = createHash('sha512').update(contents).digest('base64');
  let feed = { version: '1.2.3', files: [{ url, sha512 }] };
  let quit;
  let restart;
  const checks = [];
  const calls = [];
  const updater = new NsisUpdater(null, {
    isPackaged: true, version: '1.2.2', appUpdateConfigPath, userDataPath: dir, baseCachePath: dir,
    whenReady: async () => {}, onQuit: fn => { quit = fn; },
  });
  updater.logger = null;
  updater.disableDifferentialDownload = true;
  const signatures = [];
  updater.verifyUpdateCodeSignature = async names => {
    signatures.push(names);
    return signatureError;
  };
  updater.spawnLog = async (installer, args) => { calls.push([path.basename(installer), args]); };
  // Keep the real updater, digest verification and quit handler. Substitute
  // the OS signature check, redirect downloads to loopback and capture launches.
  const server = createServer((_req, res) => res.end(contents)).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  updater.httpExecutor = Object.assign(new ElectronHttpExecutor(), {
    async request() { checks.push(feed.version); return JSON.stringify(feed); },
    createRequest(options, callback) {
      calls.push(options.protocol + '//' + options.hostname + options.path);
      return request({ hostname: '127.0.0.1', port: server.address().port }, callback);
    },
  });
  const events = [];
  const updates = createDesktopUpdates({
    report: event => events.push(event),
    packaged: true, platform: 'win32', arch: 'x64', env: {}, load: async () => updater,
    notify: async notice => { calls.push(notice); },
    showReady(v, click, shown) { shown(); calls.push('ready ' + v); restart = click; },
    restartAndInstall: async () => { calls.push('restart'); },
    confirmRestart: async v => { calls.push('confirm ' + v); return false; },
  });
  return {
    url, sha512, calls, checks, updates, updater, events, signatures,
    publish(file, version = '1.2.3') { feed = { version, files: [file] }; },
    get quit() { return quit; },
    click() { restart(); },
  };
}

test('NSIS checks the stable artifact and its SHA-512 before arming silent install on quit', async t => {
  const fixture = await nsisFixture(t);
  const { url, sha512, updates, calls, publish } = fixture;
  for (const file of [{ url }, { url, sha512, isAdminRightsRequired: true }, { url: 'https://example.invalid/setup.exe', sha512 }]) {
    publish(file);
    await updates.check('manual');
    assert.deepEqual(calls.splice(0), ['failed']);
  }
  publish({ url, sha512: Buffer.alloc(64).toString('base64') });
  await updates.check('manual');
  assert.deepEqual(calls.splice(0), [stable + url, 'download']);
  assert.equal(fixture.quit, undefined);
  assert.equal(fixture.events.at(-1).error_category, 'checksum');
  assert.deepEqual(fixture.signatures, []);
  publish({ url, sha512 });
  await updates.check('scheduled');
  assert.deepEqual(fixture.signatures, [['上海智启心源人工智能科技有限公司']]);
  assert.deepEqual(calls.splice(0), [stable + url, 'ready 1.2.3']);
  fixture.quit(0);
  assert.deepEqual(calls, [[path.basename(url), ['--updated', '/S']]]);
});

test('NSIS rejects a matching digest with the wrong signer before staging or registering a quit hook', async t => {
  const fixture = await nsisFixture(t, 'unexpected signer');
  await fixture.updates.check('manual');
  assert.deepEqual(fixture.calls, [stable + fixture.url, 'download']);
  assert.equal(fixture.events.at(-1).error_category, 'signature');
  assert.equal(fixture.updater.autoInstallOnAppQuit, false);
  assert.equal(fixture.updates.staged, undefined);
  assert.equal(fixture.quit, undefined);
});

test('NSIS treats a rollback to the original OpenTV feed as current without accepting other legacy names', async t => {
  const { publish, sha512, updates, calls, updater } = await nsisFixture(t);
  updater.allowDowngrade = true; // Setting an updater channel can enable this.
  publish({ url: '0.1.0/OpenTV-0.1.0-win-x64-setup.exe', sha512 }, '0.1.0');
  await updates.check('manual');
  assert.equal(updater.allowDowngrade, false);
  assert.deepEqual(calls.splice(0), ['current']);
  publish({ url: '1.2.3/OpenTV-1.2.3-win-x64-setup.exe', sha512 });
  await updates.check('manual');
  assert.deepEqual(calls, ['failed']);
});

test('NSIS disarms a downloaded installer and stale click on rollback, including rollback at quit', async t => {
  for (const atQuit of [true, false]) {
    const fixture = await nsisFixture(t);
    const { updates, updater, url, calls, publish, sha512 } = fixture;
    await updates.check('startup');
    assert.deepEqual(calls.splice(0), [stable + url, 'ready 1.2.3']);
    publish({ url: '1.2.2/Studio-win-x64-setup.exe', sha512 }, '1.2.2');
    if (atQuit) assert.equal((await updates.prepareInstall()).status, 'withdrawn');
    else {
      await updates.check('scheduled');
      await updates.check('scheduled');
    }
    assert.equal(updates.staged, undefined);
    assert.equal(updater.autoInstallOnAppQuit, false);
    fixture.click();
    fixture.quit(0);
    assert.deepEqual(calls, []);
  }
});

test('a rejected sidecar stop disarms the real NSIS exit hook before quitting', async t => {
  const fixture = await nsisFixture(t);
  const { updates, updater, calls } = fixture;
  await updates.check('startup');
  assert.equal(typeof fixture.quit, 'function');
  calls.length = 0;
  const shutdown = createShutdown(
    async () => { throw new Error('sidecar still running'); },
    () => { calls.push('quit'); fixture.quit(0); },
    () => calls.push('error'),
  );
  await shutdown.restartAndInstall(updater);
  assert.deepEqual(calls, ['error', 'quit']);
  assert.equal(updater.autoInstallOnAppQuit, false);
});

test('a plain relaunch disarms an NSIS download that is still verifying when shutdown starts', async t => {
  const fixture = await nsisFixture(t);
  const [verifying, verified, stopping] = [Promise.withResolvers(), Promise.withResolvers(), Promise.withResolvers()];
  fixture.updater.verifyUpdateCodeSignature = async () => { verifying.resolve(); await verified.promise; return null; };
  const check = fixture.updates.check('startup');
  await verifying.promise;
  assert.equal(fixture.updates.staged, undefined);
  const shutdown = createShutdown(async () => { await stopping.promise; }, () => fixture.quit?.(0), assert.fail, {
    staged: () => fixture.updates.staged, report() {}, flush: async () => {},
  }, prepareInstallUnlessRelaunching(() => true, () => fixture.updates));
  const quitting = shutdown.quit();
  verified.resolve();
  await check;
  stopping.resolve();
  await quitting;
  assert.equal(fixture.updater.autoInstallOnAppQuit, false);
  assert.ok(!fixture.calls.some(call => Array.isArray(call)), 'no installer launched');
});

test('normal quit records only the pinned installer, including late errors from the quit hook', async t => {
  const fixture = await nsisFixture(t);
  const { updates, updater, events } = fixture;
  await updates.check('startup');
  assert.equal((await updates.prepareInstall()).status, 'ready');
  const shutdown = createShutdown(async () => {}, () => {
    assert.deepEqual(events.at(-1), { type: 'install_started', mode: 'quit', target: '1.2.3' });
    fixture.quit(0);
    updater.emit('error', new Error('ENOSPC /Users/alice'));
  }, assert.fail, { staged: () => updates.staged, report: e => events.push(e), flush: async () => {} });
  await shutdown.quit();
  await shutdown.quit();
  assert.deepEqual(events.filter(e => e.type.startsWith('install_')), [
    { type: 'install_started', target: '1.2.3', mode: 'quit' },
    { type: 'install_finished', target: '1.2.3', mode: 'quit', outcome: 'failure', error_category: 'disk' },
  ]);
});

async function simulate({ report, mode, error, packaged = true, platform = 'linux', env = { APPIMAGE: '/tmp/OpenTV' },
  click = false, manual = false, available = true, signed = true, choice = 'open', accept = true, failure, version = '1.2.3', userData }) {
  const calls = [];
  const nativeMacUpdater = new EventEmitter();
  const updater = Object.assign(new EventEmitter(), {
    logger: { info() {}, warn() {}, error() {} },
    setFeedURL(url) { assert.equal(url, stable); },
    autoDownload: true,
    autoInstallOnAppQuit: true,
    async downloadUpdate() {
      calls.push('download');
      if (mode) this.logger.info('Differential download: https://invalid.test?user=private');
      if (mode === 'fallback') this.logger.error('Cannot download differentially, fallback to full download: private');
      if (failure === 'download') throw error ?? new Error('offline');
      this.emit('update-downloaded');
      if (platform === 'darwin') {
        if (failure === 'native') throw new Error('invalid signature');
      }
      return ['installer'];
    },
    async checkForUpdates() {
      calls.push('check');
      if (failure === 'disabled') return null;
      if (failure === 'check') {
        this.emit('error', new Error('404'));
        throw error ?? new Error('404');
      }
      return {
        isUpdateAvailable: available,
        updateInfo: { version, releaseUrl: 'https://example.invalid/download' },
        downloadPromise: available && this.autoDownload ? this.downloadUpdate() : null,
      };
    },
    quitAndInstall(silent, relaunch) {
      assert.equal(silent, true);
      assert.equal(relaunch, true);
      calls.push('install');
      if (failure === 'install') throw new Error('install failed');
      if (failure === 'async') setImmediate(() => this.emit('error', new Error('install failed')));
      if (failure === 'both') {
        this.emit('error', new Error('install failed'));
        throw new Error('install failed');
      }
    },
  });
  const shutdown = createShutdown(
    async () => {
      calls.push('shutdown');
      await new Promise(resolve => setImmediate(resolve));
      if (failure === 'stop') throw new Error('sidecar not stopped');
      calls.push('stopped');
    },
    () => calls.push('quit'),
    () => calls.push('show error'),
    report && { report, staged: () => updates.staged, flush: async () => {} },
  );
  const updates = createDesktopUpdates({
    packaged, platform, env, userData, nativeMacUpdater, report,
    showReady(v, restart, shown, failed) {
      if (failure === 'notification') return failed();
      shown();
      calls.push('ready ' + v);
      if (click) { restart(); restart(); }
    },
    notify: async notice => { calls.push('notice ' + notice); },
    signed: async () => signed,
    load: async () => { calls.push('load'); return updater; },
    promptRelease: async (v, shown) => { shown(); calls.push('prompt ' + v); return choice; },
    openExternal: async url => { calls.push(url); if (failure === 'open') throw error; },
    confirmRestart: async (v, shown) => { shown(); calls.push('confirm ' + v); return accept; },
    restartAndInstall: shutdown.restartAndInstall,
  });
  await updates.check(manual ? 'manual' : 'startup');
  await new Promise(resolve => setImmediate(resolve));
  if (calls.includes('check')) {
    const automatic = platform === 'darwin' || (platform === 'win32' && !env.PORTABLE_EXECUTABLE_FILE);
    assert.equal(updater.autoDownload, automatic);
    assert.equal(updater.autoInstallOnAppQuit, platform === 'win32' && automatic && Boolean(updates.staged) && !calls.includes('show error'));
  }
  return calls;
}

test('update telemetry distinguishes differential, full fallback, choices and install failures', async t => {
  const userData = await mkdtemp(path.join(os.tmpdir(), 'opentv-events-'));
  t.after(() => rm(userData, { recursive: true, force: true }));
  const events = async options => {
    const list = [];
    await simulate({ userData, platform: 'darwin', report: event => list.push(event), ...options });
    assert.doesNotMatch(JSON.stringify(list), /private|https:|alice|@|installer/);
    return list;
  };
  for (const mode of [undefined, 'delta', 'fallback']) {
    const list = await events({ mode, click: true });
    assert.deepEqual(list.map(e => e.type), [
      'check_started', 'check_finished', 'download_finished', 'prompt_shown', 'prompt_choice', 'install_started',
    ]);
    assert.equal(list[1].outcome, 'available');
    assert.equal(list[2].outcome, 'success');
    assert.ok(Number.isInteger(list[2].duration_ms) && list[2].duration_ms >= 0);
    assert.equal(list[2].differential, mode === 'delta');
    assert.equal(list[3].prompt, 'notification');
    assert.equal(list[5].mode, 'restart');
    assert.equal(list[4].choice, 'restart_install');
    assert.equal(list[5].target, '1.2.3');
  }
  assert.equal((await events({ manual: true, accept: false })).at(-1).choice, 'later');
  assert.equal((await events({ failure: 'native' })).at(-1).error_category, 'signature');
  assert.equal((await events({ failure: 'notification' })).at(-1).type, 'prompt_failed');
  for (const failure of ['install', 'async', 'both', 'stop']) {
    const list = await events({ failure, manual: true });
    assert.deepEqual(list.filter(e => e.type === 'install_finished'), [
      { type: 'install_finished', mode: 'restart', target: '1.2.3', outcome: 'failure', error_category: 'other' },
    ]);
    assert.equal(list.some(e => e.type === 'install_started'), failure !== 'stop');
  }
  for (const [choice, expected] of [['open', 'open_download'], ['later', 'later'], ['skip', 'skip_version']]) {
    const list = await events({ platform: 'linux', choice, manual: true });
    assert.deepEqual(list.map(e => e.type), ['check_started', 'check_finished', 'prompt_shown', 'prompt_choice']);
    assert.equal(list[0].trigger, 'manual');
    assert.equal(list.at(-1).choice, expected);
  }
  assert.equal((await events({ platform: 'linux' })).length, 2, 'skipped prompts have no exposure or choice');
  const open = await events({ platform: 'linux', manual: true, failure: 'open', error: new Error('/Users/alice') });
  assert.equal(open.at(-1).type, 'prompt_failed');
  assert.equal(open.at(-1).action, 'open');
  for (const [code, category] of [
    ['ECONNRESET', 'network'], ['ERR_CHECKSUM_MISMATCH', 'checksum'], ['ERR_UPDATER_INVALID_SIGNATURE', 'signature'],
    ['ENOSPC', 'disk'], ['UNKNOWN', 'other'],
  ]) {
    const error = Object.assign(new Error('alice@example.invalid /Users/alice https://invalid.test?private'), { code });
    for (const failure of ['check', 'download']) {
      const list = await events({ failure, error });
      assert.equal(list.length, failure === 'check' ? 2 : 3);
      assert.equal(list.at(-1).type, failure + '_finished');
      assert.equal(list.at(-1).outcome, 'failure');
      assert.equal(list.at(-1).error_category, category);
    }
  }
});

test('the ready notice hides for a day after Later, returns on schedule or relaunch and counts one exposure per period', () => {
  const hour = 60 * 60 * 1000;
  let now = 0;
  const timers = [];
  const sent = [];
  const reports = [];
  const options = {
    send: state => sent.push(state), report: event => reports.push(event), now: () => now,
    setTimer(run, ms) { const timer = { run, at: now + ms }; timers.push(timer); return timer; },
    clearTimer(timer) { if (timers.includes(timer)) timers.splice(timers.indexOf(timer), 1); },
  };
  const banner = createUpdateBanner(options);
  banner.sync(undefined);
  assert.deepEqual(sent, []);
  assert.equal(banner.state(), null);
  banner.sync('0.1.3');
  banner.sync('0.1.3');
  assert.deepEqual(sent, [{ version: '0.1.3', dismissed: false }]);
  for (const version of ['0.1.3', '0.1.3', '0.1.2']) banner.shown(version);
  assert.deepEqual(reports, [{ type: 'prompt_shown', target: '0.1.3', prompt: 'banner' }]);

  banner.later('0.1.2');
  banner.later('0.1.3');
  banner.later('0.1.3');
  banner.shown('0.1.3');
  assert.deepEqual(sent.at(-1), { version: '0.1.3', dismissed: true });
  assert.deepEqual(reports.slice(1), [{ type: 'prompt_choice', target: '0.1.3', prompt: 'banner', choice: 'later' }]);
  assert.deepEqual(timers.map(timer => timer.at), [24 * hour]);
  now = 23 * hour;
  banner.refresh();
  assert.equal(banner.state().dismissed, true);
  assert.equal(timers.length, 1);
  now = 24 * hour;
  timers[0].run();
  assert.deepEqual(sent.at(-1), { version: '0.1.3', dismissed: false });
  assert.equal(timers.length, 0);
  banner.shown('0.1.3');
  assert.equal(reports.filter(event => event.type === 'prompt_shown').length, 2);

  // A sleeping Mac pauses timers. Focus or resume refreshes against the clock.
  banner.later('0.1.3');
  now += 30 * hour;
  banner.refresh();
  assert.deepEqual(sent.at(-1), { version: '0.1.3', dismissed: false });

  // A clock set back by 30 days keeps the timer within one snooze period
  // instead of overflowing setTimeout into a 1 ms loop.
  banner.later('0.1.3');
  now -= 30 * 24 * hour;
  banner.refresh();
  assert.equal(banner.state().dismissed, true);
  assert.deepEqual(timers.map(timer => timer.at - now), [24 * hour]);
  timers[0].run();
  assert.deepEqual(timers.map(timer => timer.at - now), [24 * hour]);
  now += 31 * 24 * hour;
  banner.refresh();
  assert.deepEqual(sent.at(-1), { version: '0.1.3', dismissed: false });
  assert.equal(timers.length, 0);

  // Later never hides a different staged version.
  banner.later('0.1.3');
  banner.sync('0.1.4');
  assert.deepEqual(sent.at(-1), { version: '0.1.4', dismissed: false });
  assert.equal(timers.length, 0);
  assert.equal(banner.restart('0.1.3', 'banner'), false);
  assert.equal(banner.restart('0.1.4', 'settings'), true);
  assert.deepEqual(reports.at(-1), { type: 'prompt_choice', target: '0.1.4', prompt: 'settings', choice: 'restart_install' });

  // Withdrawal, replacement, failed verification and minimum versions all sync undefined.
  banner.later('0.1.4');
  banner.sync(undefined);
  assert.equal(sent.at(-1), null);
  assert.equal(timers.length, 0);
  banner.shown('0.1.4');
  banner.later('0.1.4');
  assert.equal(banner.restart('0.1.4', 'banner'), false);

  // Later lasts only for this launch.
  const relaunched = [];
  createUpdateBanner({ ...options, send: state => relaunched.push(state) }).sync('0.1.4');
  assert.deepEqual(relaunched, [{ version: '0.1.4', dismissed: false }]);
});

test('each version shows the ready notice at most three times across launches', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'opentv-reminders-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = path.join(dir, 'update-reminders.json');
  let now = 0;
  const timers = [];
  const reports = [];
  const launch = () => {
    const sent = [];
    const banner = createUpdateBanner({
      send: state => sent.push(state), report: event => reports.push(event), store, now: () => now,
      setTimer(run, ms) { const timer = { run, at: now + ms }; timers.push(timer); return timer; },
      clearTimer(timer) { if (timers.includes(timer)) timers.splice(timers.indexOf(timer), 1); },
    });
    banner.sync('0.1.3');
    return { banner, sent };
  };
  const first = launch();
  first.banner.shown('0.1.3');
  first.banner.later('0.1.3');
  now += 25 * 60 * 60 * 1000;
  first.banner.refresh();
  first.banner.shown('0.1.3');
  assert.deepEqual(JSON.parse(await readFile(store, 'utf8')), { version: '0.1.3', count: 2 });

  // The third exposure, after a relaunch, stays until the user acts on it.
  const second = launch();
  assert.deepEqual(second.sent, [{ version: '0.1.3', dismissed: false }]);
  second.banner.shown('0.1.3');
  second.banner.refresh();
  assert.deepEqual(second.banner.state(), { version: '0.1.3', dismissed: false });
  second.banner.later('0.1.3');
  timers.length = 0;
  now += 48 * 60 * 60 * 1000;
  second.banner.refresh();
  assert.deepEqual(second.sent.at(-1), { version: '0.1.3', dismissed: true });
  assert.equal(timers.length, 0);
  assert.equal(second.banner.restart('0.1.3', 'settings'), true, 'Settings keeps the restart');

  const third = launch();
  assert.deepEqual(third.sent, [{ version: '0.1.3', dismissed: true }]);
  third.banner.shown('0.1.3');
  assert.equal(reports.filter(event => event.type === 'prompt_shown').length, 3);
  // A newer staged version starts a new count. A corrupt store never blocks it.
  third.banner.sync('0.1.4');
  assert.deepEqual(third.sent.at(-1), { version: '0.1.4', dismissed: false });
  await writeFile(store, '{');
  assert.deepEqual(launch().sent, [{ version: '0.1.3', dismissed: false }]);
});

test('skip dev, unsigned macOS and unpacked Linux', async () => {
  for (const options of [{ packaged: false }, { platform: 'darwin', signed: false },
    { env: {} }]) {
    assert.deepEqual(await simulate(options), []);
  }
});

for (const platform of ['linux', 'win32']) {
  test(`portable ${platform} only prompts, never downloads or installs, and remembers a skipped version`, async t => {
    const userData = await mkdtemp(path.join(os.tmpdir(), 'opentv-updates-'));
    t.after(() => rm(userData, { recursive: true, force: true }));
    const options = { platform, userData, env: { APPIMAGE: 'app', PORTABLE_EXECUTABLE_FILE: 'app.exe' } };
    const checked = ['load', 'check'];
    const prompt = [...checked, 'prompt 1.2.3'];
    const installer = platform === 'win32' ? 'OpenDesign-TV-win-x64-setup.exe' : 'OpenDesign-TV-linux-x86_64.AppImage';
    assert.deepEqual(await simulate(options), [...prompt, stable + 'latest/' + installer]);
    assert.deepEqual(await simulate({ ...options, choice: 'later' }), prompt);
    assert.deepEqual(await simulate({ ...options, choice: 'skip' }), prompt);
    assert.deepEqual(await simulate(options), checked);
    assert.deepEqual(await simulate({ ...options, manual: true }), [...prompt, stable + 'latest/' + installer]);
    assert.deepEqual(await simulate(options), checked);
    assert.deepEqual(await simulate({ ...options, choice: 'later', version: '1.2.4' }),
      [...checked, 'prompt 1.2.4']);
  });
}

for (const platform of ['darwin', 'win32']) {
  test(`${platform} stages silently, restarts only on click and still offers manual restart`, async () => {
    const options = { platform };
    const ready = ['load', 'check', 'download', 'ready 1.2.3'];
    assert.deepEqual(await simulate(options), ready);
    assert.deepEqual(await simulate({ ...options, click: true }), [...ready, 'shutdown', 'stopped', 'install']);
    assert.deepEqual(await simulate({ ...options, manual: true, accept: false }),
      ['load', 'check', 'download', 'confirm 1.2.3']);
    assert.deepEqual(await simulate({ ...options, manual: true }),
      ['load', 'check', 'download', 'confirm 1.2.3', 'shutdown', 'stopped', 'install']);
  });
}

test('signed Mac waits for ZIP download and sidecar shutdown before restart', async () => {
  const options = { platform: 'darwin', manual: true };
  assert.deepEqual(await simulate({ ...options, failure: 'native' }), ['load', 'check', 'download', 'notice download']);
  const ready = ['load', 'check', 'download', 'confirm 1.2.3'];
  assert.deepEqual(await simulate(options), [...ready, 'shutdown', 'stopped', 'install']);
  assert.deepEqual(await simulate({ ...options, accept: false }), ready);
  assert.deepEqual(await simulate({ ...options, failure: 'stop' }), [...ready, 'shutdown', 'show error', 'quit']);
  for (const failure of ['install', 'async', 'both']) {
    assert.deepEqual(await simulate({ ...options, failure }),
      [...ready, 'shutdown', 'stopped', 'install', 'show error', 'quit']);
  }
});

test('manual checks report the result and keep the signed Mac download and restart flow', async () => {
  const mac = { platform: 'darwin', manual: true };
  assert.deepEqual(await simulate(mac),
    ['load', 'check', 'download', 'confirm 1.2.3', 'shutdown', 'stopped', 'install']);
  assert.deepEqual(await simulate({ ...mac, failure: 'download' }), ['load', 'check', 'download', 'notice download']);
  assert.deepEqual(await simulate({ ...mac, signed: false }), ['notice unsupported']);
  assert.deepEqual(await simulate({ ...mac, packaged: false }), ['notice development']);
  for (const platform of ['darwin', 'win32', 'linux']) {
    assert.deepEqual(await simulate({ platform, available: false }), ['load', 'check']);
    assert.deepEqual(await simulate({ platform, manual: true, available: false }), ['load', 'check', 'notice current']);
    for (const failure of ['check', 'disabled']) {
      assert.deepEqual(await simulate({ platform, manual: true, failure }), ['load', 'check', 'notice failed']);
    }
  }
});

test('manual clicks join a pending check, including startup, and allow retry after the dialog', async () => {
  const calls = [];
  const result = Promise.withResolvers();
  const dialog = Promise.withResolvers();
  const updater = Object.assign(new EventEmitter(), {
    checkForUpdates() {
      calls.push('check');
      return result.promise;
    },
  });
  const updates = createDesktopUpdates({
    platform: 'win32', env: {}, packaged: true,
    load: async () => updater,
    notify: async notice => { calls.push(notice); await dialog.promise; },
  });
  const startup = updates.check('startup');
  assert.equal(updates.manual, false);
  assert.equal(updates.check('manual'), startup);
  assert.equal(updates.manual, true);
  result.resolve({ isUpdateAvailable: false });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls, ['check', 'current']);
  assert.equal(updates.check('manual'), startup);
  dialog.resolve();
  await startup;
  assert.equal(updates.manual, false);
  await updates.check('manual');
  assert.equal(updater.listenerCount('error'), 1);
  assert.deepEqual(calls, ['check', 'current', 'check', 'current']);
});

test('only packaged releases check at launch, every four hours and 30 seconds after resume', async t => {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
  const monitor = new EventEmitter();
  const interval = 4 * 60 * 60 * 1000;
  const flush = () => new Promise(resolve => setImmediate(resolve));
  const calls = [];
  const events = [];
  const pending = Promise.withResolvers();
  const updater = Object.assign(new EventEmitter(), {
    async checkForUpdates() {
      calls.push('check');
      if (calls.length === 1) return pending.promise;
      throw new Error('offline');
    },
  });
  const options = {
    report: event => events.push(event),
    packaged: true, platform: 'win32', env: {},
    load: async () => updater,
    notify: async notice => { calls.push(notice); },
  };
  for (const disabled of [{ channel: 'none' }, { packaged: false }]) {
    const updates = createDesktopUpdates({ ...options, ...disabled });
    const stop = updates.start(monitor);
    assert.equal(monitor.listenerCount('resume'), 0);
    t.mock.timers.tick(interval);
    await flush();
    assert.deepEqual(calls, []);
    await updates.check('manual');
    assert.deepEqual(calls.splice(0), ['development']);
    stop();
  }
  const updates = createDesktopUpdates(options);
  const stop = updates.start(monitor);
  t.mock.timers.tick(11_999);
  await flush();
  assert.deepEqual(calls, []);
  t.mock.timers.tick(1);
  await flush();
  assert.deepEqual(calls, ['check']);
  t.mock.timers.tick(interval - 12_000);
  monitor.emit('resume');
  t.mock.timers.tick(30_000);
  const manual = updates.check('manual');
  pending.resolve({ isUpdateAvailable: false });
  await manual;
  assert.deepEqual(calls, ['check', 'current']);
  t.mock.timers.tick(interval - 30_001);
  await flush();
  assert.equal(calls.length, 2);
  t.mock.timers.tick(1);
  await flush();
  assert.deepEqual(calls, ['check', 'current', 'check']);
  monitor.emit('resume');
  t.mock.timers.tick(29_999);
  await flush();
  assert.equal(calls.length, 3);
  t.mock.timers.tick(1);
  await flush();
  assert.deepEqual(calls, ['check', 'current', 'check', 'check']);
  monitor.emit('resume');
  stop();
  assert.equal(monitor.listenerCount('resume'), 0);
  t.mock.timers.tick(interval);
  await flush();
  assert.equal(calls.length, 4);
  assert.deepEqual(events.map(e => [e.type, e.trigger, e.outcome]), [
    ['check_started', 'startup', undefined], ['check_finished', 'startup', 'current'],
    ['check_started', 'scheduled', undefined], ['check_finished', 'scheduled', 'failure'],
    ['check_started', 'scheduled', undefined], ['check_finished', 'scheduled', 'failure'],
  ]);
});

test('later checks replace superseded Mac and NSIS downloads and announce new AppImages', async t => {
  const userData = await mkdtemp(path.join(os.tmpdir(), 'opentv-recheck-'));
  t.after(() => rm(userData, { recursive: true, force: true }));
  for (const platform of ['darwin', 'win32', 'linux']) {
    const prompts = [];
    const downloads = [];
    const nativeMacUpdater = new EventEmitter();
    let version = '1.2.3';
    const updater = Object.assign(new EventEmitter(), {
      async checkForUpdates() {
        return {
          isUpdateAvailable: true, updateInfo: { version },
          downloadPromise: this.autoDownload ? this.downloadUpdate() : null,
        };
      },
      async downloadUpdate() {
        downloads.push(version);
        this.emit('update-downloaded');
        nativeMacUpdater.emit('update-downloaded');
        return ['installer'];
      },
    });
    const updates = createDesktopUpdates({
      packaged: true, platform, env: { APPIMAGE: 'app' }, userData,
      signed: async () => true, load: async () => updater,
      nativeMacUpdater,
      showReady: v => prompts.push(v),
      confirmRestart: async v => { prompts.push('manual ' + v); return false; },
      promptRelease: async v => { prompts.push(v); return 'later'; },
      notify: assert.fail,
    });
    await updates.check('startup');
    await updates.check('scheduled');
    assert.deepEqual(prompts, ['1.2.3']);
    await updates.check('manual');
    const manual = platform === 'linux' ? '1.2.3' : 'manual 1.2.3';
    assert.deepEqual(prompts, ['1.2.3', manual]);
    version = '1.2.4';
    await updates.check('scheduled');
    await updates.check('scheduled');
    await updates.check('manual');
    assert.deepEqual(prompts, platform === 'linux'
      ? ['1.2.3', manual, '1.2.4', '1.2.4']
      : ['1.2.3', manual, '1.2.4', 'manual 1.2.4']);
    assert.deepEqual(downloads, platform === 'linux' ? [] : ['1.2.3', '1.2.4']);
  }
});

// Execute both entry points against the same in-memory Electron channels.
describe('desktop update entry points', () => {
  testDesktopPolicy(desktopFixture);
  async function desktopFixture(t, platform, zh, notification, env = {}, locale = 'system', startup = {}) {
    const { readiness = [], responses = [], channel = 'stable', testApi = false } = startup;
    const handlers = new Map();
    const dialogs = [];
    const actions = [];
    const healthEvents = [];
    const launches = [];
    const splashes = [];
    const proxyCalls = [];
    const electronReady = Promise.withResolvers();
    let starts = 0;
    const navigations = [], pages = [];
    const errors = [];
    let window;
    let updates;
    let menuCount = 0;
    let activate;
    let toast;
    let sidecarDir, sidecarDiagnostics;
    const ipcRenderer = new EventEmitter();
    const defaultSession = {
      async resolveProxy(url) { proxyCalls.push(url); return 'DIRECT'; },
      setDevicePermissionHandler() {}, setPermissionRequestHandler() {}, setPermissionCheckHandler(fn) { this.check = fn; },
    };
    const sender = Object.assign(new EventEmitter(), {
      session: defaultSession,
      mainFrame: { url: 'http://localhost/projects/one' },
      getURL() { return this.mainFrame.url; },
      async executeJavaScript(code) {
        if (code.includes('home-view')) return true;
        actions.push('save');
        return true;
      },
      setWindowOpenHandler() {}, setVisualZoomLevelLimits() {},
      send(channel, value) { ipcRenderer.emit(channel, {}, value); },
    });
    const event = { sender, senderFrame: sender.mainFrame };
    ipcRenderer.invoke = async (channel, ...args) => handlers.get(channel)(event, ...args);
    let bridge;
    let menu;
    const previousHome = startup.previousHome;
    const home = previousHome ?? await mkdtemp(path.join(os.tmpdir(), 'opentv-startup-'));
    if (!previousHome) t.after(() => rm(home, { recursive: true, force: true }));
    const config = path.join(home, 'config.json');
    await writeFile(config, JSON.stringify({ settings: { locale } }));
    env = { ...env, OPENTV_CONFIG_PATH: config };
    const appData = path.join(home, 'appData');
    const paths = new Map([['appData', appData], ['home', home]]);
    const profileName = channel === 'test' || testApi ? 'OpenTV Test' : 'OpenTV';
    const profile = path.join(appData, profileName);
    // Exercise both a fresh profile and an upgrade missing Crashpad and logs.
    if (platform === 'win32') {
      await mkdir(profile, { recursive: true });
      await writeFile(path.join(profile, 'Preferences'), 'existing');
    }
    const names = [];
    const exited = new Error('mock process exit');
    const lockRequests = [];
    const electron = {
      session: { defaultSession },
      app: Object.assign(new EventEmitter(), {
        isPackaged: true,
        commandLine: { appendSwitch(name, value) {
          assert.deepEqual([name, value], ['ignore-connections-limit', '127.0.0.1,localhost']);
        } },
        getGPUInfo: async () => ({}), getGPUFeatureStatus: () => ({}),
        requestSingleInstanceLock(data) {
          lockRequests.push(data);
          assert.equal(paths.get('userData'), profile);
          assert.equal(paths.get('sessionData'), profile);
          assert.equal(paths.get('crashDumps'), path.join(profile, 'Crashpad'));
          assert.equal(paths.get('logs'), platform === 'darwin'
            ? path.join(home, 'Library', 'Logs', profileName) : path.join(profile, 'logs'));
          return startup.lock ?? true;
        },
        relaunch() { actions.push('relaunch'); }, exit() { actions.push('exit'); },
        quit() {
          let cancelled = false;
          this.emit('before-quit', { preventDefault() { cancelled = true; } });
          if (!cancelled) {
            actions.push('quit');
            startup.quit?.resolve();
          }
        },
        getLocale: () => zh ? 'zh-CN' : 'en-US', getVersion: () => '0.1.0',
        getPath(key) { assert.ok(paths.has(key), key); return paths.get(key); },
        setPath(key, value) {
          assert.ok(statSync(value).isDirectory(), key);
          paths.set(key, value);
        },
        setName(name) { names.push(name); },
        setAppUserModelId(id) {
          assert.equal(id, profileName === 'OpenTV Test' ? 'io.opentv.desktop.candidate' : 'io.opentv.desktop');
        },
        async getApplicationInfoForProtocol() {
          if (startup.protocol === false) throw new Error('not registered');
          return { path: 'C:\\Open TV\\OpenTV.exe' };
        },
        isDefaultProtocolClient(scheme, exe, args) {
          assert.equal(platform, 'win32');
          assert.equal(scheme, profileName === 'OpenTV Test' ? 'opentv-update-candidate' : 'opentv-update');
          assert.equal(exe, 'C:\\Open TV\\OpenTV.exe');
          assert.deepEqual([...args], ['--']);
          return startup.protocol ?? true;
        },
        isReady: () => true, whenReady: () => electronReady.promise,
      }),
      BrowserWindow: class extends EventEmitter {
        static getFocusedWindow() { return null; }
        webContents = sender;
        constructor(options) {
          super();
          this.visible = options.show !== false;
          if (options.modal) {
            this.webContents = Object.assign(new EventEmitter(), { setWindowOpenHandler() {} });
            pages.push(this);
          } else {
            assert.equal(options.show, true);
            assert.equal(options.webPreferences.v8CacheOptions, 'bypassHeatCheck');
            window = this;
          }
        }
        destroy() { this.destroyed = true; this.emit('closed'); }
        hide() { this.visible = false; actions.push('hide'); }
        setEnabled(enabled) { this.enabled = enabled; }
        show() { this.visible = true; }
        isVisible() { return this.visible; }
        isDestroyed() { return this.destroyed === true; }
        isMinimized() { return false; }
        focus() { if (platform === 'win32') actions.push('focus'); }
        close() {
          let cancelled = false;
          this.emit('close', { preventDefault() { cancelled = true; } });
          if (cancelled) return;
          startup.load?.reject(new Error('ERR_ABORTED'));
          setImmediate(() => {
            this.destroyed = true;
            this.emit('closed');
          });
        }
        async loadURL(url) {
          if (pages.includes(this)) { this.url = url; return; }
          if (url.startsWith('data:text/html')) {
            splashes.push(url);
            await startup.splash?.promise;
            return;
          }
          navigations.push(url);
          await startup.load?.promise;
          this.url = url;
          if (url.endsWith('/projects/x/canvas')) throw new Error('ERR_ABORTED');
        }
      },
      crashReporter: { start(options) { electron.crashOptions = options; } },
      autoUpdater: Object.assign(new EventEmitter(), { checkForUpdates() { this.emit('update-downloaded'); } }),
      Notification: class extends EventEmitter {
        static handleActivation(callback) { activate = callback; }
        constructor(options) {
          super();
          Object.assign(this, options, { id: toastId });
          toast = this;
        }
        static isSupported() { return notification !== 'unsupported'; }
        show() {
          actions.push('notify');
          if (notification !== 'silent') this.emit(notification, {}, startup.notificationError);
        }
      },
      nativeTheme: {}, powerMonitor: new EventEmitter(),
      Menu: { buildFromTemplate: items => items, setApplicationMenu(items) { menu = items; menuCount++; } },
      shell: { async openExternal(url) { actions.push(url); } },
      dialog: {
        showErrorBox(_title, message) { actions.push('error'); errors.push(message); },
        async showMessageBox(win, options = win) {
          dialogs.push(options);
          if (options.detail?.includes('Incident ID')) return { response: startup.incidentResponse ?? 0 };
          const response = responses.shift() ?? startup.response;
          if (response !== undefined) return { response: response === 'escape' ? options.cancelId : response };
          return { response: options.type === 'warning' && options.message.startsWith('Update to ') ? 0 : 1 };
        },
        async showOpenDialog(_win, options) { dialogs.push(options); return { canceled: true }; },
      },
      ipcMain: { handle: (channel, handler) => handlers.set(channel, handler) },
      ipcRenderer,
      contextBridge: { exposeInMainWorld(name, value) { if (name === '__OPENTV_DESKTOP__') bridge = value; } },
    };
    const result = Promise.withResolvers();
    let checks = 0;
    const updater = Object.assign(new EventEmitter(), {
      checkForUpdates() { checks++; return result.promise; },
      quitAndInstall() { actions.push('restart'); },
    });
    const mocks = {
      electron, './permissionGuide.ts': startup.guide,
      // The real module snapshots the build host's OPENTV_API_ENV on import.
      '../../shared/api-environment.ts': {
        API_ENV: testApi ? 'test' : 'prod',
        desktopEnvironment: testApi ? { candidate: { home, velaHome: home, saveSelection: next => actions.push('select ' + next) } } : undefined,
      },
      './updatePolicy.ts': { updateReadiness: async () => readiness.shift() ?? 'idle' },
      './desktopTracking.ts': { createDesktopTracker: () => ({
        isActive: () => true, flush: async timeout => { actions.push(`flush:${timeout}`); },
        capture: (event, facts) => (event === 'desktop_startup' ? launches : healthEvents).push({ event, ...facts }),
      }) },
      './updateTracking.ts': startup.tracking
        ? { then: resolve => startup.tracking.promise.then(resolve) }
        : { createUpdateTracking: () => ({ report() {}, flush() {} }) },
      './sidecar.ts': { DesktopSidecarManager: class {
        constructor(options) {
          this.runtimeConfig = startup.config;
          sidecarDir = options.projectsDir;
          sidecarDiagnostics = options.diagnostics;
          this.resolveProxy = options.resolveProxy;
        }
        async stop() {
          actions.push('stop');
          startup.sidecar?.reject(new Error('Stopped before healthy'));
          startup.load?.reject(new Error('Connection closed'));
          await startup.stopping?.promise;
        }
        async archive() { return undefined; }
        refreshProjects() {}
        async healthy() { return true; }
        isRunning() { return startup.exited !== true || starts > 1; }
        async start() {
          starts++;
          void this.resolveProxy('https://example.invalid/');
          if (starts === 1 && startup.sidecar) return startup.sidecar.promise;
          return { appUrl: 'http://localhost', managed: true };
        }
      } },
      './updates.ts': {
        createShutdown,
        createDesktopUpdates: options => updates = createDesktopUpdates({
          ...options, platform, env: { APPIMAGE: 'app' }, signed: async () => true, load: async () => updater,
        }),
      },
    };
    const runtime = Object.assign(new EventEmitter(), {
      platform, versions: {}, env, argv: startup.argv ?? [], execPath: 'C:\\Open TV\\OpenTV.exe',
      exit(code) { assert.equal(code, 0); throw exited; },
    });
    const rethrows = [];
    for (const entry of ['preload', 'observability', 'permissionGuide', 'main']) {
      const url = new URL('../src/' + entry + '.ts', import.meta.url);
      const require = createRequire(url);
      const { code } = transformSync(await readFile(url, 'utf8'), {
        loader: 'ts', format: 'cjs', platform: 'node', supported: { 'dynamic-import': false },
        define: { 'import.meta.url': JSON.stringify(url.href), __OPENTV_TEST_BUILD__: 'false', __OPENTV_UPDATE_CHANNEL__: JSON.stringify(channel) },
      });
      try {
        const module = {};
        runInNewContext(code, {
          module, require: id => mocks[id] ?? require(id), process: runtime, URL, setTimeout,
          setImmediate: entry === 'observability' ? callback => rethrows.push(callback) : setImmediate,
          ...entry === 'permissionGuide' && { setInterval, clearInterval, clearTimeout },
        });
        mocks['./' + entry + '.ts'] ??= module.exports;
      } catch (error) {
        if (error !== exited) throw error;
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(window, undefined);
        assert.equal(sidecarDir, undefined);
        assert.equal(updates, undefined);
        assert.equal(checks, 0);
        assert.deepEqual(actions, ['quit']);
        assert.deepEqual(navigations, []);
        assert.equal(lockRequests.length, 1);
        return { forwarded: lockRequests[0] };
      }
    }
    t.after(() => electron.app.emit('will-quit'));
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(starts, 1);
    assert.deepEqual(proxyCalls, []);
    electronReady.resolve();
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(proxyCalls, ['https://example.invalid/']);
    assert.equal(splashes.length, 1);
    if (platform === 'win32') assert.equal(await readFile(path.join(profile, 'Preferences'), 'utf8'), 'existing');
    assert.deepEqual(names, platform === 'win32' ? ['OpenDesign TV'] : [profileName, 'OpenDesign TV']);
    return {
      launches, splashes, get starts() { return starts; },
      handlers, event, bridge, dialogs, result, updater, updates, actions, sidecarDir,
      home, electron, pages, sidecarDiagnostics, runtime, rethrows, logs: paths.get('logs'),
      app: electron.app, window, navigations, healthEvents, errors, marker: path.join(profile, 'desktop-session.json'),
      setSystemLocale(locale) { electron.app.getLocale = () => locale; },
      get menu() { return menu; }, get menuCount() { return menuCount; },
      get toast() { return toast; }, get activate() { return activate; },
      native: electron.autoUpdater, get checks() { return checks; }, guideModule: mocks['./permissionGuide.ts'],
    };
  }

  test('the splash follows the native locale before the workspace loads', async t => {
    for (const [locale, text] of [['en-US', 'Starting…'], ['zh-CN', '正在启动…'], ['ja-JP', '起動中…'], ['ko-KR', '시작 중…']]) {
      const { splashes } = await desktopFixture(t, 'linux', false, 'silent', {}, locale);
      assert.ok(decodeURIComponent(splashes[0]).includes(text));
    }
  });

  test('a splash crash and interrupted navigation share a single fatal startup path', async t => {
    const splash = Promise.withResolvers();
    const f = await desktopFixture(t, 'linux', false, 'silent', {}, 'system', { splash });
    f.window.webContents.emit('render-process-gone', {}, { reason: 'crashed', exitCode: 1 });
    splash.reject(new Error('ERR_ABORTED'));
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(f.navigations, []);
    assert.deepEqual(f.healthEvents.map(item => item.outcome), ['failure']);
    assert.deepEqual(f.actions, ['flush:1000', 'stop', 'quit']);
    assert.equal(f.dialogs.length, 1);
    assert.match(f.dialogs[0].detail, /Incident ID/);
  });

  test('the first home frame is measured once even if the update module is late', async t => {
    const tracking = Promise.withResolvers();
    const f = await desktopFixture(t, 'darwin', false, 'silent', {}, 'system', { tracking });
    assert.deepEqual(f.navigations, ['http://localhost/']);
    assert.deepEqual(f.launches.map(item => item.event), ['desktop_startup']);
    assert.ok(f.launches[0].home_interactive_ms >= f.launches[0].window_shown_ms);
    tracking.resolve({ createUpdateTracking: () => ({ report() {}, flush() {} }) });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(f.launches.length, 1);
  });

  for (const state of ['failed', 'exited', 'pending']) {
    test('Mac reopen after closing the splash shares or retries a ' + state + ' boot', async t => {
      const sidecar = Promise.withResolvers();
      const f = await desktopFixture(t, 'darwin', false, 'silent', {}, 'system', { sidecar, exited: state === 'exited' });
      const closed = once(f.window, 'closed');
      f.window.close();
      await closed;
      assert.deepEqual(f.actions, []);
      assert.deepEqual(f.dialogs, []);
      if (state === 'failed') sidecar.reject(new Error('first boot failed'));
      if (state === 'exited') sidecar.resolve({ appUrl: 'http://old', managed: true });
      await new Promise(resolve => setImmediate(resolve));
      f.app.emit('activate');
      if (state === 'pending') sidecar.resolve({ appUrl: 'http://localhost', managed: true });
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(f.starts, state === 'pending' ? 1 : 2);
      assert.deepEqual(f.navigations, ['http://localhost/']);
      assert.deepEqual(f.errors, []);
    });
  }

  test('local Crashpad starts before windows and diagnostic IPC rejects foreign frames and origins', async t => {
    const { electron, logs, handlers, event, bridge } = await desktopFixture(t, 'linux', false);
    assert.equal(electron.crashOptions.productName, 'OpenDesign TV');
    assert.equal(electron.crashOptions.uploadToServer, false);
    const record = handlers.get('opentv:renderer-error');
    const file = path.join(logs, 'renderer.log');
    await record({ ...event, senderFrame: {} }, 'route_boundary', {});
    const url = event.senderFrame.url;
    event.senderFrame.url = 'https://example.invalid';
    await record(event, 'window_error', {});
    await bridge.exportDiagnostics();
    event.senderFrame.url = url;
    await record(event, 'arbitrary', {});
    await assert.rejects(readFile(file), { code: 'ENOENT' });
    await bridge.rendererError('route_boundary', { name: 'TypeError', message: 'private' });
    const log = await readFile(file, 'utf8');
    assert.match(log, /route_boundary.*TypeError/);
    assert.doesNotMatch(log, /private/);
    electron.app.emit('child-process-gone', {}, { reason: 'crashed', type: 'GPU', exitCode: 9 });
    const marker = JSON.parse(await readFile(path.join(logs, 'crash-marker.json'), 'utf8'));
    assert.equal(marker.incidentId, electron.crashOptions.globalExtra['sentry[tags][incident_id]']);
    assert.equal(marker.role, 'gpu');
  });

  test('the next launch keeps a sidecar signal instead of replacing it with a generic unclean exit', async t => {
    const first = await desktopFixture(t, 'linux', false);
    first.electron.dialog.showMessageBox = async () => ({ response: 0 });
    first.sidecarDiagnostics.exited(null, 'SIGSEGV');
    const marker = path.join(first.logs, 'crash-marker.json');
    const original = JSON.parse(await readFile(marker, 'utf8'));
    assert.equal(original.role, 'sidecar');
    assert.equal(original.reason, 'SIGSEGV');
    // Simulate losing the shell before will-quit can mark the session inactive.
    await desktopFixture(t, 'linux', false, undefined, {}, 'system', { previousHome: first.home });
    assert.deepEqual(JSON.parse(await readFile(marker, 'utf8')), original);
  });

  test('known network noise is ignored and fatal exceptions rethrow only after removing the handler', async t => {
    const { runtime, rethrows, logs } = await desktopFixture(t, 'linux', false);
    runtime.emit('uncaughtException', new Error('setTypeOfService EINVAL'));
    assert.equal(rethrows.length, 0);
    assert.equal(runtime.listenerCount('uncaughtException'), 1);
    const fatal = new Error('private');
    runtime.emit('uncaughtException', fatal);
    assert.equal(runtime.listenerCount('uncaughtException'), 0);
    assert.equal(rethrows.length, 1);
    assert.throws(rethrows[0], error => error === fatal);
    const log = await readFile(path.join(logs, 'main.log'), 'utf8');
    assert.match(log, /uncaught_exception/);
    assert.doesNotMatch(log, /private|EINVAL/);
  });

  test('the guard owns runtime recovery and its offline ZIP uses the single crash marker and ID', async t => {
    const f = await desktopFixture(t, 'win32', false);
    const { electron, logs, event, window, pages } = f;
    window.emit('ready-to-show');
    const rendererGone = reason => {
      event.sender.emit('render-process-gone', {}, { reason, exitCode: 1 });
      electron.app.emit('render-process-gone', {}, event.sender, { reason, exitCode: 1 });
    };
    rendererGone('clean-exit');
    for (const reason of ['clean-exit', 'killed']) {
      electron.app.emit('child-process-gone', {}, { reason, type: 'GPU', exitCode: 1 });
    }
    const markerPath = path.join(logs, 'crash-marker.json');
    await assert.rejects(readFile(markerPath), { code: 'ENOENT' });
    for (const reason of ['crashed', 'killed', 'oom']) {
      assert.equal(pages.length, 0);
      rendererGone(reason);
      await new Promise(resolve => setImmediate(resolve));
    }
    assert.equal(f.navigations.length, 3);
    assert.deepEqual(f.dialogs, []);
    assert.equal(pages.length, 1);
    const marker = JSON.parse(await readFile(markerPath, 'utf8'));
    assert.equal(marker.role, 'renderer');
    assert.equal(marker.reason, 'oom');
    assert.equal(marker.incidentId, electron.crashOptions.globalExtra['sentry[tags][incident_id]']);
    assert.ok(decodeURIComponent(pages[0].url).includes(marker.incidentId));
    const filePath = path.join(f.home, 'recovery.zip');
    let saves = 0;
    electron.dialog.showSaveDialog = async (parent, options) => {
      assert.equal(parent, pages[0]);
      assert.equal(options.defaultPath, 'OpenDesign-TV-' + marker.incidentId + '.zip');
      saves++;
      return { filePath };
    };
    for (let i = 0; i < 2; i++) {
      pages[0].webContents.emit('will-navigate', {
        url: 'https://recovery.invalid/export', preventDefault() {},
      });
    }
    assert.equal(saves, 1);
    for (let i = 0; i < 100; i++) {
      const bytes = await readFile(filePath).catch(() => undefined);
      if (bytes?.length) {
        const zip = await JSZip.loadAsync(bytes);
        const manifest = JSON.parse(await zip.file('manifest.json').async('string'));
        assert.equal(manifest.incidentId, marker.incidentId);
        assert.ok(manifest.errors.includes('sidecar_unavailable'));
        assert.deepEqual(JSON.parse(await zip.file('crash-marker.json').async('string')), marker);
        assert.equal((await zip.file('logs/renderer.log').async('string')).trim().split('\n').length, 3);
        return;
      }
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.fail('no recovery ZIP');
  });

  test('external kills restore the route twice, then closing recovery dismisses the dead window without saving', async t => {
    const f = await desktopFixture(t, 'darwin', false);
    f.window.emit('ready-to-show');
    const killed = () => f.window.webContents.emit('render-process-gone', {}, { reason: 'killed', exitCode: 9 });
    for (let count = 1; count <= 3; count++) {
      killed();
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(f.navigations.length, Math.min(1 + count, 3));
      assert.equal(f.pages.length, count === 3 ? 1 : 0);
    }
    assert.deepEqual(f.navigations.slice(1), Array(2).fill('http://localhost/projects/one'));
    assert.match(decodeURIComponent(f.pages[0].url), /killed · /);
    const closed = once(f.window, 'closed');
    f.pages[0].close();
    await closed;
    assert.ok(f.window.isDestroyed());
    assert.deepEqual(f.dialogs, []);
    assert.deepEqual(f.actions, []);
  });

  test('permission guide restart saves the canvas once, then relaunches only after the sidecar stops', async t => {
    const [saving, stopping] = [Promise.withResolvers(), Promise.withResolvers()];
    const f = await desktopFixture(t, 'darwin', false, 'silent', {}, 'system', { stopping, responses: [0] });
    f.window.webContents.executeJavaScript = async () => false;
    assert.equal(await f.bridge.relaunchApp(), false); // A failed save the user chose to keep schedules no relaunch.
    f.window.webContents.executeJavaScript = () => (f.actions.push('save'), saving.promise);
    const restart = f.bridge.relaunchApp();
    assert.equal(await f.bridge.relaunchApp(), false);
    assert.deepEqual([f.dialogs.length, f.actions], [1, ['save']]);
    saving.resolve(true);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(f.actions, ['save', 'hide', 'stop']);
    stopping.resolve();
    assert.equal(await restart, true);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(f.actions, ['save', 'hide', 'stop', 'relaunch', 'quit']);
  });

  test('a failed sidecar stop still completes a permission relaunch and logs it', async t => {
    const stopping = Promise.withResolvers();
    const f = await desktopFixture(t, 'darwin', false, 'silent', {}, 'system', { stopping });
    stopping.reject(new Error('still running'));
    assert.equal(await f.bridge.relaunchApp(), true);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(f.actions, ['save', 'hide', 'stop', 'relaunch', 'quit']);
    assert.match(await readFile(path.join(f.logs, 'main.log'), 'utf8'), /relaunch_after_failed_sidecar_stop/);
  });

  test('an API environment switch relaunches only after the sidecar stops', async t => {
    for (const failed of [false, true]) {
      const stopping = Promise.withResolvers();
      const f = await desktopFixture(t, 'darwin', false, 'silent', {}, 'system', { channel: 'none', testApi: true, stopping, responses: [1] });
      if (failed) stopping.reject(new Error('still running'));
      else stopping.resolve();
      await f.handlers.get('opentv:switch-api-environment')(f.event, 'prod');
      await new Promise(resolve => setImmediate(resolve));
      assert.deepEqual(f.actions, failed ? ['save', 'hide', 'stop', 'quit'] : ['save', 'hide', 'stop', 'select prod', 'relaunch', 'quit']);
    }
  });

  // Opens the real guide module through main so its window is the trusted guide sender.
  async function openGuide(f) {
    await f.handlers.get('opentv:close-permission-guide')(f.event, false);
    const guide = Object.assign(new EventEmitter(), {
      webContents: { executeJavaScript: async () => true },
      setAlwaysOnTop() {}, setVisibleOnAllWorkspaces() {}, async loadURL() {}, showInactive() {},
      isDestroyed() { return this.destroyed === true; },
      close() { this.destroyed = true; f.actions.push('close guide'); this.emit('closed'); },
    });
    await f.guideModule.openPermissionGuideWindow({
      pane: 'screen', preloadPath: '/tmp/preload.cjs', openSettings: async () => {}, pollIntervalMs: 60_000,
      electronApi: { BrowserWindow: function () { return guide; }, screen: { getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 1440, height: 900 } }) },
        systemPreferences: { isTrustedAccessibilityClient: () => false, getMediaAccessStatus: () => 'not-determined' } },
    });
    return { sender: guide.webContents, senderFrame: { url: 'data:text/html' } };
  }

  test('a restart from the guide window closes it, saves the canvas and relaunches after the sidecar stops', async t => {
    const f = await desktopFixture(t, 'darwin', false, 'silent');
    const guideEvent = await openGuide(f);
    f.window.webContents.executeJavaScript = async () => (f.actions.push('save'), true);
    await f.handlers.get('opentv:relaunch-app')(guideEvent);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(f.actions, ['close guide', 'save', 'hide', 'stop', 'relaunch', 'quit']);
  });

  test('a guide restart after the editor window closed skips the canvas save and still stops the sidecar first', async t => {
    const f = await desktopFixture(t, 'darwin', false, 'silent');
    const guideEvent = await openGuide(f);
    f.window.webContents.executeJavaScript = async () => (f.actions.push('save'), true);
    f.window.destroy();
    await f.handlers.get('opentv:relaunch-app')(guideEvent);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(f.actions, ['close guide', 'stop', 'relaunch', 'quit']);
  });

  test('kills during an approved close or quit do not trigger recovery', async t => {
    for (const quit of [false, true]) {
      const stopping = Promise.withResolvers();
      const f = await desktopFixture(t, 'darwin', false, 'silent', {}, 'system', { stopping });
      f.window.emit('ready-to-show');
      if (quit) {
        f.app.quit();
        await new Promise(resolve => setImmediate(resolve));
        assert.ok(f.actions.includes('stop'));
      } else {
        f.window.close();
        // The approved second close fires before the native window is destroyed.
        await once(f.window, 'close');
      }
      assert.ok(!f.window.isDestroyed());
      f.window.webContents.emit('render-process-gone', {}, { reason: 'killed', exitCode: 9 });
      stopping.resolve();
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(f.navigations.length, 1);
      assert.equal(f.pages.length, 0);
      assert.equal(existsSync(path.join(f.logs, 'crash-marker.json')), false);
    }
  });

  test('a failed automatic reload and a failed recovery page cannot replace the original OOM', async t => {
    const f = await desktopFixture(t, 'linux', false);
    f.window.emit('ready-to-show');
    f.window.loadURL = async () => { throw new Error('offline'); };
    f.event.sender.emit('render-process-gone', {}, { reason: 'oom', exitCode: 7 });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(f.pages.length, 1);
    const page = f.pages[0];
    f.app.emit('render-process-gone', {}, page.webContents, { reason: 'crashed', exitCode: 8 });
    const marker = JSON.parse(await readFile(path.join(f.logs, 'crash-marker.json'), 'utf8'));
    assert.equal(marker.reason, 'oom');
    assert.ok(decodeURIComponent(page.url).includes(marker.incidentId));
    const log = await readFile(path.join(f.logs, 'renderer.log'), 'utf8');
    assert.equal(log.match(/incidentId/g).length, 1);
    assert.match(log, /load-failed/);
    assert.match(log, /recovery_page_failed/);
  });

  test('fault IPC, exit and failed sidecar retries retain one cause until a healthy restart', async t => {
    const f = await desktopFixture(t, 'linux', false);
    const d = f.sidecarDiagnostics;
    d.message({ type: 'fault', reason: 'uncaught_exception', fault: { name: 'TypeError' } });
    d.exited(1, null);
    for (let i = 0; i < 3; i++) {
      d.message({ type: 'fault', reason: 'startup_failed', fault: { name: 'Error' } });
      d.exited(1, null);
    }
    const marker = async () => JSON.parse(await readFile(path.join(f.logs, 'crash-marker.json'), 'utf8'));
    assert.equal((await marker()).reason, 'uncaught_exception');
    const log = await readFile(path.join(f.logs, 'sidecar.log'), 'utf8');
    assert.equal(log.match(/incidentId/g).length, 1);
    assert.match(log, /TypeError/);
    d.ready();
    d.exited(null, 'SIGSEGV');
    assert.equal((await marker()).reason, 'SIGSEGV');
    assert.deepEqual(f.dialogs, []);
  });

  test('abnormal child metadata is captured only once outside shutdown', async t => {
    const f = await desktopFixture(t, 'linux', false);
    const emit = reason => f.app.emit('child-process-gone', {}, { reason, type: 'GPU', exitCode: 9, name: 'private' });
    for (const reason of ['clean-exit', 'killed', 'crashed']) emit(reason);
    f.window.emit('ready-to-show');
    f.app.emit('before-quit', { preventDefault() {} });
    await new Promise(resolve => setImmediate(resolve));
    emit('oom');
    const log = await readFile(path.join(f.logs, 'main.log'), 'utf8');
    assert.equal(log.match(/"role":"gpu"/g).length, 1);
    assert.match(log, /crashed.*"code":9/);
    assert.doesNotMatch(log, /private|oom/);
  });

  test('Windows logs IPC uses a fixed path and sidecar events omit absent HTTP status', async t => {
    const { electron, event, bridge, logs, handlers, sidecarDiagnostics } = await desktopFixture(t, 'win32', false);
    const opened = [];
    electron.shell = { async openPath(target) { opened.push(target); return ''; } };
    await handlers.get('opentv:open-logs-dir')({ ...event, senderFrame: {} });
    await bridge.openLogsDir('ignored');
    assert.deepEqual(opened, [logs]);
    for (const scope of ['job', 'mcp', 'template_sync', 'pricing_sync', 'remake']) {
      sidecarDiagnostics.message({ type: 'diagnostic', scope, category: 'runtime' });
    }
    sidecarDiagnostics.message({ type: 'diagnostic', scope: 'http', category: 'runtime', status: 502 });
    const text = await readFile(path.join(logs, 'sidecar.log'), 'utf8');
    assert.doesNotMatch(text, /"status":null/);
    assert.match(text, /"status":502/);
    assert.equal(text.match(/"category":"runtime"/g).length, 6);
  });

  test('a second launch routes CLI targets and deep links through the same save guard', async t => {
    const { app, actions, window } = await desktopFixture(t, 'linux', false);
    for (const [args, route] of [
      [['--open-project', 'p1', '--open-canvas', 'c1'], '/projects/p1/canvas/c1'],
      [['--open-view=settings'], '/settings/providers'],
      [['--', 'opendesign-tv://open?project=p2'], '/projects/p2/canvas'],
    ]) {
      app.emit('second-instance', {}, ['opentv', ...args], process.cwd());
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(window.url, 'http://localhost' + route);
      assert.deepEqual(actions.splice(0), ['save']);
    }
  });

  test('aborted deep links report navigation errors in the current language', async t => {
    for (const [locale, prefix] of [['en-US', 'Could not open link'], ['zh-CN', '无法打开链接'],
      ['ja-JP', 'リンクを開けませんでした'], ['ko-KR', '링크를 열 수 없습니다']]) {
      const { app, errors } = await desktopFixture(t, 'darwin', false, 'show', {}, locale);
      app.emit('open-url', { preventDefault() {} }, 'opendesign-tv://open?project=x');
      await new Promise(resolve => setImmediate(resolve));
      assert.ok(errors[0]?.startsWith(prefix), errors[0]);
      assert.match(errors[0], /ERR_ABORTED/);
    }
  });

  test('a test API package still isolates its profile and logs with updates disabled', async t => {
    const fixture = await desktopFixture(t, 'darwin', false, 'silent', {}, 'system', { channel: 'none', testApi: true });
    assert.equal(fixture.checks, 0);
    assert.equal(fixture.electron.crashOptions.globalExtra['sentry[environment]'], 'candidate-test');
    assert.equal(fixture.electron.crashOptions.uploadToServer, false);
    const prod = await desktopFixture(t, 'win32', false, 'silent', {}, 'system', { channel: 'test' });
    assert.equal(prod.electron.crashOptions.globalExtra['sentry[environment]'], 'candidate-prod');
  });

  const requiredOffer = {
    isUpdateAvailable: true, updateInfo: { version: '0.1.1', minVersion: '0.1.1' }, downloadPromise: Promise.resolve(),
  };

  test('required updates use the selected Japanese or Korean dialog strings', async t => {
    for (const [locale, label] of [['ja-JP', '再確認'], ['ko-KR', '다시 확인']]) {
      const f = await desktopFixture(t, 'darwin', false, 'silent', {}, locale,
        { readiness: ['unavailable'], responses: ['escape', 'escape'], channel: 'test' });
      f.result.resolve(requiredOffer);
      await f.updates.check('startup');
      assert.equal(f.dialogs[0].buttons[0], label);
    }
  });

  test('a required update keeps the canvas usable during jobs and saves before restarting when idle', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const fixture = await desktopFixture(t, 'win32', false, 'show', {}, 'system', { readiness: ['busy', 'busy', 'idle'] });
    fixture.result.resolve(requiredOffer);
    await fixture.updates.check('startup');
    assert.deepEqual(fixture.actions, ['notify']);
    assert.deepEqual(fixture.dialogs, []);
    assert.match(fixture.toast.body, /cancel tasks/);
    for (let count = 0; count < 2; count++) {
      t.mock.timers.tick(30_000);
      await new Promise(resolve => setImmediate(resolve));
    }
    assert.deepEqual(fixture.dialogs.map(d => [...d.buttons]), [['Save and restart', 'Download manually', 'Quit…']]);
    assert.deepEqual(fixture.actions, ['notify', 'save', 'stop', 'restart']);
  });

  test('quitting during generation requires an explicit choice and allows another quit attempt', async t => {
    const f = await desktopFixture(t, 'win32', false, 'show', {}, 'system', { readiness: ['busy', 'busy', 'busy'], responses: ['escape', 1] });
    f.result.resolve(requiredOffer);
    await f.updates.check('startup');
    f.app.quit();
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(f.actions, ['notify', 'save']);
    assert.match(f.dialogs[0].message, /Stop running tasks/);
    f.app.quit();
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(f.actions, ['notify', 'save', 'save', 'hide', 'stop', 'quit']);
  });

  test('unreachable service offers quit, Escape never opens a download, and normal quit can still save', async t => {
    const fixture = await desktopFixture(t, 'darwin', false, 'silent', {}, 'system', { readiness: ['unavailable'], responses: ['escape', 'escape'], channel: 'test' });
    fixture.result.resolve(requiredOffer);
    await fixture.updates.check('startup');
    assert.match(fixture.dialogs[0].detail, /unavailable/);
    assert.deepEqual([...fixture.dialogs[0].buttons], ['Check again', 'Download manually', 'Quit…']);
    assert.equal(fixture.dialogs.length, 2);
    assert.deepEqual(fixture.actions, []);
    fixture.app.quit();
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(fixture.actions, ['save', 'hide', 'stop', 'quit']);
  });

  test('required retries yield between checks and only an explicit download opens the browser', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const fixture = await desktopFixture(t, 'win32', false, 'silent', {}, 'system', { readiness: ['unavailable', 'idle'], responses: [0, 1] });
    fixture.result.resolve(requiredOffer);
    await fixture.updates.check('startup');
    assert.equal(fixture.checks, 1);
    t.mock.timers.tick(1000);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(fixture.actions, [stable + 'latest/OpenDesign-TV-win-x64-setup.exe']);
    assert.equal(fixture.checks, 2);
  });

  test('a withdrawn restart keeps the window and service open and releases the canvas guard', async t => {
    const f = await desktopFixture(t, 'win32', false, 'show');
    f.result.resolve({ ...requiredOffer, updateInfo: { version: '0.1.1' } });
    await f.updates.check('startup');
    f.updater.checkForUpdates = async () => ({ isUpdateAvailable: false });
    f.toast.emit('click');
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(f.actions, ['notify', 'save', 'error']);
    assert.match(f.errors[0], /withdrawn/);
    assert.equal(f.window.enabled, true);
    assert.equal(f.updates.staged, undefined);
    f.app.quit();
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(f.actions, ['notify', 'save', 'error', 'save', 'hide', 'stop', 'quit']);
  });

  for (const stage of ['sidecar', 'load']) {
    test('quitting while waiting for ' + stage + ' silently cancels launch before shutdown completes', async t => {
      const stopping = Promise.withResolvers();
      const pending = Promise.withResolvers();
      const f = await desktopFixture(t, 'darwin', false, 'silent', {}, 'system', { [stage]: pending, stopping });
      assert.ok(existsSync(f.marker));
      f.app.emit('before-quit', { preventDefault() {} });
      await new Promise(resolve => setImmediate(resolve));
      assert.ok(f.actions.includes('stop'));
      assert.deepEqual(f.healthEvents, []);
      assert.equal(existsSync(f.marker), false);
      assert.ok(!f.actions.includes('error') && !f.actions.includes('quit'));
      stopping.resolve();
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(f.actions.at(-1), 'quit');
    });
  }

  test('closing during navigation away from the splash skips the canvas save probe', async t => {
    const f = await desktopFixture(t, 'darwin', false, 'silent', {}, 'system', { load: Promise.withResolvers() });
    f.window.webContents.getURL = () => f.splashes[0];
    const closed = once(f.window, 'closed');
    f.window.close();
    await closed;
    assert.deepEqual(f.actions, []);
    assert.deepEqual(f.dialogs, []);
    assert.deepEqual(f.healthEvents, []);
  });

  test('closing a loading Mac window drops the launch without forcing app quit', async t => {
    const f = await desktopFixture(t, 'darwin', false, 'silent', {}, 'system', { load: Promise.withResolvers() });
    const closed = once(f.window, 'closed');
    f.window.close();
    await closed;
    assert.ok(f.window.isDestroyed());
    assert.deepEqual(f.actions, ['save']);
    assert.deepEqual(f.healthEvents, []);
    assert.equal(existsSync(f.marker), false);
  });

  test('a failed sidecar launch preserves the IPC fault and opens both dialogs without a hidden parent', async t => {
    const sidecar = Promise.withResolvers();
    const f = await desktopFixture(t, 'darwin', false, 'silent', {}, 'system', { sidecar, incidentResponse: 1 });
    const message = t.mock.method(f.electron.dialog, 'showMessageBox');
    const save = t.mock.fn(async () => ({ canceled: true }));
    f.electron.dialog.showSaveDialog = save;
    assert.equal(f.window.isVisible(), true);
    // Simulate a hidden startup window. Both native dialogs must remain accessible.
    f.window.visible = false;
    assert.equal(f.window.isVisible(), false);
    f.sidecarDiagnostics.message({ type: 'fault', reason: 'startup_failed', fault: { name: 'TypeError' } });
    f.sidecarDiagnostics.exited(1, null);
    sidecar.reject(new Error('Server failed'));
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(f.actions, ['flush:1000', 'stop', 'quit']);
    assert.deepEqual(f.healthEvents.map(e => [e.event, e.outcome, e.failure_stage]), [
      ['desktop_launch_finished', 'failure', 'sidecar'],
    ]);
    assert.equal(f.dialogs.length, 1);
    assert.equal(save.mock.callCount(), 1);
    assert.deepEqual([message, save].map(fn => fn.mock.calls[0].arguments.length), [1, 1]);
    const marker = JSON.parse(await readFile(path.join(f.logs, 'crash-marker.json'), 'utf8'));
    assert.equal(marker.role, 'sidecar');
    assert.equal(save.mock.calls[0].arguments[0].defaultPath, 'OpenDesign-TV-' + marker.incidentId + '.zip');
    assert.equal(marker.reason, 'startup_failed');
    assert.ok(f.dialogs[0].detail.includes(marker.incidentId));
    assert.doesNotMatch(await readFile(path.join(f.logs, 'main.log'), 'utf8'), /startup_failed/);
  });

  test('renderer crashes, kills and OOM during load report only one launch failure', async t => {
    for (const reason of ['crashed', 'killed', 'oom']) {
      const load = Promise.withResolvers();
      const f = await desktopFixture(t, 'win32', false, 'silent', {}, 'system', { load, response: 0 });
      f.window.webContents.executeJavaScript = async () => { throw new Error('Renderer gone'); };
      f.app.emit('render-process-gone', {}, f.window.webContents, { reason, exitCode: 1 });
      f.window.webContents.emit('render-process-gone', {}, { reason, exitCode: 1 });
      assert.equal(f.navigations.length, 1);
      assert.equal(f.healthEvents.length, 1);
      load.reject(new Error('ERR_ABORTED'));
      await new Promise(resolve => setImmediate(resolve));
      assert.deepEqual(f.healthEvents.map(e => [e.event, e.outcome, e.failure_stage]), [
        ['desktop_launch_finished', 'failure', 'window'],
      ]);
      assert.equal(existsSync(f.marker), false);
      assert.equal(f.dialogs.length, 1);
      assert.equal(f.dialogs[0].message, 'Unable to start OpenDesign TV');
      const marker = JSON.parse(await readFile(path.join(f.logs, 'crash-marker.json'), 'utf8'));
      assert.equal(marker.reason, reason);
      assert.equal(marker.role, 'renderer');
      assert.ok(f.dialogs[0].detail.includes(marker.incidentId));
      assert.equal((await readFile(path.join(f.logs, 'renderer.log'), 'utf8')).trim().split('\n').length, 1);
      assert.deepEqual(f.actions, ['flush:1000', 'stop', 'quit']);
      assert.deepEqual(f.navigations, ['http://localhost/']);
    }
  });

  test('a rejected navigation takes precedence over late renderer notifications', async t => {
    const load = Promise.withResolvers();
    const f = await desktopFixture(t, 'linux', false, 'silent', {}, 'system', { load });
    await f.bridge.rendererError('window_error', { name: 'TypeError' });
    load.reject(new Error('Failed to load'));
    await new Promise(resolve => setImmediate(resolve));
    f.window.webContents.emit('render-process-gone', {}, { reason: 'crashed', exitCode: 1 });
    f.app.emit('render-process-gone', {}, f.window.webContents, { reason: 'crashed', exitCode: 1 });
    assert.equal(f.healthEvents.length, 1);
    assert.equal(f.dialogs.length, 1);
    assert.deepEqual(f.actions, ['flush:1000', 'stop', 'quit']);
    const marker = JSON.parse(await readFile(path.join(f.logs, 'crash-marker.json'), 'utf8'));
    assert.equal(marker.reason, 'startup_failed');
    assert.equal(marker.role, 'main');
    assert.ok(f.dialogs[0].detail.includes(marker.incidentId));
  });

  test('a renderer crash after load but before reveal takes the fatal startup path exactly once', async t => {
    for (const reason of ['crashed', 'killed', 'oom']) {
      const f = await desktopFixture(t, 'darwin', false, 'silent');
      // The fixture has completed loadURL, but has not emitted ready-to-show.
      assert.deepEqual(f.healthEvents, []);
      f.window.webContents.emit('render-process-gone', {}, { reason });
      f.window.webContents.emit('render-process-gone', {}, { reason });
      await new Promise(resolve => setImmediate(resolve));
      assert.deepEqual(f.healthEvents.map(e => [e.event, e.outcome, e.failure_stage]), [
        ['desktop_launch_finished', 'failure', 'window'],
      ]);
      assert.deepEqual(f.actions, ['flush:1000', 'stop', 'quit']);
      assert.equal(f.dialogs.length, 1);
      assert.equal(f.dialogs[0].message, 'Unable to start OpenDesign TV');
      const marker = JSON.parse(await readFile(path.join(f.logs, 'crash-marker.json'), 'utf8'));
      assert.equal(marker.reason, reason);
      assert.equal(marker.role, 'renderer');
      assert.ok(f.dialogs[0].detail.includes(marker.incidentId));
      assert.equal((await readFile(path.join(f.logs, 'renderer.log'), 'utf8')).trim().split('\n').length, 1);
      assert.deepEqual(f.navigations, ['http://localhost/']);
      assert.equal(existsSync(f.marker), false);
    }
  });

  test('the first supervised navigation honors a CLI canvas target and keeps IPC on the sidecar origin', async t => {
    const f = await desktopFixture(t, 'linux', false, 'silent', {}, 'system', {
      argv: ['opentv', '--open-project', 'my project', '--open-canvas=canvas-1'],
    });
    assert.deepEqual(f.navigations, ['http://localhost/projects/my%20project/canvas/canvas-1']);
    assert.equal((await f.bridge.getAppInfo()).appVersion, '0.1.0');
  });

  test('a rejected first sidecar boot reports the sidecar stage and never loads a window', async t => {
    const sidecar = Promise.withResolvers();
    const f = await desktopFixture(t, 'linux', false, 'silent', {}, 'system', { sidecar });
    sidecar.reject(new Error('Sidecar timed out'));
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(f.navigations, []);
    assert.equal(f.healthEvents[0].error_category, 'timeout');
    assert.deepEqual(f.healthEvents.map(e => [e.outcome, e.failure_stage, e.sidecar_ready_ms]), [
      ['failure', 'sidecar', undefined],
    ]);
    assert.deepEqual(f.actions, ['flush:1000', 'stop', 'quit']);
    assert.equal(f.dialogs.length, 1);
    assert.equal(f.dialogs[0].message, 'Unable to start OpenDesign TV');
  });

  test('an error page revealed before load rejection cannot count as a launch or trigger a second recovery', async t => {
    const load = Promise.withResolvers();
    const f = await desktopFixture(t, 'linux', false, 'silent', {}, 'system', { load });
    const message = t.mock.method(f.electron.dialog, 'showMessageBox');
    f.window.emit('ready-to-show');
    assert.equal(f.window.isVisible(), true);
    assert.deepEqual(f.healthEvents, []);
    load.reject(new Error('ERR_FAILED'));
    await new Promise(resolve => setImmediate(resolve));
    f.window.webContents.emit('render-process-gone', {}, { reason: 'crashed' });
    assert.deepEqual(f.navigations, ['http://localhost/']);
    assert.deepEqual(f.healthEvents.map(e => [e.outcome, e.failure_stage]), [['failure', 'window']]);
    assert.deepEqual(f.actions, ['flush:1000', 'stop', 'quit']);
    assert.equal(f.dialogs.length, 1);
    assert.equal(message.mock.calls[0].arguments[0], f.window);
    assert.equal(f.dialogs[0].message, 'Unable to start OpenDesign TV');
  });

  test('only a loaded and revealed workspace can recover in place and mark the running session crashed', async t => {
    const quit = Promise.withResolvers();
    const f = await desktopFixture(t, 'win32', false, 'silent', {}, 'system', { quit });
    assert.deepEqual(f.healthEvents, []);
    f.window.emit('ready-to-show');
    assert.equal(typeof f.healthEvents[0].sidecar_ready_ms, 'number');
    f.window.webContents.emit('render-process-gone', {}, { reason: 'oom', exitCode: 7 });
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(f.navigations, ['http://localhost/', 'http://localhost/projects/one']);
    assert.deepEqual(f.healthEvents.map(e => e.outcome), ['success']);
    assert.equal(JSON.parse(await readFile(f.marker, 'utf8')).state, 'crashed');
    assert.deepEqual(f.actions, []);
    f.app.emit('before-quit', { preventDefault() {} });
    await quit.promise;
    assert.deepEqual(f.actions, ['save', 'hide', 'stop', 'quit']);
  });

  test('closing a loaded Mac window preserves the running session until quit', async t => {
    const f = await desktopFixture(t, 'darwin', false, 'silent');
    f.window.emit('ready-to-show');
    const closed = once(f.window, 'closed');
    f.window.close();
    await closed;
    assert.equal(JSON.parse(await readFile(f.marker, 'utf8')).state, 'running');
    f.app.emit('quit');
    assert.equal(JSON.parse(await readFile(f.marker, 'utf8')).state, 'exited');
  });

  test('choosing Stay preserves the launch and a real load error still reports failure', async t => {
    for (const fail of [false, true]) {
      const load = Promise.withResolvers();
      const f = await desktopFixture(t, 'darwin', false, 'silent', {}, 'system', { load, response: 0 });
      f.window.webContents.executeJavaScript = async () => false;
      if (fail) f.app.emit('before-quit', { preventDefault() {} });
      else f.window.close();
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(f.dialogs.length, 1);
      assert.ok(existsSync(f.marker));
      assert.deepEqual(f.actions, []);
      f.window.emit('ready-to-show');
      if (fail) load.reject(new Error('ERR_ABORTED'));
      else load.resolve();
      await new Promise(resolve => setImmediate(resolve));
      assert.deepEqual(f.healthEvents.map(e => [e.event, e.outcome, e.failure_stage]), [
        ['desktop_launch_finished', fail ? 'failure' : 'success', fail ? 'window' : undefined],
      ]);
      assert.deepEqual(f.actions, fail ? ['flush:1000', 'stop', 'quit'] : []);
      assert.equal(f.dialogs.length, fail ? 2 : 1);
      if (fail) assert.equal(f.dialogs[1].message, 'Unable to start OpenDesign TV');
    }
  });

  test('desktop IPC has no path opener and only accepts the app main frame', async t => {
    const { handlers, event, bridge } = await desktopFixture(t, 'linux', false);
    assert.equal(handlers.has('opentv:open-path'), false);
    assert.equal(bridge.openPath, undefined);
    for (const [channel, handler] of handlers) {
      assert.equal(handler({ ...event, sender: {} }), undefined, channel);
      assert.equal(handler({ ...event, senderFrame: { ...event.senderFrame } }), undefined, channel);
      assert.equal(handler({ ...event, senderFrame: null }), undefined, channel);
    }
    const credentialed = new URL(event.senderFrame.url);
    credentialed.username = 'untrusted';
    for (const url of [credentialed.href, 'https://recovery.invalid/export', 'http://localhost:9999', 'https://other.example', 'about:blank', 'file:///etc/passwd', 'app://localhost']) {
      event.senderFrame.url = url;
      for (const [channel, handler] of handlers) assert.equal(handler(event), undefined, channel);
    }
  });

  test('Settings shares localized checks with the Mac and Linux menus and is the sole Windows entry', async t => {
    for (const platform of ['darwin', 'win32', 'linux']) {
      const zh = platform !== 'win32';
      const fixture = await desktopFixture(t, platform, zh);
      const { handlers, event, bridge, menu, dialogs, result } = fixture;
      assert.equal((await bridge.getAppInfo()).appVersion, '0.1.0');
      const handler = handlers.get('opentv:check-for-updates');
      assert.ok(handler);
      assert.equal(handler({ ...event, sender: {} }), undefined);
      assert.equal(handler({ ...event, senderFrame: {} }), undefined);
      if (platform === 'win32') {
        const help = menu.find(item => item.label === 'Help');
        assert.deepEqual(Array.from(help.submenu, item => item.label), ['Export Diagnostics…', 'Open Logs Folder']);
      } else {
        const item = platform === 'darwin' ? menu[0].submenu[1] : menu.at(-1).submenu[0];
        if (platform === 'darwin') assert.equal(menu[0].submenu[0].role, 'about');
        else assert.equal(menu.at(-1).label, '帮助');
        assert.equal(item.label, '检查更新…');
        assert.ok(item.enabled);
        item.click();
      }
      const pending = bridge.checkForUpdates();
      const states = [];
      const unsubscribe = bridge.subscribeUpdateChecking(value => states.push(value));
      assert.deepEqual(states, [true]);
      result.resolve({ isUpdateAvailable: false });
      await pending;
      unsubscribe();
      assert.deepEqual(states, [true, false]);
      assert.equal(fixture.checks, 1);
      assert.equal(dialogs.length, 1);
      assert.equal(dialogs[0].message, zh ? 'OpenDesign TV 已是最新版本' : 'OpenDesign TV is up to date');
      assert.equal(dialogs[0].detail, zh ? '当前版本 0.1.0' : 'Current version: 0.1.0');
    }
  });

  test('the first menu and update dialog use the saved language on every platform', async t => {
    for (const platform of ['darwin', 'win32', 'linux']) {
      for (const [locale, systemZh, zh] of [
        ['zh-CN', false, true], ['en-US', true, false],
        ['system', true, true], ['system', false, false],
        [null, false, true], // first run matches the renderer default
      ]) {
        const fixture = await desktopFixture(t, platform, systemZh, 'show', {}, locale);
        const { menu, bridge, dialogs, result } = fixture;
        const edit = menu.find(item => item.label === (zh ? '编辑' : 'Edit'));
        assert.equal(edit.submenu.find(item => item.role === 'undo').label, zh ? '撤销' : 'Undo');
        const file = menu.find(item => item.label === (zh ? '文件' : 'File'));
        assert.equal(file.submenu[0].label, zh ? '新建项目' : 'New Project');
        if (platform === 'darwin') {
          assert.equal(menu[0].submenu[0].label, zh ? '关于 OpenDesign TV' : 'About OpenDesign TV');
          assert.equal(menu.find(item => item.role === 'windowMenu').label, zh ? '窗口' : 'Window');
        }
        if (platform !== 'win32') {
          const check = platform === 'darwin' ? menu[0].submenu[1] : menu.at(-1).submenu[0];
          assert.equal(check.label, zh ? '检查更新…' : 'Check for Updates…');
        }
        const pending = bridge.checkForUpdates();
        result.resolve({ isUpdateAvailable: false });
        await pending;
        assert.equal(dialogs[0].message, zh ? 'OpenDesign TV 已是最新版本' : 'OpenDesign TV is up to date');
        assert.equal(dialogs[0].detail, zh ? '当前版本 0.1.0' : 'Current version: 0.1.0');
        assert.equal(dialogs[0].buttons[0], zh ? '好' : 'OK');
        assert.equal(await bridge.selectFolder(), null);
        assert.equal(dialogs[1].buttonLabel, zh ? '选择文件夹' : 'Select Folder');
      }
    }
  });

  test('storage rejects subframes, off-origin windows, raw paths and project deletion', async t => {
    const { handlers, event, bridge } = await desktopFixture(t, 'linux', false);
    const handle = handlers.get('opentv:storage');
    assert.equal(handle({ ...event, senderFrame: {} }, 'scan'), undefined);
    await assert.rejects(bridge.storage('clean', '../projects'), /Invalid storage/);
    await assert.rejects(bridge.storage('clean', 'projects'), /Read-only/);
    event.senderFrame.url = 'https://other.invalid';
    assert.equal(await bridge.storage('scan'), undefined);
  });

  test('Japanese and Korean menus follow explicit and system language changes', async t => {
    const fixture = await desktopFixture(t, 'darwin', false, 'show', {}, 'ja-JP');
    assert.equal(fixture.menu[0].submenu[1].label, 'アップデートを確認…');
    assert.deepEqual(Array.from(fixture.menu.at(-1).submenu, item => item.label), ['診断情報をエクスポート…', 'ログフォルダを開く']);
    await fixture.bridge.selectFolder();
    assert.equal(fixture.dialogs[0].buttonLabel, 'フォルダを選択');
    fixture.setSystemLocale('ko-KR');
    await fixture.bridge.setLocale('system');
    assert.equal(fixture.menu[0].submenu[1].label, '업데이트 확인…');
    assert.deepEqual(Array.from(fixture.menu.at(-1).submenu, item => item.label), ['진단 정보 내보내기…', '로그 폴더 열기']);
    fixture.result.resolve({ isUpdateAvailable: false });
    await fixture.bridge.checkForUpdates();
    assert.equal(fixture.dialogs[1].buttons[0], '확인');
  });

  test('System refreshes the installed menu and update dialog after a live language change', async t => {
    const fixture = await desktopFixture(t, 'darwin', false);
    const { bridge, result, dialogs } = fixture;
    assert.equal(fixture.menu[0].submenu[1].label, 'Check for Updates…');
    result.resolve({ isUpdateAvailable: false });
    fixture.setSystemLocale('zh-CN');
    await bridge.setLocale('system');
    await bridge.setLocale('system');
    assert.equal(fixture.menuCount, 2);
    assert.equal(fixture.menu[0].submenu[1].label, '检查更新…');
    await bridge.checkForUpdates();
    assert.equal(dialogs[0].buttons[0], '好');

    fixture.setSystemLocale('en-US');
    await bridge.setLocale('system');
    assert.equal(fixture.menuCount, 3);
    assert.equal(fixture.menu[0].submenu[1].label, 'Check for Updates…');
    await bridge.checkForUpdates();
    assert.equal(dialogs[1].buttons[0], 'OK');
  });

  test('only the main frame can switch menus and an in-flight check uses the latest language', async t => {
    const fixture = await desktopFixture(t, 'darwin', false);
    const { handlers, event, bridge, dialogs, result } = fixture;
    const setLocale = handlers.get('opentv:set-locale');
    setLocale({ ...event, sender: {} }, 'zh-CN');
    setLocale({ ...event, senderFrame: {} }, 'zh-CN');
    await bridge.setLocale('zh-bogus');
    await bridge.setLocale('en-US');
    assert.equal(fixture.menuCount, 1);
    const pending = bridge.checkForUpdates();
    await bridge.setLocale('zh-CN');
    await bridge.setLocale('zh-CN');
    assert.equal(fixture.menuCount, 2);
    assert.equal(fixture.menu[0].submenu[1].label, '检查更新…');
    result.reject(new Error('offline'));
    await pending;
    assert.equal(dialogs[0].message, 'OpenDesign TV 检查更新失败');
    await bridge.setLocale('system');
    assert.equal(fixture.menuCount, 3);
    assert.equal(fixture.menu[0].submenu[1].label, 'Check for Updates…');
    await bridge.checkForUpdates();
    assert.equal(dialogs[1].message, 'OpenDesign TV could not check for updates');
  });

  test('release prompts, notifications and restart confirmations read the current language', async t => {
    for (const platform of ['linux', 'win32', 'darwin']) {
      const fixture = await desktopFixture(t, platform, false, 'show');
      const { bridge, result, dialogs, updater, native, updates } = fixture;
      await bridge.setLocale('zh-CN');
      if (platform === 'darwin') updater.emit('update-downloaded');
      result.resolve({ isUpdateAvailable: true, updateInfo: { version: '0.1.1' }, downloadPromise: Promise.resolve() });
      if (platform === 'darwin') native.emit('update-downloaded');
      await updates.check('startup');
      if (platform === 'linux') {
        assert.equal(dialogs[0].message, '发现新版本 OpenDesign TV 0.1.1');
        assert.equal(dialogs[0].buttons[0], '下载新版本');
        continue;
      }
      assert.equal(fixture.toast.title, 'OpenDesign TV 0.1.1 已准备好');
      if (platform === 'darwin') assert.equal(fixture.toast.actions[0].text, '立即重启');
      else assert.match(fixture.toast.toastXml, /点击此通知立即重启/);
      await bridge.checkForUpdates();
      assert.equal(dialogs[0].buttons[0], '立即重启');
      await bridge.setLocale('en-US');
      await bridge.checkForUpdates();
      assert.equal(dialogs[1].message, 'Restart to install OpenDesign TV 0.1.1?');
      if (platform === 'darwin') {
        assert.equal(fixture.menu[0].submenu[2].label, 'Restart to Install 0.1.1');
      }
    }
  });

  test('a verified Mac update adds one passive restart command even without notification permission', async t => {
    for (const notification of ['unsupported', 'silent', 'failed', 'show']) {
      const zh = notification === 'silent';
      const fixture = await desktopFixture(t, 'darwin', zh, notification);
      const { dialogs, result, updater, updates, actions, native } = fixture;
      updater.emit('update-downloaded');
      result.resolve({ isUpdateAvailable: true, updateInfo: { version: '0.1.1' }, downloadPromise: Promise.resolve() });
      await updates.check('startup');
      assert.equal(fixture.menuCount, 2, 'ZIP ready, Squirrel verification deferred until shutdown');
      native.emit('update-downloaded');
      await new Promise(resolve => setImmediate(resolve));
      await updates.check('scheduled');
      assert.equal(fixture.menuCount, 2);
      assert.equal(dialogs.length, 0);
      assert.deepEqual(actions, notification === 'unsupported' ? [] : ['notify']);
      const command = fixture.menu[0].submenu[2];
      assert.equal(command.label, zh ? '重启以安装 0.1.1' : 'Restart to Install 0.1.1');
      command.click();
      await new Promise(resolve => setImmediate(resolve));
      assert.deepEqual(actions.slice(-3), ['save', 'stop', 'restart']);
    }
  });

  const tick = () => new Promise(resolve => setImmediate(resolve));
  const readyOffer = { isUpdateAvailable: true, updateInfo: { version: '0.1.1' }, downloadPromise: Promise.resolve() };
  async function readyFixture(t, platform, notification, startup = {}) {
    const reports = [];
    const tracking = { promise: Promise.resolve({ createUpdateTracking: () => ({ report: event => reports.push(event), flush() {} }) }) };
    const f = await desktopFixture(t, platform, false, notification, {}, 'system', { tracking, ...startup });
    const states = [];
    f.bridge.subscribeUpdateReady(state => states.push(state));
    await tick();
    assert.deepEqual(states, [null]);
    return { ...f, reports, states };
  }

  test('a permission relaunch keeps a downloaded update pending instead of installing it on this quit', async t => {
    for (const platform of ['darwin', 'win32']) {
      const f = await readyFixture(t, platform, 'silent');
      f.result.resolve(readyOffer);
      await f.updates.check('startup');
      await tick();
      const { checks } = f;
      f.native.checkForUpdates = () => f.actions.push('squirrel-staged');
      const quit = f.app.quit;
      f.app.quit = function () { f.actions.push('armed:' + f.updater.autoInstallOnAppQuit); return quit.call(this); };
      assert.equal(await f.bridge.relaunchApp(), true);
      await tick();
      assert.deepEqual(f.actions.slice(-5), ['hide', 'stop', 'relaunch', 'armed:false', 'quit'], platform);
      assert.ok(!f.actions.includes('squirrel-staged') && !f.actions.includes('restart'), platform);
      assert.equal(f.checks, checks, platform);
      assert.equal(f.updates.staged?.target, '0.1.1', platform);
      assert.ok(!f.reports.some(event => event.type === 'install_started'), platform);
    }
  });

  test('a normal quit still hands a downloaded update to Squirrel or NSIS', async t => {
    for (const platform of ['darwin', 'win32']) {
      const f = await readyFixture(t, platform, 'silent');
      f.result.resolve(readyOffer);
      await f.updates.check('startup');
      await tick();
      f.native.checkForUpdates = function () { f.actions.push('squirrel-staged'); this.emit('update-downloaded'); };
      const quit = f.app.quit;
      f.app.quit = function () { f.actions.push('armed:' + f.updater.autoInstallOnAppQuit); return quit.call(this); };
      f.app.quit();
      await tick();
      await tick();
      const staged = platform === 'darwin' ? ['squirrel-staged'] : [];
      assert.deepEqual(f.actions.slice(-(staged.length + 4)), ['hide', ...staged, 'stop', 'armed:true', 'quit'], platform);
      assert.ok(f.reports.some(event => event.type === 'install_started' && event.mode === 'quit'), platform);
    }
  });

  test('the in-app ready notice appears without notification permission and survives Later in Settings', async t => {
    for (const [platform, notification] of [['darwin', 'unsupported'], ['win32', 'failed'], ['darwin', 'show'], ['win32', 'silent']]) {
      const f = await readyFixture(t, platform, notification);
      f.result.resolve(readyOffer);
      await f.updates.check('startup');
      await tick();
      assert.deepEqual(f.states.at(-1), { version: '0.1.1', dismissed: false }, platform + ' ' + notification);
      assert.equal(f.reports.some(event => event.type === 'prompt_failed'), notification === 'failed');
      assert.equal(f.dialogs.length, 0);
      await f.bridge.updateReadyAction('shown', '0.1.1');
      await f.bridge.updateReadyAction('shown', '0.1.1');
      await f.bridge.updateReadyAction('later', '0.1.1');
      assert.deepEqual(f.states.at(-1), { version: '0.1.1', dismissed: true });
      assert.deepEqual(f.reports.filter(event => event.prompt === 'banner'), [
        { type: 'prompt_shown', target: '0.1.1', prompt: 'banner' },
        { type: 'prompt_choice', target: '0.1.1', prompt: 'banner', choice: 'later' },
      ]);
      // A reloaded renderer, or a reopened Mac window, reads the same state.
      const replay = [];
      f.bridge.subscribeUpdateReady(state => replay.push(state));
      await tick();
      assert.deepEqual(replay, [{ version: '0.1.1', dismissed: true }]);
      // Settings still offers the restart through the shared save-and-stop path.
      await f.bridge.updateReadyAction('restart', '0.1.0', 'settings');
      await tick();
      assert.ok(!f.actions.includes('restart'));
      await f.bridge.updateReadyAction('restart', '0.1.1', 'settings');
      await tick();
      assert.deepEqual(f.actions.slice(-3), ['save', 'stop', 'restart']);
      assert.deepEqual(f.reports.at(-2), { type: 'prompt_choice', target: '0.1.1', prompt: 'settings', choice: 'restart_install' });
      assert.deepEqual(f.reports.at(-1), { type: 'install_started', target: '0.1.1', mode: 'restart' });
    }
  });

  test('notification failures report only a bounded category and the notice still appears', async t => {
    const settings = 'Notification failed - Settings prevent the notification from being delivered. (HRESULT: -2143420143)';
    for (const [platform, error, category] of [
      ['win32', settings, 'notification_disabled'],
      ['win32', 'Notification failed - The notification platform is unavailable. (HRESULT: -2143420155)', 'platform_unavailable'],
      ['win32', 'Notification failed - Toast Notification was dropped without being displayed to the user. (HRESULT: -2143419897)', 'dropped'],
      ['darwin', 'Notifications are not allowed for this application', 'notification_disabled'],
      ['darwin', '/Users/alice private', 'other'],
    ]) {
      const f = await readyFixture(t, platform, 'failed', { notificationError: error });
      f.result.resolve(readyOffer);
      await f.updates.check('startup');
      await tick();
      assert.deepEqual(f.reports.find(event => event.type === 'prompt_failed'), {
        type: 'prompt_failed', target: '0.1.1', prompt: 'notification', action: 'show', outcome: 'failure', error_category: category,
      });
      assert.doesNotMatch(JSON.stringify(f.reports), /alice|HRESULT|allowed/);
      assert.deepEqual(f.states.at(-1), { version: '0.1.1', dismissed: false });
    }
    for (const [error, category] of [
      ['Settings prevent the notification type from being delivered. (HRESULT: -2143420140)', 'notification_disabled'],
      ['Application capabilities prevent the notification from being delivered. (HRESULT: -2143420142)', 'notification_disabled'],
      ['通知不允许', 'notification_disabled'],
      [new Error('The notification platform does not have the proper privileges to complete the request.'), 'platform_unavailable'],
      ['(HRESULT: -21434201430)', 'other'],
      [undefined, 'other'],
      [{ message: 'not allowed' }, 'other'],
    ]) assert.equal(notificationErrorCategory(error), category, String(error));
  });

  test('a snoozed notice returns on Mac resume or window focus once 24 hours have passed', async t => {
    for (const trigger of ['resume', 'focus']) {
      const f = await readyFixture(t, 'darwin', 'show');
      f.result.resolve(readyOffer);
      await f.updates.check('startup');
      await tick();
      t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
      await f.bridge.updateReadyAction('shown', '0.1.1');
      await f.bridge.updateReadyAction('later', '0.1.1');
      assert.deepEqual(f.states.at(-1), { version: '0.1.1', dismissed: true });
      t.mock.timers.tick(23 * 60 * 60 * 1000);
      if (trigger === 'resume') f.electron.powerMonitor.emit('resume');
      else f.app.emit('browser-window-focus');
      assert.equal(f.states.at(-1).dismissed, true);
      t.mock.timers.tick(60 * 60 * 1000);
      if (trigger === 'resume') f.electron.powerMonitor.emit('resume');
      else f.app.emit('browser-window-focus');
      assert.deepEqual(f.states.at(-1), { version: '0.1.1', dismissed: false });
      t.mock.timers.reset();
    }
  });

  test('restarting from the notice waits for running jobs, and withdrawal hides it', async t => {
    const f = await readyFixture(t, 'win32', 'show', { readiness: ['busy'] });
    f.result.resolve(readyOffer);
    await f.updates.check('startup');
    await tick();
    await f.bridge.updateReadyAction('restart', '0.1.1', 'banner');
    await tick();
    assert.deepEqual(f.actions, ['notify', 'error']);
    assert.match(f.errors[0], /Wait for generation/);
    assert.deepEqual(f.states.at(-1), { version: '0.1.1', dismissed: false });
    assert.equal(f.reports.at(-1).choice, 'restart_install');
    f.updater.checkForUpdates = async () => ({ isUpdateAvailable: false });
    await f.updates.check('scheduled');
    assert.equal(f.states.at(-1), null);
    await f.bridge.updateReadyAction('restart', '0.1.1', 'banner');
    await tick();
    assert.deepEqual(f.actions, ['notify', 'error']);
  });

  test('a withdrawn update found at restart removes the notice', async t => {
    const f = await readyFixture(t, 'win32', 'show');
    f.result.resolve(readyOffer);
    await f.updates.check('startup');
    await tick();
    f.updater.checkForUpdates = async () => ({ isUpdateAvailable: false });
    await f.bridge.updateReadyAction('restart', '0.1.1');
    await tick();
    assert.deepEqual(f.actions, ['notify', 'save', 'error']);
    assert.equal(f.states.at(-1), null);
  });

  test('a minimum version replaces the notice with the required update flow', async t => {
    const f = await readyFixture(t, 'darwin', 'show', { readiness: ['busy', 'busy'] });
    f.result.resolve(requiredOffer);
    await f.updates.check('startup');
    await tick();
    assert.deepEqual(f.states, [null]);
    assert.equal(await f.handlers.get('opentv:update-ready-state')(f.event), null);

    const g = await readyFixture(t, 'win32', 'show', { readiness: ['busy'] });
    g.result.resolve(readyOffer);
    await g.updates.check('startup');
    await tick();
    assert.deepEqual(g.states.at(-1), { version: '0.1.1', dismissed: false });
    g.updater.checkForUpdates = async () => requiredOffer;
    await g.updates.check('scheduled');
    assert.equal(g.states.at(-1), null);
    assert.ok(g.updates.mandatory);
  });

  test('Windows accepts NexuWin Chromium switches before the separator, with or without lock data', async t => {
    for (const [argv, data] of [
      [nexuWinArgv, { updateToast: toastUri }],
      [nexuWinArgv, undefined],
      [nexuWinArgv, {}],
      [['OpenTV.exe', '--source-app-id=io.opentv.desktop', '--original-process-start-time=13419045140000000',
        '--allow-file-access-from-files', '--', toastUri], { updateToast: toastUri }],
      [['OpenTV.exe', '--original-process-start-time', '--', toastUri], undefined],
    ]) {
      const f = await desktopFixture(t, 'win32', false, 'show');
      f.result.resolve({ ...requiredOffer, updateInfo: { version: '0.1.1' } });
      await f.updates.check('startup');
      f.toast.emit('close', { reason: 'timedOut' });
      f.app.emit('second-instance', {}, argv, '', data);
      await new Promise(resolve => setImmediate(resolve));
      assert.deepEqual(f.actions, ['notify', 'save', 'stop', 'restart']);
    }
  });

  test('Windows candidates use a separate update protocol even with the same notification ID', async t => {
    const f = await desktopFixture(t, 'win32', false, 'show', {}, 'system', { channel: 'test' });
    f.result.resolve({ ...requiredOffer, updateInfo: { version: '0.1.1' } });
    await f.updates.check('startup');
    const uri = 'opentv-update-candidate://restart/' + toastId;
    assert.ok(f.toast.toastXml.includes('launch="' + uri + '"'));
    f.app.emit('second-instance', {}, nexuWinArgv, '', { updateToast: toastUri });
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(f.actions, ['notify']);
    f.app.emit('second-instance', {}, ['OpenTV.exe', '--', uri], '', { updateToast: uri });
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(f.actions, ['notify', 'save', 'stop', 'restart']);
  });

  test('Windows routes a retained toast URI through the singleton and the one-shot restart guard', async t => {
    for (const first of ['history', 'banner']) {
      const fixture = await desktopFixture(t, 'win32', false, 'show');
      const { app, result, actions } = fixture;
      const second = (...args) => app.emit('second-instance', {},
        ['OpenTV.exe', '--allow-file-access-from-files', '--', ...args], '', toastRequest(['--', ...args]));
      second(toastUri);
      result.resolve({ isUpdateAvailable: true, updateInfo: { version: '0.1.1' }, downloadPromise: Promise.resolve() });
      await fixture.updates.check('startup');
      const { toast, activate } = fixture;
      assert.match(toast.toastXml, /activationType="protocol"/);
      const uri = toast.toastXml.match(/launch="([^"]+)"/)[1];
      assert.equal(uri, 'opentv-update://restart/' + toast.id);
      second('opentv-update://restart/stale');
      second(uri + '?other');
      second('opentv-update://open/' + toast.id);
      second(uri + '#extra');
      second(uri, uri);
      second(uri, 'opentv-update://restart/stale');
      second('--extra-switch', uri);
      second(uri, '--open-project=other');
      second(uri, 'bundle.opentv.zip');
      second(uri.replace('opentv', 'OpenTV'), '--open-view=home');
      second(uri.toUpperCase());
      second('--', uri);
      app.emit('second-instance', {}, ['OpenTV.exe', 'OpenTV-Update:bad', '--open-project=other']);
      for (const args of [
        [uri], ['--extra', '--', uri], ['--source-app-id', uri], ['--source-app-id', '--source-app-id', '--', uri],
        ['--allow-file-access-from-files=true', '--', uri], ['--source-app-id=' + uri, '--', uri],
        ['--original-process-start-time=bad', '--', uri], ['--', uri, uri], ['--', uri, '--source-app-id'],
        ['--', uri, 'opendesign-tv://open?project=p2'], ['--', uri + '?extra'], ['--', uri.toUpperCase()],
      ]) {
        for (const data of [undefined, { updateToast: uri }]) {
          app.emit('second-instance', {}, ['OpenTV.exe', ...args], '', data);
        }
      }
      for (const updateToast of [null, undefined, true, uri + '?extra', uri.replace(/.$/, 'x')]) {
        app.emit('second-instance', {}, nexuWinArgv, '', { updateToast });
      }
      app.emit('second-instance', {}, ['OpenTV.exe', '--open-project=other'], '', { updateToast: uri });
      await new Promise(resolve => setImmediate(resolve));
      assert.deepEqual(fixture.navigations, ['http://localhost/']);
      assert.deepEqual(actions, ['notify']);
      second('-Embedding');
      second();
      assert.deepEqual(actions.splice(1), ['focus', 'focus']);
      if (first === 'history') {
        toast.emit('close', { reason: 'timedOut' });
        second(uri);
      } else {
        toast.emit('click');
      }
      await new Promise(resolve => setImmediate(resolve));
      assert.deepEqual(actions, ['notify', 'save', 'stop', 'restart']);
      second(uri);
      activate({ type: 'click', arguments: uri });
      toast.emit('click');
      await new Promise(resolve => setImmediate(resolve));
      assert.deepEqual(actions, ['notify', 'save', 'stop', 'restart']);
    }
  });

  test('Windows protocol processes exit after the lock without starting the app, including cold starts', async t => {
    for (const lock of [true, false]) {
      for (const args of [[toastUri], [toastUri, toastUri], [toastUri, '--open-project=other'],
        ['--extra', toastUri], ['OpenTV-UpDate:bad'], ['opentv-update:'], ['opentv-update://restart/stale']]) {
        const argv = ['OpenTV.exe', '--', ...args];
        const { forwarded } = await desktopFixture(t, 'win32', false, 'show', {}, 'system', { argv, lock });
        assert.deepEqual(forwarded, { updateToast: args.length === 1 && args[0] === toastUri ? toastUri : null });
      }
    }
  });

  test('Windows never installs a withdrawn update from a retained card', async t => {
    const argv = ['OpenTV.exe', '--', toastUri];
    const f = await desktopFixture(t, 'win32', false, 'show');
    f.result.resolve({ ...requiredOffer, updateInfo: { version: '0.1.1' } });
    await f.updates.check('startup');
    assert.deepEqual(f.actions, ['notify']);
    f.updater.checkForUpdates = async () => ({ isUpdateAvailable: false });
    await f.updates.check('scheduled');
    assert.equal(f.updates.staged, undefined);
    f.app.emit('second-instance', {}, argv, '', toastRequest(argv.slice(1)));
    f.toast.emit('click');
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(f.actions, ['notify']);
  });

  test('Windows native and protocol callbacks 169 ms apart check for running jobs exactly once in either order', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    for (const first of ['native', 'protocol']) {
      const readiness = ['busy', 'idle'];
      const f = await desktopFixture(t, 'win32', false, 'show', {}, 'system', { readiness });
      f.result.resolve({ ...requiredOffer, updateInfo: { version: '0.1.1' } });
      await f.updates.check('startup');
      const protocol = () => f.app.emit('second-instance', {}, nexuWinArgv, '', { updateToast: toastUri });
      const native = () => f.toast.emit('click');
      const [one, two] = first === 'native' ? [native, protocol] : [protocol, native];
      one();
      await new Promise(resolve => setImmediate(resolve));
      assert.deepEqual(f.actions, ['notify', 'error']);
      assert.match(f.errors[0], /Wait for generation/);
      setTimeout(two, 169);
      t.mock.timers.tick(169);
      f.activate({ type: 'click', arguments: toastUri });
      await new Promise(resolve => setImmediate(resolve));
      assert.deepEqual(readiness, ['idle']);
      assert.deepEqual(f.actions, ['notify', 'error']);
    }
  });

  test('Windows verifies the effective handler and exact command for user and machine installs', async () => {
    const exe = 'C:\\Program Files\\安装 测试\\OpenTV.exe';
    const command = '"' + exe + '" -- "%1"';
    const handler = {
      getApplicationInfoForProtocol: async () => ({ path: exe.toLowerCase() }),
      isDefaultProtocolClient: () => true,
    };
    assert.equal(await ownsUpdateProtocol(handler, exe, 'opentv-update', async () => assert.fail('HKCU command matched')), true);
    handler.isDefaultProtocolClient = () => false;
    assert.equal(await ownsUpdateProtocol(handler, exe, 'opentv-update', async () => command), true);
    for (const value of [command + ' --extra', command.replace(' -- ', ' '), command.replace('安装', 'other'), '']) {
      assert.equal(await ownsUpdateProtocol(handler, exe, 'opentv-update', async () => value), false);
    }
    assert.equal(await ownsUpdateProtocol(handler, exe, 'opentv-update', async () => { throw new Error('denied'); }), false);
    handler.getApplicationInfoForProtocol = async () => ({ path: 'C:\\Other\\OpenTV.exe' });
    for (const user of [true, false]) {
      handler.isDefaultProtocolClient = () => user;
      assert.equal(await ownsUpdateProtocol(handler, exe, 'opentv-update', async () => command), false);
    }
  });

  test('Windows falls back to COM and live clicks without the installed protocol', async t => {
    for (const first of ['history', 'banner']) {
      const fixture = await desktopFixture(t, 'win32', false, 'show', {}, 'system', { protocol: false });
      const { result, actions, dialogs } = fixture;
      result.resolve({ isUpdateAvailable: true, updateInfo: { version: '0.1.1' }, downloadPromise: Promise.resolve() });
      await fixture.updates.check('startup');
      const { toast, activate } = fixture;
      assert.match(toast.toastXml, /<audio silent="true"/);
      assert.ok(toast.toastXml.includes(toast.title) && toast.toastXml.includes(toast.body));
      const launch = toast.toastXml.match(/launch="([^"]+)"/)[1].replaceAll('&amp;', '&');
      assert.equal(launch, 'type=click&tag=' + toast.id);
      activate({ type: 'click', arguments: 'type=click&tag=stale' });
      activate({ type: 'reply', arguments: launch });
      assert.deepEqual(actions, ['notify']);
      if (first === 'history') {
        toast.emit('close', { reason: 'timedOut' });
        activate({ type: 'click', arguments: launch });
      } else {
        toast.emit('click');
      }
      assert.deepEqual(actions, ['notify']);
      // Electron can also deliver the same interaction through the other channel.
      if (first === 'history') toast.emit('click');
      else activate({ type: 'click', arguments: launch });
      await new Promise(resolve => setImmediate(resolve));
      assert.deepEqual(actions, ['notify', 'save', 'stop', 'restart']);
      assert.deepEqual(dialogs, []);
    }
  });

  test('the Windows project directory override only applies to launches with that environment', async t => {
    const custom = path.join(os.tmpdir(), 'custom projects');
    for (const env of [{ OPENTV_PROJECTS_DIR: custom }, {}]) {
      const { bridge, sidecarDir, result } = await desktopFixture(t, 'win32', false, 'show', env);
      result.resolve({ isUpdateAvailable: false });
      assert.equal(sidecarDir, env.OPENTV_PROJECTS_DIR ?? path.join(os.homedir(), 'OpenTVProjects'));
      assert.equal((await bridge.getAppInfo()).projectsDir, sidecarDir);
    }
  });
});

test('repeated quits wait for the same stop and allow the final quit through', async () => {
  const calls = [];
  const event = { preventDefault: () => calls.push('prevent') };
  const shutdown = createShutdown(async () => {
    calls.push('stop');
    await new Promise(resolve => setImmediate(resolve));
    calls.push('stopped');
  }, () => {
    calls.push('quit');
    shutdown.beforeQuit(event);
  }, () => assert.fail('unexpected install error'));
  shutdown.beforeQuit(event);
  shutdown.beforeQuit(event);
  assert.deepEqual(calls, ['prevent', 'stop', 'prevent']);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls, ['prevent', 'stop', 'prevent', 'stopped', 'quit']);
});

test('both prompts only display bounded version labels', async t => {
  const userData = await mkdtemp(path.join(os.tmpdir(), 'opentv-updates-'));
  t.after(() => rm(userData, { recursive: true, force: true }));
  for (const platform of ['linux', 'darwin']) {
    const options = { platform, userData, accept: false, choice: 'later' };
    const checked = platform === 'darwin' ? ['load', 'check', 'download'] : ['load', 'check'];
    const prompt = platform === 'darwin' ? 'ready ' : 'prompt ';
    for (const version of ['1.2.3-rc.1+build-2', '1.2.3-' + 'a'.repeat(58)]) {
      assert.deepEqual(await simulate({ ...options, version }), [...checked, prompt + version]);
    }
    for (const version of [null, '', 'Click-here', '1.2.3\nInstall now', '1.2.3-\u202eabc', '1.2.3-' + 'a'.repeat(59)]) {
      assert.deepEqual(await simulate({ ...options, version }), checked);
    }
  }
});

test('private feed and failed downloads stay silent', async () => {
  for (const platform of ['linux', 'win32', 'darwin']) {
    assert.deepEqual(await simulate({ platform, failure: 'check' }), ['load', 'check']);
  }
  assert.deepEqual(await simulate({ platform: 'darwin', failure: 'download' }), ['load', 'check', 'download']);
});

test('a broken shutdown channel falls back to SIGTERM without waiting for SIGKILL', async () => {
  for (const asyncError of [false, true]) {
    const signals = [];
    const manager = new DesktopSidecarManager({ appRoot: '/', projectsDir: '/' });
    manager.child = Object.assign(new EventEmitter(), {
      connected: true, exitCode: null,
      send(_message, callback) {
        if (asyncError) queueMicrotask(() => callback(new Error('channel closed')));
        else throw new Error('channel closed');
      },
      kill(signal) {
        signals.push(signal);
        queueMicrotask(() => this.emit('exit'));
      },
    });
    await manager.stop(100);
    assert.deepEqual(signals, ['SIGTERM']);
  }
});

test('start reuses an already-running sidecar instead of spawning a duplicate', async () => {
  const manager = new DesktopSidecarManager({ appRoot: '/nonexistent-app-root', projectsDir: '/' });
  const child = Object.assign(new EventEmitter(), { exitCode: null, signalCode: null });
  manager.child = child;
  manager._origin = 'http://127.0.0.1:4321';
  manager._appUrl = 'http://127.0.0.1:4321';
  assert.equal(manager.isRunning(), true);
  const expected = { appUrl: 'http://127.0.0.1:4321', apiOrigin: 'http://127.0.0.1:4321', managed: true };
  assert.deepEqual(await manager.start(), expected);
  assert.equal(manager.child, child);
  assert.deepEqual(await manager.ensureStarted(), expected);
  assert.equal(manager.child, child);
});

function leaveFixture(flush, confirmDiscard) {
  const win = new EventEmitter();
  const web = new EventEmitter();
  let destroyed = false;
  let closed = 0;
  let shutdown = false;
  const veto = () => {
    let overridden = false;
    web.emit('will-prevent-unload', { preventDefault() { overridden = true; } });
    return overridden;
  };
  Object.assign(win, {
    webContents: Object.assign(web, { executeJavaScript: flush }),
    isDestroyed: () => destroyed,
    destroy: () => { destroyed = true; },
    close: () => {
      let cancelled = false;
      win.emit('close', { preventDefault() { cancelled = true; } });
      if (!cancelled && veto()) closed++;
    },
  });
  const leave = guardCanvasLeave(win, () => shutdown, confirmDiscard);
  return { win, web, veto, leave, closed: () => closed, shutdown() { shutdown = true; } };
}

test('native close serializes checks, respects Stay, and overrides the renderer only after discard', async () => {
  let prompts = 0;
  const f = leaveFixture(async () => false, async () => ++prompts === 2);
  f.win.close();
  f.win.close();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(prompts, 1);
  assert.equal(f.veto(), false);
  assert.equal(f.closed(), 0);
  f.win.close();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.closed(), 1);
  assert.ok(f.veto(), 'approval persists through asynchronous close events');
});

test('renderer timeout releases the guard and a confirmed fallback can destroy a stuck window', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let prompts = 0;
  const f = leaveFixture(() => new Promise(() => {}), async () => ++prompts === 2);
  for (let i = 1; i <= 2; i++) {
    f.win.close();
    t.mock.timers.tick(7500);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(prompts, i);
    assert.equal(f.win.isDestroyed(), i === 2);
  }
});

test('quit and update start shutdown only after approval, reload approval expires on load', async () => {
  for (const install of [false, true]) {
    const calls = [];
    const shutdown = createShutdown(async () => { calls.push('stop'); }, () => calls.push('quit'), assert.fail);
    let allow = false;
    const f = leaveFixture(async () => { throw new Error('renderer unavailable'); }, async () => allow);
    const proceed = () => install
      ? shutdown.restartAndInstall({ on() {}, quitAndInstall() { calls.push('install'); } })
      : shutdown.beforeQuit({ preventDefault() {} });
    await f.leave('quit', proceed);
    assert.deepEqual(calls, []);
    allow = true;
    await f.leave('quit', proceed);
    assert.deepEqual(calls, ['stop', install ? 'install' : 'quit']);
    assert.ok(f.veto());
  }
  const f = leaveFixture(async () => true, assert.fail);
  await f.leave('reload', () => assert.ok(f.veto()));
  f.web.emit('did-finish-load');
  assert.equal(f.veto(), false);
  f.shutdown();
  assert.equal(f.veto(), true);
});

test('only development sidecars mirror stdout and stderr, and restarts retain the previous launch', async t => {
  const { DesktopLogger } = await import('../src/logger.ts');
  const root = await mkdtemp(path.join(os.tmpdir(), 'opentv-sidecar-logs-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, 'server'));
  await writeFile(path.join(root, 'server', 'index.mjs'), `
    import { createServer } from 'node:http';
    createServer((_req, res) => res.end(JSON.stringify({ ok: true, pid: process.pid }))).listen(Number(process.env.PORT), '127.0.0.1', () => {
      process.send({ type: 'opentv:secret', id: '1', operation: 'seal', data: 'private-value' });
      console.log('OpenTV server listening private-stdout access_token=private-value');
      console.error('ENOSPC private-stderr');
      process.send({ type: 'opentv:ready', url: 'http://127.0.0.1:' + process.env.PORT });
    });
    process.on('message', () => process.exit(0));
  `);
  const logger = new DesktopLogger(root);
  await writeFile(path.join(root, 'sidecar.previous.log'), 'prior launch');
  const mirrored = [];
  const write = process.stderr.write.bind(process.stderr);
  t.mock.method(process.stderr, 'write', (chunk, ...args) => {
    if (!String(chunk).includes('private-')) return write(chunk, ...args);
    mirrored.push(String(chunk).trim());
    return true;
  });
  for (const packaged of [true, false]) {
    const manager = new DesktopSidecarManager({
      appRoot: root, projectsDir: root, preferredPort: 0, packaged,
      diagnostics: { logger, ready() {}, message: assert.fail, exited: assert.fail },
    });
    try { await manager.start(); } finally { await manager.stop(); }
    assert.deepEqual(mirrored.sort(), packaged ? [] : [
      '[opentv-sidecar:err] ENOSPC private-stderr',
      '[opentv-sidecar] OpenTV server listening private-stdout access_token=[redacted]',
    ]);
  }
  assert.equal(await readFile(path.join(root, 'sidecar.previous.log'), 'utf8'), 'prior launch');
  const log = await readFile(path.join(root, 'sidecar.log'), 'utf8');
  assert.match(log, /ENOSPC/);
  assert.match(log, /listening/);
  assert.doesNotMatch(log, /private/);
});

test('redirects stay on the selected HTTPS channel, with flexible product names and strict payloads', () => {
  assert.equal(feedUrl('test'), stable.replace('stable/', 'test/'));
  assert.equal(trustedUpdateUrl(stable + 'latest.yml', 'test'), false);
  assert.equal(trustedUpdateUrl('https://releases-cn.open-design.ai/new/test/latest.yml', 'test'), true);
  for (const url of ['blob:https://releases.open-design.ai/test/', 'http://releases.open-design.ai/test/', 'https://releases.open-design.ai.invalid/test/',
    'https://evil@releases.open-design.ai/test/', 'https://releases.open-design.ai/test/../stable/',
    'https://releases.open-design.ai/test/%2fstable', 'https://releases.open-design.ai:8080/test/']) {
    assert.equal(trustedUpdateUrl(url, 'test'), false);
  }
  assert.equal(validPayload('1.1.0/New-Studio-win-arm64-setup.exe', '1.1.0', 'win32', 'arm64'), true);
  assert.equal(validPayload('1.1.0/New-Studio-mac-x64.zip', '1.1.0', 'darwin'), true);
  for (const name of ['../Studio', 'x/Studio', 'x%2fStudio', '.hidden', 'cmd&run']) {
    assert.equal(validPayload('1.1.0/' + name + '-win-x64-setup.exe', '1.1.0', 'win32', 'x64'), false);
  }
});

test('test prereleases enforce a reachable floor, with manual fallback when download fails', async () => {
  assert.equal(requiresUpdate('1.0.0-test.9', '1.0.0-test.10', '1.0.0-test.10'), true);
  for (const floor of [undefined, 123, 'bad', '1.0.1', '1.0.0-test.9']) {
    assert.equal(requiresUpdate('1.0.0-test.9', '1.0.0-test.10', floor), false);
  }
  for (const failed of [false, true]) {
    const updater = Object.assign(new EventEmitter(), {
      async checkForUpdates() {
        assert.equal(this.allowPrerelease, true);
        assert.equal(this.allowDowngrade, false);
        return { isUpdateAvailable: true, updateInfo: { version: '1.0.0-test.10', minVersion: '1.0.0-test.10' },
          downloadPromise: failed ? Promise.reject(new Error('offline')) : Promise.resolve() };
      },
    });
    const prompts = [];
    const updates = createDesktopUpdates({
      packaged: true, platform: 'win32', arch: 'arm64', channel: 'test', currentVersion: '1.0.0-test.9',
      load: async () => updater, showReady: assert.fail, confirmRestart: assert.fail,
      required: async (...args) => { prompts.push(args); return 'quit'; },
    });
    await updates.check('startup');
    assert.equal(updates.mandatory, true);
    assert.deepEqual(prompts, [['1.0.0-test.10', !failed, feedUrl('test') + 'latest/OpenDesign-TV-win-x64-setup.exe']]);
  }
});

test('MacUpdater configures the local ZIP feed before deferred native verification', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'opentv-mac-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const downloadedFile = path.join(dir, 'test.zip');
  const contents = 'local update fixture';
  await writeFile(downloadedFile, contents);
  const calls = [];
  let feed;
  const native = Object.assign(new EventEmitter(), {
    setFeedURL(config) { feed = config; calls.push('feed'); },
    async checkForUpdates() {
      calls.push('native');
      const response = await fetch(feed.url, { headers: feed.headers });
      const { url } = await response.json();
      assert.equal(new URL(url).origin, feed.url);
      assert.equal(await (await fetch(url)).text(), contents);
      this.emit('update-downloaded');
    },
  });
  // Exercise the installed MacUpdater's real authenticated loopback proxy
  // without importing Electron's native runtime or signing a bundle.
  const updater = Object.assign(Object.create(MacUpdater.prototype), {
    nativeUpdater: native,
    _logger: { info() {}, warn() {} },
    dispatchUpdateDownloaded() { calls.push('downloaded'); },
    async checkForUpdates() {
      calls.push('check');
      return {
        isUpdateAvailable: true, updateInfo: { version: '1.0.1' },
        downloadPromise: this.autoDownload
          ? this.updateDownloaded({ url: new URL(stable + 'test.zip'), info: {} }, { downloadedFile }) : null,
      };
    },
  });
  t.after(() => updater.closeServerIfExists());
  const updates = createDesktopUpdates({
    packaged: true, platform: 'darwin', signed: async () => true, nativeMacUpdater: native,
    load: async () => updater, showReady() {},
  });
  await updates.check('startup');
  assert.deepEqual(calls, ['check', 'feed', 'downloaded']);
  assert.equal(new URL(feed.url).hostname, '127.0.0.1');
  assert.equal((await updates.prepareInstall()).status, 'ready');
  assert.deepEqual(calls, ['check', 'feed', 'downloaded', 'check', 'native']);
});

test('Mac never hands a ZIP to Squirrel before the final online check and waits for verification', async () => {
  for (const mode of ['same', 'withdrawn', 'offline', 'signature', 'changed-digest', 'no-offer']) {
    let checks = 0;
    const updater = Object.assign(new EventEmitter(), {
      async checkForUpdates() {
        assert.equal(this.autoInstallOnAppQuit, false);
        if (++checks === 2 && mode === 'offline') throw new Error('offline');
        return { isUpdateAvailable: checks !== 2 || mode !== 'withdrawn', updateInfo: {
          version: '1.0.1', files: [{ url: 'test.zip', sha512: mode === 'changed-digest' && checks === 2 ? 'changed' : 'original' }],
        },
          downloadPromise: this.autoDownload ? Promise.resolve() : null };
      },
    });
    let handoffs = 0;
    const native = Object.assign(new EventEmitter(), {
      checkForUpdates() {
        handoffs++;
        if (mode === 'signature') this.emit('error', new Error('bad signature'));
        else this.emit(mode === 'no-offer' ? 'update-not-available' : 'update-downloaded');
      },
    });
    const updates = createDesktopUpdates({
      packaged: true, platform: 'darwin', signed: async () => true, nativeMacUpdater: native,
      load: async () => updater, showReady() {},
    });
    await updates.check('startup');
    assert.equal(handoffs, 0);
    const actions = [];
    const events = [];
    updater.quitAndInstall = () => actions.push('install');
    const shutdown = createShutdown(async () => { actions.push('stop'); }, () => actions.push('quit'),
      reason => actions.push(reason), { report: event => events.push(event), staged: () => updates.staged, flush: async () => {} },
      updates.prepareInstall);
    await shutdown.restartAndInstall(updater, '1.0.1');
    assert.equal(handoffs, ['same', 'signature', 'no-offer'].includes(mode) ? 1 : 0);
    for (const name of ['update-downloaded', 'update-not-available', 'error']) assert.equal(native.listenerCount(name), 0);
    assert.equal(Boolean(updates.staged), mode === 'same');
    assert.equal(shutdown.active, mode === 'same');
    if (mode === 'same') assert.deepEqual(actions, ['stop', 'install']);
    else {
      assert.deepEqual(actions, [mode === 'signature' ? 'failed' : mode === 'offline' ? 'offline' : 'withdrawn']);
      assert.equal(updater.autoInstallOnAppQuit, false);
      if (mode === 'signature' || mode === 'offline') {
        assert.deepEqual(events, [{ type: 'install_finished', mode: 'restart', target: '1.0.1', outcome: 'failure',
          error_category: mode === 'signature' ? 'signature' : 'network' }]);
      } else assert.deepEqual(events, []);
      await updates.check('scheduled');
      assert.equal(checks, 3);
      assert.equal(updates.staged.target, '1.0.1');
    }
  }
});

test('NSIS requires concrete publisher names before enabling downloads', () => {
  for (const publisher of [undefined, null, '', ' ', [], [''], [42], ['valid', '*'], 'Acme?', ['A*B'], [['nested']]]) {
    assert.throws(() => requirePublisher(publisher), /signing publisher/);
  }
  for (const publisher of ['Acme', ['Acme'], ['Acme', 'Another publisher']]) {
    assert.doesNotThrow(() => requirePublisher(publisher));
  }
});

test('manual installers use the packaged channel, Mac architecture and the available Windows installer', () => {
  for (const arch of ['x64', 'arm64']) {
    assert.equal(manualInstaller('test', 'darwin', arch), feedUrl('test') + 'latest/OpenDesign-TV-mac-' + arch + '.dmg');
    assert.equal(manualInstaller('stable', 'win32', arch), stable + 'latest/OpenDesign-TV-win-x64-setup.exe');
  }
});

test('the test build selects an isolated feed and updater cache', async t => {
  assert.equal(updateChannel({}), 'none');
  assert.equal(updateChannel({ OPENTV_UPDATE_CHANNEL: 'stable' }), 'stable');
  assert.equal(updateChannel({ OPENTV_API_ENV: 'prod', OPENTV_UPDATE_CHANNEL: 'test' }), 'test');
  assert.throws(() => updateChannel({ OPENTV_UPDATE_CHANNEL: 'auto' }));
  assert.throws(() => updateChannel({ OPENTV_API_ENV: 'test', OPENTV_UPDATE_CHANNEL: 'stable' }));
  const dir = await mkdtemp(path.join(os.tmpdir(), 'opentv-test-feed-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const name of ['electron-builder.yml', 'package.json']) {
    await writeFile(path.join(dir, name), await readFile(new URL('../' + name, import.meta.url)));
  }
  configureTestChannel(pathToFileURL(dir + path.sep));
  const config = parse(await readFile(path.join(dir, 'electron-builder.yml'), 'utf8'));
  assert.equal(config.publish.url, feedUrl('test'));
  assert.equal(config.publish.useMultipleRangeRequest, false);
  assert.equal(JSON.parse(await readFile(path.join(dir, 'package.json'), 'utf8')).name, '@opentv/desktop-test');
});

test('update readiness distinguishes running jobs, malformed replies and an unreachable service', async t => {
  const responses = [Response.json({ idle: true }), Response.json({ idle: false }), Response.json({}),
    Response.json({ idle: true }, { status: 500 })];
  t.mock.method(globalThis, 'fetch', async () => {
    if (!responses.length) throw new Error('offline');
    return responses.shift();
  });
  for (const expected of ['idle', 'busy', 'unavailable', 'unavailable', 'unavailable']) {
    assert.equal(await updateReadiness('http://localhost'), expected);
  }
});
