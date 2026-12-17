import { createTestViteModuleLoader } from './helpers/vite-loader.ts';
import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import type { CanvasDocument } from '../shared/types.ts';
import { createCanvasSaves } from '../web/src/store/canvasSaves.ts';

test('failed saves retain the document through bounded backoff and manual retry', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const saves = createCanvasSaves();
  const attempts: string[] = [];
  const changes: boolean[] = [];
  const unsubscribe = saves.subscribe(() => changes.push(saves.hasUnsavedChanges()));
  let offline = true;
  saves.enqueue('p:a', async () => {
    attempts.push('QA CHANGED');
    if (offline) throw new Error('503');
  });
  for (const delay of [250, 1000, 2000, 4000]) {
    const before = attempts.length;
    t.mock.timers.tick(delay - 1);
    assert.equal(attempts.length, before);
    t.mock.timers.tick(1);
    await setImmediate();
    assert.equal(attempts.length, before + 1);
    assert.equal(saves.status(), 'error');
    assert.ok(saves.hasUnsavedChanges());
  }
  t.mock.timers.tick(60_000);
  assert.equal(attempts.length, 4);
  offline = false;
  assert.equal(await saves.flushAll(), true);
  assert.deepEqual(attempts, Array(5).fill('QA CHANGED'));
  assert.equal(saves.status(), 'synced');
  assert.equal(changes.at(-1), false);
  assert.ok(changes.slice(0, -1).every(Boolean));
  unsubscribe();
});

test('flush joins in-flight writes and drains only the newest edit per canvas', async () => {
  for (const failed of [false, true]) {
    const saves = createCanvasSaves();
    const writes: string[] = [];
    const first = Promise.withResolvers<void>();
    saves.enqueue('p:a', () => {
      writes.push('first');
      return first.promise;
    });
    void saves.flush('p:a');
    saves.enqueue('p:a', async () => writes.push('obsolete'));
    saves.enqueue('p:a', async () => writes.push('latest'));
    saves.enqueue('q:a', async () => writes.push('independent'));
    const leaving = saves.canLeave(() => assert.fail('successful flush must not prompt'));
    assert.deepEqual(writes, ['first', 'independent']);
    assert.ok(saves.hasUnsavedChanges('p:a'));
    if (failed) first.reject(new Error('503'));
    else first.resolve();
    assert.ok(await leaving);
    assert.deepEqual(writes, ['first', 'independent', 'latest']);
    assert.ok(!saves.hasUnsavedChanges());
  }
});

test('cancel keeps edits protected on navigation and unload until explicit discard', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const saves = createCanvasSaves();
  let attempts = 0;
  let prompts = 0;
  const unload = () => {
    const event = new Event('beforeunload', { cancelable: true });
    saves.beforeUnload(event as BeforeUnloadEvent);
    return event.defaultPrevented;
  };
  assert.equal(unload(), false);
  saves.enqueue('p:a', async () => { attempts++; throw new Error('503'); });
  assert.equal(unload(), true);
  assert.equal(attempts, 1);
  assert.equal(await saves.canLeave(() => { prompts++; return false; }), false);
  assert.equal(saves.status(), 'error');
  assert.equal(await saves.canLeave(() => { prompts++; return true; }), true);
  assert.equal(prompts, 2);
  t.mock.timers.tick(10_000);
  assert.equal(attempts, 2);
  assert.equal(unload(), false);
});

async function loadCanvasStore(t: TestContext) {
  // Load the real store with the same aliases as the renderer. No HTTP listener,
  // account, provider or workflow is needed for these mutation boundaries.
  const server = await createTestViteModuleLoader(t);
  let session: { dispose: () => Promise<void> } | undefined;
  t.after(async () => {
    await session?.dispose();
    Reflect.deleteProperty(globalThis, 'document');
    Reflect.deleteProperty(globalThis, 'window');
  });
  Object.assign(globalThis, {
    document: { documentElement: { setAttribute() {}, style: {} } },
    window: { confirm: () => true, matchMedia: () => ({ matches: false }), setTimeout() {}, clearTimeout() {} },
  });
  const { useAppStore, initializeStore } = await server.ssrLoadModule('/src/store/useAppStore.ts');
  session = initializeStore({ get: () => null, set() {} });
  const { api, ApiError } = await server.ssrLoadModule('/src/api/client.ts');
  const { canvasSaves } = await server.ssrLoadModule('/src/store/canvasSaves.ts');
  return { useAppStore, api, canvasSaves, ApiError, server };
}

