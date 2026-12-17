import { useEffect } from 'react';
import type { RuntimeConfig } from '@shared/runtime-config';
import { apiFetch } from '../api/transport';
import { useAppStore } from './useAppStore';

// The sidecar owns remote I/O. Ordinary polls read only its in-memory snapshot.
export function useRuntimeConfig(hosted: boolean) {
  useEffect(() => {
    if (hosted || !document.documentElement.dataset.runtimeConfig) return;
    const controller = new AbortController();
    let pending = false;
    async function read(wake = false) {
      // Minimized windows can still own microphone and display tracks. Read
      // local policy while hidden, without causing an extra remote wake.
      if (pending) return;
      pending = true;
      try {
        const response = await apiFetch('/runtime-config' + (wake && !document.hidden ? '?wake=1' : ''), {
          cache: 'no-store', signal: AbortSignal.any([controller.signal, AbortSignal.timeout(8000)]),
        });
        if (!response.ok) return;
        const runtimeConfig: RuntimeConfig = await response.json();
        if (controller.signal.aborted || !runtimeConfig?.featureFlags || !Array.isArray(runtimeConfig.notices)) return;
        if (JSON.stringify(runtimeConfig) === JSON.stringify(useAppStore.getState().runtimeConfig)) return;
        useAppStore.setState(state => ({
          runtimeConfig,
          ...(!runtimeConfig.featureFlags.pricingPageEnabled && state.modal?.kind === 'pricing' && { modal: null }),
        }));
      } catch {
        // Keep the previous snapshot if the local sidecar is restarting.
      } finally {
        pending = false;
      }
    }
    const wake = () => void read(true);
    wake();
    const timer = window.setInterval(() => void read(), 30_000);
    window.addEventListener('focus', wake);
    document.addEventListener('visibilitychange', wake);
    return () => {
      controller.abort();
      window.clearInterval(timer);
      window.removeEventListener('focus', wake);
      document.removeEventListener('visibilitychange', wake);
    };
  }, [hosted]);
}
