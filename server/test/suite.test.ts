import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Reprise de lecture, « Continuer à regarder » et épisode suivant, sur une liste M3U factice.
process.env.VIDEOFLIX_NO_LISTEN = '1';
process.env.VIDEOFLIX_DATA = mkdtempSync(join(tmpdir(), 'vfx-suite-'));

let app: Server, upstream: Server, base = '', up = '';
const listen = async (s: Server) => { await new Promise<void>((r) => s.listen(0, '127.0.0.1', r)); return `http://127.0.0.1:${(s.address() as AddressInfo).port}`; };

before(async () => {
  upstream = createServer((req, res) => {
    if (req.url === '/list.m3u') {
      res.writeHead(200, { 'Content-Type': 'audio/x-mpegurl' });
      res.end(`#EXTM3U
#EXTINF:-1 group-title="Films",Nosferatu (1922)
${up}/films/nosferatu.mp4
#EXTINF:-1 group-title="Films",Metropolis (1927)
${up}/films/metropolis.mp4
#EXTINF:-1,Kaamelott S01E01
${up}/series/k101.mkv
#EXTINF:-1,Kaamelott S01E02
${up}/series/k102.mkv
#EXTINF:-1,Kaamelott S02E01
${up}/series/k201.mkv
`);
      return;
    }
    res.writeHead(206, { 'Content-Type': 'video/mp4', 'Content-Range': 'bytes 0-3/4' }); res.end('abcd');
  });
  up = await listen(upstream);
  const mod = await import('../src/index.ts');
  app = mod.server;
  base = await listen(app);
  const r = await fetch(`${base}/api/sources`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'Liste', type: 'm3u-url', config: { url: `${up}/list.m3u` } }) });
  assert.equal(r.status, 200);
  for (let i = 0; i < 50; i++) {
    const s = await (await fetch(`${base}/api/sources`)).json();
    if (s[0]?.entryCount === 5 && !s[0].refreshing) break;
    await new Promise((r) => setTimeout(r, 100));
  }
});
after(() => { app?.close(); upstream?.close(); });

const get = async (p: string) => (await fetch(base + p)).json();
const post = (p: string, body: unknown) => fetch(base + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).then((r) => r.json());
const keyOf = async (kind: string, title: string) => {
  const s = await get(`/api/search?q=${encodeURIComponent(title)}`);
  const c = s.results[kind].find((x: any) => x.title === title);
  assert.ok(c, `${title} introuvable`);
  return c.key as string;
};
const rows = async (kind: string) => (await get(`/api/tabs/${kind}`)).rows as { category: string; items: any[] }[];

test('film commencé : reprise à la bonne position, rangée « Continuer à regarder » en tête', async () => {
  const key = await keyOf('movie', 'Nosferatu');
  const d = await get(`/api/item?key=${encodeURIComponent(key)}`);
  assert.equal(d.suite, null);
  await post('/api/progress', { key, entryId: d.best.id, positionSec: 1500, durationSec: 5400 });
  const play = await get(`/api/play/${d.best.id}?key=${encodeURIComponent(key)}`);
  assert.equal(play.resumeSec, 1500);
  const d2 = await get(`/api/item?key=${encodeURIComponent(key)}`);
  assert.equal(d2.suite.positionSec, 1500);
  assert.equal(d2.suite.suivant, false);
  const r = await rows('movie');
  assert.equal(r[0].category, 'Continuer à regarder');
  assert.deepEqual(r[0].items.map((c) => c.title), ['Nosferatu']);
  assert.equal(r[0].items[0].vu, 28);
  // Sans titre (ancienne version de la page), pas de reprise.
  assert.equal((await get(`/api/play/${d.best.id}`)).resumeSec, 0);
});

test('film vu en entier : il quitte « Continuer à regarder » et repart du début', async () => {
  const key = await keyOf('movie', 'Nosferatu');
  const d = await get(`/api/item?key=${encodeURIComponent(key)}`);
  const r = await post('/api/progress', { key, entryId: d.best.id, positionSec: 5300, durationSec: 5400 });
  assert.equal(r.finished, true);
  assert.equal((await get(`/api/play/${d.best.id}?key=${encodeURIComponent(key)}`)).resumeSec, 0);
  assert.ok(!(await rows('movie')).some((x) => x.category === 'Continuer à regarder'));
});

test('dernier regardé en premier ; « Retirer » l\'enlève de la rangée', async () => {
  const a = await keyOf('movie', 'Nosferatu');
  const b = await keyOf('movie', 'Metropolis');
  await post('/api/progress', { key: a, positionSec: 600, durationSec: 5400 });
  await new Promise((r) => setTimeout(r, 5));
  await post('/api/progress', { key: b, positionSec: 900, durationSec: 7200 });
  let r = await rows('movie');
  assert.deepEqual(r[0].items.map((c) => c.title), ['Metropolis', 'Nosferatu']);
  const cat = await get(`/api/tabs/movie/category/${encodeURIComponent('Continuer à regarder')}`);
  assert.deepEqual(cat.items.map((c: any) => c.title), ['Metropolis', 'Nosferatu']);
  assert.equal((await fetch(`${base}/api/progress?key=${encodeURIComponent(b)}`, { method: 'DELETE' })).status, 200);
  r = await rows('movie');
  assert.deepEqual(r[0].items.map((c) => c.title), ['Nosferatu']);
});

