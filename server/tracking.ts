import { AUTH_STAGES, LOGIN_ERRORS, type AuthStage, type LoginError } from '../shared/account-login.ts';
import { endpoints } from '../shared/api-environment.ts';
import { randomUUID } from 'node:crypto';
import {
  existsSync,
  linkSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { TracertNode, type FlushResult } from '@powerformer/lens/plugins/tracert/node';
import packageJson from '../package.json' with { type: 'json' };
import defaultTrackingConfig from '../shared/tracking-config.json' with { type: 'json' };
import { REPO_ROOT } from './paths.ts';
import {
  buildUtmContextAttribution,
  buildUtmEventProperties,
  classifyTrackingError,
  hasUtmParams,
  isAutomatedTestRuntime,
  isDevModeTelemetryDisabled,
  isTelemetryForceDisabled,
  normalizeFeedbackReasons,
  normalizeTracertEnvironment,
  normalizeTrackingModelId,
  normalizeTrackingProvider,
  normalizeTrackingTemplateId,
  OPENTV_FIRST_REFERRING_DOMAIN_HEADER,
  OPENTV_FIRST_UTM_HEADERS,
  OPENTV_PRODUCT,
  OPENTV_REFERRING_DOMAIN_HEADER,
  OPENTV_UTM_HEADERS,
  OPENTV_UTM_SCOPE_HEADER,
  parseOpenTvHookId,
  parseTracertEndpoint,
  parseTracertSpmA,
  parseTrackingUuid,
  parseUtmParamValue,
  parseUtmSource,
  sanitizeTrackingProperties,
  sanitizeUtmTouch,
  toTrackingWorkId,
  TRACERT_ANON_HEADER,
  TRACERT_SESSION_HEADER,
  UTM_PARAM_KEYS,
  type BrowserTrackingRuntimeConfig,
  type OpenTvHookId,
  type TracertEnvironment,
  type TrackingBillingRoute,
  type TrackingCaller,
  type TrackingConfigFile,
  type TrackingLockReason,
  type TrackingRunScope,
  type TrackingSurface,
  type UtmHeaderScope,
  type UtmTouch,
} from '../shared/tracking-config.ts';

const DEFAULT_TRACKING_CONFIG: TrackingConfigFile = defaultTrackingConfig;
const MAX_HEADER_ID_LENGTH = 256;
const MAX_APP_VERSION_LENGTH = 128;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface TrackingIdentity {
  readonly installation_id: string;
  readonly utm_source: string | null;
  readonly utm_medium?: string | null;
  readonly utm_campaign?: string | null;
  readonly utm_content?: string | null;
  readonly utm_term?: string | null;
  readonly ref?: string | null;
  readonly created_at: string;
}

export interface SaveInstallationAttributionOptions {
  readonly configFilePath?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly execArgv?: readonly string[];
  readonly forceAllowInTests?: boolean;
}

export interface RequestTrackingContext {
  readonly sessionId?: string;
  readonly anonymousId?: string;
  readonly userId?: string | null;
  readonly surface?: TrackingSurface;
  readonly dnt?: boolean;
  readonly firstTouch?: UtmTouch | null;
  readonly utm?: UtmTouch | null;
  readonly utmScope?: UtmHeaderScope;
}

export interface OpenTvTrackerOptions {
  readonly configDir?: string;
  readonly configFilePath?: string;
  readonly appVersion?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly execArgv?: readonly string[];
  readonly argv?: readonly string[];
  readonly spmA?: string | number | null;
  readonly endpoint?: string | null;
  readonly environment?: string | null;
  readonly forceAllowInTests?: boolean;
  readonly fetch?: typeof fetch;
  readonly flushIntervalMs?: number;
  readonly batchSize?: number;
  readonly sdkName?: string;
  readonly initialTelemetryEnabled?: boolean;
  readonly getUserId?: () => string | null;
}

interface ResolvedTrackerRuntime {
  readonly spmA: string | number | null;
  readonly browserEndpoint: string | null;
  readonly nodeEndpoint: string | null;
  readonly environment: TracertEnvironment | null;
  readonly appVersion: string;
  readonly locked: boolean;
  readonly reason: TrackingLockReason;
  readonly configured: boolean;
}

function readJsonFileSafe<T>(filePath: string): T | null {
  try {
    if (!existsSync(filePath)) return null;
    return JSON.parse(readFileSync(filePath, 'utf8')) as T;
  } catch {
    return null;
  }
}

function readPackageVersion(): string {
  const pkg = packageJson as { version?: unknown };
  return typeof pkg?.version === 'string' && pkg.version.trim()
    ? pkg.version.trim()
    : '0.1.0';
}

function defaultTrackingConfigDir(
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  const cfgPath = env.OPENTV_CONFIG_PATH?.trim();
  if (cfgPath) return path.dirname(path.resolve(cfgPath));
  const cfgDir = env.OPENTV_CONFIG_DIR?.trim();
  if (cfgDir) return path.resolve(cfgDir);
  return path.join(os.homedir(), '.opentv');
}

function normalizeStoredIdentity(raw: unknown): TrackingIdentity | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  if (typeof record.installation_id !== 'string' || !UUID_RE.test(record.installation_id)) {
    return null;
  }
  const utmSource =
    record.utm_source === undefined || record.utm_source === null
      ? null
      : parseUtmSource(record.utm_source);
  if (record.utm_source !== undefined && record.utm_source !== null && utmSource === null) {
    return null;
  }
  const createdAt =
    typeof record.created_at === 'string' && Number.isFinite(Date.parse(record.created_at))
      ? record.created_at
      : new Date().toISOString();
  const optionalUtm = sanitizeUtmTouch({
    utm_medium: record.utm_medium,
    utm_campaign: record.utm_campaign,
    utm_content: record.utm_content,
    utm_term: record.utm_term,
    ref: record.ref,
  });
  return Object.freeze({
    installation_id: record.installation_id,
    utm_source: utmSource,
    ...(optionalUtm?.utm_medium ? { utm_medium: optionalUtm.utm_medium } : {}),
    ...(optionalUtm?.utm_campaign ? { utm_campaign: optionalUtm.utm_campaign } : {}),
    ...(optionalUtm?.utm_content ? { utm_content: optionalUtm.utm_content } : {}),
    ...(optionalUtm?.utm_term ? { utm_term: optionalUtm.utm_term } : {}),
    ...(optionalUtm?.ref ? { ref: optionalUtm.ref } : {}),
    created_at: createdAt,
  });
}

