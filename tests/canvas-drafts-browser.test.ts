import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { createServer } from '../server/index.ts';
import { browserTestConfig } from './helpers/browser.ts';
import { manageOpenDesignFixture } from './opendesign-fixture.ts';

async function fixtureForDraft(t: TestContext) {
  const { executablePath, screenshots } = browserTestConfig;
  if (!executablePath || !existsSync('web/dist/index.html')) {
    t.skip('Requires npm run build and CHROME_PATH');
    return;
  }
  const home = await mkdtemp(path.join(os.tmpdir(), 'canvas drafts '));
  const fixture = manageOpenDesignFixture(t, home);
  fixture.setEnvironment({ HOME: home, PATH: browserTestConfig.path, OPENTV_TELEMETRY: '0' });
  const studio = await createServer({
    projectsDir: path.join(home, 'projects'), configPath: path.join(home, 'config.json'),
    templatesPath: path.join(home, 'templates.json'), enableWatcher: false, tracking: { spmA: null },
  });
  fixture.trackStudio(studio);
  await studio.providers.updateUserSettings({ locale: 'en-US' });
  const { store } = studio;
  const { project, canvas } = await store.createProject({ name: 'Night train' });
  const { node } = await store.addNode(project.id, canvas.id, {
    type: 'text', position: { x: 150, y: 150 }, data: { label: 'Opening scene' },
  });
  const { url } = await studio.listen(0, '127.0.0.1');
  const browser = await fixture.launchBrowser({ executablePath, args: ['--no-sandbox', '--disable-gpu'] });
  const open = async (route: string) => {
    const page = await browser.newPage();
    page.setDefaultTimeout(12_000);
    await page.setViewport({ width: 1440, height: 900 });
    await page.goto(url + route, { waitUntil: 'domcontentloaded' });
    return page;
  };
  const route = '/projects/' + project.id + '/canvas/' + canvas.id;
  const endpoint = url + '/api/projects/' + project.id + '/canvases/' + canvas.id;
  const selector = '.react-flow__node[data-id="' + node.id + '"]';
  return { open, route, endpoint, selector, store, project, canvas, node, screenshots };
}

test('an interrupted canvas save survives renderer loss, offers recovery, restores undo and clears on ACK', async t => {
  const fixture = await fixtureForDraft(t);
  if (!fixture) return;
  const { open, route, endpoint, selector, store, project, canvas, node, screenshots } = fixture;
  const first = await open(route);
  await first.waitForSelector(selector);
  await first.setRequestInterception(true);
  first.on('request', req => {
    if (req.method() === 'PUT' && req.url() === endpoint) void req.abort();
    else void req.continue();
  });
  const failed = first.waitForRequest(req => req.method() === 'PUT' && req.url() === endpoint && !JSON.parse(req.postData()!).nodes.length);
  await first.locator(selector + ' .otv-node-eyebrow-title').click();
  await first.keyboard.press('Delete');
  await failed;
  await first.close({ runBeforeUnload: false });
  assert.equal((await store.getCanvas(project.id, canvas.id)).nodes.length, 1);
  const reopened = await open(route);
  await reopened.waitForSelector(selector);
  await reopened.waitForSelector('[data-testid="canvas-draft-restore"]');
  if (screenshots) await reopened.screenshot({ path: path.join(screenshots, 'recovery.png') });
  const saved = () => reopened.waitForResponse(res => res.url() === endpoint && res.request().method() === 'PUT' && res.ok());
  const restored = saved();
  await reopened.locator('[data-testid="canvas-draft-restore"]').click();
  await restored;
  assert.equal((await store.getCanvas(project.id, canvas.id)).nodes.length, 0);
  const undone = saved();
  await reopened.keyboard.down('Control');
  await reopened.keyboard.press('z');
  await reopened.keyboard.up('Control');
  await undone;
  assert.equal((await store.getCanvas(project.id, canvas.id)).nodes[0].id, node.id);
  await reopened.waitForFunction(async () => {
    const db = await new Promise<IDBDatabase>(resolve => {
      const req = indexedDB.open('opentv-canvas-drafts');
      req.onsuccess = () => resolve(req.result);
    });
    const count = db.transaction('drafts').objectStore('drafts').count();
    db.close();
    return new Promise<boolean>(resolve => { count.onsuccess = () => resolve(count.result === 0); });
  });
});

