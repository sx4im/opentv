import assert from 'node:assert/strict';
import { generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { pathToFileURL } from 'node:url';
import { createServer } from './fixtures/server.ts';
import { canonicalJson, canonicalJsonBytes } from '../server/signed-config/canonical.ts';
import { desktopRuntimeConfig, RuntimeConfigStore } from '../server/signed-config/store.ts';
import { defaultRuntimeConfig } from '../shared/runtime-config.ts';
import { manageOpenDesignFixture } from './opendesign-fixture.ts';

// Ephemeral fixtures only. The OpenMotion v1 signer signs these three bodies independently.
const root = generateKeyPairSync('ed25519');
const daily = generateKeyPairSync('ed25519');
const spki = (key: KeyObject) => key.export({ type: 'spki', format: 'der' }).toString('base64');
const signature = (key: KeyObject, body: object) => sign(null, canonicalJsonBytes(body), key).toString('base64');
const epoch = Date.UTC(2026, 0, 1);
const iso = (minutes: number) => new Date(epoch + minutes * 60_000).toISOString();
const flags = { pricingPageEnabled: false, hostedSkillsCatalogEnabled: false, communityContentReady: true };
const payload = {
  product: 'opentv', channel: 'stable', featureFlags: flags,
  notices: [{ en: '<b>Maintenance</b>', zh: '维护中' }], minAppVersion: '9.8.7',
};

function envelope(sequence = 1, overrides = {}, metadata = {}, cert = {}) {
  const body = { formatVersion: 1, sequence, issuedAt: iso(0), expiresAt: iso(180),
    payload: { ...payload, ...overrides }, ...metadata };
  const certificate = { keyId: 'daily-1', publicKeySpkiBase64: spki(daily.publicKey),
    notBefore: iso(-60), notAfter: iso(240), ...cert };
  return { ...body, signature: signature(daily.privateKey, body),
    certificate: { ...certificate, rootSignature: signature(root.privateKey, certificate) } };
}

async function fixture(t: TestContext) {
  const home = await mkdtemp(path.join(os.tmpdir(), 'tv-runtime-'));
  t.after(() => rm(home, { recursive: true, force: true, maxRetries: 3 }));
  let minutes = 0;
  let incoming: unknown = envelope();
  const urls: string[] = [];
  const fetcher: typeof fetch = async (url, init) => {
    urls.push(String(url));
    assert.equal(init?.redirect, 'error');
    assert.equal(init?.cache, 'no-cache');
    if (incoming instanceof Error) throw incoming;
    return incoming instanceof Response ? incoming : Response.json(incoming);
  };
  const options = { home, channel: 'stable' as const, rootSpki: spki(root.publicKey),
    now: () => epoch + minutes * 60_000, fetcher };
  const store = new RuntimeConfigStore(options);
  return {
    store, options, urls, file: path.join(home, 'signed-config', 'stable.json'),
    advance(next: unknown, by = 5) { minutes += by; incoming = next; },
  };
}

test('OpenMotion canonical bytes, build-only trust, coalesced background refresh and bounded fallback', async t => {
  assert.equal(canonicalJson({ b: [2, { z: 0, a: '汉' }], a: true }), '{"a":true,"b":[2,{"a":"汉","z":0}]}');
  assert.equal(desktopRuntimeConfig(), undefined);
  const f = await fixture(t);
  const { store, urls } = f;
  assert.deepEqual(store.current(), defaultRuntimeConfig);
  store.start();
  t.after(() => store.close());
  assert.deepEqual(store.current(), defaultRuntimeConfig);
  await Promise.all([store.refresh(), store.refresh()]);
  await store.refresh();
  assert.deepEqual(urls, ['https://releases.open-design.ai/opentv/desktop/config/stable.json']);
  assert.deepEqual(store.current().featureFlags, flags);
  for (const bad of [new Error('offline'), new Response('', { status: 503 }), new Response('{'),
    new Response(JSON.stringify(envelope(2, { notices: [] })) + ' '.repeat(65536))]) {
    f.advance(bad);
    await store.refresh();
    assert.deepEqual(store.current().notices, payload.notices);
  }
  assert.equal(urls.length, 5);
  const restarted = new RuntimeConfigStore(f.options);
  assert.deepEqual(restarted.current(), store.current());
  const other = new RuntimeConfigStore({ ...f.options, channel: 'test' });
  await other.refresh();
  assert.equal(urls.at(-1), 'https://releases.open-design.ai/opentv/desktop/config/test.json');
  assert.deepEqual(other.current(), defaultRuntimeConfig);
  f.advance(envelope(2), 180);
  assert.deepEqual(store.current(), defaultRuntimeConfig);
  assert.deepEqual(new RuntimeConfigStore(f.options).current(), defaultRuntimeConfig);
});

test('shutdown cancels a stalled refresh and prevents future requests', async t => {
  const f = await fixture(t);
  let requests = 0;
  const store = new RuntimeConfigStore({ ...f.options, fetcher: async (_, init) => {
    requests++;
    return new Promise<Response>((_, reject) => {
      init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason), { once: true });
    });
  } });
  store.start();
  assert.deepEqual(store.current(), defaultRuntimeConfig);
  await store.close();
  f.advance(envelope(), 30);
  await store.refresh();
  assert.equal(requests, 1);
});