function identityToUtmTouch(identity: TrackingIdentity | null | undefined): UtmTouch | null {
  if (!identity) return null;
  return sanitizeUtmTouch({
    utm_source: identity.utm_source ?? undefined,
    utm_medium: identity.utm_medium ?? undefined,
    utm_campaign: identity.utm_campaign ?? undefined,
    utm_content: identity.utm_content ?? undefined,
    utm_term: identity.utm_term ?? undefined,
    ref: identity.ref ?? undefined,
    captured_at: identity.created_at,
  });
}

function resolveStartupInstallUtm(
  configDir: string,
  env: Readonly<Record<string, string | undefined>>,
): UtmTouch | null {
  const fromEnv = sanitizeUtmTouch({
    utm_source: env.OPENTV_UTM_SOURCE,
    utm_medium: env.OPENTV_UTM_MEDIUM,
    utm_campaign: env.OPENTV_UTM_CAMPAIGN,
    utm_content: env.OPENTV_UTM_CONTENT,
    utm_term: env.OPENTV_UTM_TERM,
    ref: env.OPENTV_UTM_REF,
  });
  if (hasUtmParams(fromEnv)) return fromEnv;

  const markerCandidates = [
    env.OPENTV_INSTALL_ATTRIBUTION_FILE?.trim(),
    path.join(configDir, 'install-attribution.json'),
    path.join(REPO_ROOT, 'shared', 'install-attribution.json'),
  ].filter((p): p is string => Boolean(p));

  for (const markerPath of markerCandidates) {
    const parsed = readJsonFileSafe<Record<string, unknown>>(markerPath);
    if (!parsed) continue;
    const fromMarker = sanitizeUtmTouch({
      utm_source: parsed.utm_source,
      utm_medium: parsed.utm_medium,
      utm_campaign: parsed.utm_campaign,
      utm_content: parsed.utm_content,
      utm_term: parsed.utm_term,
      ref: parsed.ref,
    });
    if (hasUtmParams(fromMarker)) return fromMarker;
  }

  return null;
}

export function readTrackingIdentitySync(configDir: string): TrackingIdentity | null {
  const filePath = path.join(configDir, 'tracking-identity.json');
  const parsed = readJsonFileSafe<unknown>(filePath);
  return normalizeStoredIdentity(parsed);
}

function serializeIdentityPayload(identity: TrackingIdentity): string {
  return JSON.stringify(
    {
      installation_id: identity.installation_id,
      utm_source: identity.utm_source,
      ...(identity.utm_medium ? { utm_medium: identity.utm_medium } : {}),
      ...(identity.utm_campaign ? { utm_campaign: identity.utm_campaign } : {}),
      ...(identity.utm_content ? { utm_content: identity.utm_content } : {}),
      ...(identity.utm_term ? { utm_term: identity.utm_term } : {}),
      ...(identity.ref ? { ref: identity.ref } : {}),
      created_at: identity.created_at,
    },
    null,
    2,
  );
}

function writeIdentityFileExclusive(filePath: string, identity: TrackingIdentity): TrackingIdentity {
  const configDir = path.dirname(filePath);
  const tmpPath = `${filePath}.${randomUUID()}.tmp`;
  try {
    mkdirSync(configDir, { recursive: true, mode: 0o700 });
    writeFileSync(tmpPath, serializeIdentityPayload(identity), { mode: 0o600, flag: 'wx' });
    try {
      // Publish exclusively so concurrent processes keep the winning first-touch identity.
      linkSync(tmpPath, filePath);
      return identity;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'EEXIST') {
        const winner = readTrackingIdentitySync(configDir);
        if (winner) return winner;
      }
      // Fall back to atomic rename when hard links are unsupported or existing file was corrupt.
      renameSync(tmpPath, filePath);
      return identity;
    }
  } catch {
    return identity;
  } finally {
    try {
      rmSync(tmpPath, { force: true });
    } catch {
      // Ignore cleanup failures.
    }
  }
}

