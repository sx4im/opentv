import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  draftRetention, maxDraftBytes, maxDrafts, type DraftKey, type DraftRequest, type DraftResponse,
} from '../../shared/canvas-drafts.ts';

function validPart(value: unknown) {
  return typeof value === 'string' && value.length > 0 && value.length <= 32768 && !value.includes('\0');
}

// Only the trusted main window can reach this store. Keep the database under
// the application profile, independent of the sidecar's transient HTTP port.
export function openDrafts(filename: string) {
  const db = new DatabaseSync(filename);
  db.exec(`CREATE TABLE IF NOT EXISTS drafts (
    slot TEXT PRIMARY KEY, scope TEXT NOT NULL, saved INTEGER NOT NULL,
    payload TEXT NOT NULL, writeId TEXT NOT NULL
  )`);
  const expire = db.prepare('DELETE FROM drafts WHERE saved < ?');
  const newest = 'SELECT rowid FROM drafts WHERE scope = ? ORDER BY saved DESC, rowid DESC LIMIT ?';
  const trim = db.prepare('DELETE FROM drafts WHERE scope = ? AND rowid NOT IN (' + newest + ')');
  const list = db.prepare('SELECT slot FROM drafts WHERE scope = ? ORDER BY saved DESC, rowid DESC LIMIT ?');
  const read = db.prepare('SELECT payload, writeId FROM drafts WHERE slot = ? AND saved >= ?');
  const remove = db.prepare('DELETE FROM drafts WHERE slot = ?');
  const claim = db.prepare('UPDATE drafts SET slot = ? WHERE slot = ?');
  const put = db.prepare('INSERT OR REPLACE INTO drafts VALUES (?, ?, ?, ?, ?)');

  function run(request: DraftRequest): DraftResponse {
    const now = Date.now();
    const cutoff = now - draftRetention;
    if (request.action === 'list') {
      if (!validPart(request.scope)) throw new Error('Invalid draft scope');
      expire.run(cutoff);
      const rows = list.all(request.scope, maxDrafts);
      return { keys: rows.map(row => JSON.parse(String(row.slot)) as DraftKey) };
    }
    const { key } = request;
    if (!Array.isArray(key) || key.length !== 5 || !Array.from(key).every(validPart)) throw new Error('Invalid draft key');
    const slot = JSON.stringify(key);
    switch (request.action) {
      case 'read': {
        const row = read.get(slot, cutoff);
        return row ? { payload: String(row.payload), writeId: String(row.writeId) } : {};
      }
      case 'remove':
        remove.run(slot);
        break;
      case 'claim':
        if (!validPart(request.writer)) throw new Error('Invalid writer');
        claim.run(JSON.stringify([...key.slice(0, 4), request.writer]), slot);
        break;
      case 'put':
        if (typeof request.payload !== 'string' || Buffer.byteLength(request.payload) > maxDraftBytes ||
            !validPart(request.writeId)) throw new Error('Invalid canvas draft');
        db.exec('BEGIN IMMEDIATE');
        try {
          expire.run(cutoff);
          put.run(slot, key[0], now, request.payload, request.writeId);
          trim.run(key[0], key[0], maxDrafts);
          db.exec('COMMIT');
        } catch (error) {
          db.exec('ROLLBACK');
          throw error;
        }
        break;
      default:
        throw new Error('Unknown draft action');
    }
    return {};
  }
  return { run, close: () => db.close() };
}

let drafts: ReturnType<typeof openDrafts> | undefined;
export function runDesktopDrafts(profile: string, environment: string, request: unknown) {
  return (drafts ??= openDrafts(join(profile, 'canvas-drafts-' + environment + '.sqlite'))).run(request as DraftRequest);
}
