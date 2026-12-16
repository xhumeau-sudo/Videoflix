import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { lireProgrammes, MagClient, MacRefusedError, MAC_REFUSED, apiCandidates, isValidMac, proposeMac } from '../src/sources/mag.ts';
import { mask, registerSecret } from '../src/log.ts';
import { openDb, setSetting } from '../src/db.ts';
import { etatEmulateur } from '../src/emulateur.ts';

// Ces tests parlent au faux portail : émulateur MAG activé (arrêté, rien ne part : voir emulateur.test.ts).
openDb(':memory:');
setSetting('magEmulateur', true);

const GOOD_MAC = '00:1A:79:12:34:56';

/** Faux portail Stalker : une seule MAC autorisée, jeton qui expire sur demande. */
function fakePortal() {
  const state = { handshakes: 0, macsSeen: new Set<string>(), expireNext: false, token: '', rubriques: [] as string[], sansAdultes: false, seriesBloquees: null as Promise<void> | null, epg: [] as string[] };
  const server = createServer((req, res) => {
    const url = new URL(req.url!, 'http://x');
    if (url.pathname !== '/stalker_portal/server/load.php') { res.writeHead(404).end(); return; }
    const mac = decodeURIComponent((req.headers.cookie || '').match(/mac=([^;]+)/)?.[1] || '');
    state.macsSeen.add(mac);
    const q = Object.fromEntries(url.searchParams);
    const send = (js: unknown) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ js })); };
    if (q.action === 'handshake') {
      state.handshakes++;
      if (mac !== GOOD_MAC) return send({ token: '' });
      state.token = `tok${state.handshakes}`;
      return send({ token: state.token });
    }
    if (req.headers.authorization !== `Bearer ${state.token}` || state.expireNext) {
      state.expireNext = false;
      res.writeHead(401).end('Authorization failed.');
      return;
    }
    if (q.action === 'get_profile') return send({ id: '1', name: 'abonné', status: 0 });
    if (q.type === 'itv' && q.action === 'get_genres' && state.sansAdultes) return send([{ id: '5', title: 'Info' }]);
    if (q.type === 'itv' && q.action === 'get_genres') return send([{ id: '*', title: 'Tout' }, { id: '5', title: 'Info' }, { id: '9', title: 'ADULTS | OTT', censored: 1 }]);
    if (q.type === 'itv' && q.action === 'get_ordered_list') {
      state.rubriques.push(q.genre);
      return send(q.genre === '9' ? { total_items: 1, max_page_items: 14, data: [{ id: 90, name: 'Chaîne charme', cmd: 'ffrt http://localhost/ch/90', tv_genre_id: '9' }] } : { total_items: 0, data: [] });
    }
    if (q.type === 'itv' && q.action === 'get_all_channels') return send({ data: [{ id: 10, name: 'Info 24 HD', cmd: 'ffrt http://localhost/ch/10', tv_genre_id: '5', logo: '' }] });
    if (q.type === 'vod' && q.action === 'get_categories') return send([{ id: '*', title: 'Tout' }, { id: '7', title: 'Films' }]);
    if (q.type === 'vod' && q.action === 'get_ordered_list') {
      const p = Number(q.p);
      const data = p === 1 ? [{ id: 1, name: 'Film A', year: '1960', cmd: 'cmdA' }] : [{ id: 2, name: 'Série B', is_series: '1', series: [1, 2], cmd: 'cmdB' }];
      return send({ total_items: 2, max_page_items: 1, data });
    }
    if (q.type === 'series') { if (state.seriesBloquees) { void state.seriesBloquees.then(() => send([])); return; } return send([]); }
    if (q.type === 'itv' && q.action === 'get_short_epg') {
      state.epg.push(q.ch_id);
      const t0 = Math.floor(Date.now() / 1000) - 600;
      return send([
        { name: 'Journal', start_timestamp: String(t0), stop_timestamp: String(t0 + 1800), time: '2026-12-16 20:00:00' },
        { name: 'Météo', start_timestamp: String(t0 + 1800), stop_timestamp: String(t0 + 2100) },
        { name: '', start_timestamp: String(t0 + 2100), stop_timestamp: String(t0 + 2400) },
      ]);
    }
    if (q.action === 'create_link') return send({ cmd: `ffmpeg http://stream.example/${q.cmd}?series=${q.series}` });
    send(null);
  });
  return { server, state };
}

