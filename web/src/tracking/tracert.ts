import { API_ENV } from '../../../shared/api-environment.ts';
import { getHost } from '../host.ts';
import { apiFetch, apiUrl } from '../api/transport.ts';
import type { AccountStatus } from '@shared/types';
import {
  buildOpenDesignOutboundUrl,
  buildUtmContextAttribution,
  buildUtmEventProperties,
  buildUtmSnapshotHeaders,
  generateTrackingUuid,
  hasUtmParams,
  OPENTV_PRODUCT,
  parseBrowserTrackingRuntimeConfig,
  parseTrackingPage,
  parseUtmFromSearchParams,
  readTrackingRuntimeConfigFromDocument,
  resolveTrackingPage,
  resolveTrackingScene,
  resolveTrackingWorkIdFromPath,
  sanitizeTrackingProperties,
  sanitizeUtmTouch,
  toTrackingWorkId,
  type BrowserTrackingRuntimeConfig,
  type BuiltOutboundLink,
  type OpenTvTrackingPage,
  type OutboundAttributionInput,
  type OutboundConversionTarget,
  type TrackingLockReason,
  type UtmAttributionSnapshot,
  type UtmTouch,
} from '@shared/tracking-config';
import {
  getUiClickSpec,
  getUiViewSpec,
  type TrackingNavTarget,
  type UiClickArea,
  type UiClickElement,
  type UiViewArea,
  type UiViewElement,
} from '@shared/tracking-registry';
import type { WebLensClient } from '@powerformer/lens/web';
import { runOptionalImport } from '../utils/lazyWithRetry.ts';

export type ClientSurface = 'web' | 'desktop';

export const FIRST_TOUCH_STORAGE_KEY = 'opentv.tracking.first_touch' as const;
export const SESSION_UTM_STORAGE_KEY = 'opentv.tracking.session_utm' as const;

export interface WebTrackingStatus {
  readonly configured: boolean;
  readonly locked: boolean;
  readonly reason: TrackingLockReason;
  readonly dntBlocked: boolean;
  readonly active: boolean;
}

interface InitWebTrackingInput {
  readonly telemetryEnabled: boolean;
  readonly locale?: string;
  readonly account?: AccountStatus | null;
  /** False when disabling only because /api/settings bootstrap failed transiently (preserve persisted first_touch). */
  readonly clearStoredOnDisable?: boolean;
}

interface QueuedEvent {
  readonly event: string;
  readonly properties: Record<string, unknown>;
  readonly sendInstantly?: boolean;
}

interface TrackingEventDraftLike {
  readonly context: {
    readonly attribution?: Record<string, unknown>;
    readonly page?: {
      readonly path?: string;
      readonly canonical_path?: string;
      readonly [key: string]: unknown;
    };
    readonly [key: string]: unknown;
  };
  readonly properties?: Record<string, unknown>;
  readonly [key: string]: unknown;
}

// Only standalone owns the browser SDK. The mounted entry leaves analytics
// to its host and never imports the client or accumulates a local queue.
declare const __OPENTV_MOUNTED__: boolean;
const mounted = typeof __OPENTV_MOUNTED__ !== 'undefined' && __OPENTV_MOUNTED__;
type TrackingLoader = () => Promise<typeof import('./tracert-client')>;
let loadTracking: TrackingLoader | undefined;
export function registerTrackingLoader(loader: TrackingLoader): void {
  if (mounted || API_ENV === 'test') return;
  loadTracking = loader;
}

interface RawLandingSnapshot {
  readonly search: string;
  readonly hostname: string;
  readonly referrer: string;
  readonly capturedAt: string;
}

const MAX_BOOT_QUEUE = 50;

function captureInitialLanding(): RawLandingSnapshot | null {
  try {
    if (typeof window === 'undefined') return null;
    return {
      search: window.location?.search ?? '',
      hostname: window.location?.hostname ?? '',
      referrer: typeof document !== 'undefined' ? (document.referrer ?? '') : '',
      capturedAt: new Date().toISOString(),
    };
  } catch {
    return null;
  }
}

