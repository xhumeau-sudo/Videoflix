import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeName, detectQuality, parseSeasonEpisode, cleanTitle, extractYear, isSeparator } from '../src/catalog/normalize.ts';
import { classify } from '../src/catalog/classify.ts';
import { parseM3U } from '../src/sources/m3u.ts';
import { buildCatalog, rankStreams, type StreamInfo } from '../src/catalog/merge.ts';
import { computeCategories, liveCategories } from '../src/catalog/categories.ts';
import type { Entry } from '../src/types.ts';

test('nom normalisé : accents, majuscules, qualité, langue et année entre crochets', () => {
  assert.equal(normalizeName('France 2 HD'), 'france 2');
  assert.equal(normalizeName('FRANCE 2 (1080p)'), 'france 2');
  assert.equal(normalizeName('Télé Matin [FR]'), 'tele matin');
  assert.equal(normalizeName('Le Fabuleux Destin [2001] FHD'), 'le fabuleux destin');
  assert.equal(normalizeName("L'Équipe 1080p"), 'l equipe');
  assert.equal(normalizeName('Arte Ⓖ'), 'arte');
  assert.equal(normalizeName('FR: TF1 HD'), 'tf1');
  assert.equal(normalizeName('France 3 (Alpes)'), 'france 3 alpes');
});

test('faux intitulés de rubrique', () => {
  assert.ok(isSeparator('●★-|FR| DIVERTISSEMENT FHD |FR|-★●'));
  assert.ok(isSeparator('##### SPORT #####'));
  assert.ok(isSeparator('-----'));
  assert.ok(!isSeparator('TF1 HD'));
  assert.ok(!isSeparator('13e Rue'));
  assert.ok(!isSeparator('M6 - Le 12.45'));
});

test('qualité détectée', () => {
  assert.equal(detectQuality('TF1 4K'), '4K');
  assert.equal(detectQuality('M6 FHD'), 'FHD');
  assert.equal(detectQuality('W9 (720p)'), 'HD');
  assert.equal(detectQuality('Gulli SD'), 'SD');
  assert.equal(detectQuality('Arte'), '');
});

test('saison et épisode', () => {
  assert.deepEqual(parseSeasonEpisode('Lupin S01E02'), { show: 'Lupin', season: 1, episode: 2 });
  assert.deepEqual(parseSeasonEpisode('Kaamelott - 2x05'), { show: 'Kaamelott', season: 2, episode: 5 });
  assert.deepEqual(parseSeasonEpisode('Engrenages Saison 3 Épisode 4'), { show: 'Engrenages', season: 3, episode: 4 });
  assert.equal(parseSeasonEpisode('France 2'), null);
});

test('nom nettoyé pour TMDB et année', () => {
  assert.equal(cleanTitle('FR: Le Grand Bleu (1988) [MULTI] 1080p'), 'Le Grand Bleu');
  assert.equal(cleanTitle('the.matrix.1999.mkv'), 'the matrix');
  assert.equal(extractYear('Le Grand Bleu (1988)'), 1988);
  assert.equal(extractYear('nosferatu.1922.mp4'), 1922);
  assert.equal(extractYear('Blade Runner 2049'), undefined);
  assert.equal(extractYear('1917'), undefined);
  assert.equal(cleanTitle('Blade Runner 2049'), 'Blade Runner 2049');
  assert.equal(cleanTitle('Heat.1995.1080p.BluRay.mkv'), 'Heat');
  assert.equal(extractYear('France 2'), undefined);
});

