import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb, createSource, replaceEntries, tmdbCacheSet, setStreamChoice } from '../src/db.ts';
import { cleanTitle } from '../src/catalog/normalize.ts';
import { isFrench } from '../src/catalog/merge.ts';

// Un film = une carte (demande de Xavier du 16/12) : versions en d'autres langues regroupées par fiche TMDB.
openDb(':memory:');
const { getCatalog } = await import('../src/services.ts');
const { tabView, searchView, invalidateCards } = await import('../src/views.ts');
const { itemDetail } = await import('../src/detail.ts');

const fiche = (titre: string, annee: number, id: number) => tmdbCacheSet(`s:movie:${cleanTitle(titre).toLowerCase()}:${annee}`, { id });
tmdbCacheSet('d:movie:101', { tmdbId: 101, mediaType: 'movie', title: 'Apocalypse Z : Nouveau Monde', year: 2026, genres: ['Horreur'], genreIds: [27], rating: 6.2 });
tmdbCacheSet('d:movie:202', { tmdbId: 202, mediaType: 'movie', title: 'Backrooms', year: 2026, genres: ['Horreur'], genreIds: [27], rating: 7 });
const versions: [string, string, 'HD' | '4K'][] = [
  ['|PT| Apocalipse Z: Novo Mundo', 'Apocalipse Z: Novo Mundo', 'HD'],
  ['|ES| Apocalipsis Z: Nuevo mundo (4K)', 'Apocalipsis Z: Nuevo mundo', '4K'],
  ['|IT| Apocalisse Z: Il nuovo mondo', 'Apocalisse Z: Il nuovo mondo', 'HD'],
  ['|FR| Apocalypse Z : Nouveau Monde', 'Apocalypse Z : Nouveau Monde', 'HD'],
  ['|FR| Apocalypse Z : Nouveau Monde (DV)', 'Apocalypse Z : Nouveau Monde (DV)', '4K'],
];
for (const [, t] of versions) fiche(t, 2026, 101);
fiche('Backrooms', 2026, 202);

const src = createSource('Box', 'm3u-url', { url: 'http://x/l.m3u' });
replaceEntries(src.id, [
  ...versions.map(([name, , q], i) => ({ name, url: `http://cdn/vod/${i}.mkv`, group: '|FR| HORREUR', kind: 'movie' as const, quality: q, year: 2026 })),
  { name: 'Backrooms', url: 'http://cdn/vod/b.mkv', group: '|FR| HORREUR', kind: 'movie' as const, quality: '4K' as const, year: 2026 },
]);
invalidateCards();

test('versions d\'un même film en plusieurs langues : une seule carte, au titre français', () => {
  getCatalog();
  const cards = tabView('movie', { category: undefined }).rows.flatMap((r: any) => r.items);
  const apo = cards.filter((c: any) => /Apoca/.test(c.title));
  assert.equal(new Set(apo.map((c: any) => c.key)).size, 1, `une carte (obtenu : ${apo.map((c: any) => c.title).join(', ')})`);
  assert.equal(apo[0].title, 'Apocalypse Z : Nouveau Monde');
  assert.equal(apo[0].streams, 5);
  assert.equal(apo[0].quality, '4K', 'meilleure qualité des versions');
  assert.equal(tabView('movie', {}).total, 2, 'Backrooms reste à part');
});

test('recherche dans une autre langue : retrouve la carte regroupée', () => {
  const r = searchView('nuevo mundo');
  assert.equal(r.results.movie.length, 1);
  assert.equal(r.results.movie[0].title, 'Apocalypse Z : Nouveau Monde');
});

test('fiche regroupée : toutes les versions, la française en meilleure qualité par défaut', async () => {
  const card = searchView('apocalypse').results.movie[0];
  const d: any = await itemDetail(getCatalog().byKey.get(card.key)!);
  assert.equal(d.streams.length, 5);
  assert.match(d.best.label, /\|FR\|.*\(DV\)/, `version française 4K d'abord (obtenu ${d.best.label})`);
  assert.equal(d.title, 'Apocalypse Z : Nouveau Monde');
  // Choix manuel d'une autre langue : retenu pour la carte regroupée.
  const es = d.streams.find((s: any) => /\|ES\|/.test(s.label));
  setStreamChoice(card.key, { sourceId: src.id, url: 'http://cdn/vod/1.mkv' });
  const d2: any = await itemDetail(getCatalog().byKey.get(card.key)!);
  assert.equal(d2.best.id, es.id);
  assert.equal(d2.manualStream, true);
});

test('version française reconnue dans le nom du flux', () => {
  for (const n of ['|FR| Léon (4K)', 'FR: TF1', 'Léon VF', 'Léon (VFF)', 'Léon FRENCH 1080p']) assert.ok(isFrench(n), n);
  for (const n of ['|IT| Léon', 'Free Guy', 'Fred et Jamy', 'Frontière']) assert.ok(!isFrench(n), n);
});
