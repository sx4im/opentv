type PendingUpdates<R> = {
  prepareInstall(mode: 'quit' | 'restart', beforeNative?: () => Promise<boolean>): Promise<R>;
  prepareRelaunch(): void;
};

// A plain relaunch keeps a downloaded update for a later quit. Handing it to
// Squirrel or NSIS on this quit would race app.relaunch() for the app bundle.
export function prepareInstallUnlessRelaunching<R>(relaunching: () => boolean, updates: () => PendingUpdates<R> | undefined) {
  return async (mode: 'quit' | 'restart', beforeNative?: () => Promise<boolean>): Promise<R | { status: 'withdrawn' }> => {
    const current = updates();
    if (!relaunching()) return current ? current.prepareInstall(mode, beforeNative) : { status: 'withdrawn' };
    current?.prepareRelaunch();
    return { status: 'withdrawn' };
  };
}

export type PendingRelaunch = { run(): void; afterFailedStop: boolean };

// A plain relaunch still restarts after a failed sidecar stop, as the permission
// guide's direct app.relaunch() did. An environment switch does not: no connector
// may still be writing to the outgoing candidate session when the next one starts.
export async function stopThenRelaunch(stop: () => Promise<void>, pending: () => PendingRelaunch | undefined, logFailedStop: () => void) {
  try {
    await stop();
  } catch (error) {
    if (!pending()?.afterFailedStop) throw error;
    logFailedStop();
  }
  pending()?.run();
}