test('rejects bad signatures, untrusted keys, invalid dates, channel confusion and out-of-bounds fields', async t => {
  const f = await fixture(t);
  const signed = envelope();
  const invalid = [
    { ...signed, payload: { ...payload, notices: [] } },
    { ...signed, certificate: { ...signed.certificate, keyId: 'edited' } },
    { ...signed, revocations: { issuedAt: iso(0), revokedKeyIds: [], rootSignature: signed.signature } },
    envelope(1, { product: 'other' }), envelope(1, { channel: 'test' }),
    envelope(1, { featureFlags: { pricingPageEnabled: 'true' } }),
    { ...signed, unknown: true }, { ...signed, certificate: { ...signed.certificate, unknown: true } },
    envelope(1, { notices: [{ en: 'Hello', zh: 42 }] }),
    envelope(1, { notices: [{ en: 'x'.repeat(241) }] }), envelope(1, { minAppVersion: 'invalid' }),
    envelope(0), envelope(1, {}, { formatVersion: 2 }), envelope(1, {}, { issuedAt: iso(170) }),
    envelope(1, {}, { expiresAt: iso(0) }), envelope(1, {}, {}, { notBefore: iso(1) }),
    envelope(1, {}, {}, { notAfter: iso(2) }),
  ];
  for (const item of invalid) {
    f.advance(item);
    await f.store.refresh();
    assert.deepEqual(f.store.current(), defaultRuntimeConfig);
  }
  assert.equal(f.urls.length, invalid.length);
  f.advance(signed);
  const untrusted = new RuntimeConfigStore({ ...f.options, rootSpki: spki(daily.publicKey) });
  await untrusted.refresh();
  assert.deepEqual(untrusted.current(), defaultRuntimeConfig);
});

test('authenticates future payload fields, preserves them for cache verification and exposes only known values', async t => {
  const f = await fixture(t);
  const future = envelope(2, {
    allowedOrigins: ['https://example.invalid'],
    featureFlags: { ...flags, executable: true },
    notices: [{ ...payload.notices[0], url: 'https://example.invalid' }],
  });
  // Neither altering an unknown field nor adding one to a previously signed body is valid.
  for (const item of [future, envelope(2)]) {
    f.advance({ ...item, payload: { ...item.payload, allowedOrigins: [] } });
    await f.store.refresh();
    assert.deepEqual(f.store.current(), defaultRuntimeConfig);
  }
  f.advance(future);
  await f.store.refresh();
  const expected = { featureFlags: flags, notices: payload.notices, minAppVersion: '9.8.7' };
  for (const store of [f.store, new RuntimeConfigStore(f.options)]) {
    assert.deepEqual(JSON.parse(JSON.stringify(store.current())), expected);
  }
});

test('cache re-verification preserves sequence through conflicts, tampering, revocation and rotation', async t => {
  const f = await fixture(t);
  f.advance(envelope(5));
  await f.store.refresh();
  const saved = JSON.parse(await readFile(f.file, 'utf8'));
  await writeFile(f.file, '{');
  assert.deepEqual(new RuntimeConfigStore(f.options).current(), defaultRuntimeConfig);
  await writeFile(f.file, JSON.stringify({ ...saved, envelope: envelope(4) }));
  assert.deepEqual(new RuntimeConfigStore(f.options).current(), defaultRuntimeConfig);
  saved.envelope.payload.notices = [];
  await writeFile(f.file, JSON.stringify(saved));
  assert.deepEqual(new RuntimeConfigStore(f.options).current(), defaultRuntimeConfig);
  for (const sequence of [4, 5]) {
    f.advance(envelope(sequence, { notices: [] }));
    await f.store.refresh();
    assert.deepEqual(f.store.current().notices, payload.notices);
  }
  const body = { issuedAt: iso(1), revokedKeyIds: ['daily-1'] };
  f.advance({ ...envelope(1), revocations: { ...body, rootSignature: signature(root.privateKey, body) } });
  await f.store.refresh();
  assert.deepEqual(f.store.current(), defaultRuntimeConfig);
  const restarted = new RuntimeConfigStore(f.options);
  for (const item of [envelope(6), envelope(4, {}, {}, { keyId: 'daily-2' })]) {
    f.advance(item);
    await restarted.refresh();
    assert.deepEqual(restarted.current(), defaultRuntimeConfig);
  }
  f.advance(envelope(6, {}, {}, { keyId: 'daily-2' }));
  await restarted.refresh();
  assert.deepEqual(restarted.current().featureFlags, flags);
});

test('sidecar projects verified settings, blocks checkout, and switches a warm hosted skill store live', async t => {
  const f = await fixture(t);
  const home = f.options.home;
  const manifest = await readFile('skills/catalog.json', 'utf8');
  let reads = 0;
  const studio = await createServer({
    runtimeConfig: f.store, projectsDir: path.join(home, 'projects'), configPath: path.join(home, 'config.json'),
    templatesPath: path.join(home, 'templates.json'), enableWatcher: false,
    skills: { homeDir: home, sourceMode: 'hosted', fetcher: async () => { reads++; return new Response(manifest); } },
  });
  t.after(() => studio.close());
  assert.equal((await studio.skillStore.listCatalog()).source.mode, 'hosted');
  const read = () => studio.app.request('/api/runtime-config?wake=1');
  const result = await read();
  assert.equal(result.headers.get('Cache-Control'), 'no-store');
  assert.deepEqual(await result.json(), { featureFlags: flags, notices: payload.notices, minAppVersion: '9.8.7' });
  for (const response of [
    await studio.app.request('/api/billing/recharge', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
    }),
    await studio.app.request('/api/billing/balance'),
  ]) {
    assert.equal(response.status, 503);
    assert.equal(response.headers.get('Cache-Control'), 'no-store');
    assert.deepEqual(await response.json(), { error: 'wallet_unavailable' });
  }
  for (const refresh of [false, true]) {
    assert.equal((await studio.skillStore.listCatalog({ refresh })).source.mode, 'repository');
  }
  assert.equal(reads, 1);
  f.advance(envelope(2, { featureFlags: {}, notices: [] }));
  await read();
  assert.equal((await studio.skillStore.listCatalog({ refresh: true })).source.mode, 'hosted');
  assert.equal(reads, 2);
});