test('a pending undo survives an earlier deletion ACK and can be reopened from home', async t => {
  const fixture = await fixtureForDraft(t);
  if (!fixture) return;
  const { open, route, endpoint, selector, store, project, canvas, node, screenshots } = fixture;
  const page = await open(route);
  await page.waitForSelector(selector);
  await page.setRequestInterception(true);
  const release = Promise.withResolvers<void>();
  page.on('request', request => {
    if (request.method() !== 'PUT' || request.url() !== endpoint) void request.continue();
    else if (JSON.parse(request.postData()!).nodes.length) void request.abort();
    else void release.promise.then(() => request.continue());
  });
  const deleting = page.waitForRequest(r => r.url() === endpoint && r.method() === 'PUT' && !JSON.parse(r.postData()!).nodes.length);
  await page.locator(selector + ' .otv-node-eyebrow-title').click();
  await page.keyboard.press('Delete');
  await deleting;
  await page.keyboard.down('Control');
  await page.keyboard.press('z');
  await page.keyboard.up('Control');
  await page.waitForSelector(selector);
  const undoing = page.waitForRequest(r => r.url() === endpoint && r.method() === 'PUT' && JSON.parse(r.postData()!).nodes.length === 1);
  release.resolve();
  await undoing;
  const revision = (await store.getCanvas(project.id, canvas.id)).revision;
  await page.waitForFunction(async expected => {
    const db = await new Promise<IDBDatabase>(resolve => {
      const req = indexedDB.open('opentv-canvas-drafts');
      req.onsuccess = () => resolve(req.result);
    });
    const records = db.transaction('drafts').objectStore('drafts').getAll();
    db.close();
    return new Promise<boolean>(resolve => {
      records.onsuccess = () => resolve(JSON.parse(records.result[0].payload).base?.revision === expected);
    });
  }, {}, revision);
  assert.equal((await store.getCanvas(project.id, canvas.id)).nodes.length, 0);
  await page.close({ runBeforeUnload: false });
  const home = await open('/');
  await home.waitForSelector('[data-testid="canvas-draft-open"]');
  if (screenshots) await home.screenshot({ path: path.join(screenshots, 'home.png') });
  await home.locator('[data-testid="canvas-draft-open"]').click();
  const restored = home.waitForResponse(res => res.url() === endpoint && res.request().method() === 'PUT' && res.ok());
  await home.locator('[data-testid="canvas-draft-restore"]').click();
  await restored;
  assert.equal((await store.getCanvas(project.id, canvas.id)).nodes[0]?.id, node.id);
});

test('a lost PUT response cannot erase a later undo, and a second tab cannot replay consumed edits', async t => {
  const fixture = await fixtureForDraft(t);
  if (!fixture) return;
  const { open, route, endpoint, selector, store, project, canvas, node } = fixture;
  const page = await open(route);
  await page.waitForSelector(selector);
  await page.setRequestInterception(true);
  page.on('request', req => {
    if (req.method() !== 'PUT' || req.url() !== endpoint) void req.continue();
  });
  const deleting = page.waitForRequest(req => req.method() === 'PUT' && req.url() === endpoint && !JSON.parse(req.postData()!).nodes.length);
  await page.locator(selector + ' .otv-node-eyebrow-title').click();
  await page.keyboard.press('Delete');
  await deleting;
  await store.updateCanvas(project.id, canvas.id, { nodes: [] });
  await page.keyboard.down('Control');
  await page.keyboard.press('z');
  await page.keyboard.up('Control');
  await page.waitForSelector(selector);
  await page.waitForFunction(async () => {
    const db = await new Promise<IDBDatabase>(resolve => {
      const req = indexedDB.open('opentv-canvas-drafts');
      req.onsuccess = () => resolve(req.result);
    });
    const records = db.transaction('drafts').objectStore('drafts').getAll();
    db.close();
    return new Promise<boolean>(resolve => {
      records.onsuccess = () => resolve(JSON.parse(records.result[0].payload).canvas.nodes.length === 1);
    });
  });
  await page.close({ runBeforeUnload: false });
  const first = await open(route);
  const second = await open(route);
  const button = '[data-testid="canvas-draft-restore"]';
  await Promise.all([first.waitForSelector(button), second.waitForSelector(button)]);
  const saved = first.waitForResponse(res => res.url() === endpoint && res.request().method() === 'PUT' && res.ok());
  await first.bringToFront();
  await first.locator(button).click();
  await saved;
  assert.equal((await store.getCanvas(project.id, canvas.id)).nodes[0]?.id, node.id);
  const writes: string[] = [];
  second.on('request', r => { if (r.url() === endpoint && r.method() === 'PUT') writes.push(r.url()); });
  await second.bringToFront();
  await second.locator(button).click();
  await second.waitForSelector(button, { hidden: true });
  assert.equal(await second.evaluate(() => (window as Window & { flushCanvasSaves?: () => Promise<boolean> }).flushCanvasSaves?.()), true);
  assert.deepEqual(writes, []);
  assert.equal((await store.getCanvas(project.id, canvas.id)).nodes[0]?.id, node.id);
});

test('the discard prompt remains usable after losing the sidecar and its JS chunks', async t => {
  const fixture = await fixtureForDraft(t);
  if (!fixture) return;
  const { open, route, selector } = fixture;
  const page = await open(route);
  await page.waitForSelector(selector);
  await page.locator(selector + ' .otv-node-eyebrow-title').click();
  await page.setOfflineMode(true);
  await page.keyboard.press('Delete');
  await page.waitForSelector('[data-testid="retry-canvas-save"]');
  const prompt = Promise.withResolvers<string>();
  page.on('dialog', dialog => {
    prompt.resolve(dialog.message());
    void dialog.dismiss();
  });
  const timer = setTimeout(() => prompt.reject(new Error('No offline discard prompt')), 5000);
  try {
    await page.locator('.otv-tab-pill.active .otv-tab-close').click();
    assert.match(await prompt.promise, /Discard unsaved changes/);
  } finally {
    clearTimeout(timer);
  }
});