const EMPTY_UTM_SNAPSHOT: UtmAttributionSnapshot = Object.freeze({
  firstTouch: null,
  sessionUtm: null,
});
const MOUNTED_DISABLED_STATUS: WebTrackingStatus = Object.freeze({
  configured: false,
  locked: false,
  reason: 'unconfigured',
  dntBlocked: false,
  active: false,
});

let runtimeConfig: BrowserTrackingRuntimeConfig | null = null;
let runtimeConfigPromise: Promise<BrowserTrackingRuntimeConfig | null> | null = null;
let lensClient: WebLensClient | null = null;
let initPromise: Promise<WebLensClient | null> | null = null;
let consentEnabled: boolean | null = null;
let currentLocale = 'zh';
let latestAccount: AccountStatus | null = null;
let lastIdentifiedUserId: string | null = null;
let bootQueue: QueuedEvent[] = [];
let pendingInitialLanding: RawLandingSnapshot | null = mounted ? null : captureInitialLanding();
let lastSeenLocationSearch: string | null = null;
let utmSyncedOnce = false;
let currentUtmSnapshot: UtmAttributionSnapshot = EMPTY_UTM_SNAPSHOT;
const statusListeners = new Set<() => void>();
let cachedStatusSnapshot: WebTrackingStatus | null = null;

function safeLocalStorage(): Storage | null {
  try {
    return typeof window !== 'undefined' ? window.localStorage : null;
  } catch {
    return null;
  }
}

function safeSessionStorage(): Storage | null {
  try {
    return typeof window !== 'undefined' ? window.sessionStorage : null;
  } catch {
    return null;
  }
}

function readStoredUtm(storage: Storage | null, key: string): UtmTouch | null {
  if (!storage) return null;
  try {
    const raw = storage.getItem(key);
    if (!raw) return null;
    return sanitizeUtmTouch(JSON.parse(raw));
  } catch {
    return null;
  }
}

function writeStoredUtm(storage: Storage | null, key: string, touch: UtmTouch): void {
  if (!storage) return;
  try {
    storage.setItem(key, JSON.stringify(touch));
  } catch {
    // Ignore storage quota or private-mode errors.
  }
}

function removeStoredUtm(storage: Storage | null, key: string): void {
  if (!storage) return;
  try {
    storage.removeItem(key);
  } catch {
    // Ignore storage access errors.
  }
}

function resetInMemoryUtmAttribution(
  options: { readonly preservePendingLanding?: boolean } = {},
): void {
  currentUtmSnapshot = Object.freeze({ firstTouch: null, sessionUtm: null });
  if (!options.preservePendingLanding) {
    pendingInitialLanding = null;
    lastSeenLocationSearch = null;
  }
  utmSyncedOnce = false;
}

function clearStoredUtmAttribution(): void {
  resetInMemoryUtmAttribution();
  removeStoredUtm(safeLocalStorage(), FIRST_TOUCH_STORAGE_KEY);
  removeStoredUtm(safeSessionStorage(), SESSION_UTM_STORAGE_KEY);
}

function applyInboundTouch(
  state: { firstTouch: UtmTouch | null; sessionUtm: UtmTouch | null },
  inbound: UtmTouch | null,
  local: Storage | null,
  session: Storage | null,
): void {
  if (!inbound) return;
  if (!state.firstTouch) {
    state.firstTouch = inbound;
    writeStoredUtm(local, FIRST_TOUCH_STORAGE_KEY, inbound);
  }
  if (hasUtmParams(inbound)) {
    state.sessionUtm = inbound;
    writeStoredUtm(session, SESSION_UTM_STORAGE_KEY, inbound);
  } else if (!state.sessionUtm && inbound.referring_domain) {
    state.sessionUtm = inbound;
    writeStoredUtm(session, SESSION_UTM_STORAGE_KEY, inbound);
  }
}

