import { useCallback, useEffect, useRef } from 'react';

function stop(stream: MediaStream | null) {
  stream?.getTracks().forEach(track => track.stop());
}

// A native permission prompt can outlive the companion. Own the tracks as
// soon as permission resolves, including while the video element is loading.
export function useVoiceMedia() {
  const streamRef = useRef<MediaStream | null>(null);
  const screenStreamRef = useRef<MediaStream | null>(null);
  const screenVideoRef = useRef<HTMLVideoElement | null>(null);
  const active = useRef(true);
  const stopScreen = useCallback(() => {
    stop(screenStreamRef.current);
    screenStreamRef.current = null;
    if (screenVideoRef.current) screenVideoRef.current.srcObject = null;
    screenVideoRef.current = null;
  }, []);

  useEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
      stopScreen();
      stop(streamRef.current);
      streamRef.current = null;
    };
  }, [stopScreen]);

  const capture = useCallback(async (display = false) => {
    if (!active.current) throw new DOMException('Voice session closed', 'AbortError');
    const stream = display ? await navigator.mediaDevices.getDisplayMedia({
      video: { width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 5 } },
      audio: false,
      preferCurrentTab: true,
    } as DisplayMediaStreamOptions) : await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    });
    if (!active.current) {
      stop(stream);
      throw new DOMException('Voice session closed', 'AbortError');
    }
    const ref = display ? screenStreamRef : streamRef;
    stop(ref.current);
    ref.current = stream;
    return stream;
  }, []);
  return { capture, stopScreen, screenStreamRef, screenVideoRef, streamRef };
}
