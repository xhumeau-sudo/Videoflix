import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { openDb, setSetting } from '../src/db.ts';
import { MagClient } from '../src/sources/mag.ts';
import { proxyUrl, remuxUrl, handleProxy, handleRemux, hasFfmpeg } from '../src/proxy.ts';
import { activerEmulateur, arreterEmulateur, etatEmulateur, MagStoppedError, setPriseReglages, stopPrise, controlerPrise, tourPrise, verifierInactivite, suivreFlux, signalerLecture, INACTIVITE_MS } from '../src/emulateur.ts';

// Interrupteur de l'émulateur MAG (16/12) : arrêté, plus AUCUNE requête vers le portail et les lectures en cours
// sont coupées ; actif, un ordre d'arrêt part vers la prise Box Maroc (Maison Plaisir) dès l'activation puis toutes les 30 s.

openDb(':memory:');
const MAC = '00:1A:79:12:34:56';
const servers: Server[] = [];
const listen = async (s: Server) => { servers.push(s); await new Promise<void>((r) => s.listen(0, '127.0.0.1', r)); return `http://127.0.0.1:${(s.address() as AddressInfo).port}`; };
after(() => { stopPrise(); for (const s of servers) { s.closeAllConnections?.(); s.close(); } });

/** Faux portail : compte les requêtes ; `lent` retient la réponse ; /flux envoie des octets sans fin. */
let ts: Buffer = Buffer.alloc(188 * 10, 0x47);
if (hasFfmpeg()) {
  const f = join(mkdtempSync(join(tmpdir(), 'vfx-emu-')), 'in.ts');
  execFileSync('ffmpeg', ['-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc=size=160x120:rate=25', '-f', 'lavfi', '-i', 'sine=frequency=440',
    '-t', '2', '-c:v', 'libx264', '-g', '25', '-c:a', 'ac3', '-f', 'mpegts', f]);
  ts = readFileSync(f);
}

function portail(opts: { lent?: boolean } = {}) {
  const st = { requetes: 0, fluxOuverts: 0 };
  const srv = createServer((req, res) => {
    st.requetes++;
    if (req.url!.startsWith('/flux')) {
      st.fluxOuverts++;
      res.writeHead(200, { 'Content-Type': 'video/mp2t' });
      let i = 0;
      const t = setInterval(() => { res.write(ts.subarray(i, i + 188 * 50)); i = (i + 188 * 50) % ts.length; }, 20);
      res.on('close', () => { clearInterval(t); st.fluxOuverts--; });
      return;
    }
    const q = Object.fromEntries(new URL(req.url!, 'http://x').searchParams);
    const send = () => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ js: q.action === 'handshake' ? { token: 't1' } : { id: '1' } })); };
    if (opts.lent) setTimeout(send, 3000); else send();
  });
  return { srv, st };
}

/** Faux Vidéoflix : seulement le relais. */
async function relais() {
  return listen(createServer((req, res) => {
    const token = req.url!.split('/')[3];
    void (req.url!.startsWith('/api/remux/') ? handleRemux(req, res, token) : handleProxy(req, res, token));
  }));
}

test('émulateur arrêté par défaut : aucune requête ne part vers le portail', async () => {
  const { srv, st } = portail();
  const url = await listen(srv);
  assert.equal(etatEmulateur().actif, false);
  const c = new MagClient({ portal: `${url}/c/`, mac: MAC, model: 'MAG351' });
  await assert.rejects(c.authenticate(), MagStoppedError);
  assert.equal(st.requetes, 0);
  assert.ok(etatEmulateur().refuseesDepuisArret >= 1);
});