function syncInboundUtmAttribution(): UtmAttributionSnapshot {
  if (!shouldCollectNow()) {
    return currentUtmSnapshot;
  }
  const currentSearch = typeof window !== 'undefined' ? (window.location?.search ?? '') : '';
  if (utmSyncedOnce && !pendingInitialLanding && currentSearch === lastSeenLocationSearch) {
    return currentUtmSnapshot;
  }

  const local = safeLocalStorage();
  const session = safeSessionStorage();
  const state = {
    firstTouch: readStoredUtm(local, FIRST_TOUCH_STORAGE_KEY),
    sessionUtm: readStoredUtm(session, SESSION_UTM_STORAGE_KEY),
  };

  if (pendingInitialLanding) {
    const landing = pendingInitialLanding;
    pendingInitialLanding = null;
    lastSeenLocationSearch = landing.search;
    const initialTouch = parseUtmFromSearchParams(landing.search, {
      referrer: landing.referrer,
      currentHost: landing.hostname,
      capturedAt: landing.capturedAt,
    });
    applyInboundTouch(state, initialTouch, local, session);
  }

  if (typeof window !== 'undefined' && currentSearch !== lastSeenLocationSearch) {
    lastSeenLocationSearch = currentSearch;
    const currentTouch = parseUtmFromSearchParams(currentSearch, {
      referrer: typeof document !== 'undefined' ? (document.referrer ?? '') : '',
      currentHost: window.location?.hostname ?? '',
      capturedAt: new Date().toISOString(),
    });
    applyInboundTouch(state, currentTouch, local, session);
  }

  if (!state.firstTouch && runtimeConfig?.installUtm) {
    const installTouch = sanitizeUtmTouch(runtimeConfig.installUtm);
    if (installTouch) {
      state.firstTouch = installTouch;
      writeStoredUtm(local, FIRST_TOUCH_STORAGE_KEY, installTouch);
    }
  }

  utmSyncedOnce = true;
  currentUtmSnapshot = Object.freeze({
    firstTouch: state.firstTouch,
    sessionUtm: state.sessionUtm,
  });
  return currentUtmSnapshot;
}

function buildStatusSnapshot(): WebTrackingStatus {
  // A mounted product must not read the host document's standalone analytics config.
  const cfg = mounted ? null : runtimeConfig ?? readTrackingRuntimeConfigFromDocument();
  if (cfg && !runtimeConfig) {
    runtimeConfig = cfg;
  }
  const dntBlocked = isBrowserDntEnabled();
  const configured = Boolean(cfg?.enabled && cfg.tracert);
  const locked = Boolean(cfg?.locked);
  return Object.freeze({
    configured,
    locked,
    reason: cfg?.reason ?? 'unconfigured',
    dntBlocked,
    active: configured && !locked && consentEnabled === true && !dntBlocked,
  });
}

function notifyStatusListeners(): void {
  cachedStatusSnapshot = buildStatusSnapshot();
  for (const listener of statusListeners) {
    try {
      listener();
    } catch {
      // Ignore subscriber errors.
    }
  }
}

export function subscribeTrackingStatus(listener: () => void): () => void {
  if (mounted) return () => {};
  statusListeners.add(listener);
  return () => {
    statusListeners.delete(listener);
  };
}

export function detectClientSurface(): ClientSurface {
  if (mounted) return 'web';
  return getHost().surface;
}

export function isBrowserDntEnabled(): boolean {
  if (mounted) return false;
  try {
    if (typeof navigator === 'undefined') return false;
    return (
      navigator.doNotTrack === '1' ||
      (window as { doNotTrack?: string }).doNotTrack === '1' ||
      (navigator as { globalPrivacyControl?: boolean }).globalPrivacyControl === true
    );
  } catch {
    return false;
  }
}

async function resolveRuntimeConfig(): Promise<BrowserTrackingRuntimeConfig | null> {
  if (runtimeConfig) return runtimeConfig;
  const fromDoc = readTrackingRuntimeConfigFromDocument();
  if (fromDoc) {
    runtimeConfig = fromDoc;
    notifyStatusListeners();
    return runtimeConfig;
  }
  if (!runtimeConfigPromise) {
    runtimeConfigPromise = (async () => {
      try {
        const res = await apiFetch('/tracking/config', {
          headers: { Accept: 'application/json' },
        });
        if (!res.ok) return null;
        const parsed = parseBrowserTrackingRuntimeConfig(await res.json());
        if (parsed) {
          runtimeConfig = parsed;
          notifyStatusListeners();
        }
        return parsed;
      } catch {
        return null;
      } finally {
        runtimeConfigPromise = null;
      }
    })();
  }
  return runtimeConfigPromise;
}

