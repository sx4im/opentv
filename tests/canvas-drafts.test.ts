import assert from 'node:assert/strict';
import test from 'node:test';
import type { AccountStatus, CanvasDocument } from '../shared/types.ts';
import { createTestViteModuleLoader } from './helpers/vite-loader.ts';

const doc: CanvasDocument = {
  id: 'canvas-1', projectId: 'film', name: 'Scene', nodes: [], edges: [],
  revision: 'r1', createdAt: '2025-01-01', updatedAt: '2025-01-01',
};

test('draft identity survives sidecar restart but excludes other accounts, workspaces, directories and canvases', async t => {
  const vite = await createTestViteModuleLoader(t);
  const { draftScope, draftMatches } = await vite.ssrLoadModule('/src/store/canvasDrafts.ts');
  const account = { signedIn: true, userId: 'user', workspaceId: 'ws', accountScope: 'session' } as AccountStatus;
  const scope = draftScope(account);
  assert.ok(scope);
  assert.equal(draftScope({ ...account, accountScope: 'next session' }), scope);
  assert.notEqual(draftScope({ ...account, userId: 'other' }), scope);
  assert.notEqual(draftScope({ ...account, workspaceId: 'other' }), scope);
  assert.notEqual(draftScope({ signedIn: false }), scope);
  assert.equal(draftScope(null), undefined);
  assert.equal(draftScope({ signedIn: true }), undefined);
  for (const root of ['/films/冬 夜', 'D:\\我的 项目\\film']) {
    const key = [scope, root, doc.projectId, doc.id, 'writer'];
    assert.ok(draftMatches(key, scope, root, doc));
    assert.ok(!draftMatches(key, 'other', root, doc));
    assert.ok(!draftMatches(key, scope, root + '2', doc));
    assert.ok(!draftMatches(key, scope, root, { ...doc, projectId: 'other' }));
    assert.ok(!draftMatches(key, scope, root, { ...doc, id: 'other' }));
  }
});

test('draft limits prioritize current content and nearest undo/redo, and reject damaged or mismatched data', async t => {
  const vite = await createTestViteModuleLoader(t);
  const { encodeDraft, decodeDraft } = await vite.ssrLoadModule('/src/store/canvasDrafts.ts');
  const history = Array.from({ length: 50 }, (_, i) => ({ nodes: [], edges: [{ id: String(i), source: 'a', target: 'b' }] }));
  const key = ['local', '/films', doc.projectId, doc.id, 'writer'];
  const payload = encodeDraft(doc, history, history);
  const draft = decodeDraft(key, payload);
  assert.equal(draft.past.at(-1).edges[0].id, '49');
  assert.equal(draft.future[0].edges[0].id, '0');
  assert.ok(draft.past.length < 50);
  assert.deepEqual(draft.canvas, doc);
  assert.equal(decodeDraft(key, 'broken'), undefined);
  assert.equal(decodeDraft(key, payload.replace('"film"', '"other"')), undefined);
  assert.equal(decodeDraft(key, payload.replace('"nodes":[]', '"nodes":[null]')), undefined);
  const large = '冬'.repeat(3_000_000);
  assert.equal(encodeDraft({ ...doc, name: large }, [], []), undefined);
  const trimmed = encodeDraft(doc, [{ nodes: [], edges: [{ id: large }] }], []);
  assert.deepEqual(decodeDraft(key, trimmed).past, []);
});

test('a conflicting recovery reapplies local changes without dropping server additions and can undo to disk', async t => {
  const vite = await createTestViteModuleLoader(t);
  const { recoverDraft } = await vite.ssrLoadModule('/src/store/canvasDrafts.ts');
  const node = { id: 'old', type: 'text', data: { label: 'before' }, position: { x: 0, y: 0 } };
  const base = { ...doc, nodes: [node] };
  const latest = { ...base, revision: 'r2', nodes: [node, { ...node, id: 'new' }] };
  const result = recoverDraft({ base, canvas: doc, past: [doc], future: [doc] }, latest);
  assert.deepEqual(result.canvas.nodes.map((item: { id: string }) => item.id), ['new']);
  assert.equal(result.canvas.revision, latest.revision);
  assert.deepEqual(result.past, [{ nodes: latest.nodes, edges: latest.edges,
    fields: { name: latest.name, viewport: latest.viewport, consistencyLock: latest.consistencyLock } }]);
  assert.deepEqual(result.future, []);
});

test('a renderer without lock ownership information cannot claim another tab’s draft', async t => {
  const vite = await createTestViteModuleLoader(t);
  const { availableDrafts } = await vite.ssrLoadModule('/src/store/canvasDrafts.ts');
  assert.deepEqual(await availableDrafts('local', null), []);
});

test('native discard survives termination before an IndexedDB delete completes', async t => {
  const vite = await createTestViteModuleLoader(t);
  const { noteDiscard, isDiscarded } = await vite.ssrLoadModule('/src/store/canvasDrafts.ts');
  let marker = '';
  const preferences = { get: () => marker, set: (_key: string, value: string) => { marker = value; } };
  noteDiscard('discarded', preferences);
  assert.ok(isDiscarded('discarded', preferences));
  assert.ok(!isDiscarded('other', preferences));
  for (let i = 0; i < 50; i++) noteDiscard('write-' + i, preferences);
  assert.ok(isDiscarded('write-49', preferences));
  assert.ok(!isDiscarded('discarded', preferences));
});