test('OPEND-7279: deleting selected edges saves one undoable edit and keeps unrelated edges', async context => {
  const { useAppStore, api, canvasSaves } = await loadCanvasStore(context);
  const nodes = ['first', 'second', 'third'].map((id, index) => ({
    id, type: 'text', position: { x: index * 500, y: 0 },
    data: { label: id, nodeType: 'text', status: 'idle' },
  }));
  const selected = { id: 'selected', source: 'first', target: 'second' };
  const other = { id: 'other', source: 'first', target: 'third' };
  const doc = { projectId: 'p', id: 'a', nodes, edges: [selected, other] };
  useAppStore.setState({ activeProjectId: 'p', activeCanvasId: 'a', canvases: { 'p:a': doc } });
  const writes: CanvasDocument[] = [];
  api.saveCanvas = async (_project: string, canvas: CanvasDocument) => {
    writes.push(canvas);
    return canvas;
  };
  const { getState } = useAppStore;
  getState().setSelectedEdgeIds([selected.id, 'missing']);
  assert.deepEqual(getState().selectedEdgeIds, [selected.id]);
  assert.equal(canvasSaves.hasUnsavedChanges(), false);
  getState().deleteElements([], getState().selectedEdgeIds);
  await canvasSaves.flushAll();
  assert.deepEqual(getState().selectedEdgeIds, []);
  getState().undo();
  await canvasSaves.flushAll();
  assert.equal(getState().canUndo, false);
  getState().redo();
  await canvasSaves.flushAll();
  assert.deepEqual(writes.map(write => write.edges), [[other], [selected, other], [other]]);
  for (const write of writes) assert.deepEqual(write.nodes, nodes);
});

test('take selection, entity extraction and stitching wait for the latest save and stop on failure', async t => {
  const { useAppStore, api, canvasSaves } = await loadCanvasStore(t);
  const doc = { projectId: 'p', id: 'a', name: 'A', nodes: [], edges: [], createdAt: '1', updatedAt: '1', revision: 'r1' };
  useAppStore.setState({ activeProjectId: 'p', activeCanvasId: 'a', canvases: { 'p:a': doc } });
  const calls: string[] = [];
  api.selectNodeTake = async (_project: string, _id: string, _node: string, _index: number, revision: string) => {
    assert.equal(revision, 'r1');
    calls.push('take');
    return { canvas: { ...doc, updatedAt: '2', revision: 'r2' } };
  };
  api.extractEntities = async () => {
    calls.push('entities');
    return { canvas: { ...doc, updatedAt: '3', revision: 'r3' }, entities: [] };
  };
  api.stitchCanvas = async () => {
    calls.push('stitch');
    return { canvas: { ...doc, updatedAt: '4', revision: 'r4' } };
  };
  useAppStore.setState({ refreshProjectAssets: async () => {} });
  const state = useAppStore.getState();
  for (const [name, version, act] of [
    ['take', '2', () => state.selectNodeTake('node', 1)],
    ['entities', '3', () => state.extractEntities({ text: 'test', createCharacterNodes: true })],
    ['stitch', '4', () => state.stitchCanvas({})],
  ] as const) {
    calls.length = 0;
    canvasSaves.enqueue('p:a', async () => { throw new Error('503'); });
    await act();
    assert.equal(calls.length, 0);
    assert.equal(useAppStore.getState().toasts.at(-1)?.kind, 'error');
    assert.ok(canvasSaves.hasUnsavedChanges('p:a'));

    const gate = Promise.withResolvers<void>();
    canvasSaves.enqueue('p:a', () => { calls.push('first'); return gate.promise; });
    const pending = act();
    assert.deepEqual(calls, ['first']);
    canvasSaves.enqueue('p:a', async () => calls.push('latest'));
    gate.resolve();
    await pending;
    assert.deepEqual(calls, ['first', 'latest', name]);
    assert.equal(useAppStore.getState().getActiveCanvas().updatedAt, version);
  }

  // A failed flush resolves but retains the pending document. Never rename against that stale base.
  api.renameCanvas = async () => { calls.push('rename'); return doc; };
  canvasSaves.enqueue('p:a', async () => { throw new Error('503'); });
  await canvasSaves.flush('p:a');
  assert.ok(canvasSaves.hasUnsavedChanges('p:a'));
  await assert.rejects(state.renameCanvas(doc, 'Unsaved'), /pending edits/);
  assert.ok(!calls.includes('rename'));

  // A job can write after our final PUT commits but before its response arrives.
  const ready = Promise.withResolvers<void>();
  api.getCanvas = async () => {
    ready.resolve();
    return { ...doc, updatedAt: '5', revision: 'r5', nodes: [{ id: 'new' }] };
  };
  const response = Promise.withResolvers<void>();
  canvasSaves.enqueue('p:a', () => response.promise);
  const saving = canvasSaves.flush('p:a');
  state.handleAppEvent({ type: 'node:updated', projectId: 'p', canvasId: 'a', nodeId: 'new', payload: { node: { id: 'new' } } });
  assert.equal(useAppStore.getState().getActiveCanvas().updatedAt, '4');
  response.resolve();
  await saving;
  await ready.promise;
  assert.equal(useAppStore.getState().getActiveCanvas().nodes[0].id, 'new');
});

