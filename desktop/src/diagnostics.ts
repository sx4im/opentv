import { randomInt, randomUUID } from 'node:crypto';
import type { ChildProcess } from 'node:child_process';
import { lstatSync, readdirSync } from 'node:fs';
import { open } from 'node:fs/promises';
import path from 'node:path';
import { logFiles, maxBytes, redactDesktopText } from './logger.ts';

export function incidentId() {
  const alphabet = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';
  const group = () => Array.from({ length: 4 }, () => alphabet[randomInt(alphabet.length)]).join('');
  return group() + '-' + group();
}

export function sidecarArchive(child: ChildProcess | null, client?: unknown): Promise<Buffer | undefined> {
  if (!child?.connected) return Promise.resolve(undefined);
  return new Promise(resolve => {
    const id = randomUUID();
    const timer = setTimeout(done, 3500);
    function done(data?: Buffer) {
      clearTimeout(timer);
      child!.off('message', receive);
      child!.off('exit', exited);
      resolve(data);
    }
    function exited() { done(); }
    function receive(value: unknown) {
      const reply = value as { type?: string; id?: string; data?: string };
      if (reply?.type !== 'archive' || reply.id !== id) return;
      done(typeof reply.data === 'string' && reply.data.length < 3_000_000 ? Buffer.from(reply.data, 'base64') : undefined);
    }
    child.on('message', receive);
    child.once('exit', exited);
    try { child.send({ type: 'diagnostics', id, client }, error => { if (error) done(); }); }
    catch { done(); }
  });
}

export function dumps(dir: string, errors: string[] = [], depth = 2) {
  const list: Array<{ file: string; size: number; time: number }> = [];
  try {
    if (!lstatSync(dir).isDirectory()) throw new Error();
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory() && depth) list.push(...dumps(file, errors, depth - 1));
      if (!entry.isFile() || !entry.name.endsWith('.dmp')) continue;
      try {
        const stat = lstatSync(file);
        if (stat.isFile()) list.push({ file, size: stat.size, time: stat.mtimeMs });
      } catch { errors.push('dump_unreadable'); }
    }
  } catch { errors.push('crashpad_unavailable'); }
  return list.sort((a, b) => b.time - a.time).slice(0, 30);
}

export function gpuSnapshot(features: object, basic: unknown) {
  const devices = (basic as { gpuDevice?: unknown[] })?.gpuDevice;
  return {
    features: Object.fromEntries(Object.entries(features).filter(([key, value]) =>
      /^[a-z_0-9]{1,48}$/.test(key) && typeof value === 'string' && /^[a-z_]{1,48}$/.test(value))),
    devices: Array.isArray(devices) ? devices.slice(0, 8).map(device => {
      const d = device as Record<string, unknown>;
      return { active: d?.active === true, vendorId: Number(d?.vendorId), deviceId: Number(d?.deviceId),
        driverVersion: typeof d?.driverVersion === 'string' && /^[\d.]{1,40}$/.test(d.driverVersion) ? d.driverVersion : undefined };
    }) : [],
  };
}

async function tail(file: string, limit: number) {
  if (!lstatSync(file).isFile()) throw new Error();
  const handle = await open(file, 'r');
  try {
    const { size } = await handle.stat();
    const data = Buffer.alloc(Math.min(size, limit));
    const { bytesRead } = await handle.read(data, 0, data.length, size - data.length);
    return data.subarray(0, bytesRead);
  } finally { await handle.close(); }
}

const serverFiles = ['health', 'settings', 'providers-redacted', 'agents', 'account-redacted', 'jobs', 'recent-events', 'client'];

export async function createDesktopArchive(options: {
  shipIt?: string; logs: string; crashDumps: string; includeMemory: boolean; incidentId: string; channel: string;
  version: string; gpu?: ReturnType<typeof gpuSnapshot>; marker?: object; sidecar?: Buffer;
}) {
  // ZIP support is only needed after the user chooses an export destination.
  const { default: JSZip } = await import('jszip');
  const zip = new JSZip();
  const errors: string[] = [];
  if (options.sidecar) {
    try {
      const server = await JSZip.loadAsync(options.sidecar);
      for (const name of serverFiles) {
        const file = server.file(name + '.json');
        if (file) zip.file(file.name, await file.async('nodebuffer'));
      }
    } catch { errors.push('sidecar_archive_invalid'); }
  } else errors.push('sidecar_unavailable');
  for (const name of logFiles) {
    try {
      const data = await tail(path.join(options.logs, name), maxBytes);
      zip.file('logs/' + name, redactDesktopText(data.toString('utf8')));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') errors.push(name + '_unreadable');
    }
  }
  if (options.shipIt) {
    try {
      // The tail can begin in the middle of a path or credential. Project
      // it to known signals instead of attempting to scrub arbitrary prose.
      const data = await tail(options.shipIt, 64 * 1024);
      const signals = data.toString('utf8').split('\n').flatMap(line => {
        if (/permission denied|not permitted|EACCES/i.test(line)) return ['permission'];
        if (/read.only|EROFS/i.test(line)) return ['read_only'];
        if (/no space|ENOSPC/i.test(line)) return ['disk_full'];
        if (/signature|code sign/i.test(line)) return ['signature'];
        if (/installation succeeded/i.test(line)) return ['installed'];
        if (/error|fail/i.test(line)) return ['failure'];
        return [];
      });
      if (signals.length) zip.file('logs/ShipIt_stderr.log', signals.slice(-256).join('\n'));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') errors.push('shipit_unreadable');
    }
  }
  const crashes = dumps(options.crashDumps, errors);
  let remaining = 32 * 1024 * 1024;
  const inventory = [];
  for (const [index, dump] of crashes.entries()) {
    const name = 'crashes/' + (index + 1) + '.dmp';
    let included = false;
    if (options.includeMemory && dump.size <= remaining) {
      try {
        const data = await tail(dump.file, dump.size);
        if (data.toString('ascii', 0, 4) !== 'MDMP') throw new Error();
        zip.file(name, data, { compression: 'STORE' });
        remaining -= data.length;
        included = true;
      } catch { errors.push(name + '_unreadable'); }
    }
    inventory.push({ name, size: dump.size, timestamp: new Date(dump.time).toISOString(), included });
  }
  if (options.marker) zip.file('crash-marker.json', JSON.stringify(options.marker));
  zip.file('desktop-runtime.json', JSON.stringify({
    version: options.version, channel: options.channel, platform: process.platform, arch: process.arch,
    electron: process.versions.electron, chrome: process.versions.chrome, node: process.versions.node,
    gpu: options.gpu, dumps: inventory, memory: process.memoryUsage(),
  }, null, 2));
  zip.file('manifest.json', JSON.stringify({
    incidentId: options.incidentId, generatedAt: new Date().toISOString(), errors,
    includesMemory: inventory.some(dump => dump.included),
  }, null, 2));
  return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
}
