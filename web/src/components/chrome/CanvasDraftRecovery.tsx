import { Dialog } from '@base-ui/react/dialog';
import '../common/confirm-dialog.css';
import { Button } from 'open-design-ui/button';
import { use, useEffect, useState } from 'react';
import { useLocation, useNavigate } from 'react-router';
import { PortalContainer } from '../../productRoot';
import { buildWorkspacePath } from '../../router/paths';
import { availableDrafts, claimDraft, draftMatches, draftScope, readDraft, discardOrphan, type CanvasDraft, type DraftKey } from '../../store/canvasDrafts';
import { useAppStore } from '../../store/useAppStore';
import { useI18n } from '../../store/useI18n';

export function CanvasDraftRecovery() {
  const copy = useI18n().canvasDraft;
  const navigate = useNavigate();
  const location = useLocation();
  const home = location.pathname === '/' && !location.search;
  const scope = useAppStore(s => s.bootstrapped && s.standalone ? draftScope(s.accountStatus) : undefined);
  const projects = useAppStore(s => s.projects);
  const current = useAppStore(s => s.route === 'workspace' ? s.getActiveCanvas() : undefined);
  const restore = useAppStore(s => s.restoreCanvasDraft);
  const pushToast = useAppStore(s => s.pushToast);
  const [offer, setOffer] = useState<{ key: DraftKey; draft: CanvasDraft }>();
  const [dismissed, setDismissed] = useState<string>();
  const projectId = home ? undefined : current?.projectId;
  const canvasId = home ? undefined : current?.id;
  const eligible = scope && dismissed !== location.key && (home || Boolean(projectId && canvasId));

  useEffect(() => {
    setOffer(undefined);
    if (!scope || !eligible) return;
    let cancelled = false;
    async function findDraft(account: string) {
      for (const key of await availableDrafts(account)) {
        if (cancelled) return;
        if (!home && (key[2] !== projectId || key[3] !== canvasId)) continue;
        const project = projects.find(p => p.id === key[2] && p.rootDir === key[1]);
        if (!project?.canvases.some(c => c.id === key[3])) continue;
        const draft = await readDraft(key);
        if (!draft || cancelled) continue;
        setOffer({ key, draft });
        return;
      }
    }
    void findDraft(scope).catch(() => {
      // fail-open: the save path warns once if local storage is unavailable.
      if (!cancelled) setOffer(undefined);
    });
    return () => { cancelled = true; };
  }, [scope, eligible, home, projects, projectId, canvasId]);

  const project = projects.find(p => p.id === offer?.key[2]);
  if (!eligible || !offer || !project || !draftMatches(offer.key, scope, project.rootDir, offer.draft.canvas)) return null;
  const { key, draft } = offer;
  if (!home && (!current || !draftMatches(key, scope, project.rootDir, current))) return null;
  const conflict = current?.revision !== draft.canvas.revision;
  const dismiss = () => setDismissed(location.key);
  function accept() {
    if (home) {
      void navigate(buildWorkspacePath(key[2], 'canvas', key[3]));
    } else if (current) {
      void claimDraft(key, latest => restore(key, latest, current))
        .then(consumed => {
          dismiss();
          if (!consumed) pushToast(copy.blocked, 'error');
        })
        .catch(() => pushToast(copy.unavailable, 'error'));
    }
  }

  return (
    <Dialog.Root open onOpenChange={open => { if (!open) dismiss(); }}>
      <Dialog.Portal container={use(PortalContainer)}>
        <Dialog.Backdrop className="otv-modal-backdrop otv-confirm-backdrop" />
        <Dialog.Viewport className="otv-confirm-viewport">
          <Dialog.Popup className="otv-modal otv-modal-sm otv-confirm-dialog" onKeyDown={e => e.stopPropagation()}>
            <div className="otv-modal-header">
              <Dialog.Title className="otv-modal-title">{copy.title}</Dialog.Title>
            </div>
            <div className="otv-modal-body otv-confirm-body">
              <strong style={{ overflowWrap: 'anywhere' }}>{project.name} / {draft.canvas.name}</strong>
              <Dialog.Description className="otv-confirm-description">
                {home ? copy.home : conflict ? (draft.base ? copy.conflict : copy.replace) : copy.same}
              </Dialog.Description>
            </div>
            <div className="otv-modal-footer">
              <Button type="button" variant="secondary" size="sm" onClick={dismiss}>{copy.later}</Button>
              {!home && (
                <Button type="button" variant="ghost" size="sm" data-testid="canvas-draft-discard" onClick={() => {
                  void discardOrphan(key).catch(() => pushToast(copy.unavailable, 'error'));
                  dismiss();
                }}>{copy.discard}</Button>
              )}
              <Button type="button" variant="primary" size="sm" data-testid={home ? 'canvas-draft-open' : 'canvas-draft-restore'}
                onClick={accept}>{home ? copy.open : copy.restore}</Button>
            </div>
          </Dialog.Popup>
        </Dialog.Viewport>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