test('stdio check and managed setup probes honor the signed skills switch without changing the launcher', async t => {
  const f = await fixture(t);
  const { home } = f.options;
  const env = manageOpenDesignFixture(t, home);
  // Intercept network access inside the real stdio child, including the managed launcher path.
  const preload = path.join(home, 'offline.mjs');
  const marker = path.join(home, 'catalog-requested');
  await writeFile(preload, `
    import { writeFileSync } from 'node:fs';
    globalThis.fetch = async input => {
      if (String(input).endsWith('/catalog.json')) writeFileSync(new URL('./catalog-requested', import.meta.url), 'yes');
      return new Response(null, { status: 503 });
    };
  `);
  env.setEnvironment({
    HOME: home, USERPROFILE: home, OPENTV_HOME: home, OPENTV_TELEMETRY: '0', TMPDIR: os.tmpdir(),
    OPENTV_DESKTOP_APP: '1', OPENTV_DESKTOP_PACKAGED: '1', OPENTV_SKILLS_SOURCE: 'hosted',
    NODE_OPTIONS: '--import=' + pathToFileURL(preload).href,
  });
  await f.store.refresh();
  const studio = await createServer({
    runtimeConfig: f.store, projectsDir: path.join(home, 'projects'), configPath: path.join(home, 'config.json'),
    templatesPath: path.join(home, 'templates.json'), enableWatcher: false,
  });
  env.trackStudio(studio);
  const probe = async (route: 'check' | 'setup') => {
    const result = await studio.app.request('/api/mcp/' + route, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(route === 'check' ? { mode: 'stdio' } :
        { host: 'codex', transport: 'stdio', launcherOnly: true, installSkills: false }),
    });
    assert.equal(result.status, 200);
    const body = await result.json();
    const check = body.stdio ?? body.verification;
    assert.equal(check.ok, true, check.error);
    assert.ok(check.resources.some((uri: string) => uri.startsWith('opentv://skills/')));
  };
  await probe('check');
  await probe('setup');
  await assert.rejects(readFile(marker), { code: 'ENOENT' });
  assert.doesNotMatch(await readFile(path.join(home, 'run-mcp.mjs'), 'utf8'), /OPENTV_SKILLS_SOURCE/);
  assert.equal(process.env.OPENTV_SKILLS_SOURCE, 'hosted');
  f.advance(envelope(2, { featureFlags: {} }));
  await f.store.refresh();
  await probe('check');
  assert.equal(await readFile(marker, 'utf8'), 'yes');
});

test('closing pricing during checkout replaces the finalized intent response with an uncached 503', async t => {
  const f = await fixture(t);
  const { home } = f.options;
  const env = manageOpenDesignFixture(t, home);
  env.setEnvironment({
    HOME: home, USERPROFILE: home, AMR_HOME: home, LOCALAPPDATA: home, XDG_DATA_HOME: home,
    OPENTV_VELA_BIN: path.join(home, 'no-vela'), OPENTV_TELEMETRY: '0',
  });
  await writeFile(path.join(home, 'config.json'), JSON.stringify({
    profiles: { prod: { controlKey: 'mock-control', user: { id: 'owner' } } },
  }));
  const workspace = { workspaceId: 'A', activeWorkspaceId: 'A', workspaceName: 'Studio', lifecycleState: 'active',
    permissions: { canManageBilling: true }, workspaceMemberId: 'owner', role: 'owner', workspaceType: 'personal', isDefault: true };
  let issued = false;
  t.mock.method(globalThis, 'fetch', async (input: string | Request) => {
    const { pathname } = new URL(new Request(input).url);
    if (pathname.endsWith('/workspaces')) return Response.json({ items: [workspace] });
    if (pathname.endsWith('/current')) return Response.json(workspace);
    if (pathname.endsWith('/billing/snapshot')) return Response.json({
      ...workspace, apiWallet: { enabled: true, balanceUsd: '0' }, plan: {}, permissions: { canRecharge: true },
    });
    if (pathname.endsWith('/auth/intents')) {
      await f.store.refresh();
      issued = true;
      return Response.json({ intentId: 'must-not-escape' });
    }
    return new Response(null, { status: 404 });
  });
  const studio = await createServer({
    runtimeConfig: f.store, projectsDir: path.join(home, 'projects'), configPath: path.join(home, 'tv.json'),
    templatesPath: path.join(home, 'templates.json'), enableWatcher: false,
  });
  env.trackStudio(studio);
  const { accountScope } = await studio.providers.getAccountStatus();
  assert.ok(accountScope);
  const response = await studio.app.request('/api/billing/recharge', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-OpenTV-Account-Scope': accountScope },
    body: JSON.stringify({ workspaceId: 'A', amountUsd: 20 }),
  });
  assert.ok(issued);
  assert.equal(f.store.current().featureFlags.pricingPageEnabled, false);
  assert.equal(response.status, 503);
  assert.equal(response.headers.get('Cache-Control'), 'no-store');
  assert.deepEqual(await response.json(), { error: 'wallet_unavailable' });
});

