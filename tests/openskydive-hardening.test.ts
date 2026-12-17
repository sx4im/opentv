import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, rm, truncate, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const home = await mkdtemp(path.join(os.tmpdir(), 'opentv-openskydive-'));
after(() => rm(home, { recursive: true, force: true }));

// Module constants are resolved on import, so isolate the data directory first.
process.env.OPENTV_OPENSKYDIVE_HOME = home;
delete process.env.OPENTV_VOICE_AMR_ENDPOINT;
delete process.env.OPENDESIGN_AMR_API_KEY;

const realFetch = globalThis.fetch;
const requests: Array<{ url: string; authorization?: string | null }> = [];
let upstream: ((url: URL, init?: RequestInit) => Response | undefined) | undefined;
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  requests.push({ url: url.href, authorization: new Headers(init?.headers).get('authorization') });
  const response = upstream?.(url, init);
  if (response) return response;
  throw new TypeError('fetch failed');
}) as typeof fetch;
after(() => { globalThis.fetch = realFetch; });

const { resolveVoiceAmrConfig, voiceCompanionRoutes } = await import('../server/voice-companion.ts');
const { cancelLocalModelDownload, startLocalModelDownload, startLocalVlmServer, stopLocalModelProcesses } =
  await import('../server/local-models.ts');
const { ChildProcessRegistry } = await import('../server/child-processes.ts');
const { resolveOpenSkydiveHome } = await import('../server/openskydive-home.ts');

const isLoopback = (href: string) => ['127.0.0.1', 'localhost', '[::1]'].includes(new URL(href).hostname);

test('OpenSkydive ships no internal endpoint, key file or personal directory', async () => {
  const files = [
    'server/voice-companion.ts', 'server/freefall-engine.ts', 'server/local-models.ts', 'server/openskydive-home.ts',
    'server/scripts/mlx_vlm_server.py', 'web/src/components/voice/VoiceCompanion.tsx',
    'web/src/components/settings/OpenSkydiveSettingsSection.tsx', 'desktop/src/permissionGuide.ts',
  ];
  for (const file of files) {
    const source = await readFile(path.join(root, file), 'utf8');
    for (const banned of [/powerformer\.net/i, /vela-link/i, /deskdive/i, /\.config['/]/]) {
      assert.doesNotMatch(source, banned, `${file} contains ${banned}`);
    }
  }
  assert.equal(resolveOpenSkydiveHome({}, '/home/user'), path.join('/home/user', '.opentv', 'openskydive'));
  assert.equal(resolveOpenSkydiveHome({ OPENTV_OPENSKYDIVE_HOME: ' /data/skydive ' }, '/home/user'),
    path.resolve('/data/skydive'));
});

test('the direct planner endpoint needs both an explicit endpoint and key', () => {
  const endpoint = 'https://planner.example.invalid/v1/chat/completions';
  assert.equal(resolveVoiceAmrConfig({}), null);
  assert.equal(resolveVoiceAmrConfig({ OPENDESIGN_AMR_API_KEY: 'key' }), null);
  assert.equal(resolveVoiceAmrConfig({ OPENTV_VOICE_AMR_ENDPOINT: endpoint }), null);
  assert.equal(resolveVoiceAmrConfig({ OPENTV_VOICE_AMR_ENDPOINT: ' ', OPENDESIGN_AMR_API_KEY: 'key' }), null);
  for (const bad of ['not a url', 'file:///etc/passwd', 'https://user:pass@planner.example.invalid/v1']) {
    assert.equal(resolveVoiceAmrConfig({ OPENTV_VOICE_AMR_ENDPOINT: bad, OPENDESIGN_AMR_API_KEY: 'key' }), null);
  }
  assert.deepEqual(resolveVoiceAmrConfig({ OPENTV_VOICE_AMR_ENDPOINT: ` ${endpoint} `, OPENDESIGN_AMR_API_KEY: ' key ' }),
    { endpoint, apiKey: 'key' });
});

test('without configuration voice routes only touch loopback services', async () => {
  const routes = voiceCompanionRoutes();
  requests.length = 0;
  const status = await (await routes.request('/status?locale=zh-CN')).json() as { amrReady: boolean };
  assert.equal(status.amrReady, false);
  const post = (route: string, body: unknown) => routes.request(route, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const turn = await (await post('/turn', {
    transcript: '帮我把第三个节点的提示词改成一只在雪地里奔跑的柴犬并且重新生成', context: {}, history: [],
  })).json() as { reply: string };
  assert.match(turn.reply, /未配置云端规划服务/);
  const recover = await (await post('/recover', { goal: 'x', errorMessage: 'unexpected failure', context: {} })).json() as {
    canAutoHeal: boolean;
  };
  assert.equal(recover.canAutoHeal, false);
  const plan = await (await post('/vision-plan', { transcript: '点击按钮', jpegBase64: 'AAAA' })).json() as {
    observation?: string;
  };
  assert.match(plan.observation ?? '', /未配置云端规划服务/);
  assert.ok(requests.length > 0);
  for (const { url } of requests) assert.ok(isLoopback(url), url);
});

test('an explicit endpoint override is still honoured', async t => {
  const endpoint = 'https://planner.example.invalid/v1/chat/completions';
  process.env.OPENTV_VOICE_AMR_ENDPOINT = endpoint;
  process.env.OPENDESIGN_AMR_API_KEY = 'fixture-key';
  t.after(() => {
    delete process.env.OPENTV_VOICE_AMR_ENDPOINT;
    delete process.env.OPENDESIGN_AMR_API_KEY;
    upstream = undefined;
  });
  upstream = url => url.href === endpoint ? Response.json({
    choices: [{ message: { content: JSON.stringify({ canAutoHeal: false, reply: '已处理', actions: [] }) } }],
  }) : undefined;
  requests.length = 0;
  const res = await voiceCompanionRoutes().request('/recover', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ goal: 'x', errorMessage: 'unexpected failure', context: {} }),
  });
  assert.equal(((await res.json()) as { reply: string }).reply, '已处理');
  const external = requests.filter(r => !isLoopback(r.url));
  assert.deepEqual(external, [{ url: endpoint, authorization: 'Bearer fixture-key' }]);
});

