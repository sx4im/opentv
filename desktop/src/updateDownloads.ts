import type { Logger } from 'electron-updater';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { feedUrl, trustedUpdateUrl, validPayload, type UpdateChannel } from './updatePolicy.ts';
import type { Updater } from './updates.ts';
export { createUpdatePrompts } from './updatePrompts.ts';

export async function loadUpdater(platform: NodeJS.Platform, env: NodeJS.ProcessEnv, channel: UpdateChannel) {
  const { autoUpdater } = (await import('electron-updater')).default;
  if (platform === 'win32' && !env.PORTABLE_EXECUTABLE_FILE && !env.PORTABLE_EXECUTABLE_DIR) {
    // Never widen the transport boundary on an NSIS installation that
    // would silently skip Authenticode verification.
    const { verifyUpdatePublisher } = await import('./updatePublisher.ts');
    verifyUpdatePublisher(await readFile(path.join(process.resourcesPath!, 'app-update.yml'), 'utf8'));
  }
  autoUpdater.netSession.webRequest.onBeforeRequest(({ url }, done) => {
    done({ cancel: !trustedUpdateUrl(url, channel) });
  });
  autoUpdater.setFeedURL({ provider: 'generic', url: feedUrl(channel), channel: 'latest', useMultipleRangeRequest: false });
  return autoUpdater;
}

// electron-updater 6.8 exposes no mode in downloadPromise. Observe the
// range transfer and full fallback locally. Only the final boolean leaves here.
export function observeDownloadMode(logger: Logger, setDifferential: (value: boolean) => void): Logger {
  return {
    info(message) {
      if (typeof message === 'string' && message.startsWith('Differential download:')) setDifferential(true);
      logger.info(message);
    },
    error(message) {
      if (typeof message === 'string' && message.startsWith('Cannot download differentially,')) setDifferential(false);
      logger.error(message);
    },
    warn: logger.warn.bind(logger),
    debug: logger.debug?.bind(logger),
  };
}

// isUpdateSupported runs before autoDownload. Only accept version-relative
// artifacts from the packaged generic feed. electron-updater verifies SHA-512
// and checks the NSIS signer against publisherName in app-update.yml.
export function restrictDownloads(updater: Updater, platform: NodeJS.Platform, arch: NodeJS.Architecture, displayVersion: (value: unknown) => string | undefined) {
  const supported = updater.isUpdateSupported;
  updater.disableWebInstaller = true;
  updater.isUpdateSupported = info => {
    const { version, files } = info;
    if (!displayVersion(version) || 'packages' in info || !Array.isArray(files) || !files.length ||
        !files.every(file => validPayload(file.url, version, platform, arch) &&
          typeof file.sha512 === 'string' && /^[A-Za-z0-9+/]{86}==$/.test(file.sha512) &&
          !file.isAdminRightsRequired)) {
      throw new Error('Invalid desktop update metadata');
    }
    return supported(info);
  };
}