test('OPEND-7395 review: updateJob retains all active queued/running jobs beyond 30 while capping finished history', async context => {
  const { useAppStore } = await loadCanvasStore(context);
  const { handleAppEvent } = useAppStore.getState();

  for (let i = 1; i <= 35; i++) {
    handleAppEvent({
      type: 'job:progress',
      projectId: 'p',
      payload: {
        job: {
          id: `finished-${i}`,
          projectId: 'p',
          kind: 'node',
          status: 'completed',
          progress: 100,
          message: 'done',
          startedAt: `2026-12-16T00:00:${String(i).padStart(2, '0')}Z`,
          finishedAt: `2026-12-16T00:01:${String(i).padStart(2, '0')}Z`,
        },
      },
    });
  }

  for (let i = 1; i <= 34; i++) {
    handleAppEvent({
      type: 'job:progress',
      projectId: 'p',
      payload: {
        job: {
          id: `active-${i}`,
          projectId: 'p',
          canvasId: 'a',
          nodeId: `n-${i}`,
          kind: 'node',
          status: i === 1 ? 'running' : 'queued',
          progress: i === 1 ? 20 : 0,
          message: 'queued',
          startedAt: `2026-12-16T00:02:${String(i).padStart(2, '0')}Z`,
        },
      },
    });
  }

  const jobs = useAppStore.getState().jobs;
  const active = jobs.filter((j: { finishedAt?: string }) => !j.finishedAt);
  const finished = jobs.filter((j: { finishedAt?: string }) => Boolean(j.finishedAt));
  assert.equal(active.length, 34, 'all 34 active queued/running jobs must stay visible');
  assert.equal(finished.length, 30, 'finished history stays capped at 30');
});

test('only the latest successful save or an explicit discard retires its draft', async () => {
  const saves = createCanvasSaves();
  const cleared: string[] = [];
  const first = Promise.withResolvers<void>();
  saves.enqueue('p:a', () => first.promise, () => cleared.push('old'));
  const saving = saves.flush('p:a');
  saves.enqueue('p:a', async () => { throw new Error('offline'); }, () => cleared.push('pending'));
  first.resolve();
  await saving;
  assert.equal(cleared.length, 0);
  assert.equal(await saves.canLeave(() => false), false);
  assert.equal(cleared.length, 0);
  assert.equal(await saves.canLeave(() => true), true);
  assert.deepEqual(cleared, ['pending']);
  saves.enqueue('q:a', async () => {}, () => cleared.push('saved'));
  await saves.flushAll();
  assert.deepEqual(cleared, ['pending', 'saved']);
});

test('native leave retires only the drafts from a failed flush after the document actually departs', async () => {
  const saves = createCanvasSaves();
  const cleared: string[] = [];
  const fail = async () => { throw new Error('offline'); };
  saves.enqueue('p:a', fail, () => cleared.push('discarded'));
  saves.nativePageHide();
  assert.equal(cleared.length, 0);
  assert.equal(await saves.flushForNativeLeave(), false);
  assert.equal(cleared.length, 0);
  saves.enqueue('q:a', fail, () => cleared.push('newer'));
  saves.nativePageHide();
  assert.deepEqual(cleared, ['discarded']);
  await saves.canLeave(() => true);
});

