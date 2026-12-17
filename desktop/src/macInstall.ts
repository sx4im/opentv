import { access, constants } from 'node:fs/promises';
import path from 'node:path';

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
