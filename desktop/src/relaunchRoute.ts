import { readFileSync, writeFileSync, unlinkSync } from 'node:fs';
import path from 'node:path';

function canvasPath(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 2048 || !/^\/projects\/[^/?#\\]+\/canvas(?:\/[^/?#\\]+)?$/.test(value)) return false;
  return value.split('/').every(part => !/^(?:\.|\.\.)$|[/\\\x00-\x1f]/.test(decodeURIComponent(part)));
}

// Only the successful update's first launch may consume this local route.
// Never persist the sidecar origin, query parameters or fragments.
export function saveRelaunchRoute(profile: string, target: string, pathname: string) {
  try {
    if (canvasPath(pathname)) writeFileSync(path.join(profile, 'relaunch-route.json'),
      JSON.stringify({ target, pathname }), { mode: 0o600, flag: 'wx' });
  } catch {
    // fail-open: a read-only profile must not prevent installation.
    return false;
  }
  return true;
}

export function consumeRelaunchRoute(profile: string, version: string) {
  const file = path.join(profile, 'relaunch-route.json');
  try {
    const data = readFileSync(file, 'utf8');
    unlinkSync(file);
    const { target, pathname } = JSON.parse(data);
    if (target === version && canvasPath(pathname)) return pathname;
  } catch {
    // fail-open: missing or malformed local state opens the usual home page.
    return undefined;
  }
}

export interface DesktopOpenTarget {
  projectId?: string;
  canvasId?: string;
  view?: string;
}

export function parseOpenTargetArgs(argv: readonly string[]): DesktopOpenTarget | null {
  let projectId: string | undefined;
  let canvasId: string | undefined;
  let view: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === '--open-project' && argv[i + 1]) {
      projectId = argv[++i];
    } else if (token?.startsWith('--open-project=')) {
      projectId = token.slice('--open-project='.length);
    } else if (token === '--open-canvas' && argv[i + 1]) {
      canvasId = argv[++i];
    } else if (token?.startsWith('--open-canvas=')) {
      canvasId = token.slice('--open-canvas='.length);
    } else if (token === '--open-view' && argv[i + 1]) {
      view = argv[++i];
    } else if (token?.startsWith('--open-view=')) {
      view = token.slice('--open-view='.length);
    }
  }
  if (!projectId && !view) return null;
  return {
    ...(projectId ? { projectId } : {}),
    ...(canvasId ? { canvasId } : {}),
    ...(view ? { view } : {}),
  };
}

export function desktopTargetRoute(target: DesktopOpenTarget): string {
  if (target.projectId) {
    const base = `/projects/${encodeURIComponent(target.projectId)}/canvas`;
    return target.canvasId ? `${base}/${encodeURIComponent(target.canvasId)}` : base;
  }
  const viewPaths: Record<string, string> = {
    home: '/',
    projects: '/projects',
    assets: '/assets',
    plugins: '/plugins',
    featured: '/featured',
    settings: '/settings/providers',
    canvas: '/',
  };
  return target.view && Object.hasOwn(viewPaths, target.view) ? viewPaths[target.view] : '/';
}
