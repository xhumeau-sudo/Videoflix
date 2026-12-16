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

test('favoris : catégorie « Favoris » en tête, enregistrés sur le serveur, valables pour la carte regroupée', async () => {
  const { setFavori, tabView: tv, cardsOf } = await import('../src/views.ts');
  const apo = searchView('apocalypse').results.movie[0];
  const membre = [...getCatalog().byKey.values()].find((i) => /Apocalisse/.test(i.title))!;
  setFavori(membre.key, true);   // ajouté depuis une version regroupée : vaut pour la carte
  const t = tv('movie', {});
  assert.equal(t.steps.categories[0].name, 'Favoris', 'Favoris en tête de liste');
  assert.equal(t.steps.categories[0].count, 1);
  const favs = tv('movie', { category: 'Favoris' }).rows[0].items;
  assert.deepEqual(favs.map((c: any) => c.key), [apo.key]);
  assert.equal(favs[0].fav, true);
  const d: any = await itemDetail(getCatalog().byKey.get(apo.key)!);
  assert.equal(d.favori, true);
  setFavori(apo.key, false);
  assert.ok(!tv('movie', {}).steps.categories.some((c: any) => c.name === 'Favoris'), 'retiré');
  assert.ok(!cardsOf('movie').some((c) => c.fav));
});

test('listes de choix par ordre alphabétique, fourre-tout à la fin', async () => {
  const { alpha } = await import('../src/views.ts');
  assert.deepEqual(alpha(['Thriller', 'Nouveautés', 'Autres', 'Action', 'Émissions', 'Comédie']), ['Action', 'Comédie', 'Émissions', 'Nouveautés', 'Thriller', 'Autres']);
});

test('contenu adultes : masqué ou affiché avec le code à 4 chiffres, code modifiable, essais limités', async () => {
  const { reglerAdultes, etatAdultes } = await import('../src/adultes.ts');
  const { cardsOf, estMasque } = await import('../src/views.ts');
  const { setSetting } = await import('../src/db.ts');
  replaceEntries(src.id, [
    ...versions.map(([name, , q], i) => ({ name, url: `http://cdn/vod/${i}.mkv`, group: '|FR| HORREUR', kind: 'movie' as const, quality: q, year: 2026 })),
    { name: 'Backrooms', url: 'http://cdn/vod/b.mkv', group: '|FR| HORREUR', kind: 'movie' as const, quality: '4K' as const, year: 2026 },
    { name: 'Chaîne charme', url: 'http://cdn/live/x.ts', group: 'ADULTS | OTT', kind: 'live' as const, quality: 'HD' as const },
  ]);
  const svc = await import('../src/services.ts');
  svc.invalidateCatalog();
  invalidateCards();
  const charme = () => cardsOf('live').filter((c) => c.title === 'Chaîne charme');
  assert.equal(etatAdultes().visibles, true, 'affiché tant qu\'aucun code n\'est choisi');
  assert.equal(charme().length, 1);
  assert.throws(() => reglerAdultes({ visibles: false }), /code à 4 chiffres/, 'le premier changement fait choisir un code');
  reglerAdultes({ visibles: false, nouveauCode: '1234' });
  assert.equal(charme().length, 0, 'masqué');
  assert.equal(searchView('charme').results.live.length, 0, 'absent de la recherche');
  const key = [...getCatalog().byKey.values()].find((i) => i.title === 'Chaîne charme')!.key;
  assert.equal(estMasque(key, 'live'), true, 'fiche non servie');
  assert.throws(() => reglerAdultes({ visibles: true, code: '0000' }), /Code incorrect/);
  // Modifier le code : avec l'ancien.
  reglerAdultes({ visibles: false, code: '1234', nouveauCode: '4321' });
  assert.throws(() => reglerAdultes({ visibles: true, code: '1234' }), /Code incorrect/);
  reglerAdultes({ visibles: true, code: '4321' });
  assert.equal(charme().length, 1, 'de nouveau affiché');
  // Chaîne adultes sans pays : la catégorie apparaît même quand un pays est choisi pour la TV.
  const t = tabView('live', { continent: 'Europe', country: 'France' });
  assert.ok(t.steps.categories.some((c: any) => c.name === 'Adultes'), 'Adultes proposé avec la France choisie');
  assert.equal(tabView('live', { continent: 'Europe', country: 'France', category: 'Adultes' }).rows[0]?.items.length, 1);
  // 5 codes faux de suite : bloqué une minute, même avec le bon code.
  for (let i = 0; i < 5; i++) assert.throws(() => reglerAdultes({ visibles: false, code: '9999' }), /Code incorrect/);
  assert.throws(() => reglerAdultes({ visibles: false, code: '4321' }, Date.now() + 1), /Trop d'essais/);
  reglerAdultes({ visibles: true, code: '4321' }, Date.now() + 61_000);
  assert.ok(!JSON.stringify(etatAdultes()).includes('4321'));
  setSetting('codeAdultes', null);
});