function isViteDevBlockedForProd(cfg: BrowserTrackingRuntimeConfig | null | undefined): boolean {
  try {
    const metaEnv = (import.meta as { env?: { DEV?: boolean } }).env;
    return Boolean(metaEnv?.DEV && cfg?.tracert?.environment === 'prod');
  } catch {
    return false;
  }
}

function shouldCollectNow(): boolean {
  return Boolean(
    loadTracking &&
      runtimeConfig?.enabled &&
      runtimeConfig.tracert &&
      !runtimeConfig.locked &&
      !isViteDevBlockedForProd(runtimeConfig) &&
      consentEnabled === true &&
      !isBrowserDntEnabled(),
  );
}

function currentTrackingPage(override?: unknown): OpenTvTrackingPage {
  const parsed = parseTrackingPage(override);
  if (parsed) return parsed;
  try {
    if (typeof window !== 'undefined' && typeof window.location?.pathname === 'string') {
      return resolveTrackingPage(window.location.pathname);
    }
  } catch {
    // Ignore restricted location access.
  }
  return 'other';
}

function applyIdentity(client: WebLensClient, account: AccountStatus | null): void {
  const nextUserId =
    account?.signedIn && typeof account.userId === 'string' && account.userId.trim()
      ? account.userId.trim()
      : null;

  if (nextUserId) {
    if (lastIdentifiedUserId !== nextUserId) {
      try {
        client.identify(nextUserId, {
          auth_mode: account?.mode ?? 'hybrid',
        });
        lastIdentifiedUserId = nextUserId;
      } catch {
        // Never break UX on tracking failure.
      }
    }
    return;
  }

  if (lastIdentifiedUserId !== null) {
    try {
      client.reset();
    } catch {
      // Ignore reset errors.
    }
    lastIdentifiedUserId = null;
  }
}

function flushBootQueue(client: WebLensClient): void {
  if (bootQueue.length === 0) return;
  const pending = bootQueue;
  bootQueue = [];
  for (const item of pending) {
    try {
      client.track(
        item.event,
        item.properties,
        item.sendInstantly ? { immediate: true } : undefined,
      );
    } catch {
      // Best-effort replay.
    }
  }
}

