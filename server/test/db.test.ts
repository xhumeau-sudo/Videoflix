import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as db from '../src/db.ts';

test('replaceEntries garde les identifiants des flux connus pendant un rafraîchissement', () => {
  db.openDb(join(mkdtempSync(join(tmpdir(), 'vfx-db-')), 'test.db'));
  const src = db.createSource('Portail', 'm3u-url', {});
  const e = (name: string, url: string) => ({ name, url, kind: 'live' as const, quality: 'HD' as const });
  db.replaceEntries(src.id, [e('A', 'http://x/a'), e('B', 'http://x/b')]);
  const before = new Map(db.listEntriesOfSource(src.id).map((r) => [r.url, r.id]));
  db.setEntryStatus(before.get('http://x/a')!, 'ok');

  db.replaceEntries(src.id, [e('A renommé', 'http://x/a'), e('C', 'http://x/c'), e('C bis', 'http://x/c')]);
  const after = db.listEntriesOfSource(src.id);
  assert.deepEqual(after.map((r) => r.url).sort(), ['http://x/a', 'http://x/c']);
  const a = after.find((r) => r.url === 'http://x/a')!;
  assert.equal(a.id, before.get('http://x/a'));
  assert.equal(a.name, 'A renommé');
  assert.equal(a.status, 'ok');
});