function replaceIdentityFileAtomic(filePath: string, identity: TrackingIdentity): boolean {
  const configDir = path.dirname(filePath);
  const tmpPath = `${filePath}.${randomUUID()}.tmp`;
  try {
    mkdirSync(configDir, { recursive: true, mode: 0o700 });
    writeFileSync(tmpPath, serializeIdentityPayload(identity), { mode: 0o600, flag: 'wx' });
    renameSync(tmpPath, filePath);
    return true;
  } catch {
    return false;
  } finally {
    try {
      rmSync(tmpPath, { force: true });
    } catch {
      // Ignore cleanup failures.
    }
  }
}

/**
 * Ordinary startup identity loader (aligned with OpenGame/OpenMotion):
 * - Preserves an existing valid tracking-identity.json verbatim (never overwrites first-touch utm_source).
 * - On first creation only, stamps startup utm_source / optional UTM dimensions if provided.
 */
function loadOrCreateTrackingIdentity(
  configDir: string,
  startupUtm: UtmTouch | null,
): TrackingIdentity {
  const existing = readTrackingIdentitySync(configDir);
  if (existing) return existing;

  const filePath = path.join(configDir, 'tracking-identity.json');
  const created: TrackingIdentity = Object.freeze({
    installation_id: randomUUID(),
    utm_source: startupUtm?.utm_source ?? null,
    ...(startupUtm?.utm_medium ? { utm_medium: startupUtm.utm_medium } : {}),
    ...(startupUtm?.utm_campaign ? { utm_campaign: startupUtm.utm_campaign } : {}),
    ...(startupUtm?.utm_content ? { utm_content: startupUtm.utm_content } : {}),
    ...(startupUtm?.utm_term ? { utm_term: startupUtm.utm_term } : {}),
    ...(startupUtm?.ref ? { ref: startupUtm.ref } : {}),
    created_at: new Date().toISOString(),
  });
  return writeIdentityFileExclusive(filePath, created);
}

/**
 * Explicit installation attribution writer (e.g. `npm run setup -- --utm-source <name>`).
 * Strictly honors spmA/telemetry/DNT/test-runtime fail-closed gates and preserves installation_id.
 * An explicit install without utm_source retains any existing saved attribution without mixing partial fields.
 */
export function saveInstallationAttribution(
  configDir: string,
  utm: UtmTouch | null | undefined,
  options: SaveInstallationAttributionOptions = {},
): TrackingIdentity | null {
  const env = options.env ?? process.env;
  const execArgv = options.execArgv ?? process.execArgv;
  const runtime = resolveRuntime({
    env,
    execArgv,
    forceAllowInTests: options.forceAllowInTests,
  });
  if (!runtime.configured || runtime.locked) return null;

  const configFilePath = options.configFilePath ?? path.join(configDir, 'config.json');
  const pref = readTelemetryPreferenceFileSync(configFilePath);
  if (!pref.enabled) return null;

  const safeUtm = sanitizeUtmTouch(utm);
  const existing = readTrackingIdentitySync(configDir);
  // Require an explicit utm_source before creating or updating install attribution
  // so partial fields (e.g. --utm-medium alone) never freeze utm_source as null.
  if (!safeUtm?.utm_source) {
    return existing;
  }

  const filePath = path.join(configDir, 'tracking-identity.json');
  if (!existing) {
    const created: TrackingIdentity = Object.freeze({
      installation_id: randomUUID(),
      utm_source: safeUtm.utm_source,
      ...(safeUtm.utm_medium ? { utm_medium: safeUtm.utm_medium } : {}),
      ...(safeUtm.utm_campaign ? { utm_campaign: safeUtm.utm_campaign } : {}),
      ...(safeUtm.utm_content ? { utm_content: safeUtm.utm_content } : {}),
      ...(safeUtm.utm_term ? { utm_term: safeUtm.utm_term } : {}),
      ...(safeUtm.ref ? { ref: safeUtm.ref } : {}),
      created_at: new Date().toISOString(),
    });
    return writeIdentityFileExclusive(filePath, created);
  }

  const updated: TrackingIdentity = Object.freeze({
    installation_id: existing.installation_id,
    utm_source: safeUtm.utm_source,
    ...(safeUtm.utm_medium ? { utm_medium: safeUtm.utm_medium } : {}),
    ...(safeUtm.utm_campaign ? { utm_campaign: safeUtm.utm_campaign } : {}),
    ...(safeUtm.utm_content ? { utm_content: safeUtm.utm_content } : {}),
    ...(safeUtm.utm_term ? { utm_term: safeUtm.utm_term } : {}),
    ...(safeUtm.ref ? { ref: safeUtm.ref } : {}),
    created_at: existing.created_at,
  });

  if (serializeIdentityPayload(updated) === serializeIdentityPayload(existing)) {
    return existing;
  }
  return replaceIdentityFileAtomic(filePath, updated) ? updated : existing;
}

function sanitizeHeaderId(raw: string | null): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_HEADER_ID_LENGTH || /\s/.test(trimmed)) {
    return undefined;
  }
  return trimmed;
}

function extractRequestUtmFromHeaderMap(
  req: Request,
  headerMap: Readonly<Record<(typeof UTM_PARAM_KEYS)[number], string>>,
  referringDomainHeader: string,
): UtmTouch | null {
  const raw: Record<string, string> = {};
  for (const key of UTM_PARAM_KEYS) {
    const val = parseUtmParamValue(key, req.headers.get(headerMap[key]));
    if (val) raw[key] = val;
  }
  const referringDomain = req.headers.get(referringDomainHeader)?.trim().toLowerCase();
  if (referringDomain) {
    raw.referring_domain = referringDomain;
  }
  return Object.keys(raw).length > 0 ? sanitizeUtmTouch(raw) : null;
}