test('undo and redo restore canvas-level fields after recovery across revisions', async t => {
  const { useAppStore, api, canvasSaves } = await loadCanvasStore(t);
  const current = { id: 'a', projectId: 'p', revision: 'r2', name: 'Saved', nodes: [], edges: [] };
  const edited = { ...current, name: 'Edited', revision: 'r1', consistencyLock: { locked: true, characterIds: [] } };
  api.saveCanvas = async (_: string, doc: CanvasDocument) => doc;
  useAppStore.setState({
    activeProjectId: 'p', activeCanvasId: 'a', canvases: { 'p:a': current },
    accountStatus: { signedIn: false }, projects: [{ id: 'p', rootDir: '/films' }],
  });
  const state = useAppStore.getState();
  assert.ok(state.restoreCanvasDraft(['local', '/films', 'p', 'a', 'writer'], { canvas: edited, past: [], future: [] }, current));
  state.undo();
  assert.equal(state.getActiveCanvas().name, 'Saved');
  assert.equal(state.getActiveCanvas().consistencyLock, undefined);
  state.redo();
  assert.equal(state.getActiveCanvas().name, 'Edited');
  assert.ok(state.getActiveCanvas().consistencyLock.locked);
  await canvasSaves.flushAll();
});

test('undo after a 409 rebase preserves remote additions in the recovery history', async t => {
  const { useAppStore, api, canvasSaves, ApiError } = await loadCanvasStore(t);
  const base = { projectId: 'p', id: 'a', name: 'Scene', revision: 'one', nodes: [], edges: [] };
  const remote = { ...base, revision: 'two', nodes: [{ id: 'remote', type: 'text', data: {}, position: { x: 0, y: 0 } }] };
  useAppStore.setState({ activeProjectId: 'p', activeCanvasId: 'a', canvases: { 'p:a': base } });
  const state = useAppStore.getState();
  state.pushHistorySnapshot();
  useAppStore.setState({ canvases: { 'p:a': { ...base, name: 'Edited' } } });
  api.getCanvas = async () => remote;
  let attempts = 0;
  api.saveCanvas = async () => {
    if (!attempts++) throw new ApiError('conflict', 409);
    throw new Error('offline');
  };
  await state.saveActiveCanvas(true);
  assert.equal(canvasSaves.status(), 'error');
  api.saveCanvas = async (_: string, doc: CanvasDocument) => doc;
  state.undo();
  await canvasSaves.flushAll();
  assert.deepEqual(state.getActiveCanvas().nodes, remote.nodes);
  assert.equal(state.getActiveCanvas().name, base.name);
});

test('a lost deletion response followed by Undo survives a live 409 retry', async t => {
  const { useAppStore, api, canvasSaves, ApiError } = await loadCanvasStore(t);
  const node = { id: 'undo-me', type: 'text', data: {}, position: { x: 0, y: 0 } };
  const base = { projectId: 'p', id: 'a', name: 'Scene', revision: 'one', nodes: [node], edges: [] };
  useAppStore.setState({ activeProjectId: 'p', activeCanvasId: 'a', canvases: { 'p:a': base } });
  const state = useAppStore.getState();
  state.setNodes([], true, true);
  let disk: CanvasDocument;
  let attempts = 0;
  api.getCanvas = async () => disk;
  api.saveCanvas = async (_: string, doc: CanvasDocument) => {
    if (!attempts++) {
      disk = { ...doc, revision: 'two' };
      throw new TypeError('connection reset after commit');
    }
    if (doc.revision !== disk.revision) throw new ApiError('conflict', 409);
    disk = { ...doc, revision: 'three' };
    return disk;
  };
  assert.equal(await canvasSaves.flushAll(), false);
  state.undo();
  assert.equal(await canvasSaves.flushAll(), true);
  assert.deepEqual(disk!.nodes, [node]);
  assert.equal(attempts, 3);
});

test('a lost response and a concurrent job preserve both Undo and the new output on retry', async t => {
  const { useAppStore, api, canvasSaves, ApiError } = await loadCanvasStore(t);
  const a = { id: 'restored', type: 'text', data: {}, position: { x: 0, y: 0 } };
  const b = { ...a, id: 'job', data: { prompt: 'before', outputText: 'old' } };
  const base = { projectId: 'p', id: 'a', name: 'Scene', revision: 'one', nodes: [a, b], edges: [] };
  useAppStore.setState({ activeProjectId: 'p', activeCanvasId: 'a', canvases: { 'p:a': base } });
  const state = useAppStore.getState();
  state.setNodes([{ ...b, data: { ...b.data, prompt: 'temporary' } }], true, true);
  const latest = { ...base, revision: 'two', nodes: [{ ...b, data: { prompt: 'temporary', outputText: 'new' } }] };
  api.getCanvas = async () => latest;
  let attempts = 0;
  api.saveCanvas = async (_: string, doc: CanvasDocument) => {
    if (!attempts++) throw new TypeError('connection reset after commit');
    if (doc.revision !== latest.revision) throw new ApiError('conflict', 409);
    return doc;
  };
  assert.equal(await canvasSaves.flushAll(), false);
  state.undo();
  assert.equal(await canvasSaves.flushAll(), true);
  assert.deepEqual(state.getActiveCanvas().nodes, [a, { ...b, data: { prompt: 'before', outputText: 'new' } }]);
});

