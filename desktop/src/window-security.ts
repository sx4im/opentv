import type { BrowserWindow, Session } from 'electron';
import { isAllowedWebExternalUrl } from '../../shared/external-urls.ts';

export function isUiUrl(raw: string, uiUrl: string | null | undefined) {
  if (!uiUrl) return false;
  try {
    const url = new URL(raw);
    return (url.protocol === 'http:' || url.protocol === 'https:') && !url.username && !url.password &&
      url.origin === new URL(uiUrl).origin;
  } catch {
    return false;
  }
}

export function allowPopupTarget(raw: string, origin: string) {
  if (!isAllowedWebExternalUrl(raw)) return false;
  const url = new URL(raw);
  if (url.username || url.password) return false;
  if (isUiUrl(raw, origin)) return url.pathname.startsWith('/api/');
  return true; // Only the system browser handles validated external web links.
}

// Recovery can replace the server on a different port. Never retain an old origin.
export function guardNavigation(win: BrowserWindow, currentUrl: () => string | undefined) {
  const guard = (event: { url: string; preventDefault(): void }) => {
    if (!isUiUrl(event.url, currentUrl())) event.preventDefault();
  };
  win.webContents.on('will-navigate', guard);
  win.webContents.on('will-redirect', guard);
}

export interface SecureWindowMediaOptions {
  enabled?: () => boolean;
  onPermissionRequest?: (
    permission: 'media' | 'display-capture',
    callback: (granted: boolean) => void,
  ) => void;
  onDisplayMediaRequest?: (
    request: { frame?: { url?: string } | null },
    callback: (streams: { video?: unknown; audio?: unknown }) => void,
  ) => void;
}

// Microphone only: the voice companion never asks for a camera, and the app
// ships no camera usage description.
function isAudioOnly(details: { mediaType?: string; mediaTypes?: string[] }, request: boolean) {
  if (request) {
    const types = details.mediaTypes ?? [];
    return types.length > 0 && types.every(type => type === 'audio');
  }
  return details.mediaType !== 'video';
}

export function secureWindow(
  win: BrowserWindow,
  currentUrl: () => string | null,
  defaultSession: Session,
  openExternal: (url: string) => Promise<void>,
  mediaOptions?: SecureWindowMediaOptions,
) {
  const contents = win.webContents;
  const allowMedia = () => !!mediaOptions && mediaOptions.enabled?.() !== false;
  const isMediaPermission = (permission: string): permission is 'media' | 'display-capture' =>
    permission === 'media' || permission === 'display-capture';
  const permitted = (permission: string, details: { mediaType?: string; mediaTypes?: string[] }, request: boolean) =>
    permission === 'clipboard-sanitized-write' ||
    permission === 'fullscreen' ||
    (allowMedia() && permission === 'display-capture') ||
    (allowMedia() && permission === 'media' && isAudioOnly(details, request));
  // Display capture has no sender in its handler; accept only the trusted
  // window's own top-level frame, never a subframe, another window or a frame
  // that cannot be identified.
  const isTrustedMainFrame = (frame: unknown) => {
    const main = (contents as { mainFrame?: unknown }).mainFrame;
    if (!frame || !main || frame !== main) return false;
    const url = (frame as { url?: unknown }).url;
    return typeof url === 'string' && isUiUrl(url, currentUrl());
  };
  for (const session of new Set([defaultSession, contents.session])) {
    session.setDevicePermissionHandler(() => false);
    session.setPermissionCheckHandler((sender, permission, requestingOrigin, details) =>
      sender === contents && details.isMainFrame && permitted(permission, details, false) &&
      isUiUrl(requestingOrigin, currentUrl()));
    session.setPermissionRequestHandler((sender, permission, callback, details) => {
      const allowed = sender === contents && permitted(permission, details as { mediaTypes?: string[] }, true) &&
        details.isMainFrame && isUiUrl(details.requestingUrl, currentUrl());
      if (allowed && mediaOptions?.onPermissionRequest && isMediaPermission(permission)) {
        mediaOptions.onPermissionRequest(permission, granted => callback(Boolean(granted && allowMedia())));
        return;
      }
      callback(allowed);
    });
    if (mediaOptions?.onDisplayMediaRequest) {
      const sesWithDisplay = session as Session & {
        setDisplayMediaRequestHandler?: (
          handler: (
            request: { frame?: { url?: string } | null },
            callback: (streams: { video?: unknown; audio?: unknown }) => void,
          ) => void,
        ) => void;
      };
      sesWithDisplay.setDisplayMediaRequestHandler?.((request, callback) => {
        if (!allowMedia() || !isTrustedMainFrame(request?.frame)) {
          callback({});
          return;
        }
        mediaOptions.onDisplayMediaRequest!(request, (streams) => {
          callback((allowMedia() ? streams : {}) as never);
        });
      });
    }
  }
  contents.on('will-attach-webview', event => event.preventDefault());
  contents.setWindowOpenHandler(({ url }) => {
    const uiUrl = currentUrl();
    if (uiUrl && allowPopupTarget(url, uiUrl)) void openExternal(url).catch(() => undefined);
    return { action: 'deny' };
  });
}
