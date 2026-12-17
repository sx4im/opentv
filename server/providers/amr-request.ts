import { AsyncLocalStorage } from 'node:async_hooks';
import { randomBytes } from 'node:crypto';
import { API_ENDPOINTS } from '../../shared/api-environment.ts';

const sampling = new AsyncLocalStorage<() => boolean>();

// Inherit only a W3C sampling decision. Never forward an inbound identifier.
export function withTraceSampling<T>(parent: string | null, allowed: () => boolean, run: () => T) {
  return parent && /^00-(?!0{32})[a-f0-9]{32}-(?!0{16})[a-f0-9]{16}-[a-f0-9][13579bdf]$/.test(parent)
    ? sampling.run(allowed, run) : run();
}

export function amrHeaders(target: string | URL): Record<string, string> {
  const url = new URL(target);
  if (url.protocol !== 'https:' || url.username || url.password ||
      (url.origin !== API_ENDPOINTS.prod.api && url.origin !== API_ENDPOINTS.prod.link)) return {};
  const flags = sampling.getStore()?.() ? '01' : '00';
  return {
    'X-AMR-Client-Source': 'opentv',
    traceparent: `00-${randomBytes(16).toString('hex')}-${randomBytes(8).toString('hex')}-${flags}`,
  };
}