test('native page departure after a flush timeout marks the draft for discard before late PUT failure', async () => {
  const saves = createCanvasSaves();
  const put = Promise.withResolvers<void>();
  let marked = false;
  saves.enqueue('p:a', () => put.promise, departing => { if (departing) marked = true; });
  const flush = saves.flushForNativeLeave();
  saves.nativePageHide();
  put.reject(new Error('timeout'));
  await flush;
  await saves.canLeave(() => true);
  assert.ok(marked);
});

test('Undo of a later committed edit survives an earlier failed PUT and a lost response', async t => {
  const { useAppStore, api, canvasSaves, ApiError } = await loadCanvasStore(t);
  const a = { id: 'first', type: 'text', data: {}, position: { x: 0, y: 0 } };
  const b = { ...a, id: 'second' };
  const base = { projectId: 'p', id: 'a', name: 'Scene', revision: 'one', nodes: [], edges: [] };
  useAppStore.setState({ activeProjectId: 'p', activeCanvasId: 'a', canvases: { 'p:a': base } });
  const state = useAppStore.getState();
  let disk: CanvasDocument;
  let attempts = 0;
  api.getCanvas = async () => disk;
  api.saveCanvas = async (_: string, doc: CanvasDocument) => {
    if (++attempts === 1) throw new TypeError('offline');
    if (attempts === 2) {
      disk = { ...doc, revision: 'two' };
      throw new TypeError('connection reset after commit');
    }
    if (doc.revision !== disk.revision) throw new ApiError('conflict', 409);
    return disk = { ...doc, revision: 'three' };
  };
  state.setNodes([a], true, true);
  assert.equal(await canvasSaves.flushAll(), false);
  state.setNodes([a, b], true, true);
  assert.equal(await canvasSaves.flushAll(), false);
  state.undo();
  assert.equal(await canvasSaves.flushAll(), true);
  assert.deepEqual(disk!.nodes, [a]);
});

test('a rejected delete followed by a failed conflict read cannot undo a remote deletion', async t => {
  const { useAppStore, api, canvasSaves, ApiError } = await loadCanvasStore(t);
  const a = { id: 'deleted', type: 'text', data: {}, position: { x: 0, y: 0 } };
  const base = { projectId: 'p', id: 'a', name: 'Scene', revision: 'one', nodes: [a], edges: [] };
  useAppStore.setState({ activeProjectId: 'p', activeCanvasId: 'a', canvases: { 'p:a': base } });
  const state = useAppStore.getState();
  let reads = 0;
  api.getCanvas = async () => {
    if (!reads++) throw new TypeError('offline');
    return { ...base, nodes: [], revision: 'two' };
  };
  api.saveCanvas = async (_: string, doc: CanvasDocument) => {
    if (doc.revision === base.revision) throw new ApiError('conflict', 409);
    return doc;
  };
  state.setNodes([], true, true);
  assert.equal(await canvasSaves.flushAll(), false);
  state.undo();
  assert.equal(await canvasSaves.flushAll(), true);
  assert.deepEqual(state.getActiveCanvas().nodes, []);
});

test('a 403 cannot make Undo resurrect a node deleted by another writer', async t => {
  const { useAppStore, api, canvasSaves, ApiError } = await loadCanvasStore(t);
  const a = { id: 'deleted', type: 'text', data: {}, position: { x: 0, y: 0 } };
  const base = { projectId: 'p', id: 'a', name: 'Scene', revision: 'one', nodes: [a], edges: [] };
  useAppStore.setState({ activeProjectId: 'p', activeCanvasId: 'a', canvases: { 'p:a': base } });
  const state = useAppStore.getState();
  let attempts = 0;
  api.getCanvas = async () => ({ ...base, nodes: [], revision: 'two' });
  api.saveCanvas = async (_: string, doc: CanvasDocument) => {
    if (!attempts++) throw new ApiError('denied', 403);
    if (doc.revision === base.revision) throw new ApiError('conflict', 409);
    return doc;
  };
  state.setNodes([], true, true);
  assert.equal(await canvasSaves.flushAll(), false);
  state.undo();
  assert.equal(await canvasSaves.flushAll(), true);
  assert.deepEqual(state.getActiveCanvas().nodes, []);
});

