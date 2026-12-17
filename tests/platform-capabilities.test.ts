import { createTestViteModuleLoader } from './helpers/vite-loader.ts';
import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { HostInvokeResult, ModelCatalog, SessionAccount, BillingSummary } from '@opendesignai/contracts';
import { parseOpenDesignWorkspacesPayload } from '../server/providers/opendesign.ts';
import { safeAuthorizationUrl } from '../shared/account-login.ts';
import { hostedApiPrefix, standaloneApiPrefix } from '../shared/api-prefix.ts';
import { CURATED_MODELS, DEFAULT_MODEL_BY_MODALITY } from '../shared/model-presets.ts';
import type { AccountStatus, ModelDescriptor } from '../shared/types.ts';
import { accountSnapshot, createStandaloneCapabilities, type Capabilities } from '../web/src/platform/capabilities.ts';
import { agentSelection, defaultModelChoices, modelDefaults, modelKey, nodeModelId, rememberProvider, selectTextModels, textModelOptions } from '../web/src/platform/models.ts';

const signedOut: AccountStatus = {
  mode: 'byok', signedIn: false, connectorInstalled: true, checkedAt: '2026-01-01',
};
const signedIn: AccountStatus = {
  ...signedOut, mode: 'hybrid', signedIn: true, userId: 'fixture', plan: 'Pro',
};
const byok: ModelDescriptor = {
  ...CURATED_MODELS[0], modality: 'text', providerId: 'custom', providerKind: 'openai-compatible', id: 'shared:model',
};
const cloud: ModelDescriptor = {
  ...byok, providerId: 'opendesign-account', providerKind: 'opendesign-account', id: 'opendesign:shared:model',
};

function data<T>(result: HostInvokeResult<T>) {
  assert.ok(result.ok);
  return result.data;
}

test('browser sign-in accepts only trusted HTTPS authorization links without credentials', () => {
  const valid = 'https://open-design.ai/cloud/cli/activate?code=sample';
  assert.equal(safeAuthorizationUrl(valid), valid);
  for (const value of [
    'javascript:alert(1)', 'file:///etc/hosts', 'https://open-design.ai.example.org/',
    'http://open-design.ai/', 'https://open-design.ai:8443/', 'https://user:pass@open-design.ai/',
    valid + '#fragment', valid + '&access_token=sample', valid + '&api%5Fkey=sample', null, {},
  ]) assert.equal(safeAuthorizationUrl(value), undefined);
});

test('standalone maps the v1 actions without a second account probe or a fabricated balance', async () => {
  const requests: unknown[] = [];
  const adapter = createStandaloneCapabilities({
    async getAccountStatus(refresh) { requests.push(refresh); return refresh ? signedIn : signedOut; },
    async startAccountLogin() { return signedIn; },
    async logoutAccount() { return signedOut; },
    async listModels(query) { requests.push(query); return [byok, cloud]; },
  }, () => requests.push('pricing'), () => ({ text: cloud.id }));

  assert.equal(data(await adapter.session.getAccount()).state, 'signed-out');
  assert.equal(data(await adapter.auth!.login!()).account?.user?.id, 'fixture');
  const snapshot = data(await accountSnapshot(adapter, true));
  assert.equal(snapshot.accountStatus, signedIn);
  assert.deepEqual(snapshot.billing, { available: true, plan: 'pro', balance: null });
  assert.equal(data(await adapter.auth!.logout!()).account?.state, 'signed-out');
  assert.deepEqual(data(await adapter.billing.openUpgrade({ mode: 'upgrade', hookId: 'test' })), { opened: true });
  const catalog = data(await adapter.models!.listModels({ kind: 'text', refresh: true }));
  assert.deepEqual(requests, [undefined, true, 'pricing', { modality: 'text', refresh: true }]);
  assert.equal(catalog.status, 'ready');
  assert.equal(catalog.defaults.text, 'opendesign-account:opendesign:shared:model');
  assert.equal(catalog.models[1].modelId, cloud.id);
  assert.equal(catalog.models[1].descriptor, cloud);
  assert.equal(data(await adapter.models!.listModels({ kind: 'embedding' })).status, 'empty');
});

test('OPEND-7328: default choices check output modes, keep vision readers and put keyless presets last', () => {
  const atlas = CURATED_MODELS[0];
  const reader = { ...cloud, id: 'opendesign:gemini-3-pro', categories: ['REASONING', 'IMAGE-TO-TEXT'] };
  const image = { ...cloud, id: 'opendesign:gpt-image-2', modality: 'image' } as const;
  const models: ModelDescriptor[] = [
    atlas, reader, byok, image,
    { ...cloud, id: 'legacy', displayName: 'Gemini 3.1 Flash Image' },
    { ...cloud, id: 'art', categories: ['TEXT-TO-IMAGE'] },
    { ...cloud, id: 'vendor/illustrator/text-to-image' },
    { ...cloud, id: 'movie', supportedModes: ['image_to_video'] },
    { ...cloud, id: 'speech', supportedModes: ['text-to-speech'] },
    { ...image, id: 'wrong-image', supportedModes: ['text-to-video'] },
    { ...image, id: 'wrong-video', modality: 'video', supportedModes: ['text-to-image'] },
    { ...image, id: 'wrong-audio', modality: 'audio', supportedModes: ['text-to-video'] },
  ];
  const choices = defaultModelChoices(models, []);
  assert.deepEqual(choices.text, [reader, byok, { ...atlas, available: false }]);
  assert.deepEqual(choices.image, [image]);
  assert.deepEqual(choices.video, []);
  assert.deepEqual(choices.audio, []);

  const provider = { id: atlas.providerId, kind: atlas.providerKind, name: 'AtlasCloud', enabled: true, hasApiKey: true };
  assert.deepEqual(defaultModelChoices([atlas, byok], [provider]).text, [atlas, byok]);
  assert.deepEqual(defaultModelChoices([{ ...atlas, available: false }, byok], [provider]).text,
    [byok, { ...atlas, available: false }]);
  assert.deepEqual(defaultModelChoices([atlas]).text, [atlas]); // Host owns credentials.
});