export function extractRequestTrackingContext(
  req: Request,
  fallbackSurface: TrackingSurface = 'web',
): RequestTrackingContext {
  const sessionId = sanitizeHeaderId(req.headers.get(TRACERT_SESSION_HEADER));
  const anonymousId = sanitizeHeaderId(req.headers.get(TRACERT_ANON_HEADER));
  const rawSurface = req.headers.get('x-opentv-surface')?.trim().toLowerCase();
  const surface: TrackingSurface =
    rawSurface === 'desktop' || rawSurface === 'web' || rawSurface === 'external_mcp'
      ? rawSurface
      : fallbackSurface;
  const dnt =
    req.headers.get('dnt')?.trim() === '1' ||
    req.headers.get('sec-gpc')?.trim() === '1' ||
    req.headers.get('x-opentv-dnt')?.trim() === '1';
  const headerFirstTouch = extractRequestUtmFromHeaderMap(
    req,
    OPENTV_FIRST_UTM_HEADERS,
    OPENTV_FIRST_REFERRING_DOMAIN_HEADER,
  );
  const headerUtm = extractRequestUtmFromHeaderMap(
    req,
    OPENTV_UTM_HEADERS,
    OPENTV_REFERRING_DOMAIN_HEADER,
  );
  const rawUtmScope = req.headers.get(OPENTV_UTM_SCOPE_HEADER)?.trim().toLowerCase();
  const isLegacyFirstTouchOnly = Boolean(headerUtm && rawUtmScope === 'first_touch');
  const firstTouch = headerFirstTouch ?? (isLegacyFirstTouchOnly ? headerUtm : null);
  const sessionUtm = isLegacyFirstTouchOnly ? null : headerUtm;
  const utmScope: UtmHeaderScope | undefined = sessionUtm
    ? 'session'
    : isLegacyFirstTouchOnly
      ? 'first_touch'
      : undefined;
  return {
    ...(sessionId ? { sessionId } : {}),
    ...(anonymousId ? { anonymousId } : {}),
    surface,
    ...(dnt ? { dnt: true } : {}),
    ...(firstTouch ? { firstTouch } : {}),
    ...(sessionUtm ? { utm: sessionUtm } : {}),
    ...(utmScope ? { utmScope } : {}),
  };
}

function resolveRuntime(options: OpenTvTrackerOptions): ResolvedTrackerRuntime {
  const env = options.env ?? process.env;
  const execArgv = options.execArgv ?? process.execArgv;
  const argv = options.argv ?? process.argv;
  const appVersion = (
    options.appVersion?.trim() ||
    env.OPENTV_APP_VERSION?.trim() ||
    readPackageVersion()
  ).slice(0, MAX_APP_VERSION_LENGTH);

  if (!endpoints.tracert || isTelemetryForceDisabled(env)) {
    return {
      spmA: null,
      browserEndpoint: null,
      nodeEndpoint: null,
      environment: null,
      appVersion,
      locked: true,
      reason: 'environment',
      configured: false,
    };
  }

  const hasExplicitOverride = options.spmA !== undefined || options.forceAllowInTests === true;
  const devDisabled = !hasExplicitOverride && isDevModeTelemetryDisabled(env, argv);
  if (devDisabled || (!hasExplicitOverride && isAutomatedTestRuntime(env, execArgv))) {
    return {
      spmA: null,
      browserEndpoint: null,
      nodeEndpoint: null,
      environment: null,
      appVersion,
      locked: false,
      reason: devDisabled ? 'dev_mode' : 'unconfigured',
      configured: false,
    };
  }

  const fileCfg = DEFAULT_TRACKING_CONFIG;
  const envSpmA = env.OPENTV_TRACERT_SPM_A?.trim();
  const envEndpoint = env.OPENTV_TRACERT_ENDPOINT?.trim();
  const envEnvironment = env.OPENTV_TRACERT_ENV?.trim();

  const rawSpmA =
    options.spmA !== undefined
      ? options.spmA
      : envSpmA
        ? envSpmA
        : fileCfg.spmA;
  const rawEndpoint =
    options.endpoint !== undefined
      ? options.endpoint
      : envEndpoint
        ? envEndpoint
        : endpoints.tracert;
  const rawEnv =
    options.environment !== undefined
      ? options.environment
      : envEnvironment
        ? envEnvironment
        : fileCfg.environment;

  const spmA = parseTracertSpmA(rawSpmA);
  const browserEndpoint = parseTracertEndpoint(rawEndpoint, { allowRelative: true });
  const nodeEndpoint = parseTracertEndpoint(rawEndpoint, { allowRelative: false });
  const environment = normalizeTracertEnvironment(rawEnv);

  if (spmA === null || browserEndpoint === null || environment === null) {
    return {
      spmA: null,
      browserEndpoint: null,
      nodeEndpoint: null,
      environment: null,
      appVersion,
      locked: false,
      reason: 'unconfigured',
      configured: false,
    };
  }

  return {
    spmA,
    browserEndpoint,
    nodeEndpoint,
    environment,
    appVersion,
    locked: false,
    reason: null,
    configured: true,
  };
}

