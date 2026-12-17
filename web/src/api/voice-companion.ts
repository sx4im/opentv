import { apiFetch } from './transport';

export const voiceApi = {
  getVoiceCompanionStatus(locale: string, signal: AbortSignal) {
    return apiFetch(`/voice-companion/status?locale=${encodeURIComponent(locale)}`, { signal, cache: 'no-store' });
  },

  transcribeVoice(wav: ArrayBuffer) {
    return apiFetch('/voice-companion/transcribe', {
      method: 'POST',
      headers: { 'Content-Type': 'audio/wav' },
      body: wav,
    });
  },
};