test('a retry that finds its own commit on disk preserves earlier undo entries', async t => {
  const { useAppStore, api, canvasSaves, ApiError } = await loadCanvasStore(t);
  const a = { id: 'first', type: 'text', data: {}, position: { x: 0, y: 0 } };
  const b = { ...a, id: 'second' };
  const base = { projectId: 'p', id: 'a', name: 'Scene', revision: 'one', nodes: [], edges: [] };
  useAppStore.setState({ activeProjectId: 'p', activeCanvasId: 'a', canvases: { 'p:a': base } });
  const state = useAppStore.getState();
  let disk: CanvasDocument | undefined;
  api.getCanvas = async () => disk;
  api.saveCanvas = async (_: string, doc: CanvasDocument) => {
    if (!disk) {
      disk = { ...doc, revision: 'two', updatedAt: 'later' };
      throw new TypeError('connection reset after commit');
    }
    if (doc.revision !== disk.revision) throw new ApiError('conflict', 409);
    return disk = { ...doc, revision: 'three' };
  };
  state.setNodes([a], true, true);
  state.setNodes([a, b], true, true);
  assert.equal(await canvasSaves.flushAll(), false);
  assert.equal(await canvasSaves.flushAll(), true);
  state.undo();
  assert.deepEqual(state.getActiveCanvas().nodes, [a]);
  state.undo();
  assert.deepEqual(state.getActiveCanvas().nodes, []);
  await canvasSaves.flushAll();
});

test('extended offline editing cannot evict the lost ACK for an undone deletion', async t => {
  const { useAppStore, api, canvasSaves, ApiError } = await loadCanvasStore(t);
  const a = { id: 'restored', type: 'text', data: {}, position: { x: 0, y: 0 } };
  const base = { projectId: 'p', id: 'a', name: 'Scene', revision: 'one', nodes: [a], edges: [] };
  useAppStore.setState({ activeProjectId: 'p', activeCanvasId: 'a', canvases: { 'p:a': base } });
  const state = useAppStore.getState();
  let disk: CanvasDocument | undefined;
  let offline = true;
  api.getCanvas = async () => {
    if (offline) throw new TypeError('offline');
    return disk;
  };
  api.saveCanvas = async (_: string, doc: CanvasDocument) => {
    if (!disk) disk = { ...doc, revision: 'two' };
    if (offline) throw new TypeError('offline');
    if (doc.revision !== disk.revision) throw new ApiError('conflict', 409);
    return disk = { ...doc, revision: 'three' };
  };
  state.setNodes([], true, true);
  assert.equal(await canvasSaves.flushAll(), false);
  state.undo();
  for (let index = 0; index < 8; index++) {
    state.setNodes([a, { ...a, id: 'edit-' + index }], true, true);
    assert.equal(await canvasSaves.flushAll(), false);
  }
  offline = false;
  assert.equal(await canvasSaves.flushAll(), true);
  assert.deepEqual(disk!.nodes.map(node => node.id), ['restored', 'edit-7']);
});

test('a failed account bootstrap warns once without blocking a standalone save', async t => {
  const { useAppStore, api } = await loadCanvasStore(t);
  const doc = { projectId: 'p', id: 'a', name: 'Scene', revision: 'one', nodes: [], edges: [] };
  const warnings: string[] = [];
  useAppStore.setState({
    activeProjectId: 'p', activeCanvasId: 'a', canvases: { 'p:a': doc },
    bootstrapped: true, accountStatus: null, projects: [{ id: 'p', rootDir: '/films' }],
    locale: 'en-US', pushToast: (message: string) => warnings.push(message),
  });
  let saves = 0;
  api.saveCanvas = async (_: string, canvas: CanvasDocument) => { saves++; return canvas; };
  await useAppStore.getState().saveActiveCanvas(true);
  await useAppStore.getState().saveActiveCanvas(true);
  for (let i = 0; i < 100 && !warnings.length; i++) await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(saves, 2);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /Local recovery is unavailable/);
});