test('desktop hides direct pricing before page load, renders notices as text, and refreshes on wake', async t => {
  const executablePath = process.env.CHROME_PATH;
  if (!executablePath) return t.skip('Requires CHROME_PATH and built web/dist');
  const f = await fixture(t);
  const home = f.options.home;
  const env = manageOpenDesignFixture(t, home);
  env.setEnvironment({ HOME: home, USERPROFILE: home, PATH: process.env.PATH,
    TMPDIR: os.tmpdir(), OPENTV_TELEMETRY: '0', OPENTV_HOME: home });
  t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 503 }));
  await f.store.refresh();
  const studio = await createServer({
    runtimeConfig: f.store, projectsDir: path.join(home, 'projects'), configPath: path.join(home, 'config.json'),
    templatesPath: path.join(home, 'templates.json'), enableWatcher: false, writeRuntimeState: false,
  });
  env.trackStudio(studio);
  const { url } = await studio.listen(0, '127.0.0.1');
  const browser = await env.launchBrowser({ executablePath, args: ['--no-sandbox', '--disable-gpu'] });
  const page = await browser.newPage();
  page.setDefaultTimeout(10000);
  const requests: string[] = [];
  await page.evaluateOnNewDocument(() => {
    Object.assign(window, { __OPENTV_DESKTOP__: { platform: 'darwin', insetLeft: 76 } });
  });
  let signedIn = false;
  await page.setRequestInterception(true);
  page.on('request', req => {
    requests.push(req.url());
    if (signedIn && new URL(req.url()).pathname === '/api/account/status') {
      return void req.respond({ contentType: 'application/json', body: JSON.stringify({
        account: { signedIn: true, userId: 'mock-user', personalWithoutWorkspace: true },
      }) });
    }
    if (req.url().startsWith(url) || req.url().startsWith('data:')) void req.continue();
    else void req.abort();
  });
  await page.goto(url + '/pricing?lang=en', { waitUntil: 'domcontentloaded' });
  const wake = () => page.evaluate(() => window.dispatchEvent(new Event('focus')));
  const notice = '[data-testid="runtime-notices"]';
  await page.waitForSelector(notice);
  await page.waitForSelector('[data-testid="not-found-page"]');
  assert.equal(await page.$eval(notice, el => el.textContent), payload.notices[0]!.en);
  assert.equal(await page.$(notice + ' b'), null);
  // The banner owns the traffic-light inset. Only an actual session bar adds session height.
  assert.deepEqual(await page.evaluate(() => {
    const row = document.querySelector<HTMLElement>('.otv-row1-start')!;
    const toast = document.createElement('div');
    toast.className = 'otv-toast-stack';
    document.querySelector('.otv-app')!.append(toast);
    const style = getComputedStyle(toast);
    const result = {
      inset: row.hasAttribute('data-window-inset'), padding: row.style.paddingLeft,
      wordmark: getComputedStyle(row.querySelector('.otv-wordmark')!).display !== 'none',
      banner: Boolean(style.getPropertyValue('--banner-h')), session: Boolean(style.getPropertyValue('--session-h')),
    };
    toast.remove();
    return result;
  }), { inset: false, padding: '', wordmark: true, banner: true, session: false });
  assert.equal(await page.$('[data-testid="nav-pricing"]'), null);
  assert.ok(!requests.some(p => p.includes('PricingPage') || p.includes('/api/pricing/')));
  f.advance(envelope(2, { featureFlags: {}, notices: [] }));
  await wake();
  await page.waitForSelector('.tv-pricing');
  assert.ok(await page.$('[data-testid="nav-pricing"]'));
  assert.equal(await page.$(notice), null);
  assert.equal(await page.$eval('.otv-app', el => getComputedStyle(el).getPropertyValue('--otv-notice-height')), '');
  f.advance(envelope(3));
  await wake();
  await page.waitForSelector(notice);
  await page.waitForSelector('[data-testid="not-found-page"]');
  assert.equal(await page.$('.tv-pricing'), null);
  assert.equal(f.urls.length, 3);
  await page.goto(url + '/academy?lang=zh', { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('[data-testid="academy-view"]');
  assert.equal(await page.$('[data-testid="academy-coming-soon"]'), null);
  assert.equal(await page.$eval(notice, el => el.textContent), payload.notices[0]!.zh);
  f.advance(envelope(4, { featureFlags: {}, notices: [] }));
  await wake();
  await page.waitForSelector('[data-testid="academy-coming-soon"]');
  await page.click('[data-testid="dismiss-banner"]');
  await page.waitForSelector('.otv-row1-start[data-window-inset]');
  assert.equal(await page.$eval('.otv-row1-start', el => (el as HTMLElement).style.paddingLeft), '76px');

  signedIn = true;
  await page.goto(url + '/settings/account?lang=en', { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('[data-testid="account-workspace-row"]');
  await page.waitForSelector('[data-testid="settings-opendesign-go-link"]');
  const voiceNav = '[data-testid="settings-nav-openskydive"]';
  await page.waitForSelector(voiceNav);
  // Exercise real display tracks without OS permissions or a desktop session.
  await page.evaluate(() => {
    const canvas = document.createElement('canvas');
    const stream = canvas.captureStream(1);
    const track = stream.getVideoTracks()[0]!;
    navigator.mediaDevices.getDisplayMedia = async () => {
      canvas.getContext('2d')!.fillRect(0, 0, 20, 20);
      return stream;
    };
    Object.defineProperty(window, 'sharedTrack', { value: track });
  });
  await page.waitForSelector('.otv-sk-mini-orb');
  await page.$eval('.otv-sk-mini-orb', el => (el as HTMLElement).click());
  await page.$eval('.otv-sk-pill-main', el => (el as HTMLElement).click());
  await page.waitForSelector('.otv-sk-toggle');
  await page.$eval('.otv-sk-toggle.is-on', el => (el as HTMLElement).click());
  await page.waitForSelector('.otv-sk-toggle:not(.is-on)');
  await page.$eval('.otv-sk-toggle', el => (el as HTMLElement).click());
  await page.waitForSelector('.otv-sk-sensor.is-screen');
  await page.$eval('.otv-sk-pill-main', el => (el as HTMLElement).click());
  await page.waitForSelector('.otv-sk-toggle', { hidden: true });
  await page.evaluate(() => Object.defineProperty(document, 'hidden', { value: true, configurable: true }));
  f.advance(envelope(5, { killSwitches: { openSkydive: false }, notices: Array.from({ length: 3 }, () => ({ en: 'Maintenance '.repeat(20) })) }));
  await f.store.refresh();
  await wake();
  await page.waitForSelector(notice);
  assert.equal(await page.$('[data-testid="settings-opendesign-go-link"]'), null);
  assert.equal(await page.$(voiceNav), null);
  await page.waitForFunction(() => Reflect.get(window, 'sharedTrack').readyState === 'ended');
  assert.equal(await page.evaluate(() => document.body.textContent?.includes('OpenDesign Go Console')), false);
  for (const width of [800, 1200]) {
    await page.setViewport({ width, height: 850 });
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    const layout = await page.evaluate(() => {
      const banner = document.querySelector('.otv-announcement')!.getBoundingClientRect();
      const toast = document.createElement('div');
      toast.className = 'otv-toast-stack';
      document.querySelector('.otv-app')!.append(toast);
      const height = parseFloat(getComputedStyle(toast).getPropertyValue('--banner-h'));
      const top = toast.getBoundingClientRect().top;
      toast.remove();
      return { height, top, bottom: banner.bottom, actual: banner.height };
    });
    assert.ok(layout.actual > 94);
    assert.equal(layout.height, layout.actual);
    assert.ok(layout.top > layout.bottom);
  }
  f.advance(envelope(6));
  await f.store.refresh();
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForSelector(voiceNav);
  const rescan = '[data-testid="local-agents-rescan-btn"]';
  await page.goto(url + '/settings/local?lang=en', { waitUntil: 'domcontentloaded' });
  await page.waitForSelector(rescan);
  assert.equal(await page.$eval(rescan, el => (el as HTMLButtonElement).disabled), false);
  f.advance(envelope(7, { killSwitches: { localAgentsAutoDetect: false, openSkydive: false } }));
  await f.store.refresh();
  await wake();
  await page.waitForSelector(voiceNav, { hidden: true });
  assert.equal(await page.$eval(rescan, el => (el as HTMLButtonElement).disabled), true);
  const panel = '[data-testid="settings-agents-panel"]';
  assert.equal(await page.$eval(panel + ' .otv-sc-list-footer button', el => (el as HTMLButtonElement).disabled), true);
  assert.equal(await page.$(panel + ' [data-testid="local-agent-inspect-btn"]:enabled'), null);
  const restored = page.waitForResponse(res => new URL(res.url()).pathname === '/api/agents' && res.ok(), { timeout: 5000 });
  f.advance(envelope(8));
  await f.store.refresh();
  await wake();
  await restored;
  await page.waitForSelector(rescan + ':enabled');
});

test('signed kill switches are optional, bounded, sticky on failure and reversible', async t => {
  const f = await fixture(t);
  await f.store.refresh();
  assert.deepEqual(f.store.current().killSwitches ?? {}, {});
  const switches = { openSkydive: false, localAgentsAutoDetect: true, localH3Install: false, autoUpdateDownload: false };
  f.advance(envelope(2, { killSwitches: { ...switches, extra: 'ignored' } }));
  await f.store.refresh();
  assert.deepEqual(f.store.current().killSwitches, switches);
  assert.deepEqual(new RuntimeConfigStore(f.options).current().killSwitches, switches);
  for (const invalid of [new Error('offline'), envelope(3, { killSwitches: { openSkydive: 'true' } }),
    { ...envelope(3), payload: { ...payload, killSwitches: {} } }]) {
    f.advance(invalid);
    await f.store.refresh();
    assert.deepEqual(f.store.current().killSwitches, switches);
  }
  f.advance(envelope(3, { killSwitches: { localAgentsAutoDetect: false } }));
  await f.store.refresh();
  assert.deepEqual(f.store.current().killSwitches, { localAgentsAutoDetect: false });
  f.advance(envelope(4));
  await f.store.refresh();
  assert.deepEqual(f.store.current().killSwitches ?? {}, {});
});

test('background poll reports verified changes and expiry even with no foreground window', async t => {
  const f = await fixture(t);
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
  const sent: (string | undefined)[] = [];
  f.store.start(config => sent.push(config.minAppVersion));
  t.after(() => f.store.close());
  await f.store.refresh();
  assert.deepEqual(sent, [undefined, '9.8.7']);
  f.advance(envelope(2, { minAppVersion: '9.9.0' }, { expiresAt: iso(3) }), 2);
  t.mock.timers.tick(120_000);
  assert.equal(f.urls.length, 2);
  await f.store.refresh();
  assert.equal(sent.at(-1), '9.9.0');
  f.advance(new Error('offline'), 1);
  t.mock.timers.tick(60_000);
  assert.equal(sent.at(-1), undefined);
});

test('sidecar blocks disabled module entry points live but preserves cleanup and MCP access', async t => {
  const f = await fixture(t);
  const home = f.options.home;
  const env = manageOpenDesignFixture(t, home);
  env.setEnvironment({ HOME: home, USERPROFILE: home, OPENTV_HOME: home, OPENTV_TELEMETRY: '0' });
  const studio = await createServer({
    runtimeConfig: f.store, projectsDir: path.join(home, 'projects'), configPath: path.join(home, 'config.json'),
    templatesPath: path.join(home, 'templates.json'), enableWatcher: false, writeRuntimeState: false,
  });
  env.trackStudio(studio);
  await studio.listen(0, '127.0.0.1');
  await f.store.refresh();
  const post = (route: string, body = '{}') => studio.app.request('/api/' + route, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body,
  });
  const voice = () => post('voice-companion/local-models/cancel');
  const h3 = () => post('local-h3/start', '{"port":-1}');
  assert.equal((await h3()).status, 400);
  f.advance(envelope(2, { killSwitches: { openSkydive: false, localAgentsAutoDetect: false, localH3Install: false } }));
  await f.store.refresh();
  for (const request of [
    () => studio.app.request('/api/voice-companion/status'), () => post('voice-companion/system-action'),
    () => studio.app.request('/api/agents'), () => studio.app.request('/api/agents?refresh=true'),
    () => post('agents/nonexistent/inspect'), h3, () => post('local-h3/connect'),
    () => post('local-h3/start', '{"engine":"h3-ncnn","port":-1}'), () => post('local-h3/connect', '{"engine":"h3-ncnn"}'),
  ]) {
    const result = await request();
    assert.equal(result.status, 503);
    assert.equal(result.headers.get('Cache-Control'), 'no-store');
  }
  assert.notEqual((await voice()).status, 503);
  assert.equal((await post('local-h3/cancel')).status, 200);
  assert.equal((await studio.app.request('/api/mcp/config')).status, 200);
  const { startLocalH3 } = await import('../server/providers/h3-install.ts');
  // MCP and the embedded agent share the same setup primitive and provider.
  assert.throws(() => startLocalH3(studio.providers, { port: -1 }), /disabled/);
  f.advance(envelope(3, { killSwitches: {} }));
  await f.store.refresh();
  assert.equal((await h3()).status, 400);
  assert.equal((await studio.app.request('/api/voice-companion/status')).status, 200);
});

test('startup waits for the initial signed switches before touching detected MCP hosts', async t => {
  const f = await fixture(t);
  const home = f.options.home;
  const env = manageOpenDesignFixture(t, home);
  const { mkdir } = await import('node:fs/promises');
  await mkdir(path.join(home, '.codex'));
  const existing = '[mcp_servers.other]\nurl = "http://127.0.0.1:9999/mcp"\n';
  const hostFile = path.join(home, '.codex', 'config.toml');
  await writeFile(hostFile, existing);
  env.setEnvironment({
    HOME: home, USERPROFILE: home, OPENTV_HOME: home, OPENTV_TELEMETRY: '0', OPENTV_AUTO_CONNECT_MCP: '1',
    CI: '', NODE_TEST_CONTEXT: '', NODE_ENV: '',
  });
  const response = Promise.withResolvers<Response>();
  const runtimeConfig = new RuntimeConfigStore({ ...f.options, fetcher: () => response.promise });
  const studio = await createServer({
    runtimeConfig, projectsDir: path.join(home, 'projects'), configPath: path.join(home, 'config.json'),
    templatesPath: path.join(home, 'templates.json'), enableWatcher: false, writeRuntimeState: true,
  });
  env.trackStudio(studio);
  await studio.listen(0, '127.0.0.1');
  const discovery = studio.app.request('/api/agents');
  let delivered = false;
  const config = Promise.resolve(studio.app.request('/api/mcp/config')).then(result => { delivered = true; return result; });
  // Offline policy refreshes can outlast the two-second host integration budget.
  await new Promise(resolve => setTimeout(resolve, 2600));
  const premature = delivered;
  response.resolve(Response.json(envelope(1, { killSwitches: { localAgentsAutoDetect: false } })));
  assert.equal((await discovery).status, 503);
  await runtimeConfig.refresh();
  const status = await config;
  assert.equal(premature, false);
  assert.deepEqual((await status.json()).newHosts, []);
  assert.equal(await readFile(hostFile, 'utf8'), existing);
});

test('disabling voice aborts pending model work before it can spawn a downloader', async t => {
  const f = await fixture(t);
  const home = f.options.home;
  const env = manageOpenDesignFixture(t, home);
  env.setEnvironment({ HOME: home, USERPROFILE: home, PATH: '', OPENTV_HOME: home, OPENTV_TELEMETRY: '0' });
  const studio = await createServer({
    runtimeConfig: f.store, projectsDir: path.join(home, 'projects'), configPath: path.join(home, 'config.json'),
    templatesPath: path.join(home, 'templates.json'), enableWatcher: false, writeRuntimeState: false,
  });
  env.trackStudio(studio);
  await studio.listen(0, '127.0.0.1');
  await f.store.refresh();
  const probing = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  t.mock.method(globalThis, 'fetch', async () => {
    probing.resolve();
    await finish.promise;
    return new Response(null, { status: 200 });
  });
  const pending = studio.app.request('/api/voice-companion/local-models/download', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"id":"whisper-base-global"}',
  });
  await probing.promise;
  f.advance(envelope(2, { killSwitches: { openSkydive: false } }));
  await f.store.refresh();
  finish.resolve();
  const response = await pending;
  assert.equal(response.status, 400);
  assert.equal((await response.json()).ok, false);
});