test('/turn and /recover reuse signed-in OpenDesign account and BYOK providers without AMR env vars', async () => {
  const calls: Array<{ providerId?: string; model?: string; requireExactProvider?: boolean }> = [];
  const fakeProviders = {
    listProviders: async () => [
      { id: 'opendesign-account', kind: 'opendesign-account', enabled: true, hasApiKey: false, name: 'OpenDesign' },
      { id: 'byok-custom', kind: 'openai-compatible', enabled: true, hasApiKey: true, defaultTextModel: 'gpt-4o-mini', name: 'BYOK' },
    ],
    getAccountStatus: async () => ({ signedIn: true }),
    listModels: async () => [
      { id: 'opendesign:deepseek-v4.1-flash', providerId: 'opendesign-account', name: 'DeepSeek V4.1 Flash' },
    ],
    generateText: async (req: { providerId?: string; model?: string; requireExactProvider?: boolean; messages: unknown[] }) => {
      calls.push({ providerId: req.providerId, model: req.model, requireExactProvider: req.requireExactProvider });
      const sys = JSON.stringify(req.messages[0] ?? '');
      if (sys.includes('错误自愈')) {
        return { content: JSON.stringify({ canAutoHeal: true, reply: '已交由 Agent 自愈', actions: [] }) };
      }
      return {
        content: JSON.stringify({
          reply: '好的，正在打开 Chrome',
          actions: [{ type: 'system.open', target: 'Google Chrome', label: '打开 Chrome' }],
        }),
      };
    },
  };
  const routes = voiceCompanionRoutes(fakeProviders as never);
  const turnRes = await routes.request('/turn', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      transcript: '帮我打开我的 chrome 浏览器',
      modelSpec: 'provider:opendesign-account:opendesign:deepseek-v4-flash-vision-exp',
      context: {},
      history: [],
    }),
  });
  const turnBody = (await turnRes.json()) as { source: string; reply: string; actions: Array<{ type: string; target?: string }> };
  assert.equal(turnBody.source, 'llm');
  assert.equal(turnBody.reply, '好的，正在打开 Chrome');
  assert.equal(turnBody.actions[0]?.type, 'system.open');
  assert.deepEqual(calls[0], {
    providerId: 'opendesign-account',
    model: 'opendesign:deepseek-v4-flash-vision-exp',
    requireExactProvider: true,
  });

  const recoverRes = await routes.request('/recover', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ goal: 'open chrome', errorMessage: 'unexpected runtime error', context: {} }),
  });
  const recoverBody = (await recoverRes.json()) as { canAutoHeal: boolean; reply: string };
  assert.equal(recoverBody.canAutoHeal, true);
  assert.equal(recoverBody.reply, '已交由 Agent 自愈');
  assert.deepEqual(calls[1], {
    providerId: 'opendesign-account',
    model: 'opendesign:deepseek-v4.1-flash',
    requireExactProvider: true,
  });
});

