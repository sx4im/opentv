import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { transformSync } from 'esbuild';

test('macOS permission guide registers TCC, auto-returns on active permission grant, and supports Back to App', async t => {
  const url = new URL('../src/permissionGuide.ts', import.meta.url);
  const require = createRequire(url);
  const { code } = transformSync(await readFile(url, 'utf8'), {
    loader: 'ts', format: 'cjs', platform: 'node', supported: { 'dynamic-import': false },
  });
  let accessibility = false;
  let screenCapture = false;
  const axPromptCalls = [];
  const openedPanes = [];
  const guideWindows = [];
  class MockGuideWindow extends EventEmitter {
    constructor() {
      super();
      this.destroyed = false;
      this.scripts = [];
      this.webContents = {
        executeJavaScript: async script => { this.scripts.push(script); return true; },
      };
      guideWindows.push(this);
    }
    setAlwaysOnTop() {}
    setVisibleOnAllWorkspaces() {}
    async loadURL(u) { this.url = u; }
    showInactive() { this.shown = true; }
    moveTop() {}
    isDestroyed() { return this.destroyed; }
    close() {
      if (this.destroyed) return;
      this.destroyed = true;
      this.emit('closed');
    }
  }
  const electronApi = {
    BrowserWindow: MockGuideWindow,
    nativeImage: { createFromPath: () => ({ isEmpty: () => true }), createEmpty: () => ({ isEmpty: () => true }) },
    screen: { getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 1440, height: 900 } }) },
    shell: { openExternal: async () => {} },
    systemPreferences: {
      isTrustedAccessibilityClient(prompt) {
        if (prompt) axPromptCalls.push(true);
        return accessibility;
      },
      getMediaAccessStatus: kind => (kind === 'screen' && screenCapture ? 'granted' : 'not-determined'),
    },
  };
  const electronMock = { ...electronApi, app: { relaunch() {}, exit() {} }, desktopCapturer: { getSources: async () => [] } };
  const mod = { exports: {} };
  let overlayVisible = false;
  const overlay = {
    updateSystemCursorOverlay() { overlayVisible = true; },
    closeCursorOverlayWindow() { overlayVisible = false; },
  };
  runInNewContext(code, {
    module: mod,
    exports: mod.exports,
    require: id => id === './cursorOverlay.ts' ? overlay : id === 'electron' ? electronMock : require(id),
    process: { platform: 'darwin', execPath: '/Applications/OpenDesign TV.app/Contents/MacOS/OpenDesign TV' },
    setTimeout, clearTimeout, setInterval, clearInterval,
  });
  const { openPermissionGuideWindow, closePermissionGuideWindow, handlePermissionIpc } = mod.exports;
  t.after(() => closePermissionGuideWindow());

  let returned = 0;
  await openPermissionGuideWindow({
    pane: 'accessibility',
    preloadPath: '/tmp/preload.cjs',
    electronApi,
    locale: 'zh-CN',
    openSettings: async pane => { openedPanes.push(pane); },
    pollIntervalMs: 15,
    autoCloseDelayMs: 25,
    onBothGranted: () => { returned++; },
  });
  assert.deepEqual(axPromptCalls, [true]);
  assert.deepEqual(openedPanes, ['accessibility']);
  assert.equal(guideWindows.length, 1);
  assert.equal(guideWindows[0].isDestroyed(), false);

  // Flipping Accessibility alone should close the guide and bring the main app back.
  accessibility = true;
  await new Promise(resolve => setTimeout(resolve, 90));
  assert.equal(guideWindows[0].isDestroyed(), true);
  assert.equal(returned, 1);
  assert.ok(guideWindows[0].scripts.some(s => s.includes('"returning":true')));

  // Opening Screen Recording while Accessibility is already granted must not auto-close,
  // even if the user peeks back at the already-granted Accessibility tab.
  await openPermissionGuideWindow({
    pane: 'screen',
    preloadPath: '/tmp/preload.cjs',
    electronApi,
    locale: 'en-US',
    openSettings: async pane => { openedPanes.push(pane); },
    pollIntervalMs: 15,
    autoCloseDelayMs: 25,
    onBothGranted: () => { returned++; },
  });
  assert.equal(axPromptCalls.length, 1);
  await openPermissionGuideWindow({
    pane: 'accessibility',
    preloadPath: '/tmp/preload.cjs',
    electronApi,
    locale: 'en-US',
    openSettings: async pane => { openedPanes.push(pane); },
    pollIntervalMs: 15,
    autoCloseDelayMs: 25,
    onBothGranted: () => { returned++; },
  });
  await new Promise(resolve => setTimeout(resolve, 70));
  assert.equal(guideWindows[1].isDestroyed(), false);
  assert.equal(returned, 1);

  // Back to App passes returnToApp=true and focuses the main window; close (×) passes false.
  const focused = [];
  const mainWin = { isDestroyed: () => false };
  const host = {
    mainWindow: () => mainWin,
    fromMain: () => false,
    preloadPath: '/tmp/preload.cjs',
    iconPath: () => undefined,
    focusMain: win => focused.push(win),
  };
  const guideEvent = { sender: guideWindows[1].webContents, senderFrame: null };
  handlePermissionIpc(host, 'close-permission-guide', guideEvent, [true]);
  assert.equal(guideWindows[1].isDestroyed(), true);
  assert.deepEqual(focused, [mainWin]);

  await openPermissionGuideWindow({
    pane: 'screen',
    preloadPath: '/tmp/preload.cjs',
    electronApi,
    openSettings: async () => {},
    pollIntervalMs: 50,
    autoCloseDelayMs: 50,
  });
  const guideEvent2 = { sender: guideWindows[2].webContents, senderFrame: null };
  handlePermissionIpc(host, 'close-permission-guide', guideEvent2, [false]);
  assert.equal(guideWindows[2].isDestroyed(), true);
  assert.equal(focused.length, 1);

  await t.test('a policy close cancels a guide still opening settings or loading its page', async () => {
    const options = { pane: 'screen', preloadPath: host.preloadPath, electronApi };
    const opening = openPermissionGuideWindow({ ...options, openSettings: async () => {} });
    closePermissionGuideWindow();
    await opening;
    assert.equal(guideWindows.length, 3);

    class InterruptedWindow extends MockGuideWindow {
      async loadURL() { closePermissionGuideWindow(); }
    }
    await openPermissionGuideWindow({
      ...options, electronApi: { ...electronApi, BrowserWindow: InterruptedWindow }, openSettings: async () => {},
    });
    assert.equal(guideWindows[3].isDestroyed(), true);
    assert.equal(guideWindows[3].shown, undefined);
  });
  await t.test('disabling voice revokes a pending window capture and closes or cancels cursor overlays', async () => {
    mainWin.webContents = { capturePage: async () => ({
      isEmpty: () => false, getSize: () => ({ width: 100 }), toJPEG: () => Buffer.from('image'),
    }) };
    const verified = { ...host, fromMain: () => true };
    const show = () => handlePermissionIpc(verified, 'cursor-overlay', guideEvent, [{ action: 'move' }]);
    await show();
    assert.equal(overlayVisible, true);
    const frame = handlePermissionIpc(verified, 'capture-window', guideEvent, []);
    const pending = show();
    mod.exports.stopVoiceWindows();
    await pending;
    assert.equal(overlayVisible, false);
    assert.equal(await frame, null);
  });
});
