import assert from 'node:assert/strict';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { build } from 'vite';
import { launchBrowser, resolveChromeBinary } from './helpers/browser.ts';

declare global {
  interface Window {
    stops: string[][];
    statusRequests: AbortSignal[];
    render(settings: boolean): void;
    setPlatform(platform: string): void;
    writeOpenSkydivePrefs(prefs: { hidden: boolean }): void;
  }
}

async function openCompanion(t: TestContext) {
  const result = await build({
    configFile: false, logLevel: 'error',
    resolve: { alias: { '@': path.resolve('web/src'), '@shared': path.resolve('shared') } },
    esbuild: { jsx: 'automatic' },
    build: {
      write: false, cssCodeSplit: false,
      rollupOptions: { input: 'tests/fixtures/openskydive.tsx', output: { entryFileNames: 'entry.js' } },
    },
  });
  assert.ok('output' in result);
  const files = new Map(result.output.map(asset => [
    '/' + asset.fileName, asset.type === 'chunk' ? asset.code : asset.source,
  ]));
  const browser = await launchBrowser(t, {
    executablePath: process.env.CHROME_PATH, args: ['--no-sandbox', '--disable-gpu'],
  });
  const page = await browser.newPage();
  page.setDefaultTimeout(6000);
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(String(error)));
  await page.setRequestInterception(true);
  page.on('request', request => {
    const name = new URL(request.url()).pathname;
    if (name === '/') return request.respond({
      contentType: 'text/html', body: '<main></main><script type="module" src="/entry.js"></script>',
    });
    const body = files.get(name);
    return body ? request.respond({ contentType: 'text/javascript', body }) : request.abort();
  });
  await page.goto('http://127.0.0.1/');
  assert.deepEqual(errors, []);
  await page.waitForSelector('.otv-sk-mini-orb');
  return { page, errors };
}

test('OpenSkydive leaves idle sessions, editing shortcuts and background pages alone', {
  skip: !process.env.CHROME_PATH, timeout: 60_000,
}, async t => {
  const { page, errors } = await openCompanion(t);
  const doubleEscape = () => page.evaluate(() => {
    const handled = new KeyboardEvent('keydown', { key: 'Escape', cancelable: true });
    handled.preventDefault();
    window.dispatchEvent(handled);
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', repeat: true }));
    const afterFirst = window.stops.length;
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    return { afterFirst, stops: window.stops };
  });
  assert.deepEqual(await doubleEscape(), { afterFirst: 0, stops: [] });
  const altSpace = (tag = 'body', platform = 'MacIntel') => page.evaluate((tag, platform) => {
    window.setPlatform(platform);
    const target = tag === 'body' ? document.body : document.body.appendChild(document.createElement(tag));
    if (tag === 'div') target.contentEditable = 'true';
    target.focus();
    const event = new KeyboardEvent('keydown', { code: 'Space', altKey: true, bubbles: true, cancelable: true });
    target.dispatchEvent(event);
    if (target !== document.body) target.remove();
    return event.defaultPrevented;
  }, tag, platform);
  for (const tag of ['input', 'textarea', 'select', 'div']) assert.equal(await altSpace(tag), false, tag);
  assert.equal(await altSpace('body', 'Win32'), false);
  await page.evaluate(() => window.writeOpenSkydivePrefs({ hidden: true }));
  await page.waitForSelector('.otv-sk-mini-orb', { hidden: true });
  assert.equal(await altSpace(), false);
  assert.equal(await page.evaluate(() => window.statusRequests.length), 0);
  assert.equal(await page.evaluate(() => localStorage.getItem('otv_freefall_model')), null);

  await page.evaluate(() => window.writeOpenSkydivePrefs({ hidden: false }));
  await page.waitForSelector('.otv-sk-mini-orb');
  assert.equal(await altSpace(), true);
  await page.waitForSelector('.otv-sk-circle-btn.is-stop');
  await page.waitForFunction(() => localStorage.getItem('otv_freefall_model') === 'fixture-model');
  assert.deepEqual(await doubleEscape(), { afterFirst: 0, stops: [['project', 'session']] });

  const visibility = (hidden: boolean) => page.evaluate(hidden => {
    Object.defineProperty(document, 'hidden', { configurable: true, value: hidden });
    document.dispatchEvent(new Event('visibilitychange'));
    return window.statusRequests.map(signal => signal.aborted);
  }, hidden);
  assert.deepEqual(await visibility(true), [true]);
  assert.deepEqual(await visibility(false), [true, false]);
  await page.click('.otv-sk-circle-btn.is-open');
  await page.waitForFunction(() => window.statusRequests[1].aborted);
  assert.deepEqual(await visibility(true), [true, true]);
  await page.evaluate(() => window.render(true));
  assert.equal(await page.evaluate(() => window.statusRequests.length), 2);
  assert.deepEqual(await visibility(false), [true, true, false]);
  await page.evaluate(() => window.render(false));
  assert.deepEqual(await visibility(true), [true, true, true]);
  assert.deepEqual(await visibility(false), [true, true, true]);
  assert.deepEqual(errors, []);
});

