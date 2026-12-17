import { createTestViteModuleLoader } from './helpers/vite-loader.ts';
import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import type { CanvasDocument } from '../shared/types.ts';

function canvasFixture(id = 'a', revision = 'r0') {
  return {
    projectId: 'p', id, revision, name: id, nodes: [], edges: [],
    createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z',
    viewport: { x: 0, y: 0, zoom: 1 }, consistencyLock: { locked: false, characterIds: [] },
  } satisfies CanvasDocument;
}

function sessionFixture(id = 's', canvasId = 'a', modelId = 'model') {
  return { id, projectId: 'p', canvasId, agentId: 'codex', modelId, messages: [] };
}

async function loadUi(t: TestContext) {
  const vite = await createTestViteModuleLoader(t);
  Object.assign(globalThis, {
    document: { documentElement: { setAttribute() {}, style: {} } },
    window: { matchMedia: () => ({ matches: false }), setTimeout, clearTimeout },
  });
  const { useAppStore: store, initializeStore } = await vite.ssrLoadModule('/src/store/useAppStore.ts');
  const mount = initializeStore({ get: () => null, set() {} });
  t.after(async () => {
    await mount.dispose();
    Reflect.deleteProperty(globalThis, 'document');
    Reflect.deleteProperty(globalThis, 'window');
  });

  const { api, ApiError } = await vite.ssrLoadModule('/src/api/client.ts');
  const { canvasSaves } = await vite.ssrLoadModule('/src/store/canvasSaves.ts');
  return { store, api, ApiError, canvasSaves, vite, mount };
}

test('agent turns wait for edits on the canvas chosen at send time', async (t) => {
  const { store, api, ApiError } = await loadUi(t);
  const writes = Promise.withResolvers<void>();
  const take = { ...canvasFixture('a', 'a1'), nodes: [{ id: 'shot-a', type: 'video', position: { x: 0, y: 0 }, data: { activeTakeIndex: 1 } }] };
  api.selectNodeTake = async () => ({ canvas: take });
  const savedDocs: unknown[] = [];
  const calls: string[] = [];
  api.saveCanvas = async (_project: string, doc: { id: string }) => {
    savedDocs.push(doc);
    calls.push('save ' + doc.id);
    await writes.promise;
    return doc;
  };
  api.sendAgentMessage = async (_project: string, _sid: string, body: { canvasId: string; selectedNodeIds: string[] }) => {
    calls.push('send ' + body.canvasId + ' ' + body.selectedNodeIds.join());
    return {};
  };
  api.getCanvas = async (_project: string, id: string) => canvasFixture(id, id + '1');
  store.setState({
    activeProjectId: 'p',
    activeCanvasId: 'a',
    sessions: { p: [sessionFixture('session-a'), sessionFixture('session', 'b')] },
    canvases: { 'p:a': canvasFixture('a', 'a1'), 'p:b': canvasFixture('b', 'b1') },
    refreshProjectAssets: async () => {},
    pushToast: () => {},
  });
  const { sendAgentMessage, saveActiveCanvas } = store.getState();
  const request = { canvasId: 'a', selectedNodeIds: ['shot-a'], content: 'Edit this shot.' };
  await store.getState().selectNodeTake('shot-a', 1);
  await saveActiveCanvas();
  // The turn still belongs to the original canvas after switching to another tab.
  const turn = sendAgentMessage('p', 'session-a', request);
  store.setState({ activeCanvasId: 'b' });
  assert.deepEqual(calls, ['save a']);
  assert.equal(savedDocs[0], take);
  writes.resolve();
  await turn;
  assert.deepEqual(calls, ['save a', 'send a shot-a']);
  store.setState({ activeCanvasId: 'a' });
  await sendAgentMessage('p', 'session-a', request);
  assert.deepEqual(calls, ['save a', 'send a shot-a', 'send a shot-a']);

  store.setState({ activeCanvasId: 'b' });
  const next = { canvasId: 'b', selectedNodeIds: ['shot-b'], content: 'Redo this shot.' };
  const ready = Promise.withResolvers<void>();
  api.saveCanvas = async () => {
    calls.push('save b');
    await ready.promise;
  };
  const saving = saveActiveCanvas(true);
  const second = sendAgentMessage('p', 'session', next);
  assert.deepEqual(calls.slice(3), ['save b']);
  ready.reject(new Error('save failed'));
  await saving;
  assert.equal(await second, false);
  assert.deepEqual(calls.slice(3), ['save b']);

  api.saveCanvas = async (_project: string, doc: unknown) => { calls.push('retry b'); return doc; };
  await sendAgentMessage('p', 'session', next);
  assert.deepEqual(calls.slice(4), ['retry b', 'send b shot-b']);

  api.saveCanvas = async () => { throw new Error('offline'); };
  await saveActiveCanvas(true);
  store.setState({ canvases: { 'p:b': canvasFixture('b', 'b1') } });
  api.saveCanvas = async () => { calls.push('unexpected write'); };
  await sendAgentMessage('p', 'session', next);
  assert.deepEqual(calls.slice(6), ['send b shot-b']);

  const completed = { ...canvasFixture('b', 'b2'), nodes: [{ id: 'shot-b', type: 'video', position: { x: 0, y: 0 }, data: { status: 'completed' } }] };
  api.saveCanvas = async (_project: string, doc: unknown) => { savedDocs.push(doc); return doc; };
  await saveActiveCanvas();
  store.getState().handleAppEvent({
    type: 'canvas:updated', projectId: 'p', canvasId: 'b', payload: { canvas: completed },
  });
  await sendAgentMessage('p', 'session', next);
  assert.notEqual(savedDocs.at(-1), completed, 'a remote edit cannot replace a pending local draft');

  // An earlier PUT echoes back via SSE while the second edit is waiting to be saved.
  const firstWrite = Promise.withResolvers<void>();
  let clientSaveId: string | undefined;
  api.saveCanvas = async (_project: string, doc: unknown, origin: string) => {
    clientSaveId = origin;
    await firstWrite.promise;
    savedDocs.push(doc);
    return doc;
  };
  const first = saveActiveCanvas(true);
  const edit = { ...completed, name: 'Newer local edit' };
  store.setState({ canvases: { 'p:b': edit } });
  await saveActiveCanvas();
  const turnAfterEdit = sendAgentMessage('p', 'session', next);
  store.getState().handleAppEvent({
    type: 'canvas:updated', projectId: 'p', canvasId: 'b', payload: { canvas: completed, clientSaveId },
  });
  firstWrite.resolve();
  await Promise.all([first, turnAfterEdit]);
  assert.equal(savedDocs.at(-1), edit);
  assert.ok(clientSaveId);

  const before = [{ id: 'original', role: 'user', content: 'Keep me' }];
  store.setState({ sessions: { p: [{ ...sessionFixture('session', 'b'), messages: before }] } });
  let attempts = 0;
  api.sendAgentMessage = async () => {
    attempts++;
    throw new ApiError('stale', 409, { code: 'stale_agent_selection' });
  };
  assert.equal(await sendAgentMessage('p', 'session', next), false);
  assert.equal(attempts, 1);
  assert.deepEqual(store.getState().sessions.p[0].messages, before);
  api.sendAgentMessage = async () => { throw new ApiError('missing', 409, { code: 'agent_turn_not_saved' }); };
  const draft = { ...next, content: 'Do not lose this draft', explicitSettings: { requiredProviderId: 'fal' } };
  assert.equal(await sendAgentMessage('p', 'session', draft), false);
  assert.deepEqual(store.getState().sessions.p[0].messages, before);
  assert.deepEqual(store.getState().rejectedTurns['["p","b","session"]'], draft);
  api.sendAgentMessage = async () => { throw new ApiError('wrong canvas', 409, { code: 'session_canvas_mismatch' }); };
  assert.equal(await sendAgentMessage('p', 'session', next), false);
  assert.deepEqual(store.getState().sessions.p[0].messages, before);
  assert.deepEqual(store.getState().rejectedTurns['["p","b","session"]'], next);
  api.sendAgentMessage = async () => { throw new ApiError('other', 409); };
  assert.equal(await sendAgentMessage('p', 'session', next), false);
  assert.equal(store.getState().sessions.p[0].messages.length, 3);
});