test('native account text keeps the Link default, explicit choices and configured AtlasCloud priority', () => {
  const linkDefault = { ...cloud, id: 'opendesign:default', isDefault: true };
  const atlas = { ...byok, id: 'atlas-model', providerId: 'atlascloud', providerKind: 'atlascloud' } as const;
  const provider = { id: 'atlascloud', kind: 'atlascloud', enabled: true, hasApiKey: true, name: 'AtlasCloud' } as const;
  const models = [atlas, cloud, linkDefault, byok];
  const native = selectTextModels(models, [], true, atlas.id);
  assert.deepEqual(native.textModels, [cloud, linkDefault, byok]);
  assert.equal(native.selectedModelId, linkDefault.id);
  assert.equal(native.selectedKey, modelKey(linkDefault));
  assert.equal(modelDefaults([cloud, linkDefault], {}).text, modelKey(linkDefault));
  assert.equal(selectTextModels(models, [provider], true).selectedModelId, atlas.id);
  assert.equal(selectTextModels(models, [provider], true, cloud.id).selectedModelId, cloud.id);
  assert.equal(selectTextModels(models, [], true, cloud.id, byok.id).selectedModelId, byok.id);
  assert.equal(selectTextModels(models, [], true, cloud.id, byok.id, modelKey(linkDefault)).selectedModelId, linkDefault.id);
  assert.deepEqual(selectTextModels(models, [], false).textModels, [atlas, byok]);
});

test('an unavailable explicit text pin stays actionable in Settings and native selection', () => {
  const saved = { ...cloud, id: 'opendesign:previous' };
  const preferred = { text: saved.id };
  rememberProvider(saved);
  assert.equal(modelDefaults([cloud, saved], preferred).text, modelKey(saved));
  for (const models of [[cloud, { ...saved, available: false }], [cloud]]) {
    assert.equal(modelDefaults(models, preferred).text, undefined);
    assert.equal(selectTextModels(models, [], true, saved.id).unavailable, true);
  }
  assert.equal(modelDefaults([{ ...cloud, available: false }, byok], preferred).text, undefined);
});

test('signed-out standalone pickers preview keyless presets without mutating the live catalog', () => {
  const preset = { ...byok, id: DEFAULT_MODEL_BY_MODALITY.text, providerId: 'atlascloud', providerKind: 'atlascloud', available: false } as const;
  const other = { ...preset, id: 'other' };
  const preview = selectTextModels([other, preset, cloud], [], false);
  assert.equal(preview.selectedKey, modelKey(preset));
  assert.equal(preview.unavailable, false);
  assert.equal(preview.textModels.length, 2);
  assert.equal(preset.available, false);
  assert.equal(selectTextModels([other, preset], [], false, other.id).selectedKey, modelKey(other));
  assert.equal(selectTextModels([other, preset, byok], [], false).selectedKey, modelKey(byok));
  assert.equal(modelDefaults([preset, byok], DEFAULT_MODEL_BY_MODALITY).text, modelKey(byok));
  assert.equal(modelDefaults([preset], DEFAULT_MODEL_BY_MODALITY).text, undefined);
});

test('filtered account and AtlasCloud text nodes keep their saved model', () => {
  const atlas = CURATED_MODELS.find(m => m.modality === 'text')!;
  const signedOut = selectTextModels([byok, cloud], [], false, undefined, cloud.id);
  const signedIn = selectTextModels([cloud, atlas], [], true, undefined, atlas.id);
  assert.equal(nodeModelId('text', cloud.id, signedOut.selectedModelId), cloud.id);
  assert.equal(nodeModelId('text', atlas.id, signedIn.selectedModelId), atlas.id);
  assert.equal(nodeModelId('text', undefined, signedIn.selectedModelId), cloud.id);
  assert.equal(nodeModelId('image', undefined, signedIn.selectedModelId), undefined);
});