test('ambiguous Undo asks before overwriting a deletion by another writer', async t => {
  const { useAppStore, api, canvasSaves, ApiError } = await loadCanvasStore(t);
  const a = { id: 'deleted', type: 'text', data: {}, position: { x: 0, y: 0 } };
  const base = { projectId: 'p', id: 'a', name: 'Scene', revision: 'one', nodes: [a], edges: [] };
  useAppStore.setState({ activeProjectId: 'p', activeCanvasId: 'a', canvases: { 'p:a': base }, locale: 'en-US' });
  const state = useAppStore.getState();
  const prompts: string[] = [];
  window.confirm = message => { prompts.push(String(message)); return false; };
  let attempts = 0;
  api.getCanvas = async () => ({ ...base, nodes: [], revision: 'two' });
  api.saveCanvas = async (_: string, doc: CanvasDocument) => {
    if (!attempts++) throw new TypeError('offline');
    if (doc.revision === base.revision) throw new ApiError('conflict', 409);
    return doc;
  };
  state.setNodes([], true, true);
  assert.equal(await canvasSaves.flushAll(), false);
  state.undo();
  assert.equal(await canvasSaves.flushAll(), true);
  assert.equal(prompts.length, 1);
  assert.match(prompts[0], /last save/i);
  assert.deepEqual(state.getActiveCanvas().nodes, []);
});

test('missing secure-context UUID support still enqueues and saves the edit', async t => {
  const { useAppStore, api, canvasSaves } = await loadCanvasStore(t);
  const doc = { projectId: 'p', id: 'a', name: 'Scene', revision: 'one', nodes: [], edges: [] };
  useAppStore.setState({
    activeProjectId: 'p', activeCanvasId: 'a', canvases: { 'p:a': doc },
    bootstrapped: true, accountStatus: { signedIn: false }, projects: [{ id: 'p', rootDir: '/films' }],
  });
  const original = Object.getOwnPropertyDescriptor(globalThis, 'crypto')!;
  Object.defineProperty(globalThis, 'crypto', { configurable: true, value: {} });
  t.after(() => Object.defineProperty(globalThis, 'crypto', original));
  let saves = 0;
  api.saveCanvas = async (_: string, canvas: CanvasDocument) => { saves++; return canvas; };
  await useAppStore.getState().saveActiveCanvas();
  assert.equal(canvasSaves.hasUnsavedChanges(), true);
  assert.equal(await canvasSaves.flushAll(), true);
  assert.equal(saves, 1);
});

test('keeping disk after a lost addition response preserves a background output on that node', async t => {
  const { useAppStore, api, canvasSaves, ApiError } = await loadCanvasStore(t);
  const a = { id: 'added', type: 'text', data: { prompt: 'hello' }, position: { x: 0, y: 0 } };
  const latest = { ...a, data: { ...a.data, outputText: 'new result' } };
  const base = { projectId: 'p', id: 'a', name: 'Scene', revision: 'one', nodes: [], edges: [] };
  useAppStore.setState({ activeProjectId: 'p', activeCanvasId: 'a', canvases: { 'p:a': base } });
  const state = useAppStore.getState();
  window.confirm = () => false;
  let attempts = 0;
  api.getCanvas = async () => ({ ...base, revision: 'two', nodes: [latest] });
  api.saveCanvas = async (_: string, doc: CanvasDocument) => {
    if (!attempts++) throw new TypeError('response lost');
    if (doc.revision === base.revision) throw new ApiError('conflict', 409);
    return doc;
  };
  state.setNodes([a], true, true);
  assert.equal(await canvasSaves.flushAll(), false);
  assert.equal(await canvasSaves.flushAll(), true);
  assert.deepEqual(state.getActiveCanvas().nodes, [latest]);
});

test('choosing disk for an ambiguous deletion also keeps conflicting prompt edits and lets Undo recover local work', async t => {
  const { useAppStore, api, canvasSaves, ApiError } = await loadCanvasStore(t);
  const a = { id: 'deleted', type: 'text', data: {}, position: { x: 0, y: 0 } };
  const b = { ...a, id: 'changed', data: { prompt: 'original' } };
  const base = { projectId: 'p', id: 'a', name: 'Scene', revision: 'one', nodes: [a, b], edges: [] };
  const local = [a, { ...b, data: { prompt: 'local' } }];
  const remote = [{ ...b, data: { prompt: 'remote' } }];
  useAppStore.setState({ activeProjectId: 'p', activeCanvasId: 'a', canvases: { 'p:a': base } });
  const state = useAppStore.getState();
  window.confirm = () => false;
  let attempts = 0;
  api.getCanvas = async () => ({ ...base, revision: 'two', nodes: remote });
  api.saveCanvas = async (_: string, doc: CanvasDocument) => {
    if (!attempts++) throw new TypeError('response lost');
    if (doc.revision === base.revision) throw new ApiError('conflict', 409);
    return doc;
  };
  state.setNodes([b], true, true);
  assert.equal(await canvasSaves.flushAll(), false);
  state.undo();
  state.setNodes(local, true, true);
  assert.equal(await canvasSaves.flushAll(), true);
  assert.deepEqual(state.getActiveCanvas().nodes, remote);
  state.undo();
  assert.deepEqual(state.getActiveCanvas().nodes, local);
  await canvasSaves.flushAll();
});