test('capture the saved revision before session creation and preserve rejected turns', async (t) => {
  const { store, api, ApiError } = await loadUi(t);
  const before = canvasFixture();
  const saved = { ...before, revision: 'r1' };
  const created = Promise.withResolvers<void>();
  const session = sessionFixture();
  store.setState({
    userSettings: { defaultAgent: { agentId: 'codex', modelId: 'model' } },
    localAgents: [{ id: 'codex', models: ['model'] }],
    activeProjectId: 'p', activeCanvasId: 'a', canvases: { 'p:a': before },
    refreshProjectAssets: async () => {}, pushToast: () => {},
  });
  api.saveCanvas = async () => saved;
  api.createAgentSession = async (_: string, opts: { canvasId: string }) => {
    assert.equal(opts.canvasId, 'a');
    store.setState({ activeCanvasId: 'b', canvases: { 'p:a': { ...saved, revision: 'r2' } } });
    created.resolve();
    return session;
  };
  const requests: unknown[] = [];
  api.sendAgentMessage = async (_: string, sid: string, body: unknown) => {
    assert.equal(sid, 's');
    requests.push(body);
    throw new ApiError('stale', 409, { code: 'CANVAS_REVISION_CONFLICT' });
  };
  const { sendAgentMessage, saveActiveCanvas } = store.getState();
  const turn = {
    canvasId: 'a', content: 'Only this shot', selectedNodeIds: ['shot-a'],
    explicitSettings: { executionScope: 'selected', requiredProviderId: 'atlascloud' },
  };
  await saveActiveCanvas();
  assert.equal(await sendAgentMessage('p', undefined, turn), false);
  await created.promise;
  assert.deepEqual(requests, [{
    ...turn, expectedRevision: 'r1', agentId: 'codex', modelId: 'model', permissionMode: undefined, reasoning: undefined,
  }]);
  assert.deepEqual(store.getState().rejectedTurns, { '["p","a","s"]': turn });
  assert.deepEqual(store.getState().sessions.p[0].messages, []);
  store.setState({ activeCanvasId: 'a' });
  api.sendAgentMessage = async () => { throw new ApiError('conflict', 400, { code: 'agent_settings_conflict' }); };
  assert.equal(await sendAgentMessage('p', 's', turn), false);
  assert.deepEqual(store.getState().sessions.p[0].messages, []);
});

test('canvas and workflow requests require an explicit target and the captured revision', async (t) => {
  const { api } = await loadUi(t);
  const calls: unknown[] = [];
  const scopes: (string | null)[] = [];
  const polls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    const job = { id: 'job-' + (polls.length + 1), projectId: 'p', canvasId: 'c' };
    if (url.startsWith('/api/jobs/')) {
      polls.push(url);
      assert.equal(init.body, undefined);
      return Response.json({ job: { ...job, status: 'completed' }, result: { canvas: {} } });
    }
    scopes.push(new Headers(init.headers).get('X-OpenTV-Account-Scope'));
    calls.push(JSON.parse(String(init.body)));
    if (url.endsWith('/run')) {
      return Response.json({ jobId: job.id, job: { ...job, status: 'queued' } }, { status: 202 });
    }
    return Response.json({ canvas: {} });
  });
  await api.saveCanvas('p', { id: 'c', revision: 'r0' }, 'page');
  await api.runNode('p', 'c', 'shot', { prompt: 'Rain' }, 'r1', 'account-1');
  await api.runWorkflow('p', 'c', { all: true }, 'r2', 'account-2');
  await api.runWorkflow('p', 'c', { nodeIds: ['shot'] }, 'r3');
  await api.selectNodeTake('p', 'c', 'shot', 0, 'r4');
  assert.deepEqual(polls, [1, 2, 3].map(id => '/api/jobs/job-' + id + '?projectId=p'));
  assert.deepEqual(scopes.slice(1, 4), ['account-1', 'account-2', 'local']);
  assert.deepEqual(calls, [
    { id: 'c', revision: 'r0', clientSaveId: 'page', expectedRevision: 'r0', preserveLipsyncConflicts: true },
    { prompt: 'Rain', expectedRevision: 'r1' },
    { all: true, expectedRevision: 'r2' },
    { nodeIds: ['shot'], expectedRevision: 'r3' },
    { expectedRevision: 'r4' },
  ]);
});

test('OPEND-7349: workflow errors focus in dependency order and stale runs replace the list', async t => {
  const { store, api } = await loadUi(t);
  const nodes = ['child', 'first', 'second', 'valid'].map(id => ({
    id, type: 'image', data: {
      label: 'image', status: 'completed', stale: id === 'second', prompt: id === 'valid' ? 'Sunset' : '',
    },
  }));
  const canvas = { ...canvasFixture(), nodes, edges: [{ id: 'edge', source: 'first', target: 'child' }] };
  const original = structuredClone(canvas);
  const run = t.mock.fn();
  api.runWorkflow = run;
  store.setState({ activeProjectId: 'p', activeCanvasId: 'a', canvases: { 'p:a': canvas } });
  const { getState } = store;
  await getState().runWorkflow({ all: true });
  assert.equal(getState().focusNodeId, 'first');
  assert.deepEqual(getState().workflowErrors.issues.map((issue: { nodeId: string }) => issue.nodeId),
    ['first', 'second', 'child']);
  for (const id of ['second', 'child', 'first']) {
    getState().locateWorkflowError(true);
    assert.equal(getState().focusNodeId, id);
  }
  store.setState({ locale: 'en-US' });
  await getState().runStaleNodes();
  assert.equal(getState().workflowErrors.issues.length, 1);
  assert.match(getState().workflowErrors.issues[0].message, /prompt/i);
  getState().requestFocusNode(null);
  getState().locateWorkflowError();
  assert.equal(getState().focusNodeId, 'second');
  assert.equal(run.mock.callCount(), 0);
  assert.deepEqual(canvas, original);
  store.setState({ activeCanvasId: 'b' });
  assert.equal(getState().workflowErrors, undefined);
  assert.equal(getState().focusNodeId, null);
  store.setState({ activeCanvasId: 'a' });
  await getState().runWorkflow({ nodeIds: ['first'] });
  store.setState({ canvasMediaHealth: { 'p:a': {} } });
  assert.equal(getState().workflowErrors, undefined);
  await getState().runWorkflow({ nodeIds: ['first'] });
  store.setState({ canvases: { 'p:a': { ...canvas, nodes: nodes.slice(2) } } });
  assert.equal(getState().workflowErrors, undefined);
});

test('OPEND-7245: node and workflow toasts localize a 403 plan rejection in both languages', async t => {
  const { store, api, ApiError } = await loadUi(t);
  const canvas = { ...canvasFixture(), nodes: [{ id: 'shot', type: 'video', data: { prompt: 'Rain' } }] };
  const messages: string[] = [];
  store.setState({
    activeProjectId: 'p', activeCanvasId: 'a', canvases: { 'p:a': canvas },
    pushToast: (message: string) => messages.push(message),
  });
  api.saveCanvas = async (_: string, doc: unknown) => doc;
  api.runNode = api.runWorkflow = async () => {
    throw new ApiError('HTTP 403: {"error":"raw upstream body"}', 403, { billing: { code: 'tier_limit_exceeded' } });
  };
  for (const [locale, expected] of [['zh-CN', /工作区套餐.*未扣费/], ['en', /workspace plan.*No charge/]] as const) {
    store.setState({ locale });
    await store.getState().runNode('shot');
    const data = store.getState().canvases['p:a'].nodes[0].data;
    assert.equal(data.errorCode, 'tier_limit_exceeded');
    assert.match(data.errorMessage, expected);
    assert.doesNotMatch(data.errorMessage, /HTTP|raw upstream/);
    await store.getState().runWorkflow({ all: true });
    assert.deepEqual(messages.splice(0), [data.errorMessage, data.errorMessage]);
  }
});

test('a late job cancellation does not overwrite a pending local edit', async t => {
  const { store, api, canvasSaves } = await loadUi(t);
  const canvas = { ...canvasFixture(), nodes: [{ id: 'shot', type: 'video', data: { prompt: 'Rain' } }] };
  store.setState({ activeProjectId: 'p', activeCanvasId: 'a', canvases: { 'p:a': canvas } });
  api.saveCanvas = async (_: string, doc: unknown) => doc;
  const job = { id: 'j', projectId: 'p', canvasId: 'a', nodeId: 'shot', progress: 0 };
  let draft: unknown;
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    if (url.endsWith('/run')) return Response.json({ jobId: job.id, job: { ...job, status: 'queued' } }, { status: 202 });
    assert.equal(url, '/api/jobs/j?projectId=p');
    store.getState().updateNode('shot', { prompt: 'New draft', status: 'completed' });
    draft = store.getState().canvases['p:a'];
    return Response.json({ job: { ...job, status: 'cancelled' } });
  });
  await store.getState().runNode('shot');
  assert.equal(store.getState().jobs[0].status, 'cancelled');
  assert.equal(store.getState().canvases['p:a'], draft);
  await canvasSaves.flushAll();
});

test('a polled Agent rejection keeps the exact draft without submitting again', async t => {
  const { store, api } = await loadUi(t);
  const canvas = canvasFixture();
  store.setState({
    activeProjectId: 'p', activeCanvasId: 'a', canvases: { 'p:a': canvas }, pushToast: () => {},
    sessions: { p: [sessionFixture()] },
  });
  api.getCanvas = async () => ({ ...canvas, revision: 'r1' });
  const draft = {
    canvasId: 'a', content: '  要保留的原文。  ', selectedNodeIds: ['shot'],
    explicitSettings: { executionScope: 'selected', requiredProviderId: 'atlascloud' },
  };
  const calls: string[] = [];
  const job = { id: 'j', projectId: 'p', kind: 'agent-message', progress: 0 };
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    calls.push(url);
    if (url.endsWith('/messages')) {
      assert.deepEqual(JSON.parse(String(init.body)), { ...draft, agentId: 'codex', modelId: 'model', expectedRevision: 'r0' });
      return Response.json({ jobId: job.id, job: { ...job, status: 'queued' } }, { status: 202 });
    }
    return Response.json({
      job: { ...job, status: 'error', error: 'Canvas changed' },
      result: { status: 409, code: 'CANVAS_REVISION_CONFLICT' },
    });
  });
  assert.equal(await store.getState().sendAgentMessage('p', 's', draft), false);
  assert.deepEqual(calls, ['/api/projects/p/agent/sessions/s/messages', '/api/jobs/j?projectId=p']);
  assert.deepEqual(store.getState().rejectedTurns['["p","a","s"]'], draft);
  assert.deepEqual(store.getState().sessions.p[0].messages, []);
  assert.equal(store.getState().jobs[0].status, 'error');
});