test('a missing text-node CLI cannot trigger full discovery when automatic scans are disabled', async t => {
  const f = await fixture(t);
  const home = f.options.home;
  const env = manageOpenDesignFixture(t, home);
  env.setEnvironment({ HOME: home, USERPROFILE: home, OPENTV_HOME: home, OPENTV_TELEMETRY: '0' });
  f.advance(envelope(1, { killSwitches: { localAgentsAutoDetect: false } }));
  const studio = await createServer({
    runtimeConfig: f.store, projectsDir: path.join(home, 'projects'), configPath: path.join(home, 'config.json'),
    templatesPath: path.join(home, 'templates.json'), enableWatcher: false, writeRuntimeState: false,
  });
  env.trackStudio(studio);
  await studio.listen(0, '127.0.0.1');
  await f.store.refresh();
  const { BUILTIN_LOCAL_AGENTS, clearAgentDiscoveryCache } = await import('../server/agents/discovery.ts');
  clearAgentDiscoveryCache();
  const index = BUILTIN_LOCAL_AGENTS.findIndex(def => def.id === 'codex');
  const original = BUILTIN_LOCAL_AGENTS[index];
  BUILTIN_LOCAL_AGENTS[index] = { ...original, bin: 'opentv-missing-agent-for-runtime-test', binAliases: [] };
  const other = BUILTIN_LOCAL_AGENTS.findIndex(def => def.id === 'agy');
  const unrelated = BUILTIN_LOCAL_AGENTS[other];
  let scanned = false;
  BUILTIN_LOCAL_AGENTS[other] = { ...unrelated, get bin() { scanned = true; return unrelated.bin; } };
  t.after(() => {
    BUILTIN_LOCAL_AGENTS[index] = original;
    BUILTIN_LOCAL_AGENTS[other] = unrelated;
    clearAgentDiscoveryCache();
  });
  await assert.rejects(studio.providers.generateText({
    providerId: 'local-agent', model: 'local-agent/codex', messages: [{ role: 'user', content: 'hello' }],
  }), /codex/i);
  assert.equal(scanned, false);
  const { resolveDiscoveredAgentBinary } = await import('../server/agents/discovery.ts');
  let enabled = true;
  const resolving = resolveDiscoveredAgentBinary('codex', () => enabled);
  enabled = false;
  assert.equal(await resolving, null);
  assert.equal(scanned, false);
});

