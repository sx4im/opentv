import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { detach, json, readRuntime, installationDirectory, until, verifyInstalledWindow } from './lifecycle.mjs';
import { fileURLToPath } from 'node:url';
import { launchPackaged } from './launch.mjs';
import security from '../scripts/security.cjs';
import { alive, candidate, launchOptions, version } from './fixture.mjs';
import { windowTool } from './window.mjs';

export const desktop = fileURLToPath(new URL('../', import.meta.url));
export const win = process.platform === 'win32';
export const reports = resolve(process.env.OPENTV_E2E_REPORTS || join(desktop, '../.e2e-artifacts/desktop'));
export async function installation(installer, legacy = false) {
  assert.ok(win || process.platform === 'darwin');
  assert.equal(process.env.OPENTV_DISPOSABLE_USER, '1', 'Use an empty, disposable OS account');
  await mkdir(reports, { recursive: true });
  const work = await installationDirectory();
  const root = join(work, '安装 测试', legacy ? 'OpenTV.app' : win ? 'OpenTV' : 'OpenDesign TV.app');
  const executable = win ? join(root, 'OpenTV.exe') : join(root, 'Contents/MacOS/OpenTV');
  function windows(action, pid, packagePath = installer) {
    execFileSync('pwsh', ['-NoProfile', '-File', join(desktop, 'e2e/windows.ps1'), action,
      '-Root', root, '-Report', reports, '-Installer', packagePath, ...(pid ? ['-Sidecar', String(pid)] : [])],
    { stdio: action === 'VerifyUpdate' ? 'pipe' : 'inherit', timeout: 180_000 });
  }
  async function install(overwrite = false) {
    await mkdir(dirname(root), { recursive: true });
    if (win) {
      if (!overwrite) windows('Preflight');
      windows(overwrite ? 'Overwrite' : 'Install');
    } else {
      const mount = join(work, 'mount');
      execFileSync('hdiutil', ['attach', '-readonly', '-nobrowse', '-mountpoint', mount, installer]);
      try {
        if (overwrite) await rm(root, { recursive: true });
        execFileSync('ditto', [join(mount, 'OpenDesign TV.app'), root]);
      } finally {
        await detach(mount);
      }
    }
    assert.ok(existsSync(executable));
  }
  async function remove() {
    if (win) windows('Uninstall');
    else await rm(root, { recursive: true });
    assert.ok(!existsSync(root));
  }
  return { work, root, executable, windows, install, remove };
}

export async function seedProject(origin) {
  async function save(path, method, data) {
    const result = await fetch(origin + '/api/projects' + path, {
      method, headers: { Origin: origin, 'Content-Type': 'application/json' },
      body: JSON.stringify(data), signal: AbortSignal.timeout(15_000),
    });
    assert.ok(result.ok, method + ' returned ' + result.status);
    return result.json();
  }
  const { project } = await save('', 'POST', { name: 'Install lifecycle' });
  const { canvas } = await save('/' + project.id + '/canvases/' + project.activeCanvasId, 'PUT',
    { name: '编辑 last save', viewport: { x: 10, y: 20, zoom: 1.2 } });
  assert.equal(canvas.name, '编辑 last save');
  return { project, canvas };
}

export async function verifyProject({ project, canvas }, config, origin) {
  const saved = origin
    ? (await (await fetch(origin + '/api/projects/' + project.id, { signal: AbortSignal.timeout(5000) })).json()).activeCanvas
    : await json(join(project.rootDir, 'canvases', canvas.id + '.canvas.json'));
  assert.equal(saved.id, canvas.id);
  assert.equal(saved.name, canvas.name);
  assert.deepEqual(saved.viewport, canvas.viewport);
  assert.equal((await json(config)).settings.locale, 'en-US');
}

async function smoke(installer) {
  const target = await installation(installer);
  const { work, executable, install, remove } = target;
  const options = launchOptions(executable, join(work, 'profile'));
  const { env } = options;
  const config = candidate ? join(env.OPENTV_HOME, 'desktop-candidate/test/config.json') : env.OPENTV_CONFIG_PATH;
  for (const dir of [dirname(config), env.APPDATA, env.LOCALAPPDATA]) await mkdir(dir, { recursive: true });
  await writeFile(config, JSON.stringify({ settings: { locale: 'en-US', telemetryEnabled: false } }));
  let seed;
  async function launch(overwriteRunning = false) {
    const { child, page, close } = await launchPackaged(options);
    try {
      await verifyInstalledWindow(page, {
        version, projectsDir: env.OPENTV_PROJECTS_DIR,
        windows: win ? target.windows : undefined, isPublic: process.argv.includes('--public'),
      });
      const origin = new URL(page.url()).origin;
      seed ??= await seedProject(origin);
      await verifyProject(seed, config, origin);
      if (overwriteRunning) {
        const { pid } = await readRuntime(env.OPENTV_RUNTIME_PATH, origin);
        await install(true);
        await until(() => assert.ok(!alive(pid) && child.exitCode !== null));
      }
    } finally {
      await close();
    }
  }
  try {
    // Compile the macOS window helper once and share it with the Playwright run.
    if (!win) {
      const started = Date.now();
      await windowTool();
      console.log('Window helper ready in ' + (Date.now() - started) + ' ms');
    }
    await install();
    if (!process.argv.includes('--public')) {
      await security.verify(win ? executable : target.root);
      if (win) target.windows('Rollback');
    }
    await launch();
    await install(true);
    await launch(win);
    if (win) await launch();
    // The public baseline can predate current menu and dialog labels.
    const filter = process.argv.includes('--public') ? ['packaged.spec.mjs'] : [];
    execFileSync(process.execPath, ['node_modules/@playwright/test/cli.js', 'test', '-c', 'e2e/playwright.config.ts', ...filter], {
      cwd: desktop, stdio: 'inherit', env: { ...process.env, OPENTV_E2E_EXE: executable, OPENTV_E2E_REPORTS: reports },
    });
  } finally {
    if (existsSync(executable)) await remove();
    if (seed) await verifyProject(seed, config);
    if (!existsSync(target.root)) await rm(work, { recursive: true, force: true });
  }
}

if (import.meta.main) await smoke(resolve(process.argv[2]));