test('provider selections survive reordering, missing providers and same-id collisions', () => {
  const duplicate = { ...byok, providerId: 'other' };
  const preferred = { text: byok.id };
  assert.equal(modelDefaults([duplicate, byok], preferred).text, undefined);
  rememberProvider(byok);
  assert.equal(modelDefaults([duplicate, byok], preferred).text, modelKey(byok));
  assert.equal(modelDefaults([duplicate, cloud], preferred).text, undefined);
  assert.equal(modelDefaults([{ ...byok, available: false }, cloud], preferred).text, undefined);
  const missing = selectTextModels([cloud], [], true, byok.id);
  assert.equal(missing.unavailable, true);
  assert.equal(missing.selectedKey, modelKey(byok));
  assert.equal(missing.selectedModelId, byok.id);
  assert.equal(selectTextModels([cloud], [], true, byok.id, cloud.id).unavailable, false);
  assert.equal(selectTextModels([cloud], [], true, byok.id, undefined, modelKey(cloud)).unavailable, false);
  assert.equal(modelDefaults([byok, cloud], { text: cloud.id }).text, modelKey(cloud));
  assert.equal(agentSelection([cloud, byok], modelKey(byok), cloud.id).selectedModelId, byok.id);
  assert.equal(agentSelection([byok], modelKey(cloud), byok.id).unavailable, true);
  assert.equal(agentSelection([duplicate, byok], modelKey(byok), cloud.id).unavailable, true);
  // A raw id may itself look like another provider's composite key.
  const lookalike = { ...duplicate, id: modelKey(byok) };
  assert.equal(agentSelection([lookalike], modelKey(byok), cloud.id).unavailable, true);
});

async function storeFixture(t: TestContext) {
  const vite = await createTestViteModuleLoader(t);
  let session: { dispose(): Promise<void> } | undefined;
  t.after(async () => {
    await session?.dispose();
  });
  const storage = new Map<string, string>();
  const timers: Array<() => Promise<void>> = [];
  const stubs = {
    document: { addEventListener() {}, removeEventListener() {}, documentElement: { setAttribute() {}, style: {} } },
    window: {
      addEventListener() {}, removeEventListener() {}, clearTimeout() {},
      location: { origin: 'http://localhost' },
      setTimeout(callback: () => Promise<void>) { timers.push(callback); },
    },
    localStorage: { getItem: (k: string) => storage.get(k), setItem: (k: string, v: string) => storage.set(k, v) },
  };
  for (const [key, value] of Object.entries(stubs)) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { value, configurable: true });
    t.after(() => {
      if (previous) Object.defineProperty(globalThis, key, previous);
      else Reflect.deleteProperty(globalThis, key);
    });
  }
  const store = await vite.ssrLoadModule('/src/store/useAppStore.ts');
  const { planCheckout } = await vite.ssrLoadModule('/src/store/checkout-refresh.ts');
  const { localPreferences } = await vite.ssrLoadModule('/src/store/preferences.ts');
  session = store.initializeStore(localPreferences());
  const { apiUrl, mountApi } = await vite.ssrLoadModule('/src/api/transport.ts');
  const { useAgentTextModels } = await vite.ssrLoadModule('/src/store/useAgentTextModels.ts');
  const { AttributedOutboundLink } = await vite.ssrLoadModule('/src/components/common/AttributedOutboundLink.tsx');
  const { BillingNotice } = await vite.ssrLoadModule('/src/components/common/BillingNotice.tsx');
  const { HostedBillingSummary } = await vite.ssrLoadModule('/src/components/common/HostedBillingSummary.tsx');
  return { vite, store, storage, timers, apiUrl, mountApi, useAgentTextModels, BillingNotice, HostedBillingSummary, AttributedOutboundLink, planCheckout };
}

test('mounted builds start without standalone model presets', async (t) => {
  const vite = await createTestViteModuleLoader(t, {
    configFile: false,
    define: { __OPENTV_MOUNTED__: 'true' },
  });
  const { initialModels } = await vite.ssrLoadModule('/web/src/platform/initialModels.ts');
  assert.deepEqual(initialModels, []);
});

test('OPEND-7290: Pro login resolves all four keyless presets to available workspace models', async (t) => {
  const { store, apiUrl } = await storeFixture(t);
  const kinds = ['text', 'image', 'video', 'audio'] as const;
  const models = kinds.flatMap((modality) => [
    { ...byok, modality, id: DEFAULT_MODEL_BY_MODALITY[modality], providerId: 'atlascloud', providerKind: 'atlascloud', available: false },
    { ...cloud, modality, id: 'opendesign:restricted', available: false, isDefault: true },
    { ...cloud, modality, id: 'opendesign:' + modality, available: true, isDefault: false },
  ]);
  models.push({ ...cloud, modality: 'text', id: 'opendesign:recommended', available: true, isDefault: true });
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    if (url === apiUrl('/account/login')) return Response.json({ account: signedIn });
    if (url.startsWith(apiUrl('/models'))) return Response.json({ models });
    throw new Error('Unexpected request');
  });
  const state = store.useAppStore.getState;
  await state().loginOpenDesign();
  assert.deepEqual(state().modelDefaults, {
    text: 'opendesign-account:opendesign:recommended',
    image: 'opendesign-account:opendesign:image',
    video: 'opendesign-account:opendesign:video',
    audio: 'opendesign-account:opendesign:audio',
  });
  assert.deepEqual(state().userSettings.defaultModels, DEFAULT_MODEL_BY_MODALITY);
});