test('cold starts guard shared MCP H3 setup without blocking diagnostics', async t => {
  const f = await fixture(t);
  const home = f.options.home;
  const env = manageOpenDesignFixture(t, home);
  env.setEnvironment({ HOME: home, USERPROFILE: home, OPENTV_HOME: home, OPENTV_TELEMETRY: '0' });
  const response = Promise.withResolvers<Response>();
  const runtimeConfig = new RuntimeConfigStore({ ...f.options, fetcher: () => response.promise });
  const studio = await createServer({
    runtimeConfig, projectsDir: path.join(home, 'projects'), configPath: path.join(home, 'config.json'),
    templatesPath: path.join(home, 'templates.json'), enableWatcher: false, writeRuntimeState: false,
  });
  env.trackStudio(studio);
  await studio.listen(0, '127.0.0.1');
  const { startLocalH3 } = await import('../server/providers/h3-install.ts');
  const launch = () => startLocalH3(studio.providers, { port: -1 });
  // Diagnostic archive requests have a shorter timeout than the policy fetch.
  // Unrelated probes must start immediately, without triggering Agent discovery.
  const catalog = t.mock.method(studio.templateStore, 'getCatalogStatus');
  const diagnostics = studio.app.request('/api/diagnostics/export');
  await new Promise(resolve => setImmediate(resolve));
  const started = catalog.mock.callCount();
  try {
    assert.throws(launch, /disabled/);
  } finally {
    response.resolve(Response.json(envelope(1)));
  }
  await runtimeConfig.refresh();
  assert.throws(launch, /Invalid H3 installation options/);
  assert.equal((await diagnostics).status, 200);
  assert.ok(started > 0);
});