// Multiple writes can share an mtime. Also detect replacements and in-place edits.
function preferenceVersion(file: string): string {
  try {
    const st = statSync(file, { bigint: true });
    return [st.dev, st.ino, st.size, st.mtimeNs, st.ctimeNs].join(':');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'missing';
    throw error;
  }
}

function readTelemetryPreferenceFileSync(configFilePath: string): {
  version: string | null;
  enabled: boolean;
} {
  try {
    const version = preferenceVersion(configFilePath);
    if (version === 'missing') return { version, enabled: true };
    const parsed = JSON.parse(readFileSync(configFilePath, 'utf8')) as {
      settings?: { telemetryEnabled?: unknown };
    };
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { version, enabled: false };
    }
    const rawVal = parsed.settings?.telemetryEnabled;
    const enabled = typeof rawVal === 'boolean' ? rawVal : true;
    return { version, enabled };
  } catch {
    // Corrupt or unreadable config file fails closed.
    return { version: null, enabled: false };
  }
}

// Desktop needs capture and lifecycle support, but never emits server business events.
export class OpenTvTrackingClient {
  private readonly runtime: ResolvedTrackerRuntime;
  private readonly configDir: string;
  private readonly configFilePath?: string;
  private readonly processSessionId: string;
  private readonly sdkName: string;
  private readonly fetchImpl?: typeof fetch;
  private readonly flushIntervalMs?: number;
  private readonly batchSize?: number;
  private readonly getUserId?: () => string | null;
  private readonly startupUtm: UtmTouch | null;
  private identity: TrackingIdentity | null = null;
  private telemetryEnabled: boolean;
  private lastConfigVersion: string | null = null;
  private client: TracertNode | null = null;
  private initFailed = false;
  private closed = false;

  constructor(options: OpenTvTrackerOptions = {}) {
    this.runtime = resolveRuntime(options);
    this.configFilePath = options.configFilePath;
    this.configDir =
      options.configDir ??
      (options.configFilePath
        ? path.dirname(options.configFilePath)
        : defaultTrackingConfigDir(options.env ?? process.env));
    this.startupUtm = resolveStartupInstallUtm(this.configDir, options.env ?? process.env);
    this.processSessionId = randomUUID();
    this.sdkName = options.sdkName ?? 'tracert-node';
    this.fetchImpl = options.fetch;
    this.flushIntervalMs = options.flushIntervalMs;
    this.batchSize = options.batchSize;
    this.getUserId = options.getUserId;
    if (options.initialTelemetryEnabled !== undefined) {
      this.telemetryEnabled = Boolean(options.initialTelemetryEnabled);
    } else if (this.configFilePath) {
      const pref = readTelemetryPreferenceFileSync(this.configFilePath);
      this.lastConfigVersion = pref.version;
      this.telemetryEnabled = pref.enabled;
    } else {
      this.telemetryEnabled = true;
    }
  }

  private syncPreferenceFromDiskIfNeeded(): void {
    if (!this.configFilePath || !this.runtime.configured || this.runtime.locked) return;
    try {
      if (this.lastConfigVersion === preferenceVersion(this.configFilePath)) return;
      const pref = readTelemetryPreferenceFileSync(this.configFilePath);
      this.lastConfigVersion = pref.version;
      if (pref.enabled !== this.telemetryEnabled) this.applyTelemetryEnabled(pref.enabled);
    } catch {
      this.lastConfigVersion = null;
      this.applyTelemetryEnabled(false);
    }
  }

  getTrackingIdentity(): TrackingIdentity {
    if (!this.identity) {
      this.identity = loadOrCreateTrackingIdentity(this.configDir, this.startupUtm);
    }
    return this.identity;
  }

  getInstallationId(): string {
    return this.getTrackingIdentity().installation_id;
  }

  /** Read-only effective installation UTM (never writes tracking-identity.json). */
  getInstallUtmReadOnly(): UtmTouch | null {
    const existing = this.identity ?? readTrackingIdentitySync(this.configDir);
    if (existing) {
      return identityToUtmTouch(existing);
    }
    return this.startupUtm;
  }

  isConfigured(): boolean {
    return this.runtime.configured;
  }

  isLocked(): boolean {
    return this.runtime.locked;
  }

  isActive(): boolean {
    this.syncPreferenceFromDiskIfNeeded();
    return (
      !this.closed &&
      !this.initFailed &&
      this.runtime.configured &&
      !this.runtime.locked &&
      this.telemetryEnabled
    );
  }

  setTelemetryEnabled(enabled: boolean): void {
    // A settings update may race another writer. Revalidate before the next event.
    this.lastConfigVersion = null;
    this.applyTelemetryEnabled(enabled);
  }

  private applyTelemetryEnabled(enabled: boolean): void {
    this.telemetryEnabled = enabled;
    if (!this.telemetryEnabled && this.client) {
      try {
        this.client.destroy();
      } catch {
        // Ignore teardown failures.
      }
      this.client = null;
    }
  }

  getBrowserRuntimeConfig(): BrowserTrackingRuntimeConfig {
    if (
      !this.runtime.configured ||
      this.runtime.locked ||
      this.runtime.spmA === null ||
      !this.runtime.browserEndpoint ||
      !this.runtime.environment
    ) {
      return Object.freeze({
        enabled: false,
        locked: this.runtime.locked,
        reason: this.runtime.reason,
        tracert: null,
      });
    }
    const installUtm = this.isActive() ? this.getInstallUtmReadOnly() : null;
    return Object.freeze({
      enabled: true,
      locked: false,
      reason: null,
      tracert: Object.freeze({
        spmA: this.runtime.spmA,
        endpoint: this.runtime.browserEndpoint,
        environment: this.runtime.environment,
        appVersion: this.runtime.appVersion,
      }),
      ...(installUtm ? { installUtm } : {}),
    });
  }

