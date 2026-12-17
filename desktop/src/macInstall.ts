import { once } from 'node:events';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { access, constants } from 'node:fs/promises';
import path from 'node:path/posix';

export type MacLocation = 'applications' | 'volume' | 'translocated' | 'outside' | 'read_only';

export async function macInstallEligibility(
  executable: string, inApplications: () => boolean, check = access,
): Promise<MacLocation> {
  const bundle = path.resolve(executable, '../../..');
  if (bundle.includes('/AppTranslocation/')) return 'translocated';
  if (bundle.startsWith('/Volumes/')) return 'volume';
  try {
    if (!inApplications()) return 'outside';
    // ShipIt must be able to replace the bundle in its parent. access(2)
    // checks ACLs and read-only mounts without creating a probe file.
    await check(path.dirname(bundle), constants.W_OK | constants.X_OK);
    await check(bundle, constants.W_OK | constants.X_OK);
    return 'applications';
  } catch {
    return 'read_only';
  }
}

export async function hasDeveloperId(): Promise<boolean> {
  // Squirrel.Mac needs a real signature. Ad-hoc arm64 signatures do not count.
  const bundle = path.resolve(process.execPath, '../../..');
  const requirement = 'anchor apple generic and certificate leaf[field.1.2.840.113635.100.6.1.13] exists';
  try {
    await promisify(execFile)('/usr/bin/codesign', [
      '--verify', '--strict', '-R=' + requirement, bundle,
    ], { timeout: 15000 });
    return true;
  } catch {
    // fail-open: keep the app running with automatic installation disabled.
    return false;
  }
}

export async function verifyMacUpdate(native: NodeJS.EventEmitter & { checkForUpdates?: () => void }) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 120_000);
  try {
    const { signal } = controller;
    const outcome = Promise.race([
      once(native, 'update-downloaded', { signal }).then(() => true),
      once(native, 'update-not-available', { signal }).then(() => false),
    ]);
    const [verified] = await Promise.all([outcome, Promise.resolve().then(() => native.checkForUpdates!())]);
    return verified;
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}

export function shipItSignals(text: string) {
  // The tail can begin in the middle of a path or credential. Project
  // it to known signals instead of attempting to scrub arbitrary prose.
  return text.split('\n').flatMap(line => {
    if (/permission denied|not permitted|EACCES/i.test(line)) return ['permission'];
    if (/read.only|EROFS/i.test(line)) return ['read_only'];
    if (/no space|ENOSPC/i.test(line)) return ['disk_full'];
    if (/signature|code sign/i.test(line)) return ['signature'];
    if (/installation succeeded/i.test(line)) return ['installed'];
    if (/error|fail/i.test(line)) return ['failure'];
    return [];
  });
}
