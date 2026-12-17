import assert from 'node:assert/strict';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { build } from 'vite';
import { launchBrowser, resolveChromeBinary } from './helpers/browser.ts';

declare global {
  interface Window {
    stops: string[][];
    finishStatus(): void;
    statusRequests: AbortSignal[];
    render(settings: boolean): void;
    setPlatform(platform: string): void;
    writeOpenSkydivePrefs(prefs: { hidden?: boolean; sttEngine?: 'stream' | 'local' }): void;
    speech: {
      sensevoiceReady: boolean; whisperReady: boolean; streamingAsrReady: boolean;
      checkMethod?: string; status: number; transcribe: number; microphones: number; stopped: number;
      pendingHandshake?: boolean; disconnect?: () => void; socketClosed?: boolean; socketAvailable?: boolean; response: number; speak(): void; partial(text: string): void; turns: string[];
    };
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
    executablePath: resolveChromeBinary() ?? undefined, args: ['--no-sandbox', '--disable-gpu'],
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
  await page.click('.otv-sk-pill-main');
  await page.waitForSelector('.otv-vc-input');

  // Let React commit the idle state between presses without depending on CI scheduling.
  const escapeAt = (ms: number) => page.evaluate(ms => {
    const now = performance.now;
    performance.now = () => ms;
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    performance.now = now;
    return window.stops;
  }, ms);
  const cancelDrive = async (ms: number) => {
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

async function openLocalMic(t: TestContext, engine: 'stream' | 'local') {
  const { page, errors } = await openCompanion(t);
  await page.evaluate(engine => {
    window.writeOpenSkydivePrefs({ sttEngine: engine });
    document.querySelector<HTMLElement>('.otv-sk-mini-orb')!.click();
    let processAudio: (() => void) | undefined;
    let partial: (text: string) => void;
    let clock = 1000;
    const speech = window.speech = {
      sensevoiceReady: false, whisperReady: false, streamingAsrReady: false,
      status: 0, transcribe: 0, microphones: 0, stopped: 0, response: 200,
      partial(text: string) { partial(text); },
      turns: [] as string[],
      speak() {
        // Cross the VAD gate and the 450 ms interim interval without wall-clock sleeps.
        const now = performance.now;
        performance.now = () => clock;
        try {
          for (let i = 0; i < 5; i++) {
            clock += 128;
            processAudio?.();
          }
        } finally {
          performance.now = now;
        }
      },
    };
    const fetch = window.fetch;
    window.fetch = async (input, init) => {
      if (String(input).startsWith('/api/voice-companion/status')) {
        speech.status++;
        window.speech.checkMethod = init?.method;
        return Response.json({ ...speech, streamingAsrWsUrl: 'ws://127.0.0.1:8082', localSttName: speech.whisperReady ? 'Whisper' :
          speech.sensevoiceReady ? 'SenseVoice' : speech.streamingAsrReady ? 'Zipformer' : 'none' });
      }
      if (String(input).endsWith('/turn')) {
        speech.turns.push(JSON.parse(String(init?.body)).transcript);
        return Response.json({ actions: [], turnComplete: false });
      }
      if (String(input).endsWith('/transcribe')) {
        speech.transcribe++;
        return Response.json({ text: 'hello', ms: 12 }, { status: speech.response });
      }
      return fetch(input, init);
    };
    navigator.mediaDevices.getUserMedia = async () => {
      speech.microphones++;
      return { getTracks: () => [{ stop() { speech.stopped++; } }] } as unknown as MediaStream;
    };
    Object.assign(window, {
      AudioContext: class {
        sampleRate = 16000;
        createMediaStreamSource() { return { connect() {} }; }
        createScriptProcessor() {
          const processor = { connect() {}, onaudioprocess: (_event: unknown) => {} };
          processAudio = () => processor.onaudioprocess({ inputBuffer: { getChannelData: () => new Float32Array(2048).fill(0.1) } });
          return processor;
        }
        async close() { processAudio = undefined; }
      },
      WebSocket: class {
        onclose?: () => void;
        onopen?: () => void;
        onerror?: () => void;
        onmessage?: (event: { data: string }) => void;
        static OPEN = 1;
        readyState = 1;
        send() {}
        constructor() {
          window.speech.disconnect = () => { this.readyState = 3; this.onclose?.(); };
          partial = text => this.onmessage?.({ data: JSON.stringify({ type: 'partial', text }) });
          if (window.speech.pendingHandshake) return;
          queueMicrotask(() => (window.speech.socketAvailable ?? speech.streamingAsrReady) ? this.onopen?.() : this.onerror?.());
        }
        close() { window.speech.socketClosed = true; }
      },
    });
  }, engine);
  await page.waitForSelector('.otv-sk-circle-btn.is-mic');
  return { page, errors };
}

const micTest = { skip: !resolveChromeBinary(), timeout: 60_000 };

test('no local recognizer prevents listening and transcription and offers model settings', micTest, async t => {
  const { page, errors } = await openLocalMic(t, 'stream');
  await page.click('.otv-sk-circle-btn.is-mic');
  await page.waitForSelector('.otv-sk-pill.is-listening, .otv-sk-meta[role="status"]');
  await page.evaluate(() => window.speech.speak());
  assert.deepEqual(await page.evaluate(() => {
    const { status, microphones, transcribe } = window.speech;
    return { status, microphones, transcribe, listening: !!document.querySelector('.otv-sk-pill.is-listening') };
  }), { status: 1, microphones: 0, transcribe: 0, listening: false });
  assert.equal(await page.evaluate(() => window.speech.checkMethod), 'POST');
  assert.match(await page.$eval('.otv-sk-meta', el => el.textContent), /speech model/i);
  await page.click('.otv-sk-pill-main');
  assert.equal(await page.evaluate(() => document.body.dataset.settings), 'openskydive');
  assert.deepEqual(errors, []);
});

test('a 503 stops active transcription, clears listening and allows retry with Whisper', micTest, async t => {
  const { page, errors } = await openLocalMic(t, 'local');
  await page.evaluate(() => { window.speech.sensevoiceReady = true; });
  await page.click('.otv-sk-circle-btn.is-mic');
  await page.waitForSelector('.otv-sk-pill.is-listening');
  await page.evaluate(() => window.speech.speak());
  await page.waitForFunction(() => document.querySelector('.otv-sk-sub')?.textContent === 'hello');
  await page.evaluate(() => { window.speech.response = 503; window.speech.speak(); });
  await page.evaluate(() => window.speech.speak());
  assert.deepEqual(await page.evaluate(() => [window.speech.transcribe, window.speech.stopped]), [2, 1]);
  await page.waitForSelector('.otv-sk-circle-btn.is-mic');
  assert.equal(await page.$('.otv-sk-pill.is-listening'), null);
  assert.match(await page.$eval('.otv-sk-meta', el => el.textContent), /speech model/i);

  await page.evaluate(() => Object.assign(window.speech, { sensevoiceReady: false, whisperReady: true, response: 200 }));
  await page.click('.otv-sk-circle-btn.is-mic');
  await page.waitForSelector('.otv-sk-pill.is-listening');
  await page.evaluate(() => window.speech.speak());
  assert.deepEqual(await page.evaluate(() => [window.speech.status, window.speech.transcribe]), [2, 3]);
  assert.deepEqual(errors, []);
});

test('streaming alone can listen and a local-only model still transcribes in stream mode', micTest, async t => {
  const { page, errors } = await openLocalMic(t, 'stream');
  await page.evaluate(() => { window.speech.streamingAsrReady = true; });
  await page.click('.otv-sk-circle-btn.is-mic');
  await page.waitForSelector('.otv-sk-pill.is-listening');
  assert.match(await page.$eval('.otv-sk-sub', el => el.textContent), /Zipformer/);
  await page.click('.otv-sk-circle-btn.is-stop');
  await page.evaluate(() => Object.assign(window.speech, { streamingAsrReady: false, sensevoiceReady: true }));
  await page.click('.otv-sk-circle-btn.is-mic');
  await page.waitForSelector('.otv-sk-pill.is-listening');
  await page.evaluate(() => window.speech.speak());
  await page.waitForFunction(() => document.querySelector('.otv-sk-sub')?.textContent === 'hello');
  assert.equal(await page.evaluate(() => window.speech.transcribe), 1);
  assert.deepEqual(errors, []);
});

test('a 503 during optional polishing keeps streaming speech and stops polishing', micTest, async t => {
  const { page, errors } = await openLocalMic(t, 'stream');
  await page.evaluate(() => Object.assign(window.speech, { streamingAsrReady: true, sensevoiceReady: true, response: 503 }));
  await page.click('.otv-sk-circle-btn.is-mic');
  await page.waitForSelector('.otv-sk-pill.is-listening');
  await page.evaluate(() => { window.speech.speak(); window.speech.partial('hello'); });
  await page.waitForFunction(() => window.speech.turns.length || window.speech.stopped);
  assert.deepEqual(await page.evaluate(() => window.speech.turns), ['hello']);
  await page.evaluate(() => window.speech.partial('hello all'));
  await page.waitForFunction(() => window.speech.turns.includes('hello all'));
  assert.deepEqual(await page.evaluate(() => [window.speech.transcribe, window.speech.stopped]), [1, 0]);
  assert.deepEqual(errors, []);
});

test('a denied streaming microphone does not direct the user to download models', micTest, async t => {
  const { page, errors } = await openLocalMic(t, 'stream');
  await page.evaluate(() => {
    window.speech.streamingAsrReady = true;
    navigator.mediaDevices.getUserMedia = async () => { throw new DOMException('Denied', 'NotAllowedError'); };
  });
  await page.click('.otv-sk-circle-btn.is-mic');
  await page.waitForFunction(() => /microphone|speech model/i.test(document.querySelector('.otv-sk-meta')!.textContent));
  assert.match(await page.$eval('.otv-sk-sub', el => el.textContent), /microphone/i);
  assert.equal(await page.$('.otv-sk-pill.is-listening'), null);
  assert.deepEqual(errors, []);
});

test('a second mic click cancels a pending recognition check before capture', micTest, async t => {
  const { page, errors } = await openLocalMic(t, 'local');
  await page.evaluate(() => {
    window.fetch = (_input, init) => new Promise(resolve => {
      window.statusRequests.push(init!.signal!);
      window.finishStatus = () => resolve(Response.json({ whisperReady: true }));
    });
  });
  await page.click('.otv-sk-circle-btn.is-mic');
  await page.click('.otv-sk-circle-btn');
  assert.equal(await page.evaluate(() => {
    window.finishStatus();
    return window.statusRequests[0]?.aborted;
  }), true);
  assert.equal(await page.evaluate(() => window.speech.microphones), 0);
  assert.deepEqual(errors, []);
});

test('a working ASR WebSocket can upgrade even when the HTTP status probe failed', micTest, async t => {
  const { page, errors } = await openLocalMic(t, 'stream');
  await page.evaluate(() => { window.speech.socketAvailable = true; });
  await page.click('.otv-sk-circle-btn.is-mic');
  await page.waitForSelector('.otv-sk-pill.is-listening, .otv-sk-meta[role="status"]');
  assert.match(await page.$eval('.otv-sk-sub', el => el.textContent), /Zipformer/);
  assert.deepEqual(errors, []);
});

test('cancelling a pending microphone permission request closes the ASR socket immediately', micTest, async t => {
  const { page, errors } = await openLocalMic(t, 'stream');
  await page.evaluate(() => {
    window.speech.streamingAsrReady = true;
    navigator.mediaDevices.getUserMedia = () => new Promise(() => { window.speech.microphones++; });
  });
  await page.click('.otv-sk-circle-btn.is-mic');
  await page.waitForFunction(() => window.speech.microphones === 1);
  await page.click('.otv-sk-circle-btn.is-stop');
  assert.equal(await page.evaluate(() => window.speech.socketClosed), true);
  assert.deepEqual(errors, []);
});

test('a stream that disconnects during microphone setup falls back to a ready local model', micTest, async t => {
  const { page, errors } = await openLocalMic(t, 'stream');
  await page.evaluate(() => {
    window.speech.streamingAsrReady = true;
    window.speech.sensevoiceReady = true;
    const capture = navigator.mediaDevices.getUserMedia;
    navigator.mediaDevices.getUserMedia = async () => {
      window.speech.disconnect?.();
      return capture();
    };
  });
  await page.click('.otv-sk-circle-btn.is-mic');
  await page.waitForFunction(() => /microphone|SenseVoice/i.test(document.querySelector('.otv-sk-sub')!.textContent));
  assert.match(await page.$eval('.otv-sk-sub', el => el.textContent), /SenseVoice/);
  await page.evaluate(() => window.speech.speak());
  assert.equal(await page.evaluate(() => window.speech.transcribe), 1);
  assert.deepEqual(errors, []);
});

test('a pending ASR handshake is closed as soon as startup is cancelled', micTest, async t => {
  const { page, errors } = await openLocalMic(t, 'stream');
  await page.evaluate(() => { window.speech.pendingHandshake = true; });
  await page.click('.otv-sk-circle-btn.is-mic');
  await page.waitForFunction(() => !!window.speech.disconnect);
  await page.click('.otv-sk-circle-btn.is-stop');
  assert.equal(await page.evaluate(() => window.speech.socketClosed), true);
  assert.deepEqual(errors, []);
});

test('loss of the only active streaming recognizer releases capture', micTest, async t => {
  const { page, errors } = await openLocalMic(t, 'stream');
  await page.evaluate(() => { window.speech.streamingAsrReady = true; });
  await page.click('.otv-sk-circle-btn.is-mic');
  await page.waitForSelector('.otv-sk-pill.is-listening');
  await page.evaluate(() => window.speech.disconnect?.());
  assert.equal(await page.evaluate(() => window.speech.stopped), 1);
  await page.waitForSelector('.otv-sk-meta[role="status"]');
  assert.match(await page.$eval('.otv-sk-meta', el => el.textContent), /speech model/i);
  assert.equal(await page.$('.otv-sk-pill.is-listening'), null);
  assert.deepEqual(errors, []);
});
