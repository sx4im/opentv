import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

export const json = async file => JSON.parse(await readFile(file, 'utf8'));
export async function until(check, timeout = 90_000) {
  const deadline = Date.now() + timeout;
  for (;;) {
    try { return await check(); }
    catch (error) {
      if (Date.now() >= deadline) throw error;
      await sleep(500);
    }
  }
}

export function readRuntime(file, origin) {
  return until(async () => {
    const current = await json(file);
    assert.equal(current.origin, origin);
    assert.equal(current.managedBy, 'desktop-sidecar');
    assert.ok(Number.isInteger(current.pid) && current.pid > 0);
    return current;
  }, 15_000);
}

export async function verifyInstalledWindow(page, { version, projectsDir, windows, isPublic }) {
  await page.getByTestId('home-view').waitFor();
  const info = await page.evaluate(() => window.__OPENTV_DESKTOP__.getAppInfo());
  assert.equal(info.appVersion, version);
  assert.equal(info.projectsDir, projectsDir);
  // Installed clients expose Chromium only. The driver checks the exact
  // executable and arguments in HKCU and rejects a stale HKLM handler.
  if (windows && !isPublic) windows('VerifyProtocol');
}

export async function tempDirectory(prefix, parent = tmpdir()) {
  // Node resolves symlinks in the packaged server path (e.g. macOS /var).
  return mkdtemp(join(await realpath(parent), prefix));
}

// The signed updater intentionally refuses a Mac app launched from tmpdir.
// The caller enforces a disposable OS account before creating this workspace.
export async function installationDirectory(platform = process.platform, home = homedir()) {
  if (platform !== 'darwin') return tempDirectory('otv-');
  const apps = join(home, 'Applications');
  await mkdir(apps, { recursive: true });
  return tempDirectory('otv-', apps);
}

export function mediaEnv(home, platform = process.platform, env = process.env) {
  const result = { HOME: home, PATH: '' };
  if (platform === 'win32') {
    for (const key of ['SystemRoot', 'WINDIR', 'TEMP', 'TMP']) {
      if (env[key]) result[key] = env[key];
    }
  }
  return result;
}

export async function detach(mount, run = execFileSync, pause = sleep) {
  for (let i = 0; i < 3; i++) {
    try { return run('hdiutil', ['detach', mount], { timeout: 15_000 }); }
    catch { await pause(500); }
  }
  return run('hdiutil', ['detach', '-force', mount], { timeout: 15_000 });
}

export function checkMacUser(home, run = spawnSync) {
  assert.ok(!existsSync(join(home, 'Library/Application Support/OpenTV')), 'Existing OpenTV user data');
  const result = run('pgrep', ['-x', 'OpenTV']);
  if (result.error) throw result.error;
  assert.equal(result.status, 1, 'Expected no running OpenTV process');
}