  private ensureClient(): TracertNode | null {
    if (!this.isActive()) return null;
    if (this.client) return this.client;
    if (
      this.runtime.spmA === null ||
      !this.runtime.nodeEndpoint ||
      !this.runtime.environment
    ) {
      return null;
    }

    try {
      this.client = new TracertNode({
        spmA: this.runtime.spmA,
        endpoint: this.runtime.nodeEndpoint,
        environment: this.runtime.environment,
        appVersion: this.runtime.appVersion,
        sdkName: this.sdkName,
        enabled: true,
        defaultProperties: {
          product: OPENTV_PRODUCT,
        },
        beforeSend(draft) {
          return {
            ...draft,
            properties: sanitizeTrackingProperties(draft.properties),
          };
        },
        ...(this.fetchImpl ? { fetch: this.fetchImpl } : {}),
        ...(this.flushIntervalMs !== undefined || this.batchSize !== undefined
          ? {
              transport: {
                ...(this.flushIntervalMs !== undefined ? { flushIntervalMs: this.flushIntervalMs } : {}),
                ...(this.batchSize !== undefined ? { batchSize: this.batchSize } : {}),
              },
            }
          : {}),
      });
      return this.client;
    } catch {
      this.initFailed = true;
      this.client = null;
      return null;
    }
  }

  capture(
    event: string,
    properties?: Record<string, unknown>,
    ctx?: RequestTrackingContext,
  ): void {
    if (ctx?.dnt) return;
    try {
      const client = this.ensureClient();
      if (!client) return;
      const identity = this.getTrackingIdentity();
      const anonymousId = ctx?.anonymousId || identity.installation_id;
      const sessionId = ctx?.sessionId || this.processSessionId;
      const userId = ctx?.userId !== undefined ? ctx.userId : (this.getUserId?.() ?? null);
      const localFirstTouch = identityToUtmTouch(identity);
      const requestFirstTouch = sanitizeUtmTouch(ctx?.firstTouch ?? null);
      const requestUtm = sanitizeUtmTouch(ctx?.utm ?? null);
      const firstTouch =
        localFirstTouch ??
        requestFirstTouch ??
        (ctx?.utmScope === 'first_touch' ? requestUtm : null);
      const sessionUtm = ctx?.utmScope === 'first_touch' ? null : requestUtm;
      const utmProps = buildUtmEventProperties({ firstTouch, sessionUtm });
      const utmContext = buildUtmContextAttribution({ firstTouch, sessionUtm });
      const defaultSurface: TrackingSurface =
        this.sdkName === 'tracert-mcp-stdio' ? 'external_mcp' : 'server';
      const cleanedProps = sanitizeTrackingProperties({
        product: OPENTV_PRODUCT,
        surface: ctx?.surface ?? defaultSurface,
        ...utmProps,
        ...properties,
      });
      client.capture({
        event,
        identity: {
          anonymousId,
          deviceId: anonymousId,
          sessionId,
          ...(userId ? { userId } : { userId: null }),
        },
        ...(utmContext ? { context: { attribution: sanitizeTrackingProperties(utmContext) } } : {}),
        properties: cleanedProps,
      });
    } catch {
      // Telemetry must never break business logic.
    }
  }

  async flush(timeoutMs = 3000): Promise<FlushResult | null> {
    if (!this.client) return null;
    try {
      return await this.client.flush({ timeoutMs });
    } catch {
      return null;
    }
  }

  async shutdown(timeoutMs = 3000): Promise<void> {
    this.closed = true;
    const active = this.client;
    this.client = null;
    if (!active) return;
    try {
      await active.shutdown({ timeoutMs });
    } catch {
      try {
        active.destroy();
      } catch {
        // Ignore teardown failures.
      }
    }
  }
}

// Keep the event builders and their validation tables out of the desktop startup bundle.
export class OpenTvTracker extends OpenTvTrackingClient {
  trackAccountSignInFinished(input: {
    hookId?: OpenTvHookId | string;
    entryId?: string;
    entryOccurredAt?: string;
    outcome: 'success' | 'failure' | 'cancelled' | 'timeout';
    authStage?: AuthStage;
    exitCode?: number;
    durationMs: number;
    error?: unknown;
    ctx?: RequestTrackingContext;
  }): void {
    const hookId = parseOpenTvHookId(input.hookId) ?? 'settings_account_signin';
    const entryId = parseTrackingUuid(input.entryId) ?? randomUUID();
    const entryOccurredAt =
      input.entryOccurredAt && Number.isFinite(Date.parse(input.entryOccurredAt))
        ? new Date(input.entryOccurredAt).toISOString()
        : new Date().toISOString();
    this.capture(
      'account_sign_in_result',
      {
        source_product: OPENTV_PRODUCT,
        source_detail: 'opentv_studio_login',
        hook_id: hookId,
        entry_id: entryId,
        entry_occurred_at: entryOccurredAt,
        outcome: input.outcome,
        duration_ms: Math.max(0, Math.round(input.durationMs)),
        ...(input.authStage && AUTH_STAGES.includes(input.authStage) ? { auth_stage: input.authStage } : {}),
        ...(Number.isInteger(input.exitCode) ? { exit_code: input.exitCode } : {}),
        ...(input.outcome !== 'success' && input.error !== undefined
          ? { error_category: LOGIN_ERRORS.includes(input.error as LoginError) ? input.error : classifyTrackingError(input.error) }
          : {}),
      },
      input.ctx,
    );
  }