test('série : reprise de l\'épisode, puis épisode suivant (saison suivante comprise)', async () => {
  const key = await keyOf('series', 'Kaamelott');
  const d = await get(`/api/item?key=${encodeURIComponent(key)}`);
  const e2 = d.seasons[0].episodes.find((e: any) => e.episode === 2);
  await post('/api/progress', { key, entryId: e2.best.id, season: 1, episode: 2, positionSec: 120, durationSec: 420 });
  let d2 = await get(`/api/item?key=${encodeURIComponent(key)}`);
  assert.deepEqual([d2.suite.season, d2.suite.episode, d2.suite.positionSec, d2.suite.suivant], [1, 2, 120, false]);
  assert.equal(d2.seasons[0].episodes.find((e: any) => e.episode === 2).progress, 29);
  assert.equal((await get(`/api/play/${e2.best.id}?key=${encodeURIComponent(key)}&s=1&e=2`)).resumeSec, 120);
  assert.equal((await get(`/api/play/${e2.best.id}?key=${encodeURIComponent(key)}&s=1&e=1`)).resumeSec, 0);
  assert.equal((await rows('series'))[0].category, 'Continuer à regarder');

  // Épisode fini : la fiche propose le suivant, la série reste dans la rangée.
  await post('/api/progress', { key, entryId: e2.best.id, season: 1, episode: 2, positionSec: 410, durationSec: 420 });
  d2 = await get(`/api/item?key=${encodeURIComponent(key)}`);
  assert.deepEqual([d2.suite.season, d2.suite.episode, d2.suite.suivant], [2, 1, true]);
  assert.equal(d2.seasons[0].episodes.find((e: any) => e.episode === 2).played, true);
  const n = await get(`/api/next?key=${encodeURIComponent(key)}&s=1&e=2`);
  assert.deepEqual([n.next.season, n.next.episode], [2, 1]);
  assert.equal((await rows('series'))[0].category, 'Continuer à regarder');

  // Dernier épisode fini : plus rien à suivre, la série quitte la rangée.
  const s2 = d2.seasons.find((s: any) => s.season === 2).episodes[0];
  await post('/api/progress', { key, entryId: s2.best.id, season: 2, episode: 1, positionSec: 400, durationSec: 420 });
  assert.equal((await get(`/api/next?key=${encodeURIComponent(key)}&s=2&e=1`)).next, null);
  assert.ok(!(await rows('series')).some((x) => x.category === 'Continuer à regarder'));
});

test('direct : aucune position enregistrée', async () => {
  const r = await post('/api/progress', { key: 'live:inconnue', positionSec: 100 });
  assert.equal(r.finished, false);
});

test('sauvegarde du jour puis restauration (favoris, positions, réglages)', async () => {
  const key = await keyOf('movie', 'Metropolis');
  await post('/api/progress', { key, positionSec: 1200, durationSec: 7200 });
  await post('/api/favoris', { key, favori: true });
  const s = await post('/api/sauvegarde', {});
  assert.equal(s.nombre, 1);
  assert.match(s.fichiers[0], /^videoflix-\d{4}-\d{2}-\d{2}\.json$/);
  const fichier = await (await fetch(`${base}/api/sauvegarde/fichier/${s.fichiers[0]}`)).json();
  assert.ok(fichier.tables.progress.length >= 1);
  assert.ok(fichier.tables.sources.length === 1);
  // On perd le favori et la position, puis on restaure.
  await post('/api/favoris', { key, favori: false });
  await fetch(`${base}/api/progress?key=${encodeURIComponent(key)}`, { method: 'DELETE' });
  assert.equal((await get(`/api/item?key=${encodeURIComponent(key)}`)).suite, null);
  const r = await post(`/api/sauvegarde/restaurer?nom=${s.fichiers[0]}`, {});
  assert.equal(r.ok, true);
  assert.equal(r.sourcesAjoutees, 0);
  const d = await get(`/api/item?key=${encodeURIComponent(key)}`);
  assert.equal(d.favori, true);
  assert.equal(d.suite.positionSec, 1200);
  // Fichier étranger refusé.
  const bad = await fetch(`${base}/api/sauvegarde/restaurer`, { method: 'POST', body: '{"foo":1}' });
  assert.equal(bad.status, 400);
  assert.equal((await fetch(`${base}/api/sauvegarde/fichier/..%2F..%2Fetc%2Fpasswd`)).status, 404);
});