test('an async discard prompt cannot clear a retry that started while loading the prompt', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const saves = createCanvasSaves();
  const opened = Promise.withResolvers<void>();
  const prompt = Promise.withResolvers<() => boolean>();
  const retry = Promise.withResolvers<void>();
  let attempts = 0;
  let prompted = false;
  saves.enqueue('p:a', async () => {
    if (!attempts++) throw new Error('offline');
    return retry.promise;
  });
  const leaving = saves.canLeave(() => { opened.resolve(); return prompt.promise; });
  await opened.promise;
  t.mock.timers.tick(1000);
  assert.equal(attempts, 2);
  prompt.resolve(() => { prompted = true; return true; });
  assert.equal(await leaving, false);
  assert.equal(prompted, false);
  assert.ok(saves.hasUnsavedChanges());
  retry.resolve();
  assert.equal(await saves.flushAll(), true);
});

test('a newer edit without storage capability still retires the preceding draft on ACK', async () => {
  const saves = createCanvasSaves();
  const cleared: string[] = [];
  saves.enqueue('p:a', async () => {}, () => cleared.push('previous'));
  saves.enqueue('p:a', async () => {});
  await saves.flushAll();
  assert.deepEqual(cleared, ['previous']);
});

test('transient upload state cannot acknowledge an unsent edit or leak into the PUT', async t => {
  const { useAppStore, api, canvasSaves } = await loadCanvasStore(t);
  const node = { id: 'n', type: 'stage3d', position: { x: 0, y: 0 }, data: { prompt: 'old' } };
  const doc = { projectId: 'p', id: 'a', name: 'Stage', revision: 'one', nodes: [node], edges: [] };
  useAppStore.setState({ activeProjectId: 'p', activeCanvasId: 'a', canvases: { 'p:a': doc } });
  const writes: CanvasDocument[] = [];
  api.saveCanvas = async (_: string, canvas: CanvasDocument) => {
    writes.push(canvas);
    return { ...canvas, revision: 'two' };
  };
  const state = useAppStore.getState();
  state.updateNode('n', { prompt: 'edited' });
  state.updateNode('n', { uploadState: 'uploading' }, false);
  assert.equal(await canvasSaves.flushAll(), true);
  assert.equal(writes.length, 1);
  assert.equal(writes[0].nodes[0].data.prompt, 'edited');
  assert.equal(writes[0].nodes[0].data.uploadState, undefined);
  assert.equal(state.getActiveCanvas().nodes[0].data.uploadState, 'uploading');
  assert.equal(state.getActiveCanvas().revision, 'two');
});

test('an unrelated replacement cannot retire or replay the captured edit', async t => {
  const { useAppStore, api, canvasSaves } = await loadCanvasStore(t);
  const doc = { projectId: 'p', id: 'a', name: 'Stage', revision: 'one', nodes: [], edges: [] };
  useAppStore.setState({ activeProjectId: 'p', activeCanvasId: 'a', canvases: { 'p:a': doc } });
  let calls = 0;
  api.saveCanvas = async () => { calls++; return doc; };
  await useAppStore.getState().saveActiveCanvas();
  useAppStore.setState({ canvases: { 'p:a': { ...doc, revision: 'two' } } });
  const ok = await canvasSaves.flushAll();
  await canvasSaves.canLeave(() => true);
  assert.equal(ok, false);
  assert.equal(calls, 0);
});

test('a viewport-only ACK advances the base for the next edit with the same revision', async t => {
  const { useAppStore, api, server } = await loadCanvasStore(t);
  const { canvasBase } = await server.ssrLoadModule('/src/store/canvasBase.ts');
  const doc = { projectId: 'p', id: 'a', name: 'Stage', revision: 'one', nodes: [], edges: [] };
  useAppStore.setState({ activeProjectId: 'p', activeCanvasId: 'a', canvases: { 'p:a': doc } });
  const moved = { ...doc, viewport: { x: 1, y: 2, zoom: 1 } };
  useAppStore.setState({ canvases: { 'p:a': moved } });
  api.saveCanvas = async () => ({ ...moved });
  await useAppStore.getState().saveActiveCanvas(true);
  useAppStore.setState({ canvases: { 'p:a': { ...moved, name: 'Edited' } } });
  assert.deepEqual(canvasBase(useAppStore.getState().getActiveCanvas()), moved);
});
