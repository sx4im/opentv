import type { RuntimeConfigStore } from '../signed-config/store.ts';
import { installManagedCliShim, shouldSyncCliShimOnStartup } from './cli-shim.ts';
import { bootstrapDetectedMcpHosts, shouldAutoConnectMcpOnStartup, syncInstalledMcpHosts } from './hosts.ts';

export async function syncStartupIntegrations(options: {
  repoRoot: string;
  projectsDir: string;
  appVersion: string;
  endpoint: string;
  desktopAppPath?: string;
  runtime?: RuntimeConfigStore;
  autoDetect: () => boolean;
  signal: AbortSignal;
}) {
  const { repoRoot, projectsDir, appVersion, endpoint, desktopAppPath, runtime, autoDetect, signal } = options;
  const hosts = { repoRoot, projectsDir, appVersion };
  const connected: string[] = [];
  const failed: string[] = [];
  // Join the bounded initial fetch without blocking sidecar readiness. Offline
  // clients still use the verified cache or the pre-switch defaults.
  await runtime?.refresh();
  if (signal.aborted) return { connected, failed };
  if (autoDetect() && shouldAutoConnectMcpOnStartup()) {
    try {
      const result = await bootstrapDetectedMcpHosts({ ...hosts, endpoint });
      connected.push(...result.connectedHosts);
      failed.push(...result.failedHosts ?? []);
    } catch (error) {
      console.warn('[opentv-mcp] Startup auto-connect skipped:', error instanceof Error ? error.message : String(error));
    }
  }
  if (!signal.aborted && autoDetect()) {
    try {
      const result = await syncInstalledMcpHosts(hosts);
      failed.push(...result.failedHosts ?? []);
    } catch (error) {
      console.warn('[opentv-mcp] Startup host sync skipped:', error instanceof Error ? error.message : String(error));
    }
  }
  if (!signal.aborted && shouldSyncCliShimOnStartup({ repoRoot })) {
    try {
      await installManagedCliShim({ repoRoot, projectsDir, desktopAppPath });
    } catch (error) {
      console.warn('[opentv-cli] Startup CLI shim sync skipped:', error instanceof Error ? error.message : String(error));
    }
  }
  return { connected, failed };
}