test('classement dans les onglets', () => {
  assert.equal(classify({ name: 'Inception', url: 'http://x/a.m3u8', group: 'Films' }), 'movie');
  assert.equal(classify({ name: 'X', url: 'http://x/a', group: 'Cinéma' }), 'movie');
  assert.equal(classify({ name: 'Lupin S01E02', url: 'http://x/a.mp4', group: 'Divers' }), 'series');
  assert.equal(classify({ name: 'Y', url: 'http://x/a', group: 'Séries' }), 'series');
  assert.equal(classify({ name: 'TF1', url: 'http://x/tf1.m3u8' }), 'live');
  assert.equal(classify({ name: 'TF1', url: 'http://x/live/1.ts' }), 'live');
  assert.equal(classify({ name: 'Nosferatu', url: 'http://x/n.mp4' }), 'movie');
  assert.equal(classify({ name: 'Lupin 1x03', url: 'http://x/n.mkv' }), 'series');
  assert.equal(classify({ name: 'Rakuten Movies', url: 'http://x/a.m3u8', group: 'Movies' }, { liveOnly: true }), 'live');
});

test('lecture M3U', () => {
  const m3u = `#EXTM3U x-tvg-url="a"
#EXTINF:-1 tvg-id="TF1.fr@SD" tvg-logo="http://l/tf1.png" group-title="Général, info",TF1, la une
http://s/tf1.m3u8
#EXTINF:-1,Sans attributs
#EXTGRP:Divers
relative/path.ts
# commentaire
#EXTINF:-1 group-title="Films",Page web
not-a-url`;
  const out = parseM3U(m3u, 'http://base/list.m3u');
  assert.equal(out.length, 3);
  assert.deepEqual(out[0], { name: 'TF1, la une', url: 'http://s/tf1.m3u8', tvgId: 'TF1.fr@SD', logo: 'http://l/tf1.png', group: 'Général, info' });
  assert.equal(out[1].url, 'http://base/relative/path.ts');
  assert.equal(out[1].group, 'Divers');
});

function entry(p: Partial<Entry> & { id: number; sourceId: number; name: string }): Entry {
  return { url: `http://x/${p.id}`, kind: 'live', status: 'unknown', checkedAt: null, quality: '', ...p } as Entry;
}

test('fusion des doublons par tvg-id puis par nom normalisé', () => {
  const sources = [{ id: 1, name: 'A', type: 'm3u-url' as const }, { id: 2, name: 'B', type: 'm3u-url' as const }];
  const items = buildCatalog([
    entry({ id: 1, sourceId: 1, name: 'TF1 HD', tvgId: 'TF1.fr', quality: 'HD' }),
    entry({ id: 2, sourceId: 2, name: 'TF1 (1080p)', tvgId: 'TF1.fr@HD', quality: 'FHD' }),
    entry({ id: 3, sourceId: 2, name: 'tf1' }),
    entry({ id: 4, sourceId: 1, name: 'France 2' }),
    entry({ id: 5, sourceId: 1, name: 'France 2', status: 'dead' }),
  ], sources);
  assert.equal(items.length, 2);
  const tf1 = items.find((i) => i.title.startsWith('TF1'))!;
  assert.equal(tf1.streams.length, 3);
  assert.equal(tf1.best!.id, 2, 'le flux FHD est choisi par défaut');
});

test('choix du flux : NAS d’abord, puis qualité, flux morts écartés', () => {
  const s = (id: number, quality: any, status: any, nas = false): StreamInfo => ({ id, sourceId: 1, sourceName: 'x', sourceType: nas ? 'jellyfin' : 'm3u-url', name: 'x', quality, status, nas });
  const ranked = rankStreams([s(1, 'HD', 'ok'), s(2, '4K', 'dead'), s(3, 'FHD', 'unknown'), s(4, 'SD', 'unknown', true), s(5, 'FHD', 'ok')]);
  assert.deepEqual(ranked.map((x) => x.id), [4, 5, 3, 1]);
});

test('choix manuel prioritaire, sauf si le flux est mort', () => {
  const sources = [{ id: 1, name: 'A', type: 'm3u-url' as const }];
  const es = [entry({ id: 1, sourceId: 1, name: 'Arte', quality: 'FHD' }), entry({ id: 2, sourceId: 1, name: 'Arte', quality: 'SD' })];
  const key = buildCatalog(es, sources)[0].key;
  const manual = buildCatalog(es, sources, new Map([[key, { sourceId: 1, url: 'http://x/2' }]]))[0];
  assert.equal(manual.best!.id, 2);
  assert.equal(manual.manualStream, true);
  es[1].status = 'dead';
  assert.equal(buildCatalog(es, sources, new Map([[key, { sourceId: 1, url: 'http://x/2' }]]))[0].best!.id, 1);
});

