import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createServer } from '../server/index.ts';
import { browserTestConfig } from './helpers/browser.ts';
import { manageOpenDesignFixture } from './opendesign-fixture.ts';

test('an interrupted canvas save survives renderer loss, offers recovery, restores undo and clears on ACK', async t => {
  const { executablePath, screenshots } = browserTestConfig;
  if (!executablePath || !existsSync('web/dist/index.html')) return t.skip('Requires npm run build and CHROME_PATH');
  const home = await mkdtemp(path.join(os.tmpdir(), 'canvas drafts '));
  const fixture = manageOpenDesignFixture(t, home);
  fixture.setEnvironment({ HOME: home, PATH: browserTestConfig.path, OPENTV_TELEMETRY: '0' });
  const studio = await createServer({
    projectsDir: path.join(home, 'projects'), configPath: path.join(home, 'config.json'),
    templatesPath: path.join(home, 'templates.json'), enableWatcher: false, tracking: { spmA: null },
  });
  fixture.trackStudio(studio);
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
  if (screenshots) await reopened.screenshot({ path: path.join(screenshots, 'reopened.png') });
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
