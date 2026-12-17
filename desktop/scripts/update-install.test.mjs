import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import { createDesktopUpdates, createShutdown } from '../src/updates.ts';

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
    assert.equal(Boolean(updates.staged), mode === 'same' || mode === 'offline');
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

test('each four-hour poll draws fresh jitter up to fifteen minutes either way', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  let checks = 0;
  const values = [0, 1, 0.5];
  const updater = Object.assign(new EventEmitter(), {
    async checkForUpdates() { checks++; return { isUpdateAvailable: false }; },
  });
  const updates = createDesktopUpdates({
    packaged: true, platform: 'win32', env: {}, random: () => values.shift(), load: async () => updater,
  });
  const stop = updates.start(new EventEmitter());
  t.mock.timers.tick(12_000);
  await new Promise(resolve => setImmediate(resolve));
  for (const [delay, expected] of [[225 * 60_000 - 12_000, 1], [255 * 60_000, 2]]) {
    t.mock.timers.tick(delay - 1);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(checks, expected);
    t.mock.timers.tick(1);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(checks, expected + 1);
  }
  stop();
});

export function installTests({ nsisFixture }) {
  test('offline quit disarms NSIS within three seconds without losing the package or claiming installation', async t => {
    const fixture = await nsisFixture(t);
    const { updates, events, updater, calls } = fixture;
    await updates.check('startup');
    calls.length = events.length = 0;
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const late = Promise.withResolvers();
    updater.checkForUpdates = () => late.promise;
    const shutdown = createShutdown(async () => calls.push('stop'), () => {
      calls.push('quit');
      fixture.quit(0);
    }, assert.fail, { staged: () => updates.staged, report: e => events.push(e), flush: async () => {} }, updates.prepareInstall);
    const done = shutdown.quit();
    t.mock.timers.tick(3000);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(calls, ['stop', 'quit']);
    await done;
    late.resolve({ isUpdateAvailable: false });
    assert.equal(updates.staged.target, '1.2.3');
    assert.equal(updater.autoInstallOnAppQuit, false);
    assert.ok(!events.some(e => e.type === 'install_started'));
  });

}