test('séries : épisodes regroupés par saison, toutes sources confondues', () => {
  const sources = [{ id: 1, name: 'A', type: 'm3u-url' as const }, { id: 2, name: 'NAS', type: 'jellyfin' as const }];
  const items = buildCatalog([
    entry({ id: 1, sourceId: 1, name: 'Lupin S01E01', kind: 'series', seriesName: 'Lupin', season: 1, episode: 1 }),
    entry({ id: 2, sourceId: 2, name: 'Lupin S01E01', kind: 'series', seriesName: 'Lupin', season: 1, episode: 1 }),
    entry({ id: 3, sourceId: 1, name: 'Lupin S02E01', kind: 'series', seriesName: 'LUPIN', season: 2, episode: 1 }),
  ], sources);
  assert.equal(items.length, 1);
  assert.equal(items[0].nas, true);
  assert.equal(items[0].episodes!.length, 2);
  assert.equal(items[0].episodes![0].best!.id, 2, 'la version NAS est prioritaire');
});

test('catégories', () => {
  assert.deepEqual(computeCategories({ kind: 'movie', genreIds: [16, 35], year: 1950 }), ['Films anciens', 'Animation', 'Comédie']);
  assert.deepEqual(computeCategories({ kind: 'movie', fromArchive: true }), ['Films anciens']);
  assert.deepEqual(computeCategories({ kind: 'series', genreNames: ['Science Fiction', 'Policier'] }), ['Policier', 'Science-fiction']);
  assert.deepEqual(computeCategories({ kind: 'movie' }), ['Autres']);
  assert.deepEqual(liveCategories('News;Kids'), ['Information', 'Jeunesse']);
});

test('pays et continent des chaînes : préfixe fournisseur, tvg-id, groupe', async () => {
  const { countriesOf, countryFromName } = await import('../src/catalog/countries.ts');
  assert.equal(countryFromName('|FR| TF1 HD')?.name, 'France');
  assert.equal(countryFromName('|EX-YU| 24 KITCHEN HD')?.name, 'Balkans (ex-Yougoslavie)');
  assert.equal(countryFromName('|ARG| A24')?.continent, 'Amérique du Sud');
  assert.equal(countryFromName('|MEX| Azteca')?.continent, 'Amérique du Nord');
  assert.equal(countryFromName('|AR| 2M MONDE')?.name, 'Monde arabe');
  assert.equal(countryFromName('TF1'), null);
  assert.deepEqual(countriesOf(['TF1 HD'], 'TF1.fr@SD', []).map((c) => c.name), ['France']);
  assert.deepEqual(countriesOf(['BBC One'], undefined, ['SKY UK | OTT']).map((c) => c.name), ['Royaume-Uni']);
  assert.deepEqual(countriesOf(['|BE| ATV', '|BE| ATV HD'], 'atv.nl', ['NETHERLANDS | OTT']).map((c) => c.name), ['Belgique']);
});

test('rubriques des chaînes et catégories des films selon la rubrique du fournisseur', async () => {
  const { liveCategories, computeCategories } = await import('../src/catalog/categories.ts');
  assert.deepEqual(liveCategories('SPORTS INTL | OTT', ['|BE| PLAY SPORTS 1 FHD']), ['Sport']);
  assert.deepEqual(liveCategories('FRANCE HD | OTT', ['|FR| 6TER HD']), ['Généralistes et autres']);
  assert.deepEqual(liveCategories('Kids;Animation', ['Gulli']).sort(), ['Animation', 'Jeunesse']);
  assert.deepEqual(computeCategories({ kind: 'movie', groups: ['|FR| COMÉDIE DRAMATIQUE'] }), ['Comédie', 'Drame']);
  assert.deepEqual(computeCategories({ kind: 'movie', groups: ['|FR| MARVEL | DC COMICS'], genreIds: [28, 878] }), ['Action', 'Science-fiction', 'Super-héros']);
  // La fiche prime sur la rubrique du fournisseur.
  assert.deepEqual(computeCategories({ kind: 'movie', groups: ['|FR| DOCUMENTAIRE'], genreIds: [35] }), ['Comédie']);
  assert.deepEqual(computeCategories({ kind: 'movie', groups: ['|FR| FILMS 80\'s'], isNew: true }), ['Nouveautés', 'Autres']);
});