test('arrêt pendant une requête au portail : interrompue tout de suite, 0 connexion restante', async () => {
  const { srv } = portail({ lent: true });
  const url = await listen(srv);
  setSetting('magEmulateur', true);
  const c = new MagClient({ portal: `${url}/c/`, mac: MAC, model: 'MAG351' });
  const enCours = c.authenticate();
  const refus = assert.rejects(enCours, MagStoppedError);
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(etatEmulateur().requetesEnCours >= 1, true);
  const t0 = Date.now();
  const etat = await arreterEmulateur();
  await refus;
  assert.ok(Date.now() - t0 < 1500, 'pas d\'attente de la réponse du portail');
  assert.equal(etat.connexions, 0);
  assert.equal(etat.coupe, true);
});

test('arrêt : lecture relayée du portail coupée net, et refusée ensuite', async () => {
  const { srv, st } = portail();
  const url = await listen(srv);
  const base = await relais();
  setSetting('magEmulateur', true);
  const lien = proxyUrl(`${url}/flux/1.ts`, 'mag:1');
  const r = await fetch(base + lien);
  assert.equal(r.status, 200);
  const lecteur = r.body!.getReader();
  await lecteur.read();
  assert.equal(etatEmulateur().lecturesEnCours, 1);
  const etat = await arreterEmulateur();
  assert.equal(etat.lecturesEnCours, 0);
  assert.equal(etat.coupe, true);
  await assert.rejects(async () => { for (;;) { const x = await lecteur.read(); if (x.done) throw new Error('fin'); } });
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(st.fluxOuverts, 0, 'plus aucune connexion vers le fournisseur');
  const avant = st.requetes;
  const encore = await fetch(base + lien);
  assert.equal(encore.status, 403);
  assert.equal(st.requetes, avant, 'refusé sans contacter le fournisseur');
});

test('arrêt : conversion ffmpeg d\'un flux du portail coupée aussi', { skip: !hasFfmpeg() && 'ffmpeg absent' }, async () => {
  const { srv, st } = portail();
  const url = await listen(srv);
  const base = await relais();
  setSetting('magEmulateur', true);
  const r = await fetch(base + remuxUrl(`${url}/flux/2.ts`, 'mag:1'));
  assert.equal(r.status, 200);
  await new Promise((res) => setTimeout(res, 200));
  assert.equal(etatEmulateur().lecturesEnCours, 1);
  const etat = await arreterEmulateur();
  assert.equal(etat.connexions, 0);
  await r.body?.cancel().catch(() => {});
  await new Promise((res) => setTimeout(res, 200));
  assert.equal(st.fluxOuverts, 0);
});

test('activation : ordre d\'arrêt envoyé à la prise Box Maroc avec la clé, arrêt de l\'envoi à l\'arrêt', async () => {
  const recus: { url: string; cle: string | undefined; methode: string }[] = [];
  const maison = await listen(createServer((req, res) => {
    recus.push({ url: req.url!, cle: req.headers['x-service-key'] as string | undefined, methode: req.method! });
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ id: 'prise-box', on: false }));
  }));
  setPriseReglages({ url: maison, id: 'prise-box', cle: 'k'.repeat(40) });
  const etat = await activerEmulateur();
  assert.equal(etat.actif, true);
  assert.deepEqual(recus, [{ url: '/api/ext/prises/prise-box/eteindre', cle: 'k'.repeat(40), methode: 'POST' }]);
  assert.ok(etat.prise.dernierSucces);
  assert.equal(etat.prise.derniereErreur, null);
  await arreterEmulateur();
  assert.equal(etatEmulateur().actif, false);
});