test('standalone store uses the account, catalog, pricing and settings boundaries', async (t) => {
  const { store, storage, timers, apiUrl, BillingNotice } = await storeFixture(t);
  assert.equal(apiUrl(), standaloneApiPrefix);
  const calls: string[] = [];
  let models = [byok, cloud];
  let login = signedIn;
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    calls.push(url);
    if (url === apiUrl('/settings')) return Response.json({ settings: JSON.parse(String(init.body)) });
    if (url.startsWith(apiUrl('/models'))) return Response.json({ models });
    if (url === apiUrl('/account/login')) return Response.json({ account: login });
    if (url === apiUrl('/agent/tasks')) return Response.json({ tasks: [] });
    if (url.startsWith(apiUrl('/account/'))) return Response.json({ account: url.endsWith('logout') ? signedOut : signedIn });
    throw new Error('Unexpected request');
  });
  const { useAppStore } = store;
  const state = useAppStore.getState;
  assert.deepEqual(state().models, CURATED_MODELS);
  await state().loginOpenDesign();
  assert.ok(storage.get(store.ACCOUNT_CHANGE_KEY));
  assert.equal(state().billing.plan, 'pro');
  assert.equal(store.planLabel(state()), 'Pro');
  assert.equal(state().models[1].id, cloud.id);
  await state().setDefaultModel(cloud);
  assert.equal(state().userSettings.defaultModels.text, cloud.id);
  assert.equal(state().modelDefaults.text, modelKey(cloud));
  assert.equal(JSON.parse(storage.get('od.opentv.v1.defaultModel.text')!).providerId, cloud.providerId);
  await state().refreshAccount(true);
  models = [];
  await state().logoutOpenDesign();
  assert.equal(state().accountStatus.signedIn, false);
  assert.equal(state().billing.plan, undefined);
  assert.deepEqual(state().models, []);
  assert.equal(state().modelDefaults.text, undefined);
  assert.equal(state().userSettings.defaultModels.text, cloud.id);
  state().openModal('pricing');
  assert.deepEqual(state().modal, { kind: 'pricing' });
  assert.deepEqual(calls, [
    apiUrl('/account/login'), apiUrl('/agent/tasks'), apiUrl('/models?refresh=true'), apiUrl('/settings'),
    apiUrl('/account/status?refresh=true'), apiUrl('/models?refresh=true'), apiUrl('/account/logout'), apiUrl('/agent/tasks'), apiUrl('/models'),
  ]);

  login = signedOut;
  models = [cloud];
  await state().loginOpenDesign();
  assert.equal(timers.length, 1);
  await timers.shift()!();
  assert.deepEqual(calls.slice(-3), [apiUrl('/account/status?refresh=true'), apiUrl('/agent/tasks'), apiUrl('/models?refresh=true')]);
  assert.equal(state().billing.plan, 'pro');
  assert.equal(state().models[0].id, cloud.id);

  await state().loginOpenDesign();
  assert.equal(state().loginNotice, 'pending');
  const logout = state().logoutOpenDesign();
  assert.equal(state().loginNotice, undefined);
  await logout;
  assert.equal(state().loginNotice, undefined);
  const count = calls.length;
  await timers.shift()!();
  assert.equal(calls.length, count);
  assert.equal(state().accountStatus.signedIn, false);

  useAppStore.setState({ locale: 'en-US' });
  for (const [code, destination, expected, label] of [
    ['tier_limit_exceeded', 'https://go.open-design.ai/plans', 'https://go.open-design.ai/plans', /plan limit reached/],
    ['insufficient_balance', 'https://example.org/', 'https://go.open-design.ai/', /Insufficient OpenDesign credits/],
  ] as const) {
    state().pushToast('request failed', 'error', { code, rechargeUrl: destination });
    const notice = renderToStaticMarkup(React.createElement(BillingNotice, { billing: state().toasts.at(-1).billing, zh: false }));
    assert.match(notice, label);
    assert.ok(notice.includes(`href="${expected}"`));
  }
  assert.equal(timers.length, 0, 'billing notices persist');
  const prior = storage.get('od.opentv.v1.defaultModel.text');
  t.mock.method(globalThis, 'fetch', async () => Response.json({ error: 'fixture' }, { status: 400 }));
  assert.equal(await state().setDefaultModel(byok), false);
  assert.equal(storage.get('od.opentv.v1.defaultModel.text'), prior);
  assert.equal(state().userSettings.defaultModels.text, cloud.id);
  assert.equal(await state().loginOpenDesign(), false);
});