test('a failed PUT followed by an unrelated server edit retains locally added nodes and edges', async t => {
  const vite = await createTestViteModuleLoader(t);
  const { reconcileCanvas } = await vite.ssrLoadModule('/src/store/reconcileCanvas.ts');
  const a = { id: 'source', type: 'text', data: {}, position: { x: 0, y: 0 } };
  const b = { ...a, id: 'local' };
  const c = { ...a, id: 'remote' };
  const edge = { id: 'link', source: a.id, target: b.id };
  const base = { ...doc, nodes: [a] };
  const attempted = { ...base, nodes: [a, b], edges: [edge] };
  const latest = { ...base, revision: 'new', nodes: [a, c] };
  const merged = reconcileCanvas(attempted, latest, base, attempted);
  assert.deepEqual(merged.nodes, [a, b, c]);
  assert.deepEqual(merged.edges, [edge]);
});

test('a denied writer lock never publishes an unowned draft', async t => {
  const vite = await createTestViteModuleLoader(t);
  const { captureDraft } = await vite.ssrLoadModule('/src/store/canvasDrafts.ts');
  let opens = 0;
  let warnings = 0;
  const original = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: {
    locks: { query: async () => ({}), request: async () => { throw new Error('denied'); } },
  } });
  Object.assign(globalThis, { indexedDB: { open() { opens++; throw new Error('unexpected storage access'); } } });
  t.after(() => {
    if (original) Object.defineProperty(globalThis, 'navigator', original);
    else Reflect.deleteProperty(globalThis, 'navigator');
    Reflect.deleteProperty(globalThis, 'indexedDB');
  });
  captureDraft(['local', '/films', doc.projectId, doc.id, 'writer'], { canvas: doc, past: [], future: [] }, () => warnings++);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(opens, 0);
  assert.equal(warnings, 1);
});

test('edits waiting for writer ownership only serialize the newest snapshot', async t => {
  const vite = await createTestViteModuleLoader(t);
  const { captureDraft, draftWriter } = await vite.ssrLoadModule('/src/store/canvasDrafts.ts');
  const ready = Promise.withResolvers<void>();
  const original = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: {
    locks: { query: async () => ({}), request: async (_: string, run: () => void) => { await ready.promise; run(); } },
  } });
  t.after(() => {
    if (original) Object.defineProperty(globalThis, 'navigator', original);
    else Reflect.deleteProperty(globalThis, 'navigator');
  });
  const serialized: number[] = [];
  for (let i = 0; i < 30; i++) {
    const canvas = { ...doc, toJSON() { serialized.push(i); return doc; } };
    captureDraft(['local', '/films', doc.projectId, doc.id, draftWriter()], { canvas, past: [], future: [] }, () => {});
  }
  ready.resolve();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(serialized, [29]);
});

test('discard reports contention instead of silently keeping a locked orphan', async t => {
  const vite = await createTestViteModuleLoader(t);
  const { discardOrphan } = await vite.ssrLoadModule('/src/store/canvasDrafts.ts');
  const original = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: {
    locks: { request: async (_: string, options: unknown, run: (lock: null) => unknown) => run(null) },
  } });
  t.after(() => {
    if (original) Object.defineProperty(globalThis, 'navigator', original);
    else Reflect.deleteProperty(globalThis, 'navigator');
  });
  await assert.rejects(discardOrphan(['local', '/films', doc.projectId, doc.id, 'other']), /in use/);
});

test('retiring a pending canvas marks all its account slots and leaves unrelated roots alone', async t => {
  const vite = await createTestViteModuleLoader(t);
  const { captureDraft, draftWriter } = await vite.ssrLoadModule('/src/store/canvasDrafts.ts');
  let markers = '';
  const descriptors = ['navigator', 'localStorage'].map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const);
  Object.defineProperties(globalThis, {
    navigator: { configurable: true, value: { locks: { query: async () => ({}), request: () => new Promise(() => {}) } } },
    localStorage: { configurable: true, value: { getItem: () => markers, setItem: (_: string, value: string) => { markers = value; } } },
  });
  t.after(() => {
    for (const [name, descriptor] of descriptors) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else Reflect.deleteProperty(globalThis, name);
    }
  });
  const capture = (scope: string, root = '/films') =>
    captureDraft([scope, root, doc.projectId, doc.id, draftWriter()], { canvas: doc, past: [], future: [] }, assert.fail);
  capture('local');
  const unrelated = capture('local', '/other');
  capture('signed-in')(true);
  assert.equal(markers.split(',').length, 2);
  unrelated(true);
  assert.equal(markers.split(',').length, 3);
});

test('same-revision recovery preserves newer disk viewport unless the draft edited it', async t => {
  const vite = await createTestViteModuleLoader(t);
  const { recoverDraft } = await vite.ssrLoadModule('/src/store/canvasDrafts.ts');
  const base = { ...doc, viewport: { x: 1, y: 2, zoom: 1 } };
  const disk = { ...doc, viewport: { x: 3, y: 4, zoom: 2 } };
  const draft = { base, canvas: { ...base, name: 'Edited' }, past: [base], future: [] };
  const restored = recoverDraft(draft, disk);
  assert.deepEqual(restored.canvas, { ...disk, name: 'Edited' });
  assert.deepEqual(restored.past, draft.past);
  const local = { ...draft.canvas, viewport: { x: 9, y: 2, zoom: 1 } };
  assert.deepEqual(recoverDraft({ ...draft, canvas: local }, disk).canvas, local);
});