test('disabling automatic discovery during custom registration stops pending saves and post-save scans', async t => {
  const f = await fixture(t);
  const home = f.options.home;
  const env = manageOpenDesignFixture(t, home);
  env.setEnvironment({ HOME: home, USERPROFILE: home, OPENTV_HOME: home, OPENTV_TELEMETRY: '0' });
  const studio = await createServer({
    runtimeConfig: f.store, projectsDir: path.join(home, 'projects'), configPath: path.join(home, 'config.json'),
    templatesPath: path.join(home, 'templates.json'), enableWatcher: false, writeRuntimeState: false,
  });
  env.trackStudio(studio);
  await studio.listen(0, '127.0.0.1');
  await f.store.refresh();
  const { getProviderService } = await import('../server/providers/store.ts');
  const disable = async (sequence: number) => {
    f.advance(envelope(sequence, { killSwitches: { localAgentsAutoDetect: false } }));
    await f.store.refresh();
  };
  const save = t.mock.method(getProviderService(), 'saveCustomAgent', async () => { await disable(4); return []; });
  const body = JSON.stringify({ id: 'example', label: 'Example', bin: 'example' });
  const post = { method: 'POST', headers: { 'Content-Type': 'application/json' }, body };
  const route = '/api/agents/custom';
  const request = new Request('http://localhost' + route, post);
  request.headers.set('host', 'localhost');
  t.mock.method(request, 'text', async () => { await disable(2); return body; });
  const rejected = await studio.app.fetch(request, { incoming: { socket: { remoteAddress: '127.0.0.1', localPort: 80 } } });
  assert.equal(rejected.status, 503);
  assert.equal(save.mock.callCount(), 0);
  f.advance(envelope(3));
  await f.store.refresh();
  const accepted = await studio.app.request(route, post);
  assert.equal(save.mock.callCount(), 1);
  assert.deepEqual((await accepted.json()).agents, []);
});