test('OPEND-7210: dashboard billing notices require the current verified workspace', async t => {
  const { store, BillingNotice, AttributedOutboundLink } = await storeFixture(t);
  // React server rendering reads the initial Zustand snapshot.
  const snapshot = store.useAppStore.getState();
  const notice = () => renderToStaticMarkup(React.createElement(BillingNotice, {
    billing: { code: 'insufficient_balance', rechargeUrl: 'https://open-design.ai/cloud/dashboard?billing=recharge&workspaceId=stale' },
    zh: false,
  }));
  const upgrade = (targetKind = 'billing_plan', billingUrl?: string) => renderToStaticMarkup(React.createElement(AttributedOutboundLink, {
    targetKind, billingUrl, hookId: 'export_first_upgrade', area: 'export_modal', element: 'export_first_upgrade',
  }, 'Upgrade'));
  snapshot.accountStatus = signedOut;
  for (const link of [upgrade(), upgrade('billing_recharge'), upgrade('billing_plan', 'https://open-design.ai/cloud/dashboard?billing=plan'), notice()]) {
    assert.match(link, /href="https:\/\/open-design\.ai\/(zh\/)?pricing\/"/);
  }
  snapshot.accountStatus = { ...signedOut, reauthRequired: true };
  assert.doesNotMatch(upgrade(), /href=/);
  assert.doesNotMatch(notice(), /href=/);
  snapshot.accountStatus = signedIn;
  assert.doesNotMatch(notice(), /href=/);
  snapshot.accountStatus = { ...signedIn, activeWorkspace: { workspaceId: 'current' } };
  assert.match(notice(), /workspaceId=current/);
  assert.doesNotMatch(notice(), /workspaceId=stale/);
  snapshot.accountStatus = { ...snapshot.accountStatus, workspaceConfirmationRequired: true };
  assert.doesNotMatch(upgrade(), /href=/);
  assert.doesNotMatch(notice(), /href=/);
  snapshot.accountStatus = { ...signedIn, personalWithoutWorkspace: true };
  assert.match(upgrade(), /href="https:\/\/open-design\.ai\/cloud\/dashboard\?billing=plan"/);
  assert.match(notice(), /href="https:\/\/open-design\.ai\/cloud\/dashboard\?billing=recharge"/);
  snapshot.sessionExpired = true;
  assert.doesNotMatch(upgrade(), /href=/);
  assert.doesNotMatch(notice(), /href=/);
});

test('OPEND-7358: explicit billing permission takes priority over workspace role and plan', async t => {
  const { store, vite } = await storeFixture(t);
  const { PricingModal } = await vite.ssrLoadModule('/src/components/modals/PricingModal.tsx');
  const snapshot = store.useAppStore.getState();
  snapshot.locale = 'en-US';
  const render = (workspace: object) => {
    const [activeWorkspace] = parseOpenDesignWorkspacesPayload({
      items: [{ workspaceId: 'current', workspaceType: 'team', ...workspace }],
    });
    snapshot.accountStatus = { ...signedIn, activeWorkspace };
    return renderToStaticMarkup(React.createElement(PricingModal));
  };
  for (const workspace of [
    { role: 'Member' },
    { role: 'owner', permissions: { canManageBilling: false } },
    { role: 'owner', canManageBilling: false },
    { role: 'member', canManageBilling: 'true' },
    {},
  ]) {
    const html = render(workspace);
    assert.match(html, /Contact the workspace owner/);
    assert.doesNotMatch(html, /before paying/);
    assert.doesNotMatch(html, /href=/);
  }
  for (const workspace of [
    { role: 'Owner' },
    { role: 'member', permissions: { canManageBilling: true } },
    { role: 'member', canManageBilling: true },
    { role: 'owner', permissions: { canManageBilling: 'false' } },
  ]) {
    const html = render(workspace);
    assert.match(html, /billing=plan.*workspaceId=current/);
    assert.match(html, /billing=recharge.*workspaceId=current/);
  }
});

test('OPEND-7211: a workspace failure refreshes the account without opening provider setup', async t => {
  const { store } = await storeFixture(t);
  const { useAppStore } = store;
  const node = { id: 'text', type: 'text', data: { nodeType: 'text', status: 'idle', prompt: 'hello' } };
  const canvas = { projectId: 'p', id: 'c', revision: 'r1', nodes: [node], edges: [] };
  const refreshes: boolean[] = [];
  useAppStore.setState({
    locale: 'en-US', activeProjectId: 'p', activeCanvasId: 'c', canvases: { 'p:c': canvas },
    accountStatus: signedIn, modelsLoaded: true, modelsStatus: 'ready', bootstrapped: true,
    saveActiveCanvas: async () => {},
    refreshAccount: async (force: boolean) => { refreshes.push(force); },
  });
  t.mock.method(globalThis, 'fetch', async () =>
    Response.json({ code: 'workspace_unavailable', error: 'Mock 409' }, { status: 409 }));
  for (const run of [() => useAppStore.getState().runNode('text'), () => useAppStore.getState().runWorkflow({ all: true })]) {
    await run();
    assert.notEqual(useAppStore.getState().modal?.kind, 'provider-setup');
    assert.match(useAppStore.getState().toasts.at(-1)?.message, useAppStore.getState().locale === 'en-US' ? /original workspace/ : /原工作区/);
    useAppStore.setState({ locale: 'zh-CN' });
  }
  assert.deepEqual(refreshes, [true, true]);
});