test('pruning skips drafts held by another live renderer', async t => {
  const fixture = await fixtureForDraft(t);
  if (!fixture) return;
  const { open, route, selector } = fixture;
  const first = await open(route);
  await first.waitForSelector(selector);
  await first.waitForFunction(async () => (await indexedDB.databases()).some(db => db.name === 'opentv-canvas-drafts'));
  await first.evaluate(async () => {
    await new Promise<void>(resolve => {
      void navigator.locks.request('opentv-canvas:live', () => {
        resolve();
        return new Promise<void>(() => {});
      });
    });
    const db = await new Promise<IDBDatabase>(resolve => {
      const request = indexedDB.open('opentv-canvas-drafts');
      request.onsuccess = () => resolve(request.result);
    });
    const tx = db.transaction('drafts', 'readwrite');
    const store = tx.objectStore('drafts');
    for (let i = 0; i < 13; i++) {
      store.put({ savedAt: Date.now() - (13 - i) * 1000 }, ['local', '/other', 'other', String(i), i ? 'closed' : 'live']);
    }
    store.put({ savedAt: Date.now() - 30_000 }, ['another-account', '/other', 'other', 'other', 'inactive']);
    await new Promise<void>(resolve => { tx.oncomplete = () => resolve(); });
    db.close();
  });
  const next = await open(route);
  await next.waitForSelector(selector);
  await next.waitForFunction(async () => (await indexedDB.databases()).some(db => db.name === 'opentv-canvas-drafts'));
  const count = await next.evaluate(async () => {
    const db = await new Promise<IDBDatabase>(resolve => {
      const request = indexedDB.open('opentv-canvas-drafts');
      request.onsuccess = () => resolve(request.result);
    });
    const records = db.transaction('drafts').objectStore('drafts').getAllKeys();
    db.close();
    return new Promise<string[][]>(resolve => { records.onsuccess = () => resolve(records.result as string[][]); });
  });
  assert.equal(count.filter(key => key[0] === 'local').length, 13);
  assert.equal(count.filter(key => key[0] === 'another-account').length, 1);
});

test('an edit made during draft lookup explains why recovery was postponed and keeps the orphan', async t => {
  const fixture = await fixtureForDraft(t);
  if (!fixture) return;
  const { open, route, selector, endpoint } = fixture;
  const page = await open(route);
  await page.waitForSelector(selector);
  await page.setRequestInterception(true);
  page.on('request', req => {
    if (req.method() === 'PUT' && req.url() === endpoint) void req.abort();
    else void req.continue();
  });
  const edit = async () => {
    const failed = page.waitForRequest(req => req.method() === 'PUT' && req.url() === endpoint);
    await page.locator(selector + ' .otv-node-eyebrow-title').click();
    await page.keyboard.press('Delete');
    await failed;
  };
  await edit();
  await page.evaluateOnNewDocument(() => {
    const query = navigator.locks.query.bind(navigator.locks);
    const lookup = Promise.withResolvers<void>();
    Object.assign(window, { releaseLookup: lookup.resolve });
    navigator.locks.query = async () => {
      await lookup.promise;
      return query();
    };
  });
  page.once('dialog', dialog => void dialog.accept());
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForSelector(selector);
  await edit();
  await page.evaluate(() => (window as Window & { releaseLookup?: () => void }).releaseLookup?.());
  const button = '[data-testid="canvas-draft-restore"]';
  await page.waitForSelector(button);
  await page.locator(button).click();
  await page.waitForFunction(() => document.body.innerText.includes('Save your current changes'), { timeout: 5000 });
  await page.waitForSelector(button, { hidden: true });
  const reopened = await open(route);
  await reopened.waitForSelector(button);
});

test('edits in a single unsaved cycle share the native discard marker', async t => {
  const fixture = await fixtureForDraft(t);
  if (!fixture) return;
  const { open, route, selector, endpoint } = fixture;
  const page = await open(route);
  await page.waitForSelector(selector);
  await page.setRequestInterception(true);
  page.on('request', req => {
    if (req.method() === 'PUT' && req.url() === endpoint) void req.abort();
    else void req.continue();
  });
  const marker = async (nodes: number) => (await page.waitForFunction(async length => {
    const db = await new Promise<IDBDatabase>(resolve => {
      const request = indexedDB.open('opentv-canvas-drafts');
      request.onsuccess = () => resolve(request.result);
    });
    const records = db.transaction('drafts').objectStore('drafts').getAll();
    db.close();
    return new Promise<string | false>(resolve => {
      records.onsuccess = () => {
        const item = records.result[0];
        resolve(item && JSON.parse(item.payload).canvas.nodes.length === length && item.writeId);
      };
    });
  }, {}, nodes)).jsonValue();
  await page.locator(selector + ' .otv-node-eyebrow-title').click();
  await page.keyboard.press('Delete');
  const deletion = await marker(0);
  await page.keyboard.down('Control');
  await page.keyboard.press('z');
  await page.keyboard.up('Control');
  assert.equal(await marker(1), deletion);
});