test('toutes les 30 s : état lu, ordre d\'arrêt seulement si la prise est allumée', async () => {
  const recus: string[] = [];
  let on = false;
  const maison = await listen(createServer((req, res) => {
    recus.push(`${req.method} ${req.url} ${req.headers['x-service-key'] === 'k'.repeat(40) ? 'clé' : 'sans clé'}`);
    if (req.method === 'POST') on = false;
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ id: 'prise-box', online: true, on, power_w: on ? 7.5 : 0, current_ma: 61, voltage_v: 233.9, lu_a: '2026-12-20T20:58:00+01:00', service: 'videoflix' }));
  }));
  setPriseReglages({ url: maison, id: 'prise-box', cle: 'k'.repeat(40) });
  await activerEmulateur();
  assert.deepEqual(recus, ['POST /api/ext/prises/prise-box/eteindre clé'], 'activation : ordre d\'arrêt direct');

  recus.length = 0;
  assert.equal(await controlerPrise(), true);
  assert.deepEqual(recus, ['GET /api/ext/prises/prise-box/etat clé'], 'éteinte : lecture seule');
  assert.equal(etatEmulateur().prise.allumee, false);
  assert.equal(etatEmulateur().prise.puissanceW, 0);

  recus.length = 0;
  on = true;                                   // quelqu'un rallume la vraie box
  assert.equal(await controlerPrise(), true);
  assert.deepEqual(recus, ['GET /api/ext/prises/prise-box/etat clé', 'POST /api/ext/prises/prise-box/eteindre clé']);
  assert.equal(etatEmulateur().prise.allumee, false);
  assert.ok(etatEmulateur().prise.derniereExtinction);
  await arreterEmulateur();
});

test('sans contrôle : ordre d\'arrêt à l\'activation seulement ; contrôle relancé ensuite à la demande', async () => {
  const recus: string[] = [];
  const maison = await listen(createServer((req, res) => {
    recus.push(`${req.method} ${req.url}`);
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ id: 'prise-box', on: true, online: true }));
  }));
  setPriseReglages({ url: maison, id: 'prise-box', cle: 'k'.repeat(40) });
  const etat = await activerEmulateur({ controle: false });
  assert.equal(etat.controle, false);
  assert.deepEqual(recus, ['POST /api/ext/prises/prise-box/eteindre']);
  await tourPrise();
  assert.deepEqual(recus, ['POST /api/ext/prises/prise-box/eteindre'], 'aucune lecture sans contrôle');
  await arreterEmulateur();

  recus.length = 0;
  await activerEmulateur({ controle: true });
  await tourPrise();
  assert.deepEqual(recus, ['POST /api/ext/prises/prise-box/eteindre', 'GET /api/ext/prises/prise-box/etat', 'POST /api/ext/prises/prise-box/eteindre']);
  assert.equal(etatEmulateur().controle, true);
  await arreterEmulateur();
});

test('seul « on » décide : watts en retard sur le relais ignorés ; historique des contrôles gardé', async () => {
  const recus: string[] = [];
  let corps: any = { id: 'prise-box', online: true, on: false, power_w: 7.7 };   // vient d'être éteinte : watts pas à jour
  const maison = await listen(createServer((req, res) => {
    recus.push(`${req.method} ${req.url}`);
    const r = req.method === 'POST' ? { id: 'prise-box', on: false, online: true } : corps;
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(r));
  }));
  setPriseReglages({ url: maison, id: 'prise-box', cle: 'k'.repeat(40) });
  await activerEmulateur({ controle: true });
  recus.length = 0;
  assert.equal(await controlerPrise(), true);
  assert.deepEqual(recus, ['GET /api/ext/prises/prise-box/etat'], 'on false : rien envoyé malgré 7,7 W');

  recus.length = 0;
  corps = { id: 'prise-box', online: true, on: true, power_w: 0 };            // vient d'être allumée : 0 W pas à jour
  assert.equal(await controlerPrise(), true);
  assert.deepEqual(recus, ['GET /api/ext/prises/prise-box/etat', 'POST /api/ext/prises/prise-box/eteindre']);

  recus.length = 0;
  corps = { id: 'prise-box', online: true, power_w: 7.7 };                    // sans « on » : illisible
  assert.equal(await controlerPrise(), false);
  assert.deepEqual(recus, ['GET /api/ext/prises/prise-box/etat']);

  const h = etatEmulateur().prise.historique;
  assert.deepEqual(h.slice(0, 4).map((x) => [x.origine, x.on, x.action.split(' ')[0]]),
    [['minuterie', null, 'erreur'], ['minuterie', true, 'ordre'], ['minuterie', false, 'rien'], ['activation', null, 'ordre']]);
  await arreterEmulateur();
});

