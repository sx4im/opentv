import type { RuntimeConfig } from '../../shared/runtime-config.ts';
import { sidecarArchive } from './diagnostics.ts';
import type { DesktopLogger } from './logger.ts';
import { attachSecretBridge, forwardLogs, type DesktopStorage } from './secret-bridge.ts';
import { killSidecarTree, watchSidecarGroups } from './sidecar-process.ts';
import { macHelperNames } from '../../shared/mac-helpers.ts';
import { API_ENV, desktopEnvironment } from '../../shared/api-environment.ts';
import { resolveIsolatedDesktopHome } from '../../server/config-path.ts';
import { checkServerHealth, sidecarNetworkEnv, type ResolveProxy } from './sidecar-network.ts';
import { spawn, type ChildProcess } from 'node:child_process';
import { access } from 'node:fs/promises';
import { prewarmAppImage } from './prewarm.ts';
import { readSidecarRss, waitForSidecar } from './sidecar-ipc.ts';
import { asyncToolchainDirs } from '../../server/toolchain.ts';
import { existsSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { DEFAULT_OPENTV_PORT } from '../../shared/ports.ts';

const HEALTH_POLL_INTERVALS_MS = [40, 80, 120, 180, 250] as const;
export const DEFAULT_SIDECAR_PORT = DEFAULT_OPENTV_PORT;

export function resolveSidecarRuntimeBinary(options: {
  platform?: NodeJS.Platform;
  execPath?: string;
  env?: NodeJS.ProcessEnv;
  exists?: (candidate: string) => boolean;
} = {}): string {
  const env = options.env ?? process.env;
  const override = env.OPENTV_NODE_BINARY?.trim();
  if (override) return override;

  const platform = options.platform ?? process.platform;
  const execPath = options.execPath ?? process.execPath;
  const exists = options.exists ?? existsSync;

  // On macOS, running the main .app binary with ELECTRON_RUN_AS_NODE=1 spawns
  // a second Dock icon; prefer the Helper.app binary if present.
  if (platform === 'darwin') {
    const normalized = path.resolve(execPath);
    const macOsDir = path.dirname(normalized);
    if (path.basename(macOsDir) === 'MacOS') {
      const appName = path.basename(normalized);
      const frameworksDir = path.resolve(macOsDir, '..', 'Frameworks');
      for (const helper of macHelperNames(appName)) {
        const candidate = path.join(frameworksDir, `${helper}.app`, 'Contents', 'MacOS', helper);
        if (exists(candidate)) {
          return candidate;
        }
      }
    }
  }

  return execPath;
}

export async function augmentDesktopPath(
  basePath = process.env.PATH || '',
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string> {
  const delimiter = platform === 'win32' ? ';' : path.delimiter;
  const candidates = await asyncToolchainDirs(env, platform);
  const available = await Promise.all(candidates.map(dir => access(dir).then(() => true, () => false)));
  const existing = basePath.split(delimiter).filter(Boolean);
  const seen = new Set(existing.map(dir => (platform === 'win32' ? dir.toLowerCase() : dir)));
  const merged = [...existing];
  for (const [i, dir] of candidates.entries()) {
    const key = platform === 'win32' ? dir.toLowerCase() : dir;
    if (available[i] && !seen.has(key)) {
      seen.add(key);
      merged.push(dir);
    }
  }
  return merged.join(delimiter);
}

async function tryBindPort(port: number, host: string): Promise<boolean> {
  return await new Promise<boolean>((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.once('error', (err: NodeJS.ErrnoException) => {
      if (err.code === 'EADDRINUSE' || err.code === 'EACCES') {
        resolve(false);
        return;
      }
      reject(err);
    });
    server.listen(port, host, () => {
      server.close(err => (err ? reject(err) : resolve(true)));
    });
  });
}

export async function resolvePreferredPort(
  host = '127.0.0.1',
  preferredPort = DEFAULT_SIDECAR_PORT,
): Promise<{ port: number; usedPreferred: boolean }> {
  if (Number.isInteger(preferredPort) && preferredPort > 0 && preferredPort <= 65535) {
    const available = await tryBindPort(preferredPort, host);
    if (available) {
      return { port: preferredPort, usedPreferred: true };
    }
  }
  const fallback = await findFreePort(host);
  return { port: fallback, usedPreferred: false };
}

export async function findFreePort(host = '127.0.0.1'): Promise<number> {
  return await new Promise<number>((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on('error', reject);
    server.listen(0, host, () => {
      const address = server.address();
      if (!address || typeof address === 'string') {
        server.close(() => reject(new Error('Could not bind an ephemeral localhost port')));
        return;
      }
      const { port } = address;
      server.close(err => (err ? reject(err) : resolve(port)));
    });
  });
}

// An external development API has no parent IPC channel.
async function waitForDevServer(origin: string, signal?: AbortSignal) {
  const timeoutMs = 45_000;
  const deadline = Date.now() + timeoutMs;
  let attempt = 0;
  while (Date.now() < deadline) {
    signal?.throwIfAborted();
    if (await checkServerHealth(origin)) return;
    const waitMs = HEALTH_POLL_INTERVALS_MS[Math.min(attempt, HEALTH_POLL_INTERVALS_MS.length - 1)]!;
    attempt += 1;
    await new Promise(resolve => setTimeout(resolve, waitMs));
  }

  throw new Error(`OpenDesign TV backend did not become ready within ${Math.round(timeoutMs / 1000)}s.`);
}

interface SidecarDiagnostics {
  logger: DesktopLogger;
  ready: () => void;
  message: (message: unknown) => void;
  exited: (code: number | null, signal: NodeJS.Signals | null) => void;
}

export interface FocusStudioMessage {
  studioUrl?: string;
  projectId?: string;
  canvasId?: string;
  view?: string;
  activeClients?: number;
}

function resolveDesktopAppBundlePath(
  execPath = process.execPath,
  platform: NodeJS.Platform = process.platform,
  packaged = false,
): string | undefined {
  if (!packaged) return undefined;
  if (platform === 'darwin') {
    const normalized = path.resolve(execPath).replaceAll('\\', '/');
    const marker = '.app/Contents/MacOS/';
    const idx = normalized.indexOf(marker);
    if (idx !== -1) return normalized.slice(0, idx + 4);
  }
  return path.resolve(execPath);
}

export class DesktopSidecarManager {
  private readonly diagnostics?: SidecarDiagnostics;
  private readonly storage?: DesktopStorage;
  readonly appRoot: string;
  readonly packaged: boolean;
  readonly projectsDir: string;
  readonly preferredPort: number;
  readonly appVersion?: string;
  readonly isPackaged: boolean;
  runtimeConfig?: RuntimeConfig;
  private readonly onRuntimeConfig?: (config: RuntimeConfig) => void;
  private readonly onFocusStudio?: (payload: FocusStudioMessage) => void;
  private readonly cacheDir?: string;
  private readonly onSpawn?: () => void;
  private readonly extraCa?: string;
  private readonly resolveProxy?: ResolveProxy;
  private child: ChildProcess | null = null;
  private stopping = false;
  onUnexpectedExit?: () => void;
  private stopTask?: Promise<void>;
  private lastPort?: number;
  private _origin = '';
  private _appUrl = '';

  archive(client?: unknown) {
    return sidecarArchive(this.child, client);
  }

  constructor(options: {
    cacheDir?: string;
    onSpawn?: () => void;
    diagnostics?: SidecarDiagnostics;
    storage?: DesktopStorage;
    extraCa?: string;
    resolveProxy?: ResolveProxy;
    appRoot: string;
    packaged?: boolean;
    projectsDir: string;
    preferredPort?: number;
    appVersion?: string;
    isPackaged?: boolean;
    onRuntimeConfig?: (config: RuntimeConfig) => void;
    onFocusStudio?: (payload: FocusStudioMessage) => void;
  }) {
    this.cacheDir = options.cacheDir;
    this.onSpawn = options.onSpawn;
    this.diagnostics = options.diagnostics;
    this.storage = options.storage;
    this.extraCa = options.extraCa;
    this.resolveProxy = options.resolveProxy;
    this.appRoot = options.appRoot;
    this.packaged = Boolean(options.packaged);
    this.projectsDir = options.projectsDir;
    this.appVersion = options.appVersion?.trim() || undefined;
    this.isPackaged = options.isPackaged ?? true;
    this.onFocusStudio = options.onFocusStudio;
    this.onRuntimeConfig = options.onRuntimeConfig;
    const envPort = Number.parseInt(process.env.OPENTV_PORT || process.env.PORT || '', 10);
    this.preferredPort =
      options.preferredPort ??
      (Number.isInteger(envPort) && envPort > 0 && envPort <= 65535
        ? envPort
        // Leave the conventional MCP port to the stable profile, even if the
        // candidate starts first or both apps probe for a port at once.
        : (desktopEnvironment?.candidate || desktopEnvironment?.testChannel) ? 0 : DEFAULT_SIDECAR_PORT);
  }

  get origin(): string {
    return this._origin;
  }

  get appUrl(): string {
    return this._appUrl;
  }

  readRss() {
    return readSidecarRss(this.child);
  }

  isRunning(): boolean {
    return Boolean(this.child && this.child.exitCode === null && this.child.signalCode === null && !this.stopping);
  }

  async healthy() {
    return this.isRunning() && checkServerHealth(this.origin, this.child?.pid);
  }

  async ensureStarted(): Promise<{ appUrl: string; apiOrigin: string; managed: boolean }> {
    return await this.start();
  }

  async start(signal?: AbortSignal): Promise<{ appUrl: string; apiOrigin: string; managed: boolean }> {
    signal?.throwIfAborted();
    // Reopening a window or refocusing the studio must reuse the running child.
    if (this.isRunning() && this._appUrl && this._origin) {
      return { appUrl: this._appUrl, apiOrigin: this._origin, managed: true };
    }
    if (this.stopTask || this.child) await this.stop();
    signal?.throwIfAborted();
    this.stopping = false;
    const devUrl = process.env.OPENTV_DESKTOP_DEV_URL?.trim();
    const devApi = process.env.OPENTV_DESKTOP_API_URL?.trim();
    if (!this.packaged && !desktopEnvironment?.candidate && devUrl && devApi) {
      this._appUrl = devUrl;
      this._origin = devApi;
      await waitForDevServer(devApi, signal);
      return { appUrl: devUrl, apiOrigin: devApi, managed: false };
    }

    const compiled = path.join(this.appRoot, 'server', 'index.mjs');
    const serverEntry = existsSync(compiled) ? compiled : path.join(this.appRoot, 'server', 'index.ts');
    if (!existsSync(serverEntry)) {
      throw new Error(`OpenDesign TV server entry not found at ${serverEntry}`);
    }

    const [{ port }, desktopPath, networkEnv] = await Promise.all([
      resolvePreferredPort('127.0.0.1', this.lastPort ?? this.preferredPort),
      process.env.PATH === '' ? '' : augmentDesktopPath(),
      sidecarNetworkEnv({ ...process.env, OPENTV_EXTRA_CA_CERTS: this.extraCa }, this.resolveProxy),
      this.packaged && prewarmAppImage(this.appRoot),
    ]);
    if (signal?.aborted || this.stopping) throw new Error('Sidecar startup cancelled');
    const origin = `http://127.0.0.1:${port}`;
    this._origin = origin;
    this._appUrl = origin;

    const installMarkerCandidates = [
      path.join(this.appRoot, 'shared', 'install-attribution.json'),
      path.join(path.dirname(this.appRoot), 'install-attribution.json'),
    ];
    const discoveredInstallMarker =
      !process.env.OPENTV_INSTALL_ATTRIBUTION_FILE?.trim()
        ? installMarkerCandidates.find((candidate) => existsSync(candidate))
        : undefined;
    const isTranslocated =
      process.platform === 'darwin' &&
      (process.execPath.includes('/AppTranslocation/') ||
        this.appRoot.includes('/AppTranslocation/'));

    const desktopAppPath = resolveDesktopAppBundlePath(process.execPath, process.platform, this.isPackaged);
    const env: NodeJS.ProcessEnv = {
      ...networkEnv,
      PATH: desktopPath,
      ...(this.cacheDir && !isTranslocated ? { NODE_COMPILE_CACHE: this.cacheDir } : {}),
      ELECTRON_RUN_AS_NODE: '1',
      PORT: String(port),
      OPENTV_PORT: String(port),
      HOST: '127.0.0.1',
      OPENTV_PROJECTS_DIR: this.projectsDir,
      OPENTV_API_ENV: API_ENV,
      ...(API_ENV === 'test' && process.env.OPENTV_PRISM_ENV !== 'off' ? { OPENTV_PRISM_ENV: 'dev' } : {}),
      ...(desktopEnvironment?.candidate ? {
        AMR_HOME: desktopEnvironment.candidate.velaHome,
        OPENTV_CONFIG_PATH: path.join(desktopEnvironment.candidate.home, 'config.json'),
      } : resolveIsolatedDesktopHome(desktopEnvironment) ? {
        OPENTV_CONFIG_PATH: path.join(resolveIsolatedDesktopHome(desktopEnvironment)!, 'config.json'),
      } : {}),
      OPENTV_DESKTOP_APP: '1',
      OPENTV_SAFE_STORAGE: this.storage ? '1' : undefined,
      OPENTV_DESKTOP_PACKAGED: this.packaged ? '1' : '0',
      ...(desktopAppPath ? { OPENTV_DESKTOP_APP_PATH: desktopAppPath } : {}),
      OPENTV_WRITE_RUNTIME_STATE: '1',
      OPENTV_PARENT_PID: String(process.pid),
      ...(discoveredInstallMarker
        ? { OPENTV_INSTALL_ATTRIBUTION_FILE: discoveredInstallMarker }
        : {}),
      ...(this.appVersion ? { OPENTV_APP_VERSION: this.appVersion } : {}),
      ...(isTranslocated ? { OPENTV_APP_TRANSLOCATED: '1' } : {}),
      ...(!this.isPackaged && !process.env.OPENTV_TRACERT_ENV?.trim() ? { OPENTV_DEV_MODE: '1' } : {}),
    };

    const nodeBin = resolveSidecarRuntimeBinary({ env });
    const args = serverEntry === compiled ? [compiled] : ['--experimental-strip-types', serverEntry];
    const child = spawn(nodeBin, args, {
      cwd: this.appRoot,
      env,
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      detached: process.platform !== 'win32',
      windowsHide: true,
    });
    watchSidecarGroups(child);
    this.child = child;
    this.onSpawn?.();

    if (this.storage) attachSecretBridge(child, this.storage);
    if (!this.packaged) {
      if (child.stdout) forwardLogs(child.stdout, '[opentv-sidecar] ');
      if (child.stderr) forwardLogs(child.stderr, '[opentv-sidecar:err] ');
    }
    const log = this.diagnostics?.logger;
    log?.log('sidecar', 'info', 'spawn');
    child.stdout?.on('data', chunk => log?.output('sidecar', 'info', chunk.toString('utf8')));
    child.stderr?.on('data', chunk => log?.output('sidecar', 'warn', chunk.toString('utf8')));
    child.on('message', (msg: unknown) => {
      if (this.child !== child || this.stopping) return;
      if (this.packaged && msg && typeof msg === 'object' && 'type' in msg && msg.type === 'opentv:runtime-config' && 'config' in msg) {
        this.runtimeConfig = msg.config as RuntimeConfig;
        this.onRuntimeConfig?.(this.runtimeConfig);
      }
      // Keep the credential bridge and archive replies out of diagnostic events.
      if (msg === 'opentv:consent-changed' || (msg && typeof msg === 'object' && 'type' in msg &&
          (msg.type === 'fault' || msg.type === 'diagnostic'))) this.diagnostics?.message(msg);
      if (
        msg &&
        typeof msg === 'object' &&
        (msg as { type?: unknown }).type === 'opentv:focus-studio'
      ) {
        const payload = msg as FocusStudioMessage;
        this.onFocusStudio?.(payload);
      }
    });

    let spawnError: Error | undefined;
    child.on('error', error => {
      spawnError = error;
      if (this.child === child && !child.pid) this.child = null;
    });
    let ready = false;
    child.once('exit', (code, signal) => {
      if (this.child !== child) return;
      this.child = null;
      log?.log('sidecar', 'info', 'exit', { code, signal, stopping: this.stopping });
      if (this.stopping) return;
      this.diagnostics?.exited(code, signal);
      if (ready) this.onUnexpectedExit?.();
    });

    try {
      await waitForSidecar(child, origin, this.packaged ? 90_000 : 45_000, signal);
      if (this.child !== child || !this.isRunning()) throw new Error('Sidecar startup cancelled');
      this.lastPort = port;
      ready = true;
      this.diagnostics?.ready();
    } catch (error) {
      await this.stop();
      throw spawnError ?? error;
    }

    return { appUrl: origin, apiOrigin: origin, managed: true };
  }

  refreshProjects(): void {
    if (!this.stopping && this.child?.connected) this.child.send('opentv:refresh-projects', () => {});
  }

  async stop(timeoutMs = 3_500): Promise<void> {
    this.stopping = true;
    if (this.stopTask) return this.stopTask;
    this.stopTask = this.stopChild(timeoutMs).finally(() => { this.stopTask = undefined; });
    return this.stopTask;
  }

  private async stopChild(timeoutMs: number) {
    const child = this.child;
    if (!child || child.exitCode !== null || child.signalCode != null) {
      this.child = null;
      return;
    }
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      let killTimer: ReturnType<typeof setTimeout> | undefined;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(killTimer);
        if (this.child === child) this.child = null;
        resolve();
      };
      child.once('exit', done);
      // Windows SIGTERM terminates immediately. Ask the server to flush
      // its state first, keeping the existing deadline for a stuck child.
      const terminate = () => {
        if (settled) return;
        try {
          if (process.platform === 'win32' && child.pid) killSidecarTree(child);
          else child.kill('SIGTERM');
        } catch {
          // The process may already be exiting.
        }
      };
      if (child.connected) {
        try {
          child.send('opentv:shutdown', error => { if (error) terminate(); });
        } catch {
          terminate();
        }
      } else {
        terminate();
      }
      killTimer = setTimeout(() => {
        try {
          killSidecarTree(child);
        } catch {
          // Process already exited.
        }
        if (!settled) killTimer = setTimeout(() => {
          if (child.exitCode !== null || child.signalCode != null) return done();
          child.removeListener('exit', done);
          reject(new Error('Sidecar did not exit after SIGKILL'));
        }, 1_500);
      }, timeoutMs);
    });
  }
}
