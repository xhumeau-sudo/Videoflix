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

test('mise à jour différentielle : nouveautés datées, rien supprimé pendant un chargement partiel', () => {
  const src = db.createSource('Portail 2', 'm3u-url', {});
  const e = (name: string, url: string, kind: 'live' | 'movie' = 'movie') => ({ name, url, kind, quality: 'HD' as const });
  const first = db.replaceEntries(src.id, [e('A', 'http://y/a'), e('B', 'http://y/b')]);
  assert.equal(first.added, 2);
  assert.ok(db.listEntriesOfSource(src.id).every((r) => r.addedAt === null), 'premier chargement : pas de nouveautés');

  db.replaceEntries(src.id, [e('C', 'http://y/c', 'live')], { partial: true });
  assert.equal(db.listEntriesOfSource(src.id).length, 3, 'partiel : A et B restent');

  const d = db.replaceEntries(src.id, [e('A', 'http://y/a'), e('C', 'http://y/c', 'live'), e('D', 'http://y/d')]);
  assert.deepEqual([d.added, d.removed, d.addedByKind.movie], [1, 1, 1]);
  const rows = db.listEntriesOfSource(src.id);
  assert.deepEqual(rows.map((r) => r.url).sort(), ['http://y/a', 'http://y/c', 'http://y/d']);
  assert.ok(rows.find((r) => r.url === 'http://y/d')!.addedAt);
});

test('file des fiches TMDB : un ajout rend la main tout de suite (pas de boucle sans fin)', async () => {
  const { enqueue, enrichmentPending } = await import('../src/tmdb.ts');
  db.setSetting('tmdbKey', 'cle-de-test');
  const t = Date.now();
  enqueue('movie:a', 'movie', 'Film A');
  enqueue('movie:b', 'movie', 'Film B', 2000, true);
  for (let i = 0; i < 2000; i++) enqueue(`movie:${i}`, 'movie', `Film ${i}`);
  assert.ok(Date.now() - t < 1000);
  assert.ok(enrichmentPending() > 1000);
  db.setSetting('tmdbKey', '');
});