test('standalone account changes discard the previous cloud catalog even when the new request fails', async t => {
  const { store, apiUrl } = await storeFixture(t);
  const { useAppStore } = store;
  useAppStore.setState({ accountStatus: signedIn, models: [cloud, byok], modelsLoaded: true });
  const calls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    calls.push(url);
    if (url === apiUrl('/account/status?refresh=true')) {
      return Response.json({ account: { ...signedIn, workspaceId: 'new', plan: 'Go' } });
    }
    return Response.json({ error: 'offline' }, { status: 503 });
  });
  await useAppStore.getState().syncAccountOnReturn(true);
  const state = useAppStore.getState();
  assert.equal(state.accountStatus.workspaceId, 'new');
  assert.equal(state.billing.plan, 'go');
  assert.deepEqual(state.models, [byok]);
  assert.equal(state.modelsLoaded, false);
  assert.equal(state.modelsStatus, 'error');
  assert.deepEqual(calls, [apiUrl('/account/status?refresh=true'), apiUrl('/agent/tasks'), apiUrl('/models?refresh=true')]);
});

test('OPEND-7354: the client never requests CLI credit for a non-default personal workspace', async t => {
  const { store, apiUrl } = await storeFixture(t);
  const calls: string[] = [];
  const member = {
    ...signedIn, plan: undefined, workspaceId: 'member', workspaceType: 'personal', accountScope: 'member',
    activeWorkspace: { workspaceId: 'member', workspaceType: 'personal', workspaceName: 'Member' },
    billingSyncWarning: 'Sync failed',
  };
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    calls.push(url);
    if (url === apiUrl('/account/status?refresh=true')) return Response.json({ account: member });
    if (url === apiUrl('/account/balance')) return Response.json({ availableUsd: 90 });
    return Response.json({ models: [], tasks: [] });
  });
  await store.useAppStore.getState().refreshAccount(true);
  const state = store.useAppStore.getState();
  assert.equal(state.accountStatus.billingSyncWarning, member.billingSyncWarning);
  assert.equal(state.billing.balance, null);
  assert.equal(calls.includes(apiUrl('/account/balance')), false);
});

test('account and catalog requests use the mounted product transport exactly once', async t => {
  const { store, mountApi } = await storeFixture(t);
  const calls: string[] = [];
  const dispose = mountApi({
    manifest: { name: 'opentv' },
    sdk: {
      session: { on: () => () => {} },
      fetch: async (url: string, init: RequestInit) => {
        calls.push(url);
        assert.equal(init.mode, 'same-origin');
        if (url.endsWith('/account/balance')) {
          assert.equal(new Headers(init.headers).get('X-OpenTV-Account-Scope'), 'personal');
          return Response.json({ availableUsd: 3 });
        }
        if (url.endsWith('/account/workspace')) {
          return Response.json({ account: { ...signedIn, workspaceId: 'team' } });
        }
        if (url.endsWith('/account/status?refresh=true')) return Response.json({ account: { ...signedIn, accountScope: 'personal' } });
        if (url.endsWith('/models?refresh=true')) return Response.json({ models: [byok] });
        if (url.endsWith('/agent/tasks')) return Response.json({ tasks: [] });
        throw new Error('Unexpected request');
      },
    },
  });
  t.after(dispose);
  const state = store.useAppStore.getState;
  await state().refreshAccount(true);
  assert.equal(state().accountStatus.signedIn, true);
  assert.equal(state().models[0].providerId, byok.providerId);
  assert.equal(state().billing.balance, '3');
  await state().selectOpenDesignWorkspace('team');
  assert.equal(state().accountStatus.workspaceId, 'team');
  assert.equal(state().billing.balance, null);
  assert.deepEqual(calls, [
    '/account/status?refresh=true', '/account/balance', '/agent/tasks', '/models?refresh=true',
    '/account/workspace', '/agent/tasks', '/models?refresh=true',
  ].map(path => hostedApiPrefix + path));
});

test('the agent hook resolves a restored session again when live providers replace presets', async (t) => {
  const { store, storage, useAgentTextModels } = await storeFixture(t);
  const { useAppStore } = store;
  // SSR normally reads Zustand's immutable initial state. Read the live snapshot as the client does.
  t.mock.method(React, 'useSyncExternalStore', (_subscribe: unknown, read: () => unknown) => read());
  function render(agentId: string, selected?: string, choice?: string) {
    let selection!: ReturnType<typeof agentSelection> & { canUseModel(): boolean };
    function Probe() {
      selection = useAgentTextModels(agentId, selected, choice);
      return null;
    }
    renderToStaticMarkup(React.createElement(Probe));
    return selection;
  }

  const preset = CURATED_MODELS.find((m) => m.modality === 'text')!;
  const local = { ...byok, id: preset.id };
  const response = Promise.withResolvers<Response>();
  t.mock.method(globalThis, 'fetch', () => response.promise);
  const pending = useAppStore.getState().refreshModels();
  const native = 'opentv-native';
  assert.equal(render(native, preset.id).selectedKey, modelKey(preset));
  response.resolve(Response.json({ models: [byok, local] }));
  await pending;
  assert.equal(render(native, preset.id).selectedKey, modelKey(local));
  assert.equal(render(native, preset.id).canUseModel(), true);
  assert.equal(render(native, byok.id).selectedKey, modelKey(byok));
  useAppStore.setState({ userSettings: { defaultModels: { text: local.id } } });
  assert.equal(render(native).selectedKey, modelKey(local));

  const other = { ...local, providerId: 'other' };
  useAppStore.setState({ models: [local, other] });
  assert.equal(render(native, local.id, modelKey(other)).canUseModel(), false);
  assert.equal(render('codex', local.id, modelKey(other)).canUseModel(), true);
  assert.equal(render('codex', local.id, modelKey(cloud)).canUseModel(), true);
  const options = textModelOptions([local, other, byok], 'agent');
  assert.match(options[0].label, /custom/);
  assert.match(options[1].label, /other/);
  assert.match(options[2].label, /custom/);
  t.mock.method(globalThis, 'fetch', async () => Response.json({ settings: { defaultModels: { text: local.id } } }));
  await useAppStore.getState().setDefaultModel(local);
  storage.set('od.opentv.v1.defaultModel.text', JSON.stringify({ id: other.id, providerId: other.providerId }));
  assert.equal(render(native).selectedKey, modelKey(other));
});