function alive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitFor<T>(read: () => Promise<T | undefined>, label: string): Promise<T> {
  for (let i = 0; i < 200; i++) {
    const value = await read();
    if (value !== undefined) return value;
    await delay(25);
  }
  throw new Error('Timed out waiting for ' + label);
}

// A wrapper that leaves a grandchild in its process group, like a Python
// server that forks workers. Records "<wrapper pid> <grandchild pid>".
async function fakePython(file: string, pidFile: string) {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, `#!/bin/sh\nsleep 300 &\necho "$$ $!" > '${pidFile}'\nwait\n`);
  await chmod(file, 0o755);
}

async function readPids(pidFile: string) {
  return waitFor(async () => {
    const text = (await readFile(pidFile, 'utf8').catch(() => '')).trim();
    const pids = text.split(/\s+/).map(Number);
    return pids.length === 2 && pids.every(pid => pid > 1) ? pids : undefined;
  }, pidFile);
}

async function assertReaped(pids: number[]) {
  await waitFor(async () => (pids.some(alive) ? undefined : true), 'process tree exit');
}

const posix = { skip: process.platform === 'win32' && 'POSIX process groups' };

test('model downloads join the server process registry and cancel their whole tree', { ...posix, timeout: 20000 }, async t => {
  const pidFile = path.join(home, 'download.pids');
  await fakePython(path.join(home, 'mlx-router', '.venv', 'bin', 'python'), pidFile);
  upstream = url => (url.hostname === 'huggingface.co' || url.hostname === 'hf-mirror.com')
    ? new Response(null, { status: 200 }) : undefined;
  t.after(() => { upstream = undefined; });

  // Server shutdown: the registry that owns the request reaps the tree.
  const registry = new ChildProcessRegistry();
  t.after(() => registry.close());
  assert.equal((await registry.run(() => startLocalModelDownload('whisper-base-global'))).ok, true);
  let pids = await readPids(pidFile);
  await registry.close();
  await assertReaped(pids);

  // Pausing a download stops the grandchild too, not only the wrapper.
  await rm(pidFile, { force: true });
  assert.equal((await startLocalModelDownload('whisper-base-global')).ok, true);
  pids = await readPids(pidFile);
  cancelLocalModelDownload('whisper-base-global');
  await assertReaped(pids);

  // Explicit shutdown hook, independent of the request context.
  await rm(pidFile, { force: true });
  assert.equal((await startLocalModelDownload('whisper-base-global')).ok, true);
  pids = await readPids(pidFile);
  await stopLocalModelProcesses();
  await assertReaped(pids);
});

test('the built-in local vision server is reaped with its process group', {
  skip: process.platform !== 'darwin' && 'the built-in MLX server only starts on macOS', timeout: 30000,
}, async t => {
  const pidFile = path.join(home, 'vlm.pids');
  await fakePython(path.join(home, 'mlx-vlm', '.venv', 'bin', 'python'), pidFile);
  const weights = path.join(home, 'mlx-vlm', 'qwen2.5-vl-7b-4bit');
  await mkdir(weights, { recursive: true });
  const size = 21 * 1024 * 1024;
  await writeFile(path.join(weights, '.opendive-manifest.json'), JSON.stringify({ totalBytes: size }));
  await writeFile(path.join(weights, 'model.safetensors'), '');
  await truncate(path.join(weights, 'model.safetensors'), size);

  const registry = new ChildProcessRegistry();
  t.after(() => registry.close());
  const started = await registry.run(() => startLocalVlmServer());
  assert.equal(started.ok, true, started.error);
  let pids = await readPids(pidFile);
  await registry.close();
  await assertReaped(pids);

  await rm(pidFile, { force: true });
  assert.equal((await startLocalVlmServer()).ok, true);
  pids = await readPids(pidFile);
  await stopLocalModelProcesses();
  await assertReaped(pids);
});

test('voice status recognizes upgrade-only ASR and transcription routes without a root page', async t => {
  t.after(() => { upstream = undefined; });
  upstream = url => {
    if (url.port === '8082') return new Response(null, { status: 426 });
    if (url.port !== '8080' && url.port !== '8081') return undefined;
    if (url.port === '8080' && url.pathname === '/v1/audio/transcriptions') {
      return new Response(null, { status: 405, headers: { Allow: 'POST' } });
    }
    return new Response(null, { status: 404 });
  };
  const status = await (await voiceCompanionRoutes().request('/status')).json() as {
    streamingAsrReady: boolean; whisperReady: boolean; sensevoiceReady: boolean;
  };
  assert.deepEqual([status.streamingAsrReady, status.whisperReady, status.sensevoiceReady], [true, true, false]);
});

