import { apiFetch } from './transport';

export const voiceApi = {
  async getVoiceCompanionStatus(locale: string, signal: AbortSignal, mode: 'refresh' | 'start' = 'refresh') {
    const path = `/voice-companion/status?locale=${encodeURIComponent(locale)}`;
    if (mode === 'start') {
      const response = await apiFetch(path, {
        method: 'POST', signal, headers: { 'Content-Type': 'application/json' }, body: '{}',
      });
      // Older sidecars only support GET.
      if (response.status !== 404 && response.status !== 405) return response;
    }
    return apiFetch(path, { signal, cache: 'no-store' });
  },

  transcribeVoice(wav: ArrayBuffer) {
    return apiFetch('/voice-companion/transcribe', {
      method: 'POST',
      headers: { 'Content-Type': 'audio/wav' },
      body: wav,
    });
  },
};