async function ensureLensInitialized(): Promise<WebLensClient | null> {
  const load = loadTracking;
  if (!load) return null;
  const cfg = await resolveRuntimeConfig();
  if (!cfg || !shouldCollectNow() || !cfg.tracert) {
    bootQueue = [];
    return null;
  }

  if (lensClient) {
    try {
      const surface = detectClientSurface();
      syncInboundUtmAttribution();
      lensClient.setConsent('granted');
      lensClient.setContext(
        { product: OPENTV_PRODUCT, surface }, { scope: 'runtime' },
      );
      lensClient.setContext({ locale: currentLocale }, { scope: 'browser' });
      applyIdentity(lensClient, latestAccount);
      flushBootQueue(lensClient);
    } catch {
      // Ignore SDK state sync failures.
    }
    return lensClient;
  }

  if (initPromise) return initPromise;

  const targetTracert = cfg.tracert;
  initPromise = (async () => {
    try {
      const { createWebLens, syncTracertPlugin, sampleFps } = await runOptionalImport(load);
      if (!shouldCollectNow()) {
        bootQueue = [];
        return null;
      }
      syncInboundUtmAttribution();
      const surface = detectClientSurface();
      const origin = typeof window !== 'undefined' ? window.location.origin : '';

      const client = createWebLens({
        app: OPENTV_PRODUCT,
        environment: targetTracert.environment,
        release: targetTracert.appVersion,
        consent: 'granted',
        // Prevent Lens from writing fallback sessionStorage keys outside active Tracert sessions.
        fallbackSession: false,
        // Let Tracert's native sendBeacon/keepalive pagehide handler own unload delivery without duplicate fetch().
        autoPageHideFlush: false,
        tracker: syncTracertPlugin({
          spmA: targetTracert.spmA,
          endpoint: targetTracert.endpoint,
          identity: {
            storage: 'localStorage',
            sessionScope: 'browser',
          },
          runtimeContext: {
            product: OPENTV_PRODUCT,
            surface,
          },
          features: {
            pageViews: {
              mode: 'history',
              engagement: { enabled: true, heartbeatMs: 15_000 },
              captureLeave: true,
            },
            webPerformance: {
              softNavigation: true,
              reportMode: 'load+final',
              longTasks: true,
              resources: false,
            },
            httpPropagation: origin
              ? {
                  targets: [origin],
                  exclude: [apiUrl('/events'), apiUrl('/tracking/config')],
                }
              : false,
            // Keep privacy-first curated events; disable wildcard DOM auto-capture so local project titles never leak.
            autoClick: false,
            autoExpo: false,
            autoSubmit: false,
            autoChange: false,
            autoDeadClick: false,
            spmPre: false,
          },
          extraConfig: {
            queueStorage: surface === 'desktop' ? 'localStorage' : 'sessionStorage',
            beforeSend(draft: TrackingEventDraftLike) {
              if (!shouldCollectNow()) return null;
              const snapshot = syncInboundUtmAttribution();
              const utmProps = buildUtmEventProperties(snapshot);
              const utmContext = buildUtmContextAttribution(snapshot);
              const rawProps = draft.properties ?? {};
              const contextPagePath =
                typeof draft.context.page?.path === 'string' && draft.context.page.path.trim()
                  ? draft.context.page.path
                  : typeof draft.context.page?.canonical_path === 'string' &&
                      draft.context.page.canonical_path.trim()
                    ? draft.context.page.canonical_path
                    : undefined;
              const pathname =
                contextPagePath ??
                (typeof window !== 'undefined' ? window.location?.pathname : undefined);
              const derivedPage = parseTrackingPage(rawProps.page) ?? resolveTrackingPage(pathname);
              const derivedScene =
                typeof rawProps.scene === 'string' && rawProps.scene.trim()
                  ? rawProps.scene.trim()
                  : resolveTrackingScene(pathname);
              const derivedWorkId =
                typeof rawProps.work_id === 'string' && rawProps.work_id.trim()
                  ? toTrackingWorkId(rawProps.work_id)
                  : resolveTrackingWorkIdFromPath(pathname);
              const cleaned = sanitizeTrackingProperties({
                product: OPENTV_PRODUCT,
                surface,
                page: derivedPage,
                ...(derivedScene ? { scene: derivedScene } : {}),
                ...(derivedWorkId ? { work_id: derivedWorkId } : {}),
                ...utmProps,
                ...rawProps,
                ...(derivedWorkId ? { work_id: derivedWorkId } : {}),
              });
              const nextAttribution = utmContext
                ? sanitizeTrackingProperties({
                    ...(draft.context.attribution ?? {}),
                    ...utmContext,
                  })
                : draft.context.attribution;
              return {
                ...draft,
                ...(nextAttribution
                  ? {
                      context: {
                        ...draft.context,
                        attribution: nextAttribution,
                      },
                    }
                  : {}),
                properties: cleaned,
              };
            },
          },
        }),
      });

      lensClient = client;
      if (surface === 'desktop') sampleFps(shouldCollectNow, subscribeTrackingStatus, trackEvent);
      client.setContext({ locale: currentLocale }, { scope: 'browser' });
      applyIdentity(client, latestAccount);
      flushBootQueue(client);
      return client;
    } catch {
      bootQueue = [];
      return null;
    } finally {
      initPromise = null;
    }
  })();

  return initPromise;
}

export async function initWebTracking(input: InitWebTrackingInput): Promise<void> {
  if (mounted || !loadTracking) return;
  consentEnabled = Boolean(input.telemetryEnabled);
  if (input.locale) currentLocale = input.locale;
  if (input.account !== undefined) latestAccount = input.account;
  const dntBlocked = isBrowserDntEnabled();
  if (consentEnabled !== true || dntBlocked) {
    bootQueue = [];
    lastIdentifiedUserId = null;
    if (lensClient) {
      try {
        lensClient.setConsent('denied');
      } catch {
        // Ignore consent revoke failures.
      }
    }
    if (dntBlocked || input.clearStoredOnDisable !== false) {
      clearStoredUtmAttribution();
    } else {
      resetInMemoryUtmAttribution({ preservePendingLanding: true });
    }
  }
  notifyStatusListeners();
  await resolveRuntimeConfig();
  if (!shouldCollectNow()) {
    bootQueue = [];
    return;
  }
  syncInboundUtmAttribution();
  await ensureLensInitialized();
}

