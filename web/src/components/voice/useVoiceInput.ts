import { useCallback, useEffect, useRef, useState } from 'react';
import { voiceApi } from '../../api/voice-companion';
import type { FreefallModelOption } from './freefallClient';
import type { OpenSkydiveSttEngine } from './openSkydivePrefs';

export interface VoiceStatus {
  streamingAsrReady?: boolean;
  streamingAsrWsUrl?: string;
  sensevoiceReady?: boolean;
  whisperReady: boolean;
  livekitEouReady?: boolean;
  dexterReady?: boolean;
  localSttName?: string;
  localMlxReady?: boolean;
  localMlxModel?: string;
  amrReady: boolean;
  model: string;
  visionModels?: FreefallModelOption[];
  defaultVisionModel?: string;
}

// An HTTP health probe cannot rule out an upgrade-only server. Require a real
// WebSocket handshake before requesting microphone access in streaming mode.
export function canTryStreaming(status: VoiceStatus) {
  return Boolean(status.streamingAsrReady || status.streamingAsrWsUrl);
}

export function useVoiceInput(engine: OpenSkydiveSttEngine, locale: string) {
  const [micNotice, setMicNotice] = useState<'checking' | 'model' | 'unreachable' | 'microphone' | null>(null);
  const micStartRef = useRef<AbortController | null>(null);
  const cancelStart = useCallback(() => {
    micStartRef.current?.abort();
    micStartRef.current = null;
  }, []);

  useEffect(() => {
    setMicNotice(null);
    return cancelStart;
  }, [cancelStart, engine]);

  // The drawer can be closed or its last poll stale. Check every local start.
  const checkVoiceInput = useCallback(async (start: (status: VoiceStatus, signal: AbortSignal) => Promise<void>) => {
    if (micStartRef.current) return;
    const controller = new AbortController();
    const { signal } = controller;
    micStartRef.current = controller;
    setMicNotice('checking');
    try {
      const response = await voiceApi.getVoiceCompanionStatus(locale, signal, 'start');
      const status: VoiceStatus | null = response.ok ? await response.json() : null;
      if (signal.aborted) return;
      if (!status) {
        setMicNotice('unreachable');
      } else if ((engine === 'stream' && canTryStreaming(status)) || status.sensevoiceReady || status.whisperReady) {
        await start(status, signal);
      } else {
        setMicNotice('model');
      }
    } catch {
      if (!signal.aborted) setMicNotice('unreachable');
    } finally {
      if (micStartRef.current === controller) {
        micStartRef.current = null;
        setMicNotice(current => current === 'checking' ? null : current);
      }
    }
  }, [engine, locale]);

  return { micNotice, setMicNotice, checkVoiceInput, cancelStart };
}

export async function openVoiceCapture(signal: AbortSignal, socket?: WebSocket) {
  if (signal.aborted) socket?.close();
  signal.throwIfAborted();
  // The browser can leave its permission prompt pending indefinitely.
  const closePendingSocket = () => socket?.close();
  if (socket) signal.addEventListener('abort', closePendingSocket, { once: true });
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
  }).finally(() => signal.removeEventListener('abort', closePendingSocket));
  try {
    signal.throwIfAborted();
    if (socket && socket.readyState !== WebSocket.OPEN) throw new Error('ASR disconnected during microphone setup');
    const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    const ctx = new AudioCtx();
    const source = ctx.createMediaStreamSource(stream);
    const processor = ctx.createScriptProcessor(2048, 1, 1);
    return { stream, ctx, source, processor };
  } catch (error) {
    stream.getTracks().forEach(track => track.stop());
    throw error;
  }
}

export function connectStreamingAsr(signal: AbortSignal, wsUrl = 'ws://127.0.0.1:8082') {
  return new Promise<WebSocket>((resolve, reject) => {
    signal.throwIfAborted();
    const sock = new WebSocket(wsUrl);
    const cleanup = () => {
      window.clearTimeout(timer);
      signal.removeEventListener('abort', cancel);
      sock.onopen = sock.onerror = sock.onclose = null;
    };
    const cancel = () => {
      cleanup();
      sock.close();
      reject(signal.reason ?? new Error('Streaming ASR WebSocket unavailable'));
    };
    const timer = window.setTimeout(cancel, 1800);
    signal.addEventListener('abort', cancel, { once: true });
    sock.onopen = () => {
      cleanup();
      resolve(sock);
    };
    sock.onerror = sock.onclose = cancel;
  });
}