test('double Escape still stops the Agent after the first press cancels a mic-off drive', {
  skip: !process.env.CHROME_PATH, timeout: 60_000,
}, async t => {
  const { page, errors } = await openCompanion(t);
  await page.evaluate(() => {
    navigator.mediaDevices.getDisplayMedia = async () => {
      const canvas = document.createElement('canvas');
      const stream = canvas.captureStream();
      canvas.getContext('2d')!.fillRect(0, 0, 10, 10);
      return stream;
    };
    const fetch = window.fetch;
    window.fetch = (input, init) => String(input).endsWith('/freefall-stream')
      ? Promise.resolve(Response.json({ type: 'cmd', cmd: { verb: 'click', risk: 'confirm', raw: 'test' } }))
      : fetch(input, init);
    document.querySelector<HTMLElement>('.otv-sk-mini-orb')!.click();
  });
  await page.waitForSelector('.otv-sk-pill-main');
  await page.click('.otv-sk-pill-main');
  await page.waitForSelector('.otv-sk-toggle');
  await page.click('.otv-sk-toggle');
  await page.waitForSelector('.otv-sk-sensor.is-screen');

  // Let React commit the idle state between presses without depending on CI scheduling.
  const escapeAt = (ms: number) => page.evaluate(ms => {
    const now = performance.now;
    performance.now = () => ms;
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    performance.now = now;
    return window.stops;
  }, ms);
  const cancelDrive = async (ms: number) => {
    if (!(await page.$('.otv-vc-input'))) {
      await page.click('.otv-sk-pill-main');
      await page.waitForSelector('.otv-vc-input');
    }
    await page.type('.otv-vc-input', 'test');
    await page.keyboard.press('Enter');
    await page.waitForSelector('.otv-ff-action-pill.is-warn');
    assert.equal(await page.$('.otv-sk-sensor.is-mic'), null);
    assert.deepEqual(await escapeAt(ms), []);
    await page.waitForFunction(() => !document.querySelector('.otv-ff-action-pill.is-warn') &&
      document.querySelector('.otv-sk-phase')?.textContent === 'OpenSkydive');
  };
  await cancelDrive(1000);
  assert.deepEqual(await escapeAt(1450), []);
  await cancelDrive(2000);
  assert.deepEqual(await escapeAt(2449), [['project', 'session']]);
  assert.deepEqual(await escapeAt(2500), [['project', 'session']]);
  assert.deepEqual(await escapeAt(2550), [['project', 'session']]);
  assert.deepEqual(errors, []);
});

test('stopping the microphone releases a browser grant that resolves after stop', {
  skip: !resolveChromeBinary(), timeout: 60_000,
}, async t => {
  const { page } = await openCompanion(t);
  await page.evaluate(() => {
    const pending = Promise.withResolvers<MediaStream>();
    const stream = document.createElement('canvas').captureStream();
    navigator.mediaDevices.getUserMedia = () => pending.promise;
    Object.assign(window, { grantMic: () => pending.resolve(stream), micTrack: stream.getTracks()[0] });
    window.setPlatform('MacIntel');
    document.body.dispatchEvent(new KeyboardEvent('keydown', { code: 'Space', altKey: true, bubbles: true }));
  });
  await page.waitForSelector('.otv-sk-circle-btn.is-stop');
  await page.click('.otv-sk-circle-btn.is-stop');
  await page.waitForSelector('.otv-sk-circle-btn.is-stop', { hidden: true });
  assert.equal(await page.evaluate(async () => {
    Reflect.get(window, 'grantMic')();
    await new Promise(resolve => requestAnimationFrame(resolve));
    return Reflect.get(window, 'micTrack').readyState;
  }), 'ended');
});
