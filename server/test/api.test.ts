import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Serveur Vidéoflix complet sur des sources factices locales (M3U + Jellyfin).
process.env.VIDEOFLIX_NO_LISTEN = '1';
process.env.VIDEOFLIX_DATA = mkdtempSync(join(tmpdir(), 'vfx-'));

let app: Server, upstream: Server, base = '', up = '';
const jfCalls: string[] = [];

const listen = async (s: Server) => { await new Promise<void>((r) => s.listen(0, '127.0.0.1', r)); return `http://127.0.0.1:${(s.address() as AddressInfo).port}`; };

before(async () => {
  upstream = createServer((req, res) => {
    const u = new URL(req.url!, 'http://x');
    jfCalls.push(`${req.method} ${u.pathname}${u.search}`);
    const json = (d: unknown) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(d)); };
    if (u.pathname === '/list.m3u') {
      res.writeHead(200, { 'Content-Type': 'audio/x-mpegurl' });
      res.end(`#EXTM3U
#EXTINF:-1 tvg-id="TF1.fr" group-title="General",TF1 HD
${up}/live/tf1.m3u8
#EXTINF:-1 tvg-id="TF1.fr@SD" group-title="General",TF1 (576p)
${up}/live/tf1-sd.m3u8
#EXTINF:-1 group-title="News",Info Morte
${up}/dead.m3u8
#EXTINF:-1 group-title="Films",Nosferatu (1922)
${up}/films/nosferatu.mp4
#EXTINF:-1,Kaamelott S01E01
${up}/series/k101.mkv
`);
      return;
    }
    if (u.pathname === '/live/tf1.m3u8' || u.pathname === '/live/tf1-sd.m3u8') {
      res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl' });
      res.end(`#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=5000000,RESOLUTION=1920x1080\nhd/index.m3u8\n`);
      return;
    }
    if (u.pathname.startsWith('/films/') || u.pathname.startsWith('/series/')) { res.writeHead(206, { 'Content-Type': 'video/mp4', 'Content-Range': 'bytes 0-3/4' }); res.end('abcd'); return; }
    // --- Jellyfin factice ---
    if (u.pathname === '/Users') return json([{ Id: 'u1', Name: 'xavier', Policy: { IsAdministrator: true } }]);
    if (u.pathname === '/Items' && u.searchParams.get('IncludeItemTypes') === 'Movie') {
      return json({ Items: [{ Id: 'aaaaaaaaaaaaaaaa1', Name: 'Nosferatu', ProductionYear: 1922, Genres: ['Horreur'], Overview: 'Le comte Orlok…', MediaStreams: [{ Type: 'Video', Height: 1080 }], UserData: { PlaybackPositionTicks: 0 } }] });
    }
    if (u.pathname === '/Items' && u.searchParams.get('IncludeItemTypes') === 'Series') return json({ Items: [{ Id: 'ssssssssssssssss1', Name: 'Kaamelott', ProductionYear: 2005, Genres: ['Comédie'] }] });
    if (u.pathname === '/Items' && u.searchParams.get('IncludeItemTypes') === 'Episode') {
      return json({ Items: [{ Id: 'eeeeeeeeeeeeeeee1', SeriesId: 'ssssssssssssssss1', SeriesName: 'Kaamelott', ParentIndexNumber: 1, IndexNumber: 1, Name: 'Heat', MediaStreams: [{ Type: 'Video', Height: 576 }] },
        { Id: 'oooooooooooooooo1', ParentIndexNumber: 1, IndexNumber: 18, Name: 'Pas encore rattaché' }] });
    }
    if (u.pathname.startsWith('/Items/')) return json({ Id: 'x', RunTimeTicks: 36_000_000_000, UserData: { PlaybackPositionTicks: 6_000_000_000 }, MediaSources: [{ Container: 'mkv', MediaStreams: [{ Type: 'Video', Codec: 'hevc' }, { Type: 'Audio', Codec: 'ac3' }] }] });
    if (u.pathname.startsWith('/UserItems/') || u.pathname.startsWith('/UserPlayedItems/') || u.pathname === '/Library/Refresh') { res.writeHead(204).end(); return; }
    res.writeHead(404).end();
  });
  up = await listen(upstream);
  const mod = await import('../src/index.ts');
  app = mod.server;
  base = await listen(app);
});

after(() => { app?.close(); upstream?.close(); });

async function call(path: string, init: { method?: string; body?: unknown } = {}) {
  const r = await fetch(base + path, { method: init.method ?? 'GET', headers: { 'Content-Type': 'application/json' }, body: init.body ? JSON.stringify(init.body) : undefined });
  return { status: r.status, data: await r.json() as any };
}