async function listen(server: Server): Promise<string> {
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

test('MAC : format, préfixe 00:1A:79, une seule proposition', () => {
  assert.ok(isValidMac(GOOD_MAC));
  assert.ok(!isValidMac('00:11:22:33:44:55'));
  assert.match(proposeMac(), /^00:1A:79(:[0-9A-F]{2}){3}$/);
});

test('adresses de l\'API déduites du portail', () => {
  assert.deepEqual(apiCandidates('http://h:8080/c/'), ['http://h:8080/portal.php', 'http://h:8080/server/load.php', 'http://h:8080/stalker_portal/server/load.php']);
  assert.equal(apiCandidates('http://h/stalker_portal/c/')[0], 'http://h/stalker_portal/server/load.php');
});

test('portail : handshake, profil, catalogue, create_link, jeton renouvelé', async () => {
  const { server, state } = fakePortal();
  const base = await listen(server);
  try {
    const c = new MagClient({ portal: `${base}/stalker_portal/c/`, mac: GOOD_MAC, model: 'MAG254' });
    const entries = await c.fetchCatalog();
    assert.equal(entries.filter((e) => e.kind === 'live').length, 2);
    assert.equal(entries.find((e) => e.kind === 'live')!.group, 'Info');
    // Rubrique adultes absente de la liste complète (comme sur le portail Box Maroc) : lue rubrique par rubrique.
    const charme = entries.find((e) => e.name === 'Chaîne charme');
    assert.equal(charme?.group, 'ADULTS | OTT', 'rubrique adultes récupérée');
    assert.deepEqual(state.rubriques, ['9'], 'seules les rubriques absentes sont demandées');
    assert.equal(entries.find((e) => e.kind === 'movie')!.name, 'Film A');
    assert.equal(entries.filter((e) => e.kind === 'series').length, 2);
    // Jeton expiré : renouvelé automatiquement.
    state.expireNext = true;
    const link = await c.createLink({ cmd: 'cmdA', type: 'vod' });
    assert.equal(link, 'http://stream.example/cmdA?series=');
    assert.ok(state.handshakes >= 2);
    assert.deepEqual([...state.macsSeen], [GOOD_MAC], 'une seule MAC envoyée au portail');
  } finally { server.close(); }
});

test('MAC refusée : message clair, aucune autre MAC essayée', async () => {
  const { server, state } = fakePortal();
  const base = await listen(server);
  try {
    const c = new MagClient({ portal: `${base}/stalker_portal/c/`, mac: '00:1A:79:AA:BB:CC', model: 'MAG250' });
    await assert.rejects(c.fetchCatalog(), (e: any) => e instanceof MacRefusedError && e.message === MAC_REFUSED);
    assert.equal(MAC_REFUSED, 'MAC non autorisée : à faire enregistrer chez votre fournisseur');
    assert.deepEqual([...state.macsSeen], ['00:1A:79:AA:BB:CC']);
  } finally { server.close(); }
});

test('journal : MAC et adresse du portail masquées', () => {
  registerSecret('http://mon-portail.example:8080/c/');
  const out = mask('Erreur sur http://mon-portail.example:8080/c/ (hôte mon-portail.example:8080) avec 00:1A:79:12:34:56 et 00%3A1A%3A79%3A12%3A34%3A56');
  assert.ok(!out.includes('mon-portail'));
  assert.ok(!/00:1A:79/i.test(out));
  assert.ok(!/00%3A1A/i.test(out));
});

test('portail : catégories VOD inattendues sans perdre la TV en direct', async () => {
  const { server } = fakePortal();
  const orig = server.listeners('request')[0] as any;
  server.removeAllListeners('request');
  server.on('request', (req, res) => {
    if (/type=vod/.test(req.url!) && /get_categories/.test(req.url!)) { res.writeHead(200).end(JSON.stringify({ js: {} })); return; }
    orig(req, res);
  });
  const base = await listen(server);
  try {
    const c = new MagClient({ portal: `${base}/stalker_portal/c/`, mac: GOOD_MAC, model: 'MAG250' });
    const entries = await c.fetchCatalog();
    assert.equal(entries.filter((e) => e.kind === 'live').length, 2);
  } finally { server.close(); }
});

test('portail : chaînes transmises avant la fin du catalogue', async () => {
  const { server } = fakePortal();
  const base = await listen(server);
  try {
    const c = new MagClient({ portal: `${base}/stalker_portal/c/`, mac: GOOD_MAC, model: 'MAG351' as any });
    const steps: number[] = [];
    await c.fetchCatalog({ onProgress: (e) => steps.push(e.length) });
    assert.equal(steps[0], 2, 'les chaînes (rubrique adultes comprise) arrivent en premier, seules');
    assert.ok(steps.at(-1)! > 1);
  } finally { server.close(); }
});

test('create_link : formats de réponse des portails', async () => {
  const { linkFromResponse, extractUrl } = await import('../src/sources/mag.ts');
  assert.equal(linkFromResponse({ cmd: 'ffmpeg http://h/live/1.ts' }), 'http://h/live/1.ts');
  assert.equal(linkFromResponse({ cmd: 'ffrt2 http://h/a.m3u8?t=1' }), 'http://h/a.m3u8?t=1');
  assert.equal(linkFromResponse({ url: 'http://h/x' }), 'http://h/x');
  assert.equal(linkFromResponse('http://h/y'), 'http://h/y');
  assert.equal(linkFromResponse({ cmd: 'ffmpeg http://localhost/ch/1_' }), null);
  assert.equal(linkFromResponse({ cmd: '' }), null);
  assert.equal(extractUrl('auto http://h/z extra'), 'http://h/z');
});

test('rechargement du portail : nouvelles chaînes (rubrique adultes) ajoutées sans attendre la fin des séries', async () => {
  const { server, state } = fakePortal();
  const base = await listen(server);
  const db = await import('../src/db.ts');
  const svc = await import('../src/services.ts');
  try {
    const src = db.createSource('Box', 'mag', { portal: `${base}/stalker_portal/c/`, mac: GOOD_MAC, model: 'MAG351' });
    state.sansAdultes = true;
    await svc.refreshSource(src.id);                       // premier chargement, sans rubrique adultes
    const charme = () => db.listEntriesOfSource(src.id).filter((e) => e.name === 'Chaîne charme').length;
    assert.equal(charme(), 0);
    state.sansAdultes = false;
    let liberer!: () => void;
    state.seriesBloquees = new Promise<void>((r) => { liberer = r; });
    const fin = svc.refreshSource(src.id);                  // rechargement : séries bloquées (portail lent)
    for (let i = 0; i < 50 && !charme(); i++) await new Promise((r) => setTimeout(r, 50));
    assert.equal(charme(), 1, 'chaîne adultes en base avant la fin des séries');
    assert.ok(db.listEntriesOfSource(src.id).some((e) => e.kind === 'movie'), 'rien retiré en route');
    liberer();
    await fin;
    assert.equal(charme(), 1);
  } finally { server.close(); }
});

test('guide des programmes : en cours puis à suivre, sans compter comme activité de l\'émulateur', async () => {
  const { server, state } = fakePortal();
  const base = await listen(server);
  try {
    const c = new MagClient({ portal: `${base}/stalker_portal/c/`, mac: GOOD_MAC, model: 'MAG254' });
    await c.programmes('10');   // ouvre la session (le handshake, lui, compte)
    const avant = etatEmulateur().arretAutoDansSec!;
    await new Promise((r) => setTimeout(r, 1100));
    const progs = await c.programmes('10');
    assert.deepEqual(progs.map((p) => p.titre), ['Journal', 'Météo'], 'programmes sans titre écartés, dans l\'ordre');
    assert.ok(progs[0].debut < Date.now() / 1000 && progs[0].fin > Date.now() / 1000, 'le premier est en cours');
    assert.ok(etatEmulateur().arretAutoDansSec! < avant, 'la demande du guide ne repousse pas l\'arrêt automatique');
    assert.deepEqual(state.epg, ['10', '10']);
  } finally { server.close(); }
});

test('guide des programmes : formats de réponse du portail', () => {
  assert.deepEqual(lireProgrammes({ data: [{ name: 'A', start_timestamp: 100, duration: 50 }] }), [{ debut: 100, fin: 150, titre: 'A' }]);
  assert.deepEqual(lireProgrammes(null), []);
  assert.deepEqual(lireProgrammes([{ name: 'B', start_timestamp: 0, stop_timestamp: 10 }]), []);
});