test('état illisible, prise hors ligne ou erreur 502 : erreur visible, aucun ordre envoyé', async () => {
  const recus: string[] = [];
  let corps: any = { on: 'oui' };
  let code = 200;
  const maison = await listen(createServer((req, res) => {
    recus.push(`${req.method} ${req.url}`);
    res.writeHead(code, { 'Content-Type': 'application/json' }).end(JSON.stringify(corps));
  }));
  setPriseReglages({ url: maison, id: 'prise-box', cle: 'k'.repeat(40) });
  await activerEmulateur();
  recus.length = 0;
  assert.equal(await controlerPrise(), false);
  assert.match(etatEmulateur().prise.derniereErreur!, /illisible/);
  corps = { id: 'prise-box', online: false, service: 'videoflix' };   // prise qui ne répond pas : ni « on » ni mesures
  assert.equal(await controlerPrise(), false);
  assert.match(etatEmulateur().prise.derniereErreur!, /hors ligne/);
  code = 502; corps = { id: 'prise-box', online: false, error: 'État illisible' };
  assert.equal(await controlerPrise(), false);
  assert.equal(etatEmulateur().prise.derniereErreur, 'État illisible');
  assert.deepEqual(recus, ['GET /api/ext/prises/prise-box/etat', 'GET /api/ext/prises/prise-box/etat', 'GET /api/ext/prises/prise-box/etat']);
  assert.equal(etatEmulateur().prise.echecsDeSuite, 3);
  await arreterEmulateur();
});

test('prise injoignable : l\'erreur est visible dans l\'état', async () => {
  setPriseReglages({ url: 'http://127.0.0.1:9', cle: 'k'.repeat(40) });
  const etat = await activerEmulateur();
  assert.ok(etat.prise.derniereErreur);
  assert.equal(etat.prise.echecsDeSuite, 1);
  await arreterEmulateur();
});

test('arrêt pendant le chargement du catalogue : jamais de liste partielle à la place du cache', async () => {
  const { srv } = portail();
  const url = await listen(srv);
  setSetting('magEmulateur', true);
  const c = new MagClient({ portal: `${url}/c/`, mac: MAC, model: 'MAG351' });
  let progres = 0;
  await assert.rejects(c.fetchCatalog({ onProgress: () => { if (progres++ === 0) void arreterEmulateur(); } }), MagStoppedError);
});

test('30 min sans activité (film en pause compris) : émulateur arrêté automatiquement, lecture ouverte coupée', async () => {
  setPriseReglages({ url: 'http://127.0.0.1:9', cle: 'k'.repeat(40) });
  await activerEmulateur();
  const t0 = Date.now();
  assert.equal(await verifierInactivite(t0 + INACTIVITE_MS - 60_000), false, 'encore actif à 29 min');
  assert.ok(etatEmulateur().arretAutoDansSec! > 0);

  // Le lecteur joue : chaque signal repousse l'arrêt.
  signalerLecture();
  assert.equal(await verifierInactivite(Date.now() + INACTIVITE_MS - 1000), false, 'le compteur repart du dernier signal de lecture');

  // Film en pause : la connexion reste ouverte mais plus aucun signal → coupé au bout de 30 min.
  let coupee = false;
  suivreFlux(() => { coupee = true; });
  assert.equal(await verifierInactivite(Date.now() + INACTIVITE_MS + 1000), true);
  assert.equal(coupee, true, 'lecture en pause coupée');
  const e = etatEmulateur();
  assert.equal(e.actif, false);
  assert.equal(e.arretAuto, true);
  assert.equal(e.coupe, true);
  await activerEmulateur();
  assert.equal(etatEmulateur().arretAuto, false);
  await arreterEmulateur();
});