test('ajout, rafraîchissement, test des flux et fusion', async () => {
  const created = await call('/api/sources', { method: 'POST', body: { name: 'Ma liste', type: 'm3u-url', config: { url: `${up}/list.m3u` } } });
  assert.equal(created.status, 200);
  const id = created.data.id;
  const r = await call(`/api/sources/${id}/refresh`, { method: 'POST' });
  assert.equal(r.data.entryCount, 5);
  assert.ok(r.data.lastRefresh);
  // Attente de la fin du test des flux lancé après le rafraîchissement.
  for (let i = 0; i < 50; i++) { if (!(await call('/api/streams/test')).data.running) break; await new Promise((x) => setTimeout(x, 100)); }

  const live = await call('/api/tabs/live');
  const titles = live.data.rows.flatMap((row: any) => row.items.map((c: any) => c.title));
  assert.deepEqual([...new Set(titles)].sort(), ['TF1'], 'TF1 fusionné, chaîne morte écartée');
  const tf1 = live.data.rows[0].items[0];
  assert.equal(tf1.streams, 2);
  assert.equal(tf1.quality, 'FHD', 'qualité relevée par le test HLS');

  const movies = await call('/api/tabs/movie');
  assert.equal(movies.data.total, 1);
  const series = await call('/api/tabs/series');
  assert.equal(series.data.total, 1);

  const search = await call('/api/search?q=kaamelot');
  assert.equal(search.data.results.series.length, 1);

  // Renommer, désactiver, supprimer.
  assert.equal((await call(`/api/sources/${id}`, { method: 'PATCH', body: { name: 'Liste perso' } })).data.name, 'Liste perso');
  await call(`/api/sources/${id}`, { method: 'PATCH', body: { enabled: false } });
  assert.equal((await call('/api/tabs/live')).data.total, 0);
  await call(`/api/sources/${id}`, { method: 'PATCH', body: { enabled: true } });
  assert.equal((await call('/api/tabs/live')).data.total, 1);
});

test('Jellyfin : films et séries du NAS prioritaires, conversion à la volée, reprise', async () => {
  const created = await call('/api/sources', { method: 'POST', body: { name: 'NAS', type: 'jellyfin', config: { url: up, apiKey: 'cle-secrete-1234' } } });
  assert.equal(created.data.config.apiKey, '••••1234', 'clé API jamais renvoyée en clair');
  await call(`/api/sources/${created.data.id}/refresh`, { method: 'POST' });

  const movies = await call('/api/tabs/movie');
  assert.equal(movies.data.total, 1, 'Nosferatu M3U + NAS fusionnés');
  const card = movies.data.rows.find((r: any) => r.category === 'Films anciens').items[0];
  assert.equal(card.nas, true);
  assert.ok(card.categories.includes('Horreur'));

  const detail = await call(`/api/item?key=${encodeURIComponent(card.key)}`);
  assert.equal(detail.data.best.nas, true, 'la version NAS est lue par défaut');
  assert.equal(detail.data.streams.length, 2);

  const play = await call(`/api/play/${detail.data.best.id}`);
  assert.equal(play.data.transcode, true, 'MKV/HEVC → conversion à la volée');
  assert.equal(play.data.resumeSec, 600);
  assert.ok(!JSON.stringify(play.data).includes('cle-secrete'), 'clé API cachée derrière le relais');

  const prog = await call('/api/jellyfin/progress', { method: 'POST', body: { entryId: detail.data.best.id, positionSec: 3500, durationSec: 3600 } });
  assert.equal(prog.data.played, true);
  assert.ok(jfCalls.some((c) => c.startsWith('POST /UserPlayedItems/')));

  const series = await call('/api/search?q=undefined');
  assert.equal(series.data.results.series.length, 0, 'épisode non rattaché ignoré');
  assert.equal((await call('/api/tabs/series')).data.total, 1);

  const scan = await call(`/api/sources/${created.data.id}/scan`, { method: 'POST' });
  assert.equal(scan.status, 200);
  assert.ok(jfCalls.includes('POST /Library/Refresh'));
});

test('choix manuel du flux depuis la fiche', async () => {
  const live = await call('/api/tabs/live');
  const key = live.data.rows[0].items[0].key;
  const d = await call(`/api/item?key=${encodeURIComponent(key)}`);
  const other = d.data.streams.find((s: any) => s.id !== d.data.best.id);
  await call('/api/item/stream', { method: 'POST', body: { key, entryId: other.id } });
  const d2 = await call(`/api/item?key=${encodeURIComponent(key)}`);
  assert.equal(d2.data.best.id, other.id);
  assert.equal(d2.data.manualStream, true);
});