  trackWorkCreated(input: {
    workId?: string;
    source: 'blank' | 'home_prompt' | 'template' | 'link_folder' | 'import_zip' | 'remake' | 'adapt';
    kind?: string;
    templateId?: string;
    isOfficialTemplate?: boolean;
    aspectRatio?: string;
    caller?: TrackingCaller;
    ctx?: RequestTrackingContext;
  }): void {
    const workId = toTrackingWorkId(input.workId);
    const templateId = normalizeTrackingTemplateId(
      input.templateId,
      input.isOfficialTemplate ?? true,
    );
    this.capture(
      'work_created',
      {
        ...(workId ? { work_id: workId } : {}),
        source: input.source,
        caller: input.caller ?? 'ui',
        ...(input.kind ? { project_kind: input.kind } : {}),
        ...(templateId ? { template_id: templateId } : {}),
        ...(input.aspectRatio ? { aspect_ratio: input.aspectRatio } : {}),
      },
      input.ctx,
    );
  }

  trackGenerationFinished(input: {
    workId?: string;
    chatId?: string;
    turnId?: string;
    nodeType?: string;
    model?: string;
    modelProvider?: string;
    billingRoute?: TrackingBillingRoute;
    attemptNo?: number;
    caller?: TrackingCaller;
    runScope?: TrackingRunScope;
    durationMs: number;
    estimatedCostUsd?: number;
    outcome: 'success' | 'failure' | 'cancelled';
    error?: unknown;
    ctx?: RequestTrackingContext;
  }): void {
    const workId = toTrackingWorkId(input.workId);
    const provider = normalizeTrackingProvider(input.modelProvider);
    const model = normalizeTrackingModelId(input.model, input.billingRoute, input.modelProvider);
    this.capture(
      'generation_finished',
      {
        ...(workId ? { work_id: workId } : {}),
        ...(input.chatId ? { chat_id: input.chatId } : {}),
        ...(input.turnId ? { turn_id: input.turnId } : {}),
        ...(input.nodeType ? { node_type: input.nodeType } : {}),
        ...(model ? { model } : {}),
        ...(provider ? { model_provider: provider } : {}),
        ...(input.billingRoute ? { billing_route: input.billingRoute } : {}),
        ...(typeof input.attemptNo === 'number' && input.attemptNo >= 1
          ? { attempt_no: Math.round(input.attemptNo) }
          : {}),
        caller: input.caller ?? 'ui',
        run_scope: input.runScope ?? 'single_node',
        duration_ms: Math.max(0, Math.round(input.durationMs)),
        ...(typeof input.estimatedCostUsd === 'number' && Number.isFinite(input.estimatedCostUsd)
          ? { estimated_cost_usd: Number(input.estimatedCostUsd.toFixed(6)) }
          : {}),
        outcome: input.outcome,
        ...(input.outcome !== 'success' && input.error !== undefined
          ? { error_category: classifyTrackingError(input.error) }
          : {}),
      },
      input.ctx,
    );
  }

  trackWorkflowRunFinished(input: {
    workId?: string;
    chatId?: string;
    turnId?: string;
    caller?: TrackingCaller;
    totalNodes: number;
    executedNodes?: number;
    succeededNodes?: number;
    failedNodes?: number;
    cancelledNodes?: number;
    durationMs: number;
    outcome: 'success' | 'failure' | 'cancelled';
    error?: unknown;
    ctx?: RequestTrackingContext;
  }): void {
    const workId = toTrackingWorkId(input.workId);
    this.capture(
      'workflow_run_finished',
      {
        ...(workId ? { work_id: workId } : {}),
        ...(input.chatId ? { chat_id: input.chatId } : {}),
        ...(input.turnId ? { turn_id: input.turnId } : {}),
        caller: input.caller ?? 'ui',
        total_nodes: Math.max(0, Math.round(input.totalNodes)),
        ...(input.executedNodes !== undefined
          ? { executed_nodes: Math.max(0, Math.round(input.executedNodes)) }
          : {}),
        ...(input.succeededNodes !== undefined
          ? { succeeded_nodes: Math.max(0, Math.round(input.succeededNodes)) }
          : {}),
        ...(input.failedNodes !== undefined
          ? { failed_nodes: Math.max(0, Math.round(input.failedNodes)) }
          : {}),
        ...(input.cancelledNodes !== undefined
          ? { cancelled_nodes: Math.max(0, Math.round(input.cancelledNodes)) }
          : {}),
        duration_ms: Math.max(0, Math.round(input.durationMs)),
        outcome: input.outcome,
        ...(input.outcome !== 'success' && input.error !== undefined
          ? { error_category: classifyTrackingError(input.error) }
          : {}),
      },
      input.ctx,
    );
  }