export function syncTrackingConsent(enabled: boolean): void {
  if (mounted || !loadTracking) return;
  consentEnabled = Boolean(enabled);
  if (consentEnabled !== true || isBrowserDntEnabled()) {
    bootQueue = [];
    lastIdentifiedUserId = null;
    clearStoredUtmAttribution();
    if (lensClient) {
      try {
        lensClient.setConsent('denied');
      } catch {
        // Ignore consent revoke failures.
      }
    }
    notifyStatusListeners();
    return;
  }
  notifyStatusListeners();
  syncInboundUtmAttribution();
  void ensureLensInitialized();
}

export function syncTrackingIdentity(account: AccountStatus | null): void {
  if (mounted) return;
  latestAccount = account;
  if (lensClient && shouldCollectNow()) {
    applyIdentity(lensClient, account);
  }
}

export function syncTrackingLocale(locale: string): void {
  if (mounted) return;
  currentLocale = locale;
  if (lensClient && shouldCollectNow()) {
    try {
      lensClient.setContext({ locale }, { scope: 'browser' });
    } catch {
      // Ignore context update failures.
    }
  }
}

export function trackEvent(
  event: string,
  properties?: Record<string, unknown>,
  options?: { readonly sendInstantly?: boolean },
): void {
  if (mounted || !loadTracking || consentEnabled === false || isBrowserDntEnabled()) return;
  if (runtimeConfig && (!runtimeConfig.enabled || runtimeConfig.locked || isViteDevBlockedForProd(runtimeConfig))) return;

  const surface = detectClientSurface();
  const normalizedProps = properties ? { ...properties } : {};
  if (typeof normalizedProps.work_id === 'string') {
    const safeWorkId = toTrackingWorkId(normalizedProps.work_id);
    if (safeWorkId) {
      normalizedProps.work_id = safeWorkId;
    } else {
      delete normalizedProps.work_id;
    }
  }
  const cleaned = sanitizeTrackingProperties({
    product: OPENTV_PRODUCT,
    surface,
    ...normalizedProps,
  });

  if (lensClient) {
    try {
      lensClient.track(
        event,
        cleaned,
        options?.sendInstantly ? { immediate: true } : undefined,
      );
    } catch {
      // Never throw from analytics.
    }
    return;
  }

  // Only cap pending consent. During the approved SDK import replay every event.
  if (bootQueue.length < MAX_BOOT_QUEUE || (initPromise && shouldCollectNow())) {
    bootQueue.push({
      event,
      properties: cleaned,
      ...(options?.sendInstantly ? { sendInstantly: true } : {}),
    });
  }
}

export function trackUiClick<A extends UiClickArea>(
  area: A,
  element: UiClickElement<A>,
  properties?: Record<string, unknown> & { readonly nav_target?: TrackingNavTarget },
): void {
  if (mounted) return;
  const spec = getUiClickSpec(area, element);
  const pathname = typeof window !== 'undefined' ? window.location?.pathname : undefined;
  const derivedWorkId =
    typeof properties?.work_id === 'string' && properties.work_id.trim()
      ? properties.work_id
      : resolveTrackingWorkIdFromPath(pathname);
  const navTarget = properties?.nav_target ?? spec.navTarget;
  trackEvent('element_clicked', {
    page: currentTrackingPage(properties?.page),
    area,
    element,
    ui_tier: spec.tier,
    ...(navTarget ? { nav_target: navTarget } : {}),
    ...(derivedWorkId ? { work_id: derivedWorkId } : {}),
    ...properties,
  });
}

export function trackElementViewed<A extends UiViewArea>(
  area: A,
  element: UiViewElement<A>,
  properties?: Record<string, unknown>,
): void {
  if (mounted) return;
  const spec = getUiViewSpec(area, element);
  const pathname = typeof window !== 'undefined' ? window.location?.pathname : undefined;
  const derivedWorkId =
    typeof properties?.work_id === 'string' && properties.work_id.trim()
      ? properties.work_id
      : resolveTrackingWorkIdFromPath(pathname);
  trackEvent('element_viewed', {
    page: currentTrackingPage(properties?.page),
    area,
    element,
    ui_tier: spec.tier,
    ...(derivedWorkId ? { work_id: derivedWorkId } : {}),
    ...properties,
  });
}

