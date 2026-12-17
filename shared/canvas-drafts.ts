export type DraftKey = [scope: string, root: string, project: string, canvas: string, writer: string];

export const maxDraftBytes = 8 * 1024 * 1024;
export const draftRetention = 7 * 24 * 60 * 60 * 1000;
export const maxDrafts = 12;

export type DraftRequest =
  | { action: 'list'; scope: string }
  | { action: 'read' | 'remove'; key: DraftKey }
  | { action: 'claim'; key: DraftKey; writer: string }
  | { action: 'put'; key: DraftKey; payload: string; writeId: string };

export interface DraftResponse {
  keys?: DraftKey[];
  payload?: string;
  writeId?: string;
}

export type DesktopDrafts = (request: DraftRequest) => Promise<DraftResponse>;
