import { use, useEffect } from 'react';
import { getHost, nativeCanvasFlush } from '../host';
import { useBlocker } from 'react-router';
import type { canvasSaves } from '../store/canvasSaves';
import { PortalContainer } from '../productRoot';
import { confirmCanvasLeave, useAppStore } from '../store/useAppStore';

declare global {
  interface Window {
    flushCanvasSaves?: typeof canvasSaves.flushAll;
    discardCanvasDrafts?: typeof canvasSaves.nativePageHide;
  }
}

export function useCanvasLeaveGuard() {
  const hosted = Boolean(use(PortalContainer));
  const saves = useAppStore(state => state.canvasSaves);
  const blocker = useBlocker(({ currentLocation, nextLocation }) =>
    currentLocation.pathname !== nextLocation.pathname && saves.hasUnsavedChanges(),
  );

  useEffect(() => {
    if (blocker.state !== 'blocked') return;
    let cancelled = false;
    void confirmCanvasLeave().then(leave => {
      if (cancelled) return;
      if (leave) blocker.proceed();
      else blocker.reset();
    });
    return () => { cancelled = true; };
  }, [blocker]);

  useEffect(() => {
    const native = !hosted && getHost().available(nativeCanvasFlush);
    if (!hosted) window.flushCanvasSaves = native ? saves.flushForNativeLeave : saves.flushAll;
    if (native) {
      window.discardCanvasDrafts = saves.nativePageHide;
      window.addEventListener('pagehide', saves.nativePageHide);
    }
    window.addEventListener('beforeunload', saves.beforeUnload);
    return () => {
      if (!hosted) delete window.flushCanvasSaves;
      if (native) {
        delete window.discardCanvasDrafts;
        window.removeEventListener('pagehide', saves.nativePageHide);
      }
      window.removeEventListener('beforeunload', saves.beforeUnload);
    };
  }, [hosted, saves]);
}
