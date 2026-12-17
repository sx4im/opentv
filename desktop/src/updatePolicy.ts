export type { UpdateChannel } from './updateFeed.ts';

export async function updateReadiness(origin: string) {
  try {
    const response = await fetch(origin + '/api/update-readiness', {
      signal: AbortSignal.timeout(3000), redirect: 'error', cache: 'no-store',
    });
    if (!response.ok) return 'unavailable';
    const { idle } = await response.json() as { idle?: unknown };
    return idle === true ? 'idle' : idle === false ? 'busy' : 'unavailable';
  } catch {
    return 'unavailable';
  }
}
