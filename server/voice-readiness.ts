// Exercise the same audio decoders as /transcribe without using microphone
// input. Both probes use 320 ms of generated mono PCM silence.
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
  // Starting may include cold inference. Match /transcribe's budgets.
  const signal = AbortSignal.timeout(starting ? (kind === 'whisper' ? 10_000 : 8_000) : 800);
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
    form.set('file', new Blob([silentWav()], { type: 'audio/wav' }), 'audio.wav');
    init.body = form;
  } else if (starting) {
    init.headers = { 'Content-Type': 'audio/wav' };
    init.body = silentWav();
  }
  const route = await request(endpoint, init);
  const html = /text\/html|application\/xhtml/i.test(route.headers.get('content-type') ?? '');
  if (starting) {
    if (html || !route.ok) return false;
    const data = await route.json() as { text?: unknown };
    return typeof data?.text === 'string';
  }
  const allow = route.headers.get('allow');
  return (route.ok && !html) || (route.status === 405 && (!allow || /\bPOST\b/i.test(allow)));
}