  trackExportFinished(input: {
    workId?: string;
    exportKind: 'video_stitch' | 'project_zip';
    format?: 'mp4' | 'zip';
    caller?: TrackingCaller;
    durationMs: number;
    outcome: 'success' | 'failure' | 'cancelled';
    clipCount?: number;
    hasSubtitles?: boolean;
    error?: unknown;
    ctx?: RequestTrackingContext;
  }): void {
    const workId = toTrackingWorkId(input.workId);
    this.capture(
      'export_finished',
      {
        ...(workId ? { work_id: workId } : {}),
        export_kind: input.exportKind,
        format: input.format ?? (input.exportKind === 'video_stitch' ? 'mp4' : 'zip'),
        caller: input.caller ?? 'ui',
        duration_ms: Math.max(0, Math.round(input.durationMs)),
        outcome: input.outcome,
        ...(input.clipCount !== undefined ? { clip_count: input.clipCount } : {}),
        ...(input.hasSubtitles !== undefined ? { has_subtitles: input.hasSubtitles } : {}),
        ...(input.outcome !== 'success' && input.error !== undefined
          ? { error_category: classifyTrackingError(input.error) }
          : {}),
      },
      input.ctx,
    );
  }

  trackTurnFinished(input: {
    ttftMs?: number;
    workId?: string;
    chatId?: string;
    turnId?: string;
    agentId?: string;
    mode?: string;
    modelId?: string;
    modelProvider?: string;
    billingRoute?: TrackingBillingRoute;
    toolCallCount?: number;
    toolFailureCount?: number;
    attachmentCount?: number;
    isWorkModified?: boolean;
    hadChoiceCard?: boolean;
    hadApprovalCard?: boolean;
    durationMs: number;
    outcome: 'success' | 'failure' | 'cancelled';
    error?: unknown;
    ctx?: RequestTrackingContext;
  }): void {
    const workId = toTrackingWorkId(input.workId);
    const modelId = normalizeTrackingModelId(input.modelId, input.billingRoute, input.modelProvider);
    this.capture(
      'turn_finished',
      {
        ...(workId ? { work_id: workId } : {}),
        ...(input.chatId ? { chat_id: input.chatId } : {}),
        ...(input.turnId ? { turn_id: input.turnId } : {}),
        agent_id: input.agentId || 'opentv-native',
        ...(input.ttftMs !== undefined ? { ttft_ms: input.ttftMs } : {}),
        ...(input.mode ? { agent_mode: input.mode } : {}),
        ...(modelId ? { model_id: modelId } : {}),
        ...(input.billingRoute ? { billing_route: input.billingRoute } : {}),
        ...(input.toolCallCount !== undefined
          ? { tool_call_count: Math.max(0, Math.round(input.toolCallCount)) }
          : {}),
        ...(input.toolFailureCount !== undefined
          ? { tool_failure_count: Math.max(0, Math.round(input.toolFailureCount)) }
          : {}),
        ...(input.attachmentCount !== undefined
          ? { attachment_count: Math.max(0, Math.round(input.attachmentCount)) }
          : {}),
        ...(input.isWorkModified !== undefined ? { is_work_modified: input.isWorkModified } : {}),
        ...(input.hadChoiceCard !== undefined ? { had_choice_card: input.hadChoiceCard } : {}),
        ...(input.hadApprovalCard !== undefined ? { had_approval_card: input.hadApprovalCard } : {}),
        duration_ms: Math.max(0, Math.round(input.durationMs)),
        outcome: input.outcome,
        ...(input.outcome !== 'success' && input.error !== undefined
          ? { error_category: classifyTrackingError(input.error) }
          : {}),
      },
      input.ctx,
    );
  }

  trackFeedbackSubmitted(input: {
    submissionId?: string;
    feedbackId: string;
    feedbackScene?: 'turn';
    action: 'rate' | 'update';
    rating: 'positive' | 'negative';
    reasonTags?: readonly unknown[];
    hasNote: boolean;
    workId?: string;
    chatId?: string;
    turnId?: string;
    ctx?: RequestTrackingContext;
  }): void {
    const workId = toTrackingWorkId(input.workId);
    const safeReasons = normalizeFeedbackReasons(input.reasonTags);
    this.capture(
      'feedback_submitted',
      {
        submission_id: parseTrackingUuid(input.submissionId) ?? randomUUID(),
        feedback_id: input.feedbackId,
        feedback_scene: input.feedbackScene ?? 'turn',
        action: input.action,
        rating: input.rating,
        ...(safeReasons.length > 0 ? { reason_tags: safeReasons } : {}),
        has_note: Boolean(input.hasNote),
        ...(workId ? { work_id: workId } : {}),
        ...(input.chatId ? { chat_id: input.chatId } : {}),
        ...(input.turnId ? { turn_id: input.turnId } : {}),
      },
      input.ctx,
    );
  }

  trackToolCallFinished(input: {
    toolName: string;
    transport: 'http' | 'stdio';
    durationMs: number;
    outcome: 'success' | 'failure';
    error?: unknown;
    ctx?: RequestTrackingContext;
  }): void {
    this.capture(
      'tool_call_finished',
      {
        tool_name: input.toolName,
        transport: input.transport,
        duration_ms: Math.max(0, Math.round(input.durationMs)),
        outcome: input.outcome,
        ...(input.outcome !== 'success' && input.error !== undefined
          ? { error_category: classifyTrackingError(input.error) }
          : {}),
      },
      {
        ...input.ctx,
        surface: input.ctx?.surface ?? 'external_mcp',
      },
    );
  }
}