test('injected capabilities handle missing catalogs, events, errors, guest upgrades and disposal', async (t) => {
  const { store, storage, BillingNotice, HostedBillingSummary } = await storeFixture(t);
  t.mock.method(React, 'useSyncExternalStore', (_subscribe: unknown, read: () => unknown) => read());
  const { setCapabilities, useAppStore, showPricing, showAccountAction } = store;
  const state = useAppStore.getState;
  let accountChanged!: (value: SessionAccount) => void;
  let summaryChanged!: (value: BillingSummary) => void;
  let catalogChanged!: (value: null) => void;
  let disposed = 0;
  const off = () => { disposed++; };
  const modes: string[] = [];
  const hooks: string[] = [];
  const host: Capabilities = {
    session: {
      getAccount: async () => ({ ok: true, data: { state: 'signed-out' } }),
      on(name, cb) { assert.equal(name, 'accountChanged'); accountChanged = cb; return off; },
    },
    billing: {
      getSummary: async () => ({ ok: true, data: { available: false } }),
      openUpgrade: async ({ mode, hookId }) => {
        hooks.push(hookId);
        modes.push(mode);
        return mode === 'guest' ? { ok: true, data: { opened: false } }
          : { ok: false, error: { code: 'POLICY_DENIED', message: 'Denied' } };
      },
      on(name, cb) { assert.equal(name, 'summaryChanged'); summaryChanged = cb; return off; },
    },
    auth: { login: async () => ({ ok: true, data: { started: true } }) },
  };
  const disposeFirst = setCapabilities(host);
  await state().refreshAccount(true);
  assert.equal(showPricing(state()), false);
  state().openModal('pricing');
  assert.deepEqual(modes, []);
  summaryChanged({ available: true });
  state().openModal('pricing');
  await Promise.resolve();
  assert.equal(state().toasts.length, 1);
  assert.equal(await state().loginOpenDesign(), true);
  assert.equal(state().accountStatus.signedIn, false);
  accountChanged({
    state: 'signed-in', user: { id: 'fixture' },
    workspace: { id: 'studio', name: 'Studio Team', role: 'editor' },
  });
  summaryChanged({ available: true, balance: '7', plan: 'pro' });
  await Promise.resolve();
  assert.equal(state().billing.balance, '7');
  await state().syncAccountOnReturn(true);
  await state().syncAccountOnReturn();
  assert.equal(storage.has(store.ACCOUNT_CHANGE_KEY), false);
  assert.equal(state().accountStatus.workspaceId, 'studio');
  assert.equal(state().accountStatus.workspaceRole, 'editor');
  assert.equal(store.planLabel(state()), 'pro');
  const summary = renderToStaticMarkup(React.createElement(HostedBillingSummary, { balanceTestId: 'test' }));
  assert.match(summary, />Studio Team</);
  assert.match(summary, />Pro</);
  assert.match(summary, />7</);
  const notice = renderToStaticMarkup(React.createElement(BillingNotice, {
    billing: { code: 'insufficient_balance', rechargeUrl: 'https://go.open-design.ai/' }, zh: false,
  }));
  assert.match(notice, /<button/);
  assert.doesNotMatch(notice, /href=/);
  assert.equal(showAccountAction(state()), false);
  state().openModal('pricing', undefined, 'canvas_header_pricing');
  await Promise.resolve();
  assert.deepEqual(modes, ['guest', 'upgrade']);
  assert.deepEqual(hooks, ['opentv_pricing', 'canvas_header_pricing']);
  assert.equal(state().toasts.at(-1).message, 'Denied');
  const catalog: ModelCatalog = {
    status: 'ready', defaults: { text: 'studio:b' },
    models: ['a', 'b'].map((id) => ({
      id: 'studio:' + id, modelId: id, provider: 'studio', label: id, kind: 'text', enabled: true,
    })),
  };
  const dispose = setCapabilities({
    ...host,
    auth: { login: async () => ({ ok: false, error: { code: 'ABORTED', message: 'cancel' } }) },
    models: {
      async listModels(query) {
        assert.deepEqual(Object.keys(query ?? {}).sort(), ['kind', 'refresh']);
        return { ok: true, data: catalog };
      },
      on(name, cb) { assert.equal(name, 'catalogChanged'); catalogChanged = cb; return off; },
    },
  } satisfies Capabilities);
  disposeFirst();
  assert.equal(disposed, 2);
  assert.equal(await state().loginOpenDesign(), false);
  assert.equal(state().toasts.length, 2);
  catalogChanged(null);
  await Promise.resolve();
  assert.equal(state().models[1].id, 'b');
  assert.equal(state().models[1].providerId, 'studio');
  assert.equal(state().modelDefaults.text, 'studio:b');
  catalog.status = 'auth-required';
  catalog.models = [];
  await state().refreshModels();
  assert.equal(state().models.length, 2);
  assert.equal(storage.size, 0);
  dispose();
  assert.equal(disposed, 5);
  assert.equal(state().standalone, true);
});