test('explicit custom turns keep saved arguments without probing the CLI when discovery is disabled', async t => {
  const f = await fixture(t);
  const home = f.options.home;
  const configPath = path.join(home, 'config.json');
  const env = manageOpenDesignFixture(t, home);
  env.setEnvironment({ HOME: home, USERPROFILE: home, OPENTV_HOME: home, OPENTV_CONFIG_PATH: configPath, OPENTV_TELEMETRY: '0' });
  const agentId = 'custom-no-probe';
  await writeFile(configPath, JSON.stringify({ customAgents: [{
    id: agentId, label: 'Local', bin: process.execPath, argsTemplate: ['-e', 'console.log("saved arguments")'],
  }] }));
  f.advance(envelope(1, { killSwitches: { localAgentsAutoDetect: false } }));
  const studio = await createServer({
    runtimeConfig: f.store, projectsDir: path.join(home, 'projects'), configPath,
    templatesPath: path.join(home, 'templates.json'), enableWatcher: false, writeRuntimeState: false,
  });
  env.trackStudio(studio);
  await studio.listen(0, '127.0.0.1');
  await f.store.refresh();
  const messages: string[] = [];
  const run = Reflect.get(studio.agentRuntime, 'runLocalCliTurn');
  await run.call(studio.agentRuntime, { agentId }, home, 'hello', '', '', undefined, new AbortController().signal, {
    onStatus() {}, onMessageDelta() {}, onMessageComplete(_id: string, text: string) { messages.push(text); },
  });
  assert.deepEqual(messages, ['saved arguments']);
  await assert.rejects(readFile(path.join(home, 'agent-discovery-cache.json')), { code: 'ENOENT' });
});

test('a signed voice shutdown aborts a live Freefall provider and discards late control commands', async t => {
  const f = await fixture(t);
  const home = f.options.home;
  const env = manageOpenDesignFixture(t, home);
  env.setEnvironment({ HOME: home, USERPROFILE: home, OPENTV_HOME: home, OPENTV_TELEMETRY: '0' });
  const studio = await createServer({
    runtimeConfig: f.store, projectsDir: path.join(home, 'projects'), configPath: path.join(home, 'config.json'),
    templatesPath: path.join(home, 'templates.json'), enableWatcher: false, writeRuntimeState: false,
  });
  env.trackStudio(studio);
  await studio.listen(0, '127.0.0.1');
  await f.store.refresh();
  t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 503 }));
  const finish = Promise.withResolvers<void>();
  let signal: AbortSignal | undefined;
  t.mock.method(studio.providers, 'generateText', async (request: { signal: AbortSignal; onDelta: (s: string) => void }) => {
    signal = request.signal;
    await finish.promise;
    request.onDelta('click 100 100\n');
    return { content: '' };
  });
  const request = () => studio.app.request('/api/voice-companion/freefall-stream', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ transcript: 'fixture', round: 2, jpegBase64: 'test', modelSpec: 'provider:mock:vision' }),
  });
  const response = await request();
  assert.equal(signal?.aborted, false);
  f.advance(envelope(2, { killSwitches: { openSkydive: false } }));
  await f.store.refresh();
  finish.resolve();
  const text = await response.text();
  assert.match(text, /"type":"meta"/);
  assert.doesNotMatch(text, /"type":"cmd"/);
  assert.equal(signal?.aborted, true);
  f.advance(envelope(3));
  await f.store.refresh();
  assert.match(await (await request()).text(), /"type":"cmd"/);
});