export function trackDraftEdited(
  area: string,
  inputKind: 'text' | 'attachment' | 'selection',
  properties: {
    readonly draft_id: string;
    readonly page?: OpenTvTrackingPage;
    readonly work_id?: string;
  },
): void {
  if (mounted) return;
  trackEvent('draft_edited', {
    page: currentTrackingPage(properties.page),
    area,
    draft_id: properties.draft_id,
    input_kind: inputKind,
    ...(properties.work_id ? { work_id: properties.work_id } : {}),
  });
}

export function getTrackingRuntimeStatus(): WebTrackingStatus {
  if (mounted) return MOUNTED_DISABLED_STATUS;
  if (!cachedStatusSnapshot) {
    cachedStatusSnapshot = buildStatusSnapshot();
  }
  return cachedStatusSnapshot;
}

export function isOutboundAttributionAllowed(): boolean {
  if (mounted) return false;
  return getTrackingRuntimeStatus().active;
}

export function createTrackingEntryId(): string {
  return generateTrackingUuid();
}

export function getTrackingAttributionHeaders(): Record<string, string> {
  if (mounted || !loadTracking || !shouldCollectNow()) return {};
  return buildUtmSnapshotHeaders(syncInboundUtmAttribution());
}

export function getCurrentUtmSnapshot(): UtmAttributionSnapshot {
  if (mounted) return EMPTY_UTM_SNAPSHOT;
  return currentUtmSnapshot;
}

export function buildAttributedOutboundUrl(
  input: Omit<OutboundAttributionInput, 'telemetryEnabled' | 'locale'> & { locale?: string },
): BuiltOutboundLink {
  if (mounted) {
    return buildOpenDesignOutboundUrl({
      ...input,
      locale: input.locale ?? currentLocale,
      telemetryEnabled: false,
    });
  }
  return buildOpenDesignOutboundUrl({
    ...input,
    locale: input.locale ?? currentLocale,
    telemetryEnabled: isOutboundAttributionAllowed(),
  });
}

export function trackOutboundClick<A extends UiClickArea>(input: {
  area: A;
  element: UiClickElement<A>;
  target: OutboundConversionTarget;
  link: BuiltOutboundLink;
  workId?: string;
  nodeType?: string;
  page?: OpenTvTrackingPage;
}): void {
  // Never emit or queue an entry_id click if the navigated URL was degraded to a clean unattributed URL.
  if (mounted || !input.link.attributed) return;
  const spec = getUiClickSpec(input.area, input.element);
  const pathname = typeof window !== 'undefined' ? window.location?.pathname : undefined;
  const derivedWorkId = input.workId ?? resolveTrackingWorkIdFromPath(pathname);
  trackEvent(
    'element_clicked',
    {
      page: currentTrackingPage(input.page),
      area: input.area,
      element: input.element,
      ui_tier: spec.tier,
      nav_target: spec.navTarget ?? 'external',
      target: input.target,
      source_product: OPENTV_PRODUCT,
      hook_id: input.link.hookId,
      entry_id: input.link.entryId,
      entry_occurred_at: input.link.entryAt,
      od_entry_source: input.link.entrySource,
      outbound_utm_source: input.link.utmSource,
      outbound_utm_medium: input.link.utmMedium,
      outbound_utm_campaign: input.link.utmCampaign,
      ...(input.link.placementId ? { od_placement_id: input.link.placementId } : {}),
      ...(input.link.recommendedPlan ? { recommended_plan: input.link.recommendedPlan } : {}),
      ...(input.nodeType ? { node_type: input.nodeType } : {}),
      ...(derivedWorkId ? { work_id: derivedWorkId } : {}),
    },
    { sendInstantly: true },
  );
}

export async function flushWebTracking(timeoutMs = 2000): Promise<void> {
  if (mounted || !lensClient || !shouldCollectNow()) return;
  try {
    await lensClient.flush({ timeoutMs });
  } catch {
    // Best-effort flush.
  }
}