test('a Whisper 503 reaches local voice clients as unavailability', async t => {
  t.after(() => { upstream = undefined; });
  upstream = url => url.port === '8080' ? new Response(null, { status: 503 }) : undefined;
  const response = await voiceCompanionRoutes().request('/transcribe', {
    method: 'POST', headers: { 'Content-Type': 'audio/wav' }, body: new Uint8Array(128),
  });
  assert.equal(response.status, 503);
});

test('an unrelated landing page does not provide local speech recognition', async t => {
  t.after(() => { upstream = undefined; });
  upstream = url => url.port === '8080' && url.pathname === '/'
    ? new Response('Welcome') : new Response(null, { status: 404 });
  const status = await (await voiceCompanionRoutes().request('/status')).json() as { localSttName: string };
  assert.equal(status.localSttName, 'none');
});

test('an explicit start detects POST-only speech using only synthetic silence and skips probing on drawer refresh', async t => {
  t.after(() => { upstream = undefined; });
  const posts: [string, FormDataEntryValue][][] = [];
  upstream = (url, init) => {
    if (url.port !== '8080' || url.pathname !== '/v1/audio/transcriptions') return undefined;
    if (init?.method !== 'POST') return new Response(null, { status: 404 });
    assert.ok(init.body instanceof FormData);
    posts.push([...init.body.entries()]);
    return init.body.has('file') ? Response.json({ text: 'hello' }) : Response.json({ error: 'missing file' }, { status: 422 });
  };
  const routes = voiceCompanionRoutes();
  await routes.request('/status');
  assert.deepEqual([...posts], []);
  const check = await routes.request('/status', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
  assert.equal(check.status, 200);
  assert.equal((await check.json() as { whisperReady: boolean }).whisperReady, true);
  assert.equal(posts.length, 1);
  assert.deepEqual(posts[0].map(([key]) => key), ['model', 'file']);
  assert.equal(posts[0][0][1], 'whisper-1');
  const audio = posts[0][1][1];
  assert.ok(audio instanceof File);
  assert.equal(audio.type, 'audio/wav');
  const wav = Buffer.from(await audio.arrayBuffer());
  assert.equal(wav.toString('ascii', 0, 4), 'RIFF');
  assert.ok(wav.length > 44 && wav.subarray(44).every(sample => sample === 0));
  const result = await routes.request('/transcribe', {
    method: 'POST', headers: { 'Content-Type': 'audio/wav' }, body: new Uint8Array(128),
  });
  assert.equal((await result.json() as { text: string }).text, 'hello');
});

test('a catch-all HTML shell is not an ASR endpoint', async t => {
  t.after(() => { upstream = undefined; });
  upstream = () => new Response('<html>Other app</html>', { headers: { 'Content-Type': 'text/html' } });
  const routes = voiceCompanionRoutes();
  for (const method of ['GET', 'POST']) {
    const status = await (await routes.request('/status', { method })).json() as { whisperReady: boolean; sensevoiceReady: boolean };
    assert.deepEqual([status.whisperReady, status.sensevoiceReady], [false, false]);
  }
});

test('a catch-all JSON response does not authorize microphone capture on explicit start', async t => {
  t.after(() => { upstream = undefined; });
  upstream = () => Response.json({});
  const response = await voiceCompanionRoutes().request('/status', { method: 'POST' });
  const status = await response.json() as { whisperReady: boolean; sensevoiceReady: boolean };
  assert.deepEqual([status.whisperReady, status.sensevoiceReady], [false, false]);
});

test('explicit speech checks use POST availability even behind a 405 or HTML landing page', async t => {
  t.after(() => { upstream = undefined; });
  upstream = (url, init) => {
    if (url.port === '8081') return init?.method === 'POST'
      ? new Response(null, { status: 503 }) : new Response(null, { status: 405, headers: { Allow: 'POST' } });
    if (url.port === '8080') return init?.method === 'POST'
      ? Response.json({ text: '' })
      : new Response('<html>Welcome</html>', { headers: { 'Content-Type': 'text/html' } });
    return undefined;
  };
  const response = await voiceCompanionRoutes().request('/status', { method: 'POST' });
  const status = await response.json() as { whisperReady: boolean; sensevoiceReady: boolean };
  assert.deepEqual([status.sensevoiceReady, status.whisperReady], [false, true]);
});

test('neither generic nor missing audio validation errors establish that weights are loaded', async t => {
  t.after(() => { upstream = undefined; });
  const routes = voiceCompanionRoutes();
  for (const code of [400, 415, 422]) {
    upstream = url => url.port === '8081'
      ? Response.json({ detail: [{ type: 'missing', loc: ['body', 'audio'] }] }, { status: 422 })
      : Response.json({ error: 'bad request' }, { status: code });
    const status = await (await routes.request('/status', { method: 'POST' })).json() as {
      sensevoiceReady: boolean; whisperReady: boolean;
    };
    assert.deepEqual([status.sensevoiceReady, status.whisperReady], [false, false]);
  }
});

test('plain text missing-file responses cannot authorize capture', async t => {
  t.after(() => { upstream = undefined; });
  upstream = (url, init) => {
    if (url.port === '8081' && new Headers(init?.headers).get('content-type') === 'audio/wav') {
      return new Response('Missing audio', { status: 400 });
    }
    if (url.port === '8080' && init?.body instanceof FormData && init.body.get('model') === 'whisper-1') {
      return new Response('file is required', { status: 422 });
    }
    return new Response('Unsupported Media Type', { status: 415 });
  };
  const status = await (await voiceCompanionRoutes().request('/status', { method: 'POST' })).json() as {
    sensevoiceReady: boolean; whisperReady: boolean;
  };
  assert.deepEqual([status.sensevoiceReady, status.whisperReady], [false, false]);
});

test('missing model files never count as missing request audio', async t => {
  t.after(() => { upstream = undefined; });
  upstream = url => Response.json({ error: url.port === '8080' ? 'model file not found' : 'missing model file' }, { status: 400 });
  const status = await (await voiceCompanionRoutes().request('/status', { method: 'POST' })).json() as {
    sensevoiceReady: boolean; whisperReady: boolean;
  };
  assert.deepEqual([status.sensevoiceReady, status.whisperReady], [false, false]);
});

test('SenseVoice checks send a valid silent WAV even if the server rejects empty input', async t => {
  t.after(() => { upstream = undefined; });
  upstream = (url, init) => {
    if (url.port !== '8081') return undefined;
    const data = init?.body;
    if (!(data instanceof Uint8Array) || data.length <= 44) return new Response('Invalid WAV', { status: 400 });
    const wav = Buffer.from(data);
    assert.equal(wav.toString('ascii', 0, 4), 'RIFF');
    assert.equal(wav.toString('ascii', 8, 12), 'WAVE');
    assert.equal(wav.readUInt32LE(24), 16000);
    assert.equal(wav.readUInt32LE(40), wav.length - 44);
    assert.ok(wav.subarray(44).every(sample => sample === 0));
    return Response.json({ text: '' });
  };
  const status = await (await voiceCompanionRoutes().request('/status', { method: 'POST' })).json() as { sensevoiceReady: boolean };
  assert.equal(status.sensevoiceReady, true);
});

test('Whisper can validate required inputs before discovering absent model weights', async t => {
  t.after(() => { upstream = undefined; });
  upstream = (url, init) => {
    if (url.port !== '8080') return undefined;
    return init?.body instanceof FormData && init.body.has('file')
      ? Response.json({ error: 'No model loaded' }, { status: 503 })
      : Response.json({ detail: [{ type: 'missing', loc: ['body', 'file'] }] }, { status: 422 });
  };
  const response = await voiceCompanionRoutes().request('/status', { method: 'POST' });
  assert.equal((await response.json() as { whisperReady: boolean }).whisperReady, false);
});

test('startup allows a valid cold inference longer than the health check budget', async () => {
  const { probeVoiceService } = await import('../server/voice-readiness.ts');
  const slow: typeof fetch = async (_input, init) => {
    await delay(950, undefined, { signal: init?.signal ?? undefined });
    return Response.json({ text: '' });
  };
  const results = await Promise.all(['sensevoice', 'whisper'].map(kind =>
    probeVoiceService('http://localhost', kind as 'sensevoice' | 'whisper', slow, true)));
  assert.deepEqual(results, [true, true]);
});

test('an ASR service can redirect a POST to its trailing-slash route without losing the WAV', async t => {
  const { createServer } = await import('node:http');
  const { once } = await import('node:events');
  const { probeVoiceService } = await import('../server/voice-readiness.ts');
  const calls: string[] = [];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    calls.push(`${req.method} ${req.url} ${Buffer.concat(chunks).toString('ascii', 0, 4)}`);
    if (req.url === '/asr') res.writeHead(307, { location: '/asr/' }).end();
    else res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ text: '' }));
  });
  server.listen(0, '127.0.0.1');
  t.after(() => { server.close(); });
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const url = `http://127.0.0.1:${address.port}/asr`;
  assert.equal(await probeVoiceService(url, 'sensevoice', realFetch, true), true);
  assert.deepEqual(calls, ['POST /asr RIFF', 'POST /asr/ RIFF']);
});