test('advance our own queued edit from the last PUT, never from an external write', async (t) => {
  const { store, api, ApiError } = await loadUi(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const initial = { ...canvasFixture(), name: 'first' };
  api.getCanvas = async () => { throw new Error('Cannot reload the conflicting version'); };
  store.setState({
    activeProjectId: 'p', activeCanvasId: 'a', sessions: { p: [sessionFixture()] }, canvases: { 'p:a': initial }, pushToast: () => {},
  });
  const { saveActiveCanvas, sendAgentMessage } = store.getState();
  const response = Promise.withResolvers<void>();
  const revisions: string[] = [];
  api.saveCanvas = async (_: string, doc: typeof initial) => {
    revisions.push(doc.revision);
    if (revisions.length === 1) {
      await response.promise;
      return { ...doc, revision: 'r1' };
    }
    throw new ApiError('conflict', 409, { code: 'CANVAS_REVISION_CONFLICT' });
  };
  let sent = 0;
  api.sendAgentMessage = async () => { sent++; return {}; };
  const saving = saveActiveCanvas(true);
  const changed = { ...initial, name: 'second' };
  store.setState({ canvases: { 'p:a': changed } });
  await saveActiveCanvas();
  const attempt = sendAgentMessage('p', 's', { canvasId: 'a', content: 'Try this' });
  response.resolve();
  await saving;
  assert.equal(await attempt, false);
  store.getState().handleAppEvent({
    type: 'canvas:updated', projectId: 'p', canvasId: 'a',
    payload: { canvas: { ...initial, revision: 'outside' } },
  });
  assert.deepEqual(revisions, ['r0', 'r1']);
  assert.deepEqual(store.getState().canvases['p:a'], { ...changed, revision: 'r1' });
  assert.equal(sent, 0);
  api.saveCanvas = async (_: string, doc: unknown) => doc;
});

test('empty selection and save failure never start local generation', async (t) => {
  const { store, api } = await loadUi(t);
  const canvas = { ...canvasFixture(), nodes: [{ id: 'shot', type: 'video', position: { x: 0, y: 0 }, data: { prompt: 'Rain' } }] };
  store.setState({
    activeProjectId: 'p', activeCanvasId: 'a', canvases: { 'p:a': canvas },
    refreshProjects: async () => {}, refreshProjectAssets: async () => {}, pushToast: () => {},
  });
  const calls: unknown[] = [];
  store.setState({ accountStatus: { signedIn: true, accountScope: 'account-1' } });
  api.runNode = async (...args: unknown[]) => { calls.push(args); return {}; };
  api.runWorkflow = async (...args: unknown[]) => { calls.push(args); return {}; };
  api.saveCanvas = async () => { throw new Error('save failed'); };
  const { runNode, runWorkflow } = store.getState();
  await runNode('shot');
  await runWorkflow({ all: true });
  api.saveCanvas = async () => ({ ...canvas, revision: 'r1' });
  await runWorkflow({ nodeIds: [] });
  await runWorkflow();
  assert.equal(calls.length, 0);
  const node = runNode('shot');
  const workflow = runWorkflow({ all: true });
  store.setState({ activeCanvasId: 'b', canvases: { 'p:a': canvas, 'p:b': { ...canvas, id: 'b' } } });
  await Promise.all([node, workflow]);
  assert.equal(calls.length, 0, 'lazy validation must not retarget work to the next tab');
  store.setState({ activeCanvasId: 'a' });
  await runWorkflow({ nodeIds: ['shot'] });
  await runWorkflow({ all: true });
  await runNode('shot');
  const specs = Object.assign(Object.create(null), { shot: { durationSec: 5, resolution: '720p' } });
  assert.deepEqual(calls, [
    ['p', 'a', { nodeIds: ['shot'] }, 'r1', 'account-1', specs],
    ['p', 'a', { all: true }, 'r1', 'account-1', specs],
    ['p', 'a', 'shot', undefined, 'r1', 'account-1', specs],
  ]);
});

test('wait for an in-flight take change, then bind the turn to its returned version', async (t) => {
  const { store, api } = await loadUi(t);
  store.setState({ sessions: { p: [sessionFixture()] } });
  const canvas = canvasFixture();
  store.setState({
    activeProjectId: 'p', activeCanvasId: 'a', canvases: { 'p:a': canvas },
    refreshProjectAssets: async () => {}, pushToast: () => {},
  });
  const calls: string[] = [];
  const taking = Promise.withResolvers<void>();
  api.saveCanvas = async () => ({ ...canvas, revision: 'r1' });
  api.selectNodeTake = async (...args: string[]) => {
    calls.push('take ' + args[4]);
    await taking.promise;
    return { canvas: { ...canvas, revision: 'r2' } };
  };
  api.getCanvas = async () => ({ ...canvas, revision: 'r2' });
  api.sendAgentMessage = async (_: string, _sid: string, body: { expectedRevision: string }) => {
    calls.push('send ' + body.expectedRevision);
    return {};
  };
  const { saveActiveCanvas, sendAgentMessage, selectNodeTake } = store.getState();
  await saveActiveCanvas();
  const change = selectNodeTake('shot', 2);
  const sent = sendAgentMessage('p', 's', { canvasId: 'a', content: 'Use this take' });
  await new Promise(resolve => setImmediate(resolve));
  taking.resolve();
  await Promise.all([change, sent]);
  assert.deepEqual(calls, ['take r1', 'send r2']);
});


test('Super Agent preserves the saved target, explicit choices and follow-up fields on turn and queue', async (t) => {
  const { store, api, ApiError } = await loadUi(t);
  const canvas = canvasFixture();
  const session = { ...sessionFixture(), state: 'running' };
  store.setState({
    activeProjectId: 'p', activeCanvasId: 'a', canvases: { 'p:a': canvas },
    sessions: { p: [session] }, refreshProjectAssets: async () => {}, pushToast: () => {},
  });
  const turn = {
    canvasId: 'a', selectedNodeIds: ['shot'], content: ' Edit this shot. ', agentId: 'codex',
    modelId: 'model', reasoning: 'high', mode: 'auto', permissionMode: 'on-request', followUpMode: 'queue',
    choiceCardResponse: { cardId: 'card', selections: { style: ['film'] } },
    explicitSettings: { executionScope: 'selected', requiredProviderId: 'atlascloud' },
  };
  const calls: unknown[] = [];
  api.saveCanvas = async () => ({ ...canvas, revision: 'r1' });
  api.startAgentTurn = async (_: string, sid: string, body: unknown) => {
    calls.push([sid, body]);
    return { session, queued: true };
  };
  api.enqueueAgentMessage = async (_: string, sid: string, body: unknown) => {
    calls.push([sid, body]);
    return session;
  };
  const { startAgentTurn, enqueueAgentMessage, saveActiveCanvas } = store.getState();
  await saveActiveCanvas();
  const sending = startAgentTurn('p', 's', turn);
  store.setState({ activeCanvasId: 'b' });
  assert.equal(await sending, true);
  await enqueueAgentMessage('p', 's', turn);
  assert.deepEqual(calls, Array(2).fill(['s', { ...turn, expectedRevision: 'r1' }]));
  assert.equal(store.getState().agentTasks[0].id, 's');
  store.setState({ activeCanvasId: 'a' });
  api.startAgentTurn = async () => { throw new ApiError('stale', 409, { code: 'CANVAS_REVISION_CONFLICT' }); };
  api.getCanvas = async () => ({ ...canvas, revision: 'r2' });
  assert.equal(await startAgentTurn('p', 's', turn), false);
  assert.deepEqual(store.getState().rejectedTurns['["p","a","s"]'], turn);
  assert.deepEqual(store.getState().sessions.p[0].messages, []);
});

test('an in-flight picker PATCH wins over old choices without rebinding the canvas or broadening scope', async t => {
  const { store, api, vite } = await loadUi(t);
  const { saveAgentSelection } = await vite.ssrLoadModule('/src/store/agentSend.ts');
  const first = sessionFixture();
  const next = { agentId: 'claude', modelId: 'new', reasoning: 'high' };
  const session = { ...first, ...next };
  store.setState({
    activeProjectId: 'p', activeCanvasId: 'a', canvases: { 'p:a': canvasFixture() },
    sessions: { p: [first] }, pushToast: () => {},
  });
  const patch = Promise.withResolvers<void>();
  const selecting = saveAgentSelection('p', 'a', first.id, next, async () => {
    await patch.promise;
    store.setState({ sessions: { p: [session] } });
    return session;
  });
  const draft = {
    canvasId: 'a', content: ' Keep this shot. ', selectedNodeIds: ['shot'], permissionMode: 'on-request',
    explicitSettings: { executionScope: 'selected', requiredProviderId: 'fal', agentId: 'codex', modelId: 'model' },
  };
  const sent: unknown[] = [];
  api.startAgentTurn = async (_: string, sid: string, body: unknown) => {
    sent.push([sid, body]);
    return { session, queued: false };
  };
  const sending = store.getState().startAgentTurn('p', 's', draft, { implicitModelId: first.modelId });
  store.setState({ canvases: { 'p:a': canvasFixture('a', 'external') } });
  assert.equal(sent.length, 0);
  patch.resolve();
  await selecting;
  assert.equal(await sending, true);
  assert.deepEqual(sent, [['s', {
    ...draft, ...next, expectedRevision: 'r0',
    explicitSettings: { ...draft.explicitSettings, agentId: 'claude', modelId: 'new' },
  }]]);
});

test('setup for an inline stage keeps its own prompt and creation waits for an accepted model', async t => {
  const { store, api } = await loadUi(t);
  const draft = { canvasId: 'a', content: 'Build the stage', selectedNodeIds: ['stage'] };
  store.setState({
    activeProjectId: 'p', activeCanvasId: 'a', canvases: { 'p:a': canvasFixture() },
    providers: [{ enabled: true, kind: 'atlascloud', id: 'atlascloud' }],
    accountStatus: { signedIn: false }, bootstrapped: true,
    userSettings: { permissionMode: 'on-request', defaultAgent: { agentId: 'opentv-native', reasoning: 'high' } },
  });
  let created = 0;
  let cleared = 0;
  api.createAgentSession = async () => { created++; return sessionFixture(); };
  assert.equal(await store.getState().sendAgentMessage('p', undefined, draft, () => cleared++), false);
  const action = store.getState().modal.pendingAction;
  assert.equal(action.delivery, 'message');
  assert.equal(action.revision, 'r0');
  assert.equal(action.draft.permissionMode, 'on-request');
  assert.equal(action.draft.reasoning, 'high');
  assert.equal(action.modelId, undefined);
  assert.deepEqual(action.draft.selectedNodeIds, ['stage']);
  assert.deepEqual(store.getState().rejectedTurns, {}, 'never replace the composer with the inline stage instruction');
  assert.equal(created, 0);
  assert.equal(cleared, 0);
});

test('Super Agent retains the entire draft on server and network failures without resubmitting it', async (t) => {
  const { store, api, ApiError } = await loadUi(t);
  const session = sessionFixture('s', 'a', 'test');
  store.setState({
    activeProjectId: 'p', activeCanvasId: 'a', canvases: { 'p:a': canvasFixture() },
    sessions: { p: [session] }, pushToast: () => {}, refreshAgents: async () => {},
  });
  const turn = {
    canvasId: 'a', content: '  Keep this framing.  ', selectedNodeIds: ['shot'], agentId: 'codex',
    modelId: 'test', mode: 'auto', permissionMode: 'on-request', followUpMode: 'queue',
    mentions: [{ kind: 'node', id: 'shot', label: 'Shot' }], attachments: [{ relativePath: 'assets/ref.png' }],
    explicitSettings: { modelId: 'test', executionScope: 'selected', requiredProviderId: 'atlascloud' },
  };
  for (const failure of [new ApiError('Unavailable', 503), new TypeError('Failed to fetch')]) {
    let attempts = 0;
    api.startAgentTurn = async () => { attempts++; throw failure; };
    store.setState({ rejectedTurns: {} });
    assert.equal(await store.getState().startAgentTurn('p', 's', turn), false);
    assert.deepEqual(store.getState().rejectedTurns, { '["p","a","s"]': turn });
    assert.deepEqual(store.getState().sessions.p[0].messages, []);
    assert.equal(attempts, 1);
  }
});

test('accepted retries only retire their own rejection, even with identical text', async t => {
  const { store, api } = await loadUi(t);
  const rejected = { canvasId: 'a', content: 'Build stage' };
  const key = '["p","a","s"]';
  store.setState({
    activeProjectId: 'p', activeCanvasId: 'a', canvases: { 'p:a': canvasFixture() },
    sessions: { p: [sessionFixture()] }, rejectedTurns: { [key]: rejected },
  });
  api.startAgentTurn = async () => ({});
  const retry = (retryOf: typeof rejected) => store.getState().startAgentTurn('p', 's', { ...rejected }, { retryOf });
  assert.equal(await retry({ ...rejected }), true);
  assert.equal(store.getState().rejectedTurns[key], rejected);
  assert.equal(await retry(rejected), true);
  assert.deepEqual(store.getState().rejectedTurns, {});
});

test('declining provider setup or editing while signing in restores the original turn without replay', async (t) => {
  const { store, api } = await loadUi(t);
  const canvas = canvasFixture();
  const turn = {
    canvasId: 'a', content: 'Use my selection', agentId: 'opentv-native', mode: 'auto',
    modelId: 'model', selectedNodeIds: ['shot'], explicitSettings: { executionScope: 'selected' },
  };
  let count = 0;
  api.startAgentTurn = async () => { count++; return {}; };
  store.setState({
    activeProjectId: 'p', activeCanvasId: 'a', canvases: { 'p:a': canvas }, pushToast: () => {},
    sessions: { p: [{ ...sessionFixture(), agentId: turn.agentId }] },
    providers: [{ enabled: true, kind: 'atlascloud', id: 'atlascloud' }],
    accountStatus: { signedIn: false }, bootstrapped: true,
  });
  const { startAgentTurn, closeModal } = store.getState();
  assert.equal(await startAgentTurn('p', 's', turn), false);
  const pending = store.getState().modal.pendingAction;
  assert.equal(pending.delivery, 'turn');
  assert.equal(pending.revision, 'r0');
  const restored = { ...pending.draft, agentId: pending.agentId, modelId: pending.modelId, canvasId: pending.canvasId };
  assert.deepEqual(restored, { ...turn, reasoning: undefined });
  closeModal();
  assert.deepEqual(store.getState().rejectedTurns['["p","a","s"]'], turn);
  api.listAgentSessions = async () => [{ ...sessionFixture(), agentId: turn.agentId }];
  api.listAgentTasks = async () => [];
  store.setState({ rejectedTurns: {}, accountStatus: { signedIn: true } });
  api.saveCanvas = async () => ({ ...canvas, revision: 'r1' });
  await store.getState().saveActiveCanvas();
  assert.equal(await startAgentTurn('p', 's', turn, { resumeRevision: pending.revision }), false);
  assert.equal(count, 0);
  assert.deepEqual(store.getState().rejectedTurns['["p","a","s"]'], turn);
});

test('OPEND-7254: signing in cancels local sends waiting on a session and keeps only explicit setup', async t => {
  const { store, api, vite } = await loadUi(t);
  const { saveAgentSelection } = await vite.ssrLoadModule('/src/store/agentSend.ts');
  const local = sessionFixture();
  const setup = { kind: 'provider-setup', pendingAction: { kind: 'home-launch' } };
  const patch = Promise.withResolvers<void>();
  let sent = 0;
  api.startAgentTurn = async () => { sent++; return {}; };
  api.listAgentSessions = async () => [local];
  api.listAgentTasks = async () => [];
  store.setState({
    activeProjectId: 'p', activeCanvasId: 'a', canvases: { 'p:a': canvasFixture() },
    accountStatus: { signedIn: false }, sessions: { p: [local] }, rejectedTurns: { old: { content: 'local' } },
    pushToast: () => {}, modal: setup,
  });
  const selection = saveAgentSelection('p', 'a', local.id, local, async () => {
    await patch.promise;
    return local;
  });
  const pending = store.getState().startAgentTurn('p', local.id, { canvasId: 'a', content: 'local only' });
  await new Promise(resolve => setImmediate(resolve));
  store.setState({ accountStatus: { signedIn: true, userId: 'A', accountScope: 'login' } });
  patch.resolve();
  await selection;
  assert.equal(await pending, false);
  assert.equal(sent, 0);
  assert.deepEqual(store.getState().rejectedTurns, {});
  assert.equal(store.getState().modal, setup);
});

test('OPEND-7254: explicit setup survives first login and settings, but never a subsequent workspace switch', async t => {
  const { store, api } = await loadUi(t);
  const user = { signedIn: true, userId: 'A', workspaceId: 'one', accountScope: 'first' };
  api.listAgentSessions = async () => [];
  api.listAgentTasks = async () => [];
  let sends = 0;
  api.startAgentTurn = async () => { sends++; return {}; };
  store.setState({
    route: 'workspace', activeProjectId: 'p', activeCanvasId: 'a', canvases: { 'p:a': canvasFixture() },
    providers: [{ enabled: true, kind: 'atlascloud', id: 'atlascloud' }],
    accountStatus: { signedIn: false }, bootstrapped: true,
    userSettings: { permissionMode: 'on-request', defaultAgent: { agentId: 'opentv-native' } },
  });
  assert.equal(await store.getState().startAgentTurn('p', undefined, { canvasId: 'a', content: 'local only' }), false);
  const modal = store.getState().modal;
  assert.equal(modal.pendingAction.originScope, 'local');
  store.setState({ accountStatus: user });
  store.setState({ route: 'settings', modal: null });
  store.setState({ route: 'workspace' });
  assert.equal(store.getState().modal, modal);
  store.setState({ route: 'settings', modal: null });
  store.setState({ accountStatus: { ...user, workspaceId: 'two', accountScope: 'second' } });
  store.setState({ route: 'workspace' });
  assert.equal(store.getState().modal, null);
  assert.deepEqual(store.getState().rejectedTurns, {});
  assert.equal(sends, 0);
});

test('OPEND-7254: a late stop cannot repopulate the task list after switching workspaces', async t => {
  const { store, api } = await loadUi(t);
  const old = { ...sessionFixture(), title: 'private title', updatedAt: '2026-01-01T00:00:00.000Z' };
  const result = Promise.withResolvers<unknown>();
  api.stopAgentSession = () => result.promise;
  api.listAgentTasks = async () => [];
  const account = { signedIn: true, userId: 'A', workspaceId: 'one' };
  store.setState({ accountStatus: account });
  store.setState({ sessions: { p: [old] } });
  const pending = store.getState().stopAgentSession('p', old.id);
  store.setState({ accountStatus: { ...account, workspaceId: 'two' } });
  result.resolve(old);
  await pending;
  assert.deepEqual(store.getState().agentTasks, []);
  assert.deepEqual(store.getState().sessions, {});
});

test('OPEND-7254: standalone home drafts survive reload only for their original account and workspace', async t => {
  const { vite } = await loadUi(t);
  const { homeDraftKey: key } = await vite.ssrLoadModule('/src/store/useAppStore.ts');
  const { localPreferences, storagePrefix } = await vite.ssrLoadModule('/src/store/preferences.ts');
  const values = new Map([['opentv.homeDraft', 'legacy local']]);
  const reopen = () => localPreferences({
    getItem: (name: string) => values.get(name) ?? null,
    setItem: (name: string, value: string) => values.set(name, value),
    removeItem: (name: string) => values.delete(name),
  });
  const a = { signedIn: true, userId: 'A', workspaceId: 'one', accountScope: 'first' };
  const second = key({ ...a, workspaceId: 'two' });
  const b = key({ ...a, userId: 'B' });
  assert.equal(reopen().get(key(a)), null);
  reopen().set(key(a), 'original');
  reopen().set(second, 'other');
  assert.equal(reopen().get(key({ ...a, accountScope: 'rotated' })), 'original');
  assert.equal(reopen().get(b), null);
  assert.equal(reopen().get(key({ signedIn: false })), 'legacy local');
  assert.equal(key(null), undefined);
  assert.equal(key({ signedIn: true }), undefined);
  assert.deepEqual([...values.keys()].sort(), [storagePrefix + 'homeDraft', storagePrefix + 'homeDrafts']);
  reopen().set(key(a), '');
  assert.equal(reopen().get(key(a)), null);
  assert.equal(reopen().get(second), 'other');
  assert.equal(reopen().get(key({ signedIn: false })), 'legacy local');
});

test('OPEND-7254: the hosted home draft survives remount and key rotation only for the original workspace', async t => {
  const { vite } = await loadUi(t);
  const { homeDraftKey: key } = await vite.ssrLoadModule('/src/store/useAppStore.ts');
  const { shellPreferences } = await vite.ssrLoadModule('/@fs/' + process.cwd() + '/packages/opentv/src/preferences.ts');
  const session = new Map<string, string>();
  const storage = {
    get: async ({ key, area }: { key: string; area?: string }) =>
      ({ ok: true, data: { value: area === 'session' ? session.get(key) ?? null : null } }),
    set: async ({ key, value, area }: { key: string; value: string; area?: string }) => {
      assert.equal(area, 'session');
      session.set(key, value);
    },
    remove: async ({ key }: { key: string }) => { session.delete(key); },
  };
  const a = { signedIn: true, userId: 'A', workspaceId: 'one', accountScope: 'first' };
  const first = await shellPreferences(storage);
  first.set(key({ signedIn: false }), 'guest');
  assert.equal(key({ signedIn: true, accountScope: 'unknown' }), undefined);
  first.set(key(a), 'original');
  first.set(key({ ...a, workspaceId: 'two' }), 'other');
  const reopened = await shellPreferences(storage);
  assert.equal(reopened.get(key({ ...a, accountScope: 'renewed' })), 'original');
  assert.equal(reopened.get(key({ ...a, workspaceId: 'two' })), 'other');
  assert.equal(reopened.get(key({ ...a, userId: 'B' })), null);
  assert.equal(reopened.get('homeDraft'), 'guest');
  assert.equal(reopened.get(key({ ...a, accountScope: undefined })), 'original');
  reopened.set(key(a), '');
  const final = await shellPreferences(storage);
  assert.equal(final.get(key(a)), null);
  assert.equal(final.get(key({ ...a, workspaceId: 'two' })), 'other');
  assert.deepEqual([...session.keys()], ['homeDraft', 'homeDrafts']);
});

test('OPEND-7254: late account results and old cards do not cross account or workspace changes', async t => {
  const { store, api, vite } = await loadUi(t);
  const { agentDraftScope } = await vite.ssrLoadModule('/src/store/useAppStore.ts');
  const a = { signedIn: true, userId: 'A', workspaceId: 'one', accountScope: 'first' };
  const b = { ...a, userId: 'B', accountScope: 'second' };
  const old = { ...sessionFixture(), accountOwner: 'A/one', updatedAt: '2026-01-01T00:00:00.000Z' };
  const revision = canvasFixture();
  const result = Promise.withResolvers<unknown>();
  api.updateAgentSession = () => result.promise;
  api.listAgentSessions = async () => [];
  api.listAgentTasks = async () => [];
  store.setState({ accountStatus: a });
  store.setState({
    activeProjectId: 'p', activeCanvasId: 'a', canvases: { 'p:a': revision },
    sessions: { p: [old] }, activeSessionId: { 'p:a': old.id },
    rejectedTurns: { old: { content: 'private A' } },
  });
  const pending = store.getState().updateAgentSession('p', old.id, { title: 'private A' });
  store.setState({ accountStatus: b });
  result.resolve({ ...old, title: 'late A' });
  assert.equal(await pending, null);
  store.getState().handleAppEvent({ type: 'agent:session', projectId: 'p', payload: { session: old } });
  const legacy = { ...sessionFixture('local'), agentId: 'opentv-native', localDraft: { content: 'private local' } };
  store.getState().handleAppEvent({ type: 'agent:session', projectId: 'p', payload: { session: legacy } });
  assert.equal(store.getState().sessions.p?.length ?? 0, 0);
  await Promise.resolve();
  assert.deepEqual(store.getState().rejectedTurns, {});
  assert.equal(store.getState().sessions.p?.length ?? 0, 0);
  assert.equal(store.getState().getActiveCanvas(), revision);
  assert.notEqual(agentDraftScope(a), agentDraftScope(b));
  assert.notEqual(agentDraftScope(a), agentDraftScope({ ...a, workspaceId: 'two' }));
  assert.equal(agentDraftScope(a), agentDraftScope({ ...a, accountScope: 'new-login' }));
  assert.equal(await store.getState().startAgentTurn('p', old.id, { canvasId: 'a', content: 'old card' }), false);
});

test('Super Agent completion refreshes never replace a newer local canvas draft', async (t) => {
  const { store, api } = await loadUi(t);
  const canvas = canvasFixture();
  const draft = { ...canvas, name: 'My edits' };
  const response = Promise.withResolvers<unknown>();
  api.getCanvas = () => response.promise;
  store.setState({
    activeProjectId: 'p', activeCanvasId: 'a', canvases: { 'p:a': canvas },
    refreshProjectAssets: async () => {}, loadSessions: async () => {},
  });
  const { handleAppEvent } = store.getState();
  const session = { id: 's', projectId: 'p', canvasId: 'a', messages: [], state: 'idle' };
  handleAppEvent({ type: 'agent:done', projectId: 'p', sessionId: 's', canvasId: 'a' });
  handleAppEvent({ type: 'agent:session', projectId: 'p', payload: { session } });
  store.setState({ canvases: { 'p:a': draft } });
  response.resolve({ ...canvas, revision: 'r1' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(store.getState().canvases['p:a'], draft);
});

async function loadCanvasDeletion(t: TestContext) {
  const ui = await loadUi(t);
  const { store, api } = ui;
  t.mock.timers.enable({ apis: ['setTimeout'] });
  Object.assign(globalThis.window, { setTimeout, clearTimeout });
  const a = { ...canvasFixture('a', 'a0'), name: 'Unsaved A' };
  const b = { ...canvasFixture('b', 'b0'), name: 'Unsaved B' };
  store.setState({
    activeProjectId: 'p', activeCanvasId: 'a', canvases: { 'p:a': a, 'p:b': b },
    historyPast: { 'p:a': [{}], 'p:b': [{}] }, historyFuture: { 'p:a': [{}], 'p:b': [{}] },
    pushToast: () => {},
  });
  api.getProject = async () => ({ project: { id: 'p', activeCanvasId: 'b', canvases: [b] } });
  const tick = async () => {
    t.mock.timers.tick(250);
    await new Promise(resolve => setImmediate(resolve));
  };
  return { ...ui, a, b, tick };
}

test('deleting an inactive canvas flushes only its own edits and preserves the active save', async (t) => {
  const { store, api, canvasSaves, a, b, tick } = await loadCanvasDeletion(t);
  const deleting = Promise.withResolvers<void>();
  const writing = Promise.withResolvers<void>();
  const saved: unknown[] = [];
  api.deleteCanvas = async () => { await deleting.promise; return { activeCanvasId: 'b' }; };
  api.saveCanvas = async (_project: string, doc: CanvasDocument) => {
    saved.push(doc);
    if (doc.id === 'b') await writing.promise;
    return doc;
  };
  const { saveActiveCanvas, deleteCanvas } = store.getState();
  await saveActiveCanvas();
  store.setState({ activeCanvasId: 'b', selectedNodeIds: ['shot-b'] });
  await saveActiveCanvas();
  const result = deleteCanvas('p', 'a');
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(saved, [a], 'deleting A must not force B out of debounce');
  assert.equal(canvasSaves.hasUnsavedChanges('p:a'), false);
  assert.equal(canvasSaves.hasUnsavedChanges('p:b'), true);
  await tick();
  assert.deepEqual(saved, [a, b]);
  deleting.resolve();
  assert.equal((await result).ok, true);
  const state = store.getState();
  assert.equal(canvasSaves.hasUnsavedChanges('p:b'), true);
  assert.deepEqual(state.selectedNodeIds, ['shot-b']);
  for (const map of [state.canvases, state.historyPast, state.historyFuture]) {
    assert.deepEqual(Object.keys(map), ['p:b']);
  }
  writing.resolve();
  await tick();
  assert.equal(canvasSaves.hasUnsavedChanges(), false);
  assert.deepEqual(saved, [a, b]);
});

test('a failed delete retains the saved canvas without retrying its PUT or writing the new canvas', async (t) => {
  const { store, api, ApiError, canvasSaves, a, tick } = await loadCanvasDeletion(t);
  const deleting = Promise.withResolvers<void>();
  const saved: unknown[] = [];
  api.deleteCanvas = async () => { await deleting.promise; throw new ApiError('disk failure', 500); };
  api.saveCanvas = async (project: string, doc: unknown) => { saved.push([project, doc]); return doc; };
  const { saveActiveCanvas, deleteCanvas } = store.getState();
  await saveActiveCanvas();
  store.setState({ activeCanvasId: 'b' });
  const result = deleteCanvas('p', 'a', { silentError: true });
  await tick();
  assert.deepEqual(saved, [['p', a]]);
  assert.equal(canvasSaves.hasUnsavedChanges('p:a'), false);
  deleting.resolve();
  assert.equal((await result).ok, false);
  await tick();
  assert.deepEqual(saved, [['p', a]]);
  assert.equal(store.getState().activeCanvasId, 'b');
  assert.equal(canvasSaves.hasUnsavedChanges(), false);
  assert.equal(store.getState().canvases['p:a'], a);
});

test('cancelling a delete after a failed save retains the pending document for retry', async (t) => {
  const { store, api, canvasSaves, a } = await loadCanvasDeletion(t);
  let prompts = 0;
  let deletes = 0;
  Object.assign(window, { confirm: () => { prompts++; return false; } });
  api.saveCanvas = async () => { throw new Error('offline'); };
  api.deleteCanvas = async () => { deletes++; };
  const { saveActiveCanvas, deleteCanvas } = store.getState();
  await saveActiveCanvas();
  const result = await deleteCanvas('p', 'a');
  assert.equal(result.cancelled, true);
  assert.equal(prompts, 1);
  assert.equal(deletes, 0);
  assert.equal(store.getState().canvases['p:a'], a);
  assert.equal(canvasSaves.hasUnsavedChanges('p:a'), true);
  api.saveCanvas = async () => a;
  assert.equal(await canvasSaves.flushAll(), true);
});

test('delete waits for an in-flight save or take, then respects a switch to another project', async (t) => {
  const { store, api, canvasSaves, a, b, tick } = await loadCanvasDeletion(t);
  const { saveActiveCanvas, selectNodeTake, deleteCanvas } = store.getState();
  for (const operation of ['save', 'take', 'save then take']) {
    const writing = Promise.withResolvers<void>();
    const calls: string[] = [];
    api.saveCanvas = async () => { calls.push('save'); await writing.promise; return { ...a, revision: 'a1' }; };
    api.selectNodeTake = async () => { calls.push('take'); await writing.promise; return { canvas: { ...a, revision: 'a1' } }; };
    api.deleteCanvas = async (project: string, id: string) => {
      calls.push('delete ' + project + ':' + id);
      return { activeCanvasId: 'b' };
    };
    store.setState({ activeProjectId: 'p', activeCanvasId: 'a', sessions: { p: [sessionFixture()] }, canvases: { 'p:a': a, 'p:b': b } });
    const write = operation === 'take' ? selectNodeTake('shot', 1) : saveActiveCanvas(true);
    const followingTake = operation === 'save then take' ? selectNodeTake('shot', 1) : undefined;
    const first = operation === 'take' ? 'take' : 'save';
    await tick();
    assert.deepEqual(calls, [first]);
    const draft = { content: '调整这个镜头', canvasId: 'a' };
    api.startAgentTurn = async () => { calls.push('send'); return {}; };
    const sending = store.getState().startAgentTurn('p', 's', draft);
    const deletion = deleteCanvas('p', 'a');
    await tick();
    assert.deepEqual(calls, [first], 'DELETE must wait for the outstanding request');
    store.setState({ activeProjectId: 'other', activeCanvasId: 'a' });
    canvasSaves.enqueue('other:a', async () => calls.push('other save'));
    writing.resolve();
    const [, result] = await Promise.all([write, deletion, followingTake]);
    assert.equal(await sending, false);
    assert.deepEqual(store.getState().rejectedTurns['["p","a","s"]'], draft);
    assert.equal(result.ok, true);
    assert.equal(result.activeCanvasId, null, 'do not navigate back to the original project');
    assert.deepEqual(calls, followingTake ? ['save', 'take', 'delete p:a'] : [first, 'delete p:a']);
    const state = store.getState();
    assert.equal(state.canvases['p:a'], undefined);
    assert.equal(state.activeProjectId, 'other');
    assert.equal(state.activeCanvasId, 'a');
    assert.equal(canvasSaves.hasUnsavedChanges('p:a'), false);
    assert.equal(canvasSaves.hasUnsavedChanges('other:a'), true);
    await canvasSaves.flush('other:a');
    assert.equal(calls.at(-1), 'other save');
  }
});

test('OPEND-7403: retry queries a timed out video and requires confirmation for a new order', async t => {
  const { store, api } = await loadUi(t);
  const canvas = { ...canvasFixture(), nodes: [
    { id: 'shot', type: 'video', position: { x: 0, y: 0 }, data: { prompt: 'Rain', status: 'waiting' } },
  ] };
  const order = { id: 'job-one', taskId: 'vid-one', nodeId: 'shot', canvasId: 'a', status: 'pending', waitTimedOut: true };
  store.setState({
    activeProjectId: 'p', activeCanvasId: 'a', canvases: { 'p:a': canvas },
    projects: [{ id: 'p', videoOrders: [order] }], accountStatus: { signedIn: true }, locale: 'en-US',
    refreshProjects: async () => {}, refreshProjectAssets: async () => {}, pushToast: () => {},
  });
  const calls: string[] = [];
  api.saveCanvas = async (_: string, doc: unknown) => doc;
  api.recoverVideoOrder = async (_: string, id: string) => { calls.push('check ' + id); return { status: 'pending' }; };
  api.runNode = async (...args: unknown[]) => { calls.push('submit ' + args.at(-1)); return {}; };
  const { runNode } = store.getState();
  await runNode('shot');
  order.status = 'succeeded';
  await runNode('shot');
  assert.deepEqual(calls, ['check job-one', 'check job-one']);
  const prompts: string[] = [];
  Object.assign(window, { confirm: (message: string) => { prompts.push(message); return prompts.length === 2; } });
  order.status = 'saved';
  await runNode('shot');
  assert.match(prompts[0], /vid-one.*recovered.*another charge/);
  assert.equal(calls.length, 2);
  order.status = 'failed';
  store.setState({ locale: 'zh-CN' });
  await runNode('shot');
  assert.match(prompts[1], /vid-one.*重复扣费/);
  assert.equal(calls.at(-1), 'submit job-one');
});

test('OPEND-7232: confirm once for outstanding orders in the resolved workflow scope', async t => {
  const { store, api } = await loadUi(t);
  const nodes = ['pending', 'succeeded', 'saved', 'failed'].map(id => ({
    id, type: 'video', position: { x: 0, y: 0 },
    data: { prompt: 'Rain', status: 'completed', stale: id === 'succeeded' },
  }));
  const canvas = { ...canvasFixture(), nodes, edges: [{ id: 'edge', source: 'saved', target: 'pending' }] };
  const videoOrders = nodes.map(({ id }) => ({ canvasId: 'a', nodeId: id, status: id }));
  videoOrders.push({ canvasId: 'other', nodeId: 'failed', status: 'pending' });
  store.setState({
    activeProjectId: 'p', activeCanvasId: 'a', canvases: { 'p:a': canvas },
    projects: [{ id: 'p', videoOrders }], accountStatus: { signedIn: true }, locale: 'en-US',
    refreshProjects: async () => {}, refreshProjectAssets: async () => {},
  });
  const prompts: string[] = [];
  let consent = false;
  Object.assign(window, { confirm: (message: string) => { prompts.push(message); return consent; } });
  let submissions = 0;
  api.saveCanvas = async (_: string, doc: unknown) => doc;
  api.runWorkflow = api.runNode = async () => { submissions++; return {}; };
  const { runNode, runWorkflow, runFromNode, runStaleNodes } = store.getState();
  await runWorkflow({ all: true });
  assert.equal(prompts.length, 1);
  assert.match(prompts[0], /another charge/);
  await runFromNode('saved');
  await runStaleNodes();
  await runNode('pending');
  assert.equal(prompts.length, 4);
  assert.equal(submissions, 0);
  await runWorkflow({ nodeIds: ['saved', 'failed'] });
  assert.equal(prompts.length, 4);
  assert.equal(submissions, 1);
  store.setState({
    accountStatus: { signedIn: false }, bootstrapped: true,
    providers: [{ id: 'opendesign-account', kind: 'opendesign-account', enabled: true }],
  });
  await runWorkflow({ nodeIds: ['pending'] });
  const retry = store.getState().modal.pendingAction;
  assert.equal(retry.kind, 'run-workflow');
  assert.equal(prompts.length, 4);
  store.setState({
    accountStatus: { signedIn: true }, modelsLoaded: true, modelsStatus: 'ready',
    models: [{ id: 'opendesign:happywan', modality: 'video', providerKind: 'opendesign-account',
      providerId: 'opendesign-account', categories: ['TEXT-TO-VIDEO'] }],
  });
  await runWorkflow(retry.scope);
  assert.equal(prompts.length, 5);
  assert.equal(submissions, 1);
  consent = true;
  await runWorkflow({ all: true });
  assert.equal(prompts.length, 6);
  assert.equal(submissions, 2);
});

test('OPEND-7233: local stop without a task ID warns about the submitting workspace', async t => {
  const { store, api } = await loadUi(t);
  const job = { id: 'j', projectId: 'p', canvasId: 'a', kind: 'node' };
  store.setState({ jobs: [job], locale: 'en-US' });
  api.cancelJob = async () => ({ ok: true, job: {
    ...job, status: 'cancelled', videoDispatch: { status: 'stopped', workspaceId: 'ws_plus' },
  } });
  await store.getState().cancelJob('j');
  const toast = store.getState().toasts.at(-1);
  assert.equal(toast.kind, 'warning');
  assert.match(toast.message, /No task ID received.*ws_plus may still be charged/);
  assert.doesNotMatch(toast.message, /Check Jobs/);
});

test('OPEND-7137: canvas task previews belong to the receiving conversation and workspace', async t => {
  const { vite } = await loadUi(t);
  const { canvasTaskKey } = await vite.ssrLoadModule('/src/components/agent/CanvasContinuation.tsx');
  const account = { signedIn: true, userId: 'owner', workspaceId: 'one', accountScope: 'login' };
  const session = sessionFixture('first', 'same-canvas');
  const key = canvasTaskKey(session, account);
  assert.notEqual(key, canvasTaskKey({ ...session, id: 'second' }, account));
  assert.notEqual(key, canvasTaskKey(session, { ...account, workspaceId: 'two' }));
  assert.notEqual(key, canvasTaskKey(session, { ...account, userId: 'other' }));
  assert.notEqual(key, canvasTaskKey(session, null));
  assert.equal(key, canvasTaskKey(session, { ...account, accountScope: 'reauthorized' }));
});

test('empty upstream connections do not mark completed nodes until they supply content', async t => {
  const { store } = await loadUi(t);
  const text = (id: string, prompt: string) => ({
    id, type: 'text', position: { x: 0, y: 0 },
    data: { nodeType: 'text', label: id, prompt, status: prompt.trim() ? 'completed' : 'idle' },
  });
  const canvas = {
    ...canvasFixture(), nodes: [text('empty', '  '), text('target', 'A story'), text('child', 'A shot')],
    edges: [{ id: 'down', source: 'target', target: 'child' }],
  };
  store.setState({
    activeProjectId: 'p', activeCanvasId: 'a', canvases: { 'p:a': canvas },
    saveActiveCanvas: async () => {},
  });
  const { connectNodes, addNode, deleteElements, getActiveCanvas, updateNode } = store.getState();
  const staleIds = () => getActiveCanvas().nodes.filter((n: CanvasDocument['nodes'][number]) => n.data.stale)
    .map((n: CanvasDocument['nodes'][number]) => n.id);
  connectNodes('empty', 'target');
  assert.equal(getActiveCanvas().edges.length, 2);
  assert.deepEqual(staleIds(), []);
  deleteElements([], [getActiveCanvas().edges[1].id]);
  assert.deepEqual(staleIds(), []);
  const source = addNode('text', { connectToId: 'target' });
  assert.equal(getActiveCanvas().edges[1].source, source.id);
  updateNode(source.id, { prompt: '   ' });
  assert.deepEqual(staleIds(), []);
  updateNode(source.id, { prompt: 'New opening' });
  assert.deepEqual(staleIds(), ['target', 'child']);
  store.setState({ canvases: { 'p:a': canvas } });
  addNode('text', { connectToId: 'target', data: { prompt: 'A storm' } });
  assert.deepEqual(staleIds(), ['target', 'child']);
});

test('empty upstream replacing a populated frame still changes the target input', async t => {
  const { store } = await loadUi(t);
  const image = (id: string, hasFrame: boolean) => ({
    id, type: 'image', position: { x: 0, y: 0 }, data: {
      nodeType: 'image', label: id, status: 'idle',
      inputAssets: hasFrame ? [{ id, kind: 'image', relativePath: 'frame.png' }] : [],
    },
  });
  const video = { id: 'video', type: 'video', position: { x: 0, y: 0 },
    data: { nodeType: 'video', label: 'video', mode: 'image-to-video', status: 'completed' } };
  const canvas = {
    ...canvasFixture(), nodes: [image('empty', false), image('old', true), video],
    edges: [{ id: 'edge', source: 'old', target: 'video', sourceHandle: 'out_image', targetHandle: 'first_frame' }],
  };
  store.setState({ activeProjectId: 'p', activeCanvasId: 'a', canvases: { 'p:a': canvas }, saveActiveCanvas: async () => {} });
  store.getState().connectNodes('empty', 'video', 'out_image', 'first_frame');
  const updated = store.getState().getActiveCanvas();
  assert.equal(updated.edges.length, 1);
  assert.equal(updated.edges[0].source, 'empty');
  assert.equal(updated.nodes[2].data.stale, true);
});

test('unchanged regeneration reports identical output only after a successful rerun', async t => {
  const { store, api } = await loadUi(t);
  const messages: string[] = [];
  const node = (outputText?: string) => ({
    id: 'story', type: 'text', position: { x: 0, y: 0 },
    data: { nodeType: 'text', label: 'Story', prompt: 'Rain', status: outputText ? 'completed' : 'idle',
      outputText, stale: Boolean(outputText), lastJobId: 'before' },
  });
  const result = { ...node('Rain'), data: { ...node('Rain').data, stale: false, lastJobId: 'after' } };
  api.runNode = api.runWorkflow = async () => ({
    canvas: { ...canvasFixture('a', 'r1'), nodes: [result] }, job: { status: 'completed', id: 'after' },
  });
  const reset = (output?: string, locale = 'zh-CN') => store.setState({
    activeProjectId: 'p', activeCanvasId: 'a', locale,
    canvases: { 'p:a': { ...canvasFixture(), nodes: [node(output)] } },
    refreshProjectAssets: async () => {}, refreshProjects: async () => {}, saveActiveCanvas: async () => {},
    pushToast: (message: string) => messages.push(message),
  });
  reset('Rain');
  await store.getState().runNode('story');
  assert.deepEqual(messages.splice(0), ['已重新生成，内容无变化']);
  reset('Sun');
  await store.getState().runNode('story');
  reset();
  await store.getState().runNode('story');
  assert.deepEqual(messages, []);
  reset('Rain', 'en-US');
  await store.getState().runStaleNodes();
  assert.match(messages.pop() ?? '', /unchanged for 1 node/);
  reset('Rain');
  api.runNode = async () => { throw new Error('Generation failed'); };
  await store.getState().runNode('story');
  assert.deepEqual(messages, ['Generation failed']);
});

test('OPEND-7199: expanding a run into other director branches requires confirmation, explicit selections stay exact', async t => {
  const { store, api } = await loadUi(t);
  const canvas = {
    ...canvasFixture(),
    nodes: [
      { id: 'director', type: 'director', data: { prompt: 'Build', scriptShots: [{ imageNodeId: 'current' }] } },
      { id: 'current', type: 'image', data: { prompt: 'Current' } },
      { id: 'old', type: 'image', data: { prompt: 'Original', status: 'completed', stale: true } },
    ],
    edges: [{ source: 'director', target: 'old' }, { source: 'director', target: 'current' }],
  };
  const confirmations: string[] = [];
  window.confirm = message => { confirmations.push(message ?? ''); return false; };
  const submitted: unknown[] = [];
  store.setState({
    activeProjectId: 'p', activeCanvasId: 'a', canvases: { 'p:a': canvas },
    refreshProjects: async () => {}, refreshProjectAssets: async () => {}, pushToast: () => {},
  });
  api.saveCanvas = async () => canvas;
  api.runWorkflow = async (_p: string, _c: string, scope: unknown) => { submitted.push(scope); return {}; };
  const { runFromNode, runStaleNodes, runWorkflow } = store.getState();
  await runStaleNodes();
  await runFromNode('director');
  assert.equal(confirmations.length, 2);
  assert.deepEqual(submitted, []);
  await runWorkflow({ nodeIds: ['old'] });
  assert.equal(confirmations.length, 2);
  assert.deepEqual(submitted, [{ nodeIds: ['old'] }]);
  window.confirm = () => true;
  await runStaleNodes();
  assert.deepEqual(submitted[1], { nodeIds: ['old'] });
});

test('opening a project or tab publishes the canvas before media validation and ignores late diagnostics', async t => {
  const { store, api } = await loadUi(t);
  const doc = { ...canvasFixture(), consistencyLock: { locked: true, characterIds: [] } };
  api.getProject = async () => ({ project: { id: 'p', activeCanvasId: 'a' }, activeCanvas: doc });
  api.getCanvas = async () => doc;
  api.updateProject = async () => {};
  store.setState({ refreshProjectAssets: async () => {}, loadSessions: async () => {} });
  const first = Promise.withResolvers<object>();
  const second = Promise.withResolvers<object>();
  let count = 0;
  api.checkCanvasMediaHealth = () => ++count === 1 ? first.promise : second.promise;
  const opening = store.getState().openProject('p');
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(store.getState().activeCanvasId, 'a');
  assert.equal((await opening).ok, true);
  const switching = store.getState().openCanvas('p', 'a');
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(store.getState().syncState, 'synced');
  assert.equal((await switching).ok, true);
  assert.equal(count, 2);
  second.resolve({ current: {} });
  await new Promise<void>(resolve => setImmediate(resolve));
  first.resolve({ stale: {} });
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.deepEqual(store.getState().canvasMediaHealth['p:a'], { current: {} });
});

test('deleting a custom Agent removes it locally when the discovery endpoint is disabled', async t => {
  const { store, api } = await loadUi(t);
  const retained = { id: 'codex', installed: true };
  const removed = { id: 'example', isCustom: true, installed: true };
  store.setState({
    localAgents: [retained], allLocalAgents: [retained, removed], customAgents: [removed],
    runtimeConfig: { ...store.getState().runtimeConfig, killSwitches: { localAgentsAutoDetect: false } },
  });
  api.listLocalAgents = async () => { throw new Error('Temporarily disabled'); };
  api.deleteCustomAgent = async () => { throw new Error('failed'); };
  await assert.rejects(store.getState().deleteCustomAgent(removed.id), /failed/);
  assert.deepEqual(store.getState().customAgents, [removed]);
  const disabled = store.getState().runtimeConfig;
  store.setState({ runtimeConfig: { ...disabled, killSwitches: {} } });
  const late = Promise.withResolvers<unknown[]>();
  const started = Promise.withResolvers<void>();
  api.listLocalAgents = () => { started.resolve(); return late.promise; };
  const scanning = store.getState().refreshAgents(true);
  await started.promise;
  api.listLocalAgents = async () => { throw new Error('Temporarily disabled'); };
  store.setState({ runtimeConfig: disabled });
  api.deleteCustomAgent = async () => {};
  await store.getState().deleteCustomAgent(removed.id);
  late.resolve([retained, removed]);
  assert.equal(await scanning, false);
  assert.deepEqual(store.getState().customAgents, []);
  assert.deepEqual(store.getState().allLocalAgents, [retained]);
  assert.deepEqual(store.getState().localAgents, [retained]);
});

test('disabled discovery preserves cached probe state and skips selection checks', async t => {
  const { store, api, ApiError } = await loadUi(t);
  const agent = { id: 'codex', installed: true, probeState: 'unchecked' };
  let probes = 0;
  const notices: unknown[] = [];
  const started = Promise.withResolvers<void>();
  const result = Promise.withResolvers<void>();
  api.inspectAgent = async () => { probes++; started.resolve(); return result.promise; };
  store.setState({ localAgents: [agent], allLocalAgents: [agent], pushToast: (message: unknown) => notices.push(message) });
  const pending = store.getState().inspectLocalAgent('codex');
  await started.promise;
  store.setState({ runtimeConfig: { ...store.getState().runtimeConfig, killSwitches: { localAgentsAutoDetect: false } } });
  result.reject(new Error('Temporarily disabled'));
  assert.equal(await pending, null);
  assert.equal(await store.getState().inspectLocalAgent('codex'), null);
  assert.equal(probes, 1);
  store.setState({ runtimeConfig: { ...store.getState().runtimeConfig, killSwitches: {} } });
  api.inspectAgent = async () => { throw new ApiError('Temporarily disabled', 503); };
  assert.equal(await store.getState().inspectLocalAgent('codex'), null);
  assert.deepEqual(notices, []);
  assert.deepEqual(store.getState().allLocalAgents, [agent]);
});

test('a cold start without discovery keeps the saved CLI model for a new turn only for its own agent', async t => {
  const { store, api, vite } = await loadUi(t);
  const { setupModelId } = await vite.ssrLoadModule('/src/store/agentSend.ts');
  const config = store.getState().runtimeConfig;
  store.setState({
    userSettings: { defaultAgent: { agentId: 'codex', modelId: 'model' } },
    localAgents: [], modelsLoaded: true, modelsStatus: 'ready',
    activeProjectId: 'p', activeCanvasId: 'a', canvases: { 'p:a': canvasFixture() },
    pushToast() {}, refreshProjectAssets: async () => {},
  });
  const homeModel = (agentId: string) => setupModelId(store.getState(), { kind: 'home-launch', agentId });
  assert.equal(homeModel('codex'), '');
  store.setState({ runtimeConfig: { ...config, killSwitches: { localAgentsAutoDetect: false } } });
  assert.equal(homeModel('claude'), '');
  assert.equal(homeModel('codex'), 'model');
  store.setState({ runtimeConfig: config, restoringAgents: true });
  assert.equal(homeModel('codex'), 'model');
  api.listLocalAgents = async () => [{ id: 'codex', models: ['model'] }];
  assert.equal(await store.getState().refreshAgents(), true);
  assert.equal(store.getState().restoringAgents, false);
  store.setState({ localAgents: [], runtimeConfig: { ...config, killSwitches: { localAgentsAutoDetect: false } } });
  const created: string[] = [];
  api.createAgentSession = async (_: string, opts: { agentId: string; modelId: string }) => {
    created.push(opts.agentId, opts.modelId);
    return sessionFixture();
  };
  api.sendAgentMessage = async () => sessionFixture();
  await store.getState().sendAgentMessage('p', undefined, { canvasId: 'a', content: 'hello', modelId: 'model' });
  assert.deepEqual(created, ['codex', 'model']);
});

test('a rejected rescan reports failure before the renderer receives the disabled discovery policy', async t => {
  const { store, api, ApiError } = await loadUi(t);
  const cached = [{ id: 'codex' }];
  store.setState({ allLocalAgents: cached });
  api.listLocalAgents = async () => { throw new ApiError('Temporarily disabled', 503); };
  assert.equal(await store.getState().refreshAgents(true), false);
  assert.equal(store.getState().allLocalAgents, cached);
  api.listLocalAgents = async () => [];
  assert.equal(await store.getState().refreshAgents(true), true);
  assert.deepEqual(store.getState().allLocalAgents, []);
});

test('custom CLI model edits keep saved models and skip rescanning when discovery is disabled', async t => {
  const { store } = await loadUi(t);
  const config = store.getState().runtimeConfig;
  const edits: unknown[] = [];
  let scans = 0;
  store.setState({
    runtimeConfig: { ...config, killSwitches: { localAgentsAutoDetect: false } },
    userSettings: { customAgentModels: { codex: ['old'] } },
    updateUserSettings: async (patch: unknown) => { edits.push(patch); },
    refreshAgents: async () => { scans++; return true; },
  });
  await store.getState().addCustomAgentModel('codex', 'old');
  await store.getState().addCustomAgentModel('codex', ' new ');
  assert.deepEqual(edits, [{ customAgentModels: { codex: ['old', 'new'] } }]);
  assert.equal(scans, 0);
  store.setState({ runtimeConfig: config });
  await store.getState().addCustomAgentModel('codex', 'other');
  assert.equal(scans, 1);
});
