import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb, createSource, replaceEntries, tmdbCacheSet, listSources } from '../src/db.ts';
import { cleanTitle } from '../src/catalog/normalize.ts';

// Démarrage (20/12) : catalogue et cartes préparés à part, le serveur répond pendant ce temps.
openDb(join(mkdtempSync(join(tmpdir(), 'vfx-')), 'videoflix.db'));
const svc = await import('../src/services.ts');
const views = await import('../src/views.ts');

const fiche = (titre: string, id: number) => tmdbCacheSet(`s:movie:${cleanTitle(titre).toLowerCase()}:2026`, { id });
tmdbCacheSet('d:movie:101', { tmdbId: 101, mediaType: 'movie', title: 'Apocalypse Z : Nouveau Monde', year: 2026, genres: ['Horreur'], genreIds: [27] });
fiche('Apocalipsis Z: Nuevo mundo', 101);
fiche('Apocalypse Z : Nouveau Monde', 101);
const src = createSource('Box', 'm3u-url', { url: 'http://x/l.m3u' });
replaceEntries(src.id, [
  { name: '|ES| Apocalipsis Z: Nuevo mundo', url: 'http://cdn/1.mkv', group: '|ES| HORREUR', kind: 'movie', quality: 'HD', year: 2026 },
  { name: '|FR| Apocalypse Z : Nouveau Monde', url: 'http://cdn/2.mkv', group: '|FR| HORREUR', kind: 'movie', quality: 'HD', year: 2026 },
  { name: 'Série S01E01', url: 'http://cdn/s1.mkv', group: 'SERIES', kind: 'series', quality: 'HD', seriesName: 'Série', season: 1, episode: 1 },
  { name: 'Série S01E02', url: 'http://cdn/s2.mkv', group: 'SERIES', kind: 'series', quality: 'HD', seriesName: 'Série', season: 1, episode: 2 },
  { name: 'TF1', url: 'http://cdn/tf1.ts', group: 'FR', kind: 'live', quality: 'HD' },
] as any);

test('catalogue préparé dans un fil à part au démarrage, cartes prêtes avant d\'être servies', async () => {
  const p = svc.startCatalog();
  assert.ok(svc.catalogPending(), 'en préparation juste après le démarrage');
  await p;
  assert.equal(svc.catalogPending(), null);
  const films = views.cardsOf('movie');
  assert.equal(films.length, 1, 'les deux versions regroupées');
  assert.equal(films[0].title, 'Apocalypse Z : Nouveau Monde');
  assert.equal(views.cardsOf('series').length, 1);
  assert.equal(views.cardsOf('live').length, 1);
});

test('versions regroupées retrouvées quel que soit l\'onglet préparé en dernier', () => {
  const rep = views.cardsOf('movie')[0].key;
  const autre = svc.getCatalog().items.find((i) => i.kind === 'movie' && i.key !== rep)!.key;
  assert.equal(views.groupRep(autre), rep);
  assert.deepEqual(new Set(views.groupKeys(autre)), new Set([rep, autre]));
});

test('reconstruction en tâche de fond : l\'ancien catalogue reste servi jusqu\'au nouveau', async () => {
  const avant = svc.getCatalog();
  replaceEntries(src.id, [{ name: 'France 2', url: 'http://cdn/f2.ts', group: 'FR', kind: 'live', quality: 'HD' }] as any, { partial: true });
  svc.invalidateCatalog({ background: true });
  assert.equal(svc.getCatalog(), avant, 'pas de reconstruction sur le fil principal');
  await svc.catalogReady();
  assert.notEqual(svc.getCatalog(), avant);
  assert.equal(views.cardsOf('live').length, 2, 'cartes du nouveau catalogue');
});

test('liste des sources sans comptes (tâches automatiques)', () => {
  const [s] = listSources({ comptes: false });
  assert.equal(s.id, src.id);
  assert.equal(listSources()[0].entryCount, 6);
});
