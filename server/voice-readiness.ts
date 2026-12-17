// Recognize missing-input responses from Whisper-compatible servers and
// FastAPI without mistaking generic HTTP validation failures for ASR.
function missingAudio(value: unknown): boolean {
  if (typeof value === 'string') {
    return /^(?:missing (?:audio |input )?(?:audio|file)|(?:audio|file|audio file) (?:is )?required|no (?:audio|file)(?: provided)?)[.!]?$/i.test(value.trim());
  }
  if (Array.isArray(value)) return value.some(missingAudio);
  if (!value || typeof value !== 'object') return false;
  const { loc, type, message } = value as { loc?: unknown; type?: unknown; message?: unknown };
  if (Array.isArray(loc) && (type === 'missing' || type === 'value_error.missing')) {
    return loc.some(field => field === 'audio' || field === 'file');
  }
  return typeof message === 'string' && missingAudio(message);
}

// SenseVoice decodes raw WAV before checking for speech. No microphone input
// is available during preflight. Use 320 ms of generated mono PCM silence.
function silentWav() {
  const bytes = Buffer.alloc(44 + 5120 * 2);
  bytes.write('RIFF', 0);
  bytes.writeUInt32LE(bytes.length - 8, 4);
  bytes.write('WAVEfmt ', 8);
  bytes.writeUInt32LE(16, 16);
  bytes.writeUInt16LE(1, 20);
  bytes.writeUInt16LE(1, 22);
  bytes.writeUInt32LE(16000, 24);
  bytes.writeUInt32LE(32000, 28);
  bytes.writeUInt16LE(2, 32);
  bytes.writeUInt16LE(16, 34);
  bytes.write('data', 36);
  bytes.writeUInt32LE(bytes.length - 44, 40);
  return bytes;
}

export async function probeVoiceService(endpoint: string, kind: 'sensevoice' | 'whisper' | 'stream' | 'health', request: typeof fetch, starting = false) {
  const signal = AbortSignal.timeout(800);
  if (kind === 'stream' || kind === 'health') {
    const service = await request(`${endpoint}/`, { signal });
    return service.ok || (kind === 'stream' && service.status === 426);
  }
  // GET can hit an unrelated landing page or miss a POST-only route. On
  // explicit start use the configured protocol without sending user audio.
  const init: RequestInit = { method: starting ? 'POST' : 'GET', signal, redirect: 'error' };
  if (starting && kind === 'whisper') {
    const form = new FormData();
    form.set('model', 'whisper-1');
    init.body = form;
  } else if (starting) {
    init.headers = { 'Content-Type': 'audio/wav' };
    init.body = silentWav();
  }
  const route = await request(endpoint, init);
  const html = /text\/html|application\/xhtml/i.test(route.headers.get('content-type') ?? '');
  if (starting) {
    if (html) return false;
    if (!route.ok && ![400, 415, 422].includes(route.status)) return false;
    if (!route.ok && !route.headers.get('content-type')?.includes('json')) return missingAudio(await route.text());
    const data = await route.json() as { text?: unknown; error?: unknown; detail?: unknown };
    if (route.ok) return typeof data?.text === 'string';
    return missingAudio(data?.error) || missingAudio(data?.detail);
  }
  const allow = route.headers.get('allow');
  return (route.ok && !html) || (route.status === 405 && (!allow || /\bPOST\b/i.test(allow)));
}