test('séparateurs décorés et faux « adultes »', async () => {
  const { liveCategories } = await import('../src/catalog/categories.ts');
  assert.ok(isSeparator('♠♦♣---|XX| CH.ADULTES |XX|---♠♦♣'));
  assert.ok(!isSeparator('|FR| TF1 HD'));
  assert.ok(!liveCategories('USA | OTT', ['|US| ADULT SWIM']).includes('Adultes'));
  assert.ok(!liveCategories('USA | OTT', ['|US| MUSIC CHOICE VIDEO ADULT ALTERNATIVE']).includes('Adultes'));
  assert.ok(liveCategories('XXX | OTT', ['|FR| DORCEL TV']).includes('Adultes'));
});

test('films érotiques et rubriques adultes du fournisseur rangés dans « Adultes », et seulement là (16/12)', () => {
  assert.deepEqual(computeCategories({ kind: 'movie', genreIds: [18, 10749], groups: ['|FR| EROTIQUE'] }), ['Adultes']);
  assert.deepEqual(computeCategories({ kind: 'movie', groups: ['XXX ADULT +18'], isNew: true }), ['Adultes']);
  // Le titre ne compte jamais (16/12) : « xXx », « Playboy à saisir » sont des films tout public.
  assert.deepEqual(computeCategories({ kind: 'movie', genreIds: [28], groups: ['|FR| ACTION 4K'], title: 'xXx : Reactivated' }), ['Action']);
  assert.deepEqual(computeCategories({ kind: 'movie', genreIds: [35, 10749], groups: ['|FR| COMEDIE'], title: 'Playboy à saisir' }), ['Comédie', 'Romance']);
  assert.deepEqual(computeCategories({ kind: 'series', genreIds: [18], groups: ['|FR| SERIES'], title: 'Adults' }), ['Drame']);
  assert.deepEqual(computeCategories({ kind: 'movie', genreIds: [16], groups: ['ADULT SWIM'] }), ['Animation']);
  assert.deepEqual(computeCategories({ kind: 'movie', genreIds: [35], groups: ['|FR| COMEDIE'], title: 'Sexy Dance' }), ['Comédie']);
});

test('chaînes érotiques et adultes : seulement dans « Adultes » (16/12)', () => {
  assert.deepEqual(liveCategories('|FR| EROTIQUE', ['Canal Charme Cinema']), ['Adultes']);
  assert.deepEqual(liveCategories('|FR| CINEMA', ['Dorcel TV HD']), ['Adultes']);
  assert.deepEqual(liveCategories('|US| KIDS', ['Adult Swim']), ['Jeunesse']);
});

test('intitulé de rubrique déjà en base (« ♠♦♣---|FR| FRANCE HEVC |FR|---♠♣ ») : pas affiché comme une chaîne', () => {
  const e = (id: number, name: string): Entry => ({ id, sourceId: 1, kind: 'live', name, url: `mag:itv:${id}`, quality: '', status: 'unknown' } as Entry);
  const items = buildCatalog([e(1, '♠♦♣---|FR| FRANCE HEVC |FR|---♠♣'), e(2, '|FR| TF1 HD')], [{ id: 1, name: 'Box', type: 'mag', enabled: true } as any]);
  assert.deepEqual(items.map((i) => i.title), ['TF1']);
});
