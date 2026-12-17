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