test('film sans son dans le navigateur (AC3, E-AC3…) : relancé au même endroit avec le son converti en AAC', async () => {
  const movies = await call('/api/tabs/movie');
  const card = movies.data.rows.flatMap((r: any) => r.items).find((i: any) => /Nosferatu/.test(i.title));
  const d = await call(`/api/item?key=${encodeURIComponent(card.key)}`);
  const m3u = d.data.streams.find((s: any) => !s.nas);
  const normal = await call(`/api/play/${m3u.id}`);
  assert.equal(normal.data.type, 'file');
  assert.ok(!normal.data.converted, 'lecture directe d\'abord');
  const conv = await call(`/api/play/${m3u.id}?aac=1&t=754`);
  assert.equal(conv.data.converted, true);
  assert.equal(conv.data.offsetSec, 754);
  assert.match(conv.data.url, /^\/api\/remux\/[^/]+\/film\.mp4\?f=mp4&t=754$/);
});

test('portail MAG : MAC invalide refusée à la saisie', async () => {
  const r = await call('/api/sources', { method: 'POST', body: { name: 'Abonnement', type: 'mag', config: { portal: 'http://p/c/', mac: '11:22:33:44:55:66', model: 'MAG250' } } });
  assert.equal(r.status, 400);
});

test('relais : lecture d\'un flux HLS avec playlist réécrite', async () => {
  const live = await call('/api/tabs/live');
  const d = await call(`/api/item?key=${encodeURIComponent(live.data.rows[0].items[0].key)}`);
  const play = await call(`/api/play/${d.data.best.id}`);
  assert.equal(play.data.type, 'hls');
  const r = await fetch(base + play.data.url);
  const text = await r.text();
  assert.match(text, /^#EXTM3U/);
  assert.match(text, /\/api\/proxy\/[^/]+\/index\.m3u8/);
  assert.equal((await fetch(base + '/api/proxy/faux.jeton/x.ts')).status, 403);
});

test('catégorie contenant « % »', async () => {
  const r = await call(`/api/tabs/live/category/${encodeURIComponent('Sport 100%')}`);
  assert.equal(r.status, 200);
  assert.equal(r.data.category, 'Sport 100%');
});

test('Jellyfin : changer de serveur oublie l\'ancien utilisateur', async () => {
  const src = (await call('/api/sources')).data.find((s: any) => s.type === 'jellyfin');
  assert.ok(src.config.userId);
  const r = await call(`/api/sources/${src.id}`, { method: 'PATCH', body: { config: { url: 'http://autre-nas:8096' } } });
  assert.equal(r.data.config.userId, undefined);
  assert.equal(r.data.config.apiKey, '••••1234', 'la clé existante est conservée');
});

test('extraction des flux d\'une source (CSV et M3U)', async () => {
  const src = (await call('/api/sources')).data.find((s: any) => s.type === 'm3u-url');
  const csv = await (await fetch(`${base}/api/sources/${src.id}/export`)).text();
  const lines = csv.replace(/^\uFEFF/, '').trim().split('\r\n');
  assert.equal(lines[0], 'Titre;Série;Saison;Épisode;Catégorie;Onglet;Qualité;État;Adresse');
  assert.equal(lines.length, 1 + src.entryCount);
  assert.ok(lines.some((l) => l.startsWith('TF1 HD;') && l.includes(';General;TV en direct;') && l.endsWith('/live/tf1.m3u8')));
  const m3u = await (await fetch(`${base}/api/sources/${src.id}/export?format=m3u`)).text();
  assert.match(m3u, /^#EXTM3U\n#EXTINF:-1 /);
  const nas = (await call('/api/sources')).data.find((s: any) => s.type === 'jellyfin');
  const nasCsv = await (await fetch(`${base}/api/sources/${nas.id}/export`)).text();
  assert.ok(!nasCsv.includes('cle-secrete'), 'pas de clé API dans l\'export');
});

test('export d\'une très grosse source (373 000 entrées sur le NAS) : le fichier part tout de suite, sans bloquer le serveur', async () => {
  const db = await import('../src/db.ts');
  const src = db.createSource('Gros portail', 'm3u-url', { url: 'http://gros/liste.m3u' });
  const many = Array.from({ length: 150_000 }, (_, i) => ({ name: `Film ${150_000 - i}`, url: `http://gros/${i}.mp4`, kind: 'movie' as const, quality: '' as const, group: `Cat ${i % 50}` }));
  db.replaceEntries(src.id, many as any);
  const t0 = Date.now();
  const r = await fetch(`${base}/api/sources/${src.id}/export`);
  const premier = Date.now() - t0;
  // Pendant l'envoi, le serveur répond toujours.
  const t1 = Date.now();
  assert.equal((await fetch(`${base}/api/settings`)).status, 200);
  const reponse = Date.now() - t1;
  const lines = (await r.text()).replace(/^﻿/, '').trim().split('\r\n');
  assert.equal(lines.length, 1 + 150_000);
  assert.ok(premier < 1000, `en-têtes après ${premier} ms`);
  assert.ok(reponse < 1000, `serveur bloqué ${reponse} ms`);
  db.deleteSource?.(src.id);
});

test('case « Vérifier les flux » : à l\'ajout, les flux qui ne répondent pas ne sont pas pris en compte (16/12)', async () => {
  const created = await call('/api/sources', { method: 'POST', body: { name: 'Vérifiée', type: 'm3u-url', config: { url: `${up}/list.m3u`, checkStreams: true } } });
  assert.equal(created.data.config.checkStreams, true);
  const id = created.data.id;
  // Ni rafraîchissement manuel ni bouton « Tester » : la vérification part toute seule après le chargement.
  let dead = 0;
  for (let i = 0; i < 80; i++) {
    const src = (await call('/api/sources')).data.find((s: any) => s.id === id);
    dead = src?.deadCount ?? 0;
    if (src?.lastRefresh && !(await call('/api/streams/test')).data.running && dead) break;
    await new Promise((x) => setTimeout(x, 100));
  }
  assert.equal(dead, 1, 'la chaîne morte est repérée et écartée');
  await call(`/api/sources/${id}`, { method: 'DELETE' });
});

test('mise à jour sans changement : le catalogue n\'est pas reconstruit (le NAS se figeait 15 à 20 s)', async () => {
  const svc = await import('../src/services.ts');
  const src = (await call('/api/sources')).data.find((s: any) => s.type === 'm3u-url');
  await call(`/api/sources/${src.id}/refresh`, { method: 'POST' });
  for (let i = 0; i < 50; i++) { if (!(await call('/api/streams/test')).data.running) break; await new Promise((x) => setTimeout(x, 100)); }
  const avant = svc.getCatalog();
  await svc.refreshSource(src.id);
  assert.equal(svc.getCatalog(), avant, 'même catalogue en mémoire');
});

test('test des flux : temps restant estimé et bouton « Arrêter le test » (16/12)', async () => {
  const lent = createServer((_req, res) => { setTimeout(() => res.writeHead(200, { 'Content-Type': 'video/mp2t' }).end('x'), 1500); });
  const lentUrl = await listen(lent);
  const db = await import('../src/db.ts');
  const src = db.createSource('Lente', 'm3u-url', { url: `${lentUrl}/l.m3u` });
  db.replaceEntries(src.id, Array.from({ length: 60 }, (_, i) => ({ name: `Chaîne ${i}`, url: `${lentUrl}/${i}.ts`, kind: 'live' as const, quality: '' as const })));
  const t = (await call('/api/streams/test', { method: 'POST', body: { sourceId: src.id } })).data;
  assert.equal(t.running, true);
  assert.equal(t.total, 60);
  assert.ok(t.remainingSec > 0, 'temps restant annoncé');
  await call('/api/streams/test', { method: 'POST', body: { stop: true } });
  let st: any;
  for (let i = 0; i < 40; i++) { st = (await call('/api/streams/test')).data; if (!st.running) break; await new Promise((x) => setTimeout(x, 100)); }
  assert.equal(st.running, false);
  assert.equal(st.stopped, true);
  assert.ok(st.done < 60, `arrêté après ${st.done} flux`);
  db.deleteSource(src.id);
  lent.closeAllConnections?.(); lent.close();
});

test('Paramètres › mémoire tampon des directs : 10 s par défaut, réglable de 0 à 60 s (20/12)', async () => {
  assert.equal((await call('/api/settings')).data.bufferSec, 10);
  assert.equal((await call('/api/settings', { method: 'PUT', body: { bufferSec: 25 } })).data.bufferSec, 25);
  assert.equal((await call('/api/settings')).data.bufferSec, 25);
  assert.equal((await call('/api/settings', { method: 'PUT', body: { bufferSec: 500 } })).data.bufferSec, 60);
  assert.equal((await call('/api/settings', { method: 'PUT', body: { bufferSec: -3 } })).data.bufferSec, 0);
  // Champ vide ou autre réglage seul : la valeur ne bouge pas.
  assert.equal((await call('/api/settings', { method: 'PUT', body: { bufferSec: '' } })).data.bufferSec, 0);
  assert.equal((await call('/api/settings', { method: 'PUT', body: { bufferSec: 10, useProxy: true } })).data.bufferSec, 10);
});