test('OPEND-7238: checkout checks stop on fulfillment, scope change, supersession or timeout', async t => {
  const { store, timers, planCheckout } = await storeFixture(t);
  const { useAppStore } = store;
  const state = useAppStore.getState;
  const free = { ...signedIn, plan: 'free', workspaceId: 'personal', accountScope: 'a' };
  const plus: AccountStatus = { ...free, plan: 'plus', billing: { balanceUsd: 10, source: 'workspace_snapshot' } };
  let current: AccountStatus = free;
  let reads = 0;
  useAppStore.setState({
    accountStatus: free,
    pushToast() {},
    async refreshAccount(refresh: boolean) {
      assert.equal(refresh, true);
      reads++;
      useAppStore.setState({ accountStatus: current });
      return current;
    },
  });
  const visit = async (plan = true) => {
    state().markCheckoutOutbound(plan ? planCheckout : undefined);
    await state().syncAccountOnReturn();
  };
  await visit(false);
  assert.equal(timers.length, 0);
  await visit();
  for (let i = 0; i < 5; i++) await timers.shift()!();
  assert.equal(reads, 7);
  assert.equal(timers.length, 0);

  await visit();
  await visit();
  await timers.shift()!(); // A callback already queued before the new click.
  assert.equal(reads, 9);
  useAppStore.setState({ accountStatus: { ...free, workspaceId: 'team' } });
  await timers.shift()!();
  assert.equal(reads, 9);
  assert.equal(timers.length, 0);

  useAppStore.setState({ accountStatus: free });
  await visit();
  useAppStore.setState({ accountStatus: { ...free, accountScope: 'b', userId: 'other' } });
  await timers.shift()!();
  assert.equal(reads, 10);
  assert.equal(timers.length, 0);

  useAppStore.setState({ accountStatus: free });
  current = plus;
  await visit();
  assert.equal(timers.length, 0);
  useAppStore.setState({ accountStatus: free });
  current = { ...plus, billing: { balanceUsd: 0, source: 'workspace_snapshot' } };
  await visit();
  current = plus;
  await timers.shift()!();
  assert.equal(state().accountStatus.billing.balanceUsd, 10);
  assert.equal(timers.length, 0);

  // Existing recharge credits (and unrelated top-ups) are not a new plan grant.
  const prepaid = { balanceUsd: 2, subscriptionCreditsUsd: 0, source: 'workspace_snapshot' } as const;
  useAppStore.setState({ accountStatus: { ...free, billing: prepaid } });
  current = { ...plus, billing: prepaid };
  await visit();
  current = { ...plus, billing: { ...prepaid, balanceUsd: 3 } };
  await timers.shift()!();
  current = { ...plus, billing: { ...prepaid, balanceUsd: 13, subscriptionCreditsUsd: 10 } };
  await timers.shift()!();
  assert.equal(state().accountStatus.billing.balanceUsd, 13);
  assert.equal(timers.length, 0);
});

test('standalone distinguishes automatic, user and hidden catalog refreshes', async t => {
  const { store } = await storeFixture(t);
  const modes: Array<string | null> = [];
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    modes.push(new Headers(init.headers).get('X-OpenTV-Catalog-Retry'));
    return Response.json({ models: [byok] });
  });
  const { refreshModels } = store.useAppStore.getState();
  await refreshModels({ refresh: true });
  await refreshModels({ refresh: true, manual: true });
  Object.defineProperty(document, 'hidden', { value: true });
  await refreshModels({ refresh: true });
  assert.deepEqual(modes, ['automatic', 'manual', 'background']);
});

test('cold CLI sessions retain their own model when automatic discovery is disabled', async t => {
  const { store, useAgentTextModels } = await storeFixture(t);
  t.mock.method(React, 'useSyncExternalStore', (_subscribe: unknown, read: () => unknown) => read());
  store.useAppStore.setState({
    runtimeConfig: { ...store.useAppStore.getState().runtimeConfig, killSwitches: { localAgentsAutoDetect: false } },
    localAgents: [], userSettings: { defaultAgent: { agentId: 'codex', modelId: 'saved' } },
  });
  function model(agentId: string, selected?: string) {
    function Probe() {
      return useAgentTextModels(agentId, selected, undefined, 'session').selectedModelId;
    }
    return renderToStaticMarkup(React.createElement(Probe));
  }
  assert.equal(model('claude', 'bound-claude'), 'bound-claude');
  assert.equal(model('codex', 'bound-codex'), 'bound-codex');
  assert.equal(model('codex', 'default'), 'saved');
  assert.equal(model('claude'), '');
});
