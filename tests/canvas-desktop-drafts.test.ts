import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { openDrafts } from '../desktop/src/canvasDrafts.ts';

test('desktop drafts survive sidecar replacement, isolate accounts and enforce bounds', async t => {
  const profile = await mkdtemp(join(tmpdir(), 'canvas profile '));
  t.after(() => rm(profile, { recursive: true, force: true }));
  const file = join(profile, 'drafts.sqlite');
  const key: [string, string, string, string, string] = ['local', 'D:\\冬 夜', 'p', 'a', 'first'];
  const record = { key, payload: 'draft', writeId: 'edit' };
  const first = openDrafts(file);
  first.run({ action: 'put', ...record });
  first.close();
  const second = openDrafts(file);
  try {
    assert.deepEqual(second.run({ action: 'list', scope: 'local' }).keys, [key]);
    assert.deepEqual(second.run({ action: 'list', scope: 'other' }).keys, []);
    assert.equal(second.run({ action: 'read', key }).payload, 'draft');
    second.run({ action: 'claim', key, writer: 'next' });
    assert.equal(second.run({ action: 'read', key }).payload, undefined);
    const next: typeof key = [...key];
    next[4] = 'next';
    assert.equal(second.run({ action: 'read', key: next }).payload, 'draft');
    second.run({ action: 'remove', key: next });
    assert.deepEqual(second.run({ action: 'list', scope: 'local' }).keys, []);
    assert.throws(() => second.run({ action: 'put', ...record, payload: '冬'.repeat(3_000_000) }));
    for (let i = 0; i < 14; i++) {
      second.run({ action: 'put', ...record, key: ['local', '/films', 'p', String(i), 'writer'] });
    }
    assert.equal(second.run({ action: 'list', scope: 'local' }).keys?.length, 12);
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 8 * 86400000 });
    assert.deepEqual(second.run({ action: 'list', scope: 'local' }).keys, []);
  } finally {
    second.close();
  }
});
