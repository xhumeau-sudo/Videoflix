import { readFileSync } from 'node:fs';
import { Worker } from 'node:worker_threads';
import * as db from './db.ts';
import type { Entry, Kind, Quality, RawEntry, Source } from './types.ts';
import { parseM3U } from './sources/m3u.ts';
import { parseImport } from './sources/table.ts';
import { blenderFilms } from './sources/suggested.ts';
import { fetchArchiveFilms } from './sources/archive.ts';
import { fetchJellyfinLibrary, type JellyfinConfig } from './sources/jellyfin.ts';
import { MagClient, MacRefusedError, type MagConfig } from './sources/mag.ts';
import { classify } from './catalog/classify.ts';
import { detectQuality, extractYear, isSeparator, parseSeasonEpisode, qualityFromHeight } from './catalog/normalize.ts';
import { buildCatalog, type Item } from './catalog/merge.ts';
import { fetchText, fetchWithTimeout } from './http.ts';
import { log, registerSecret } from './log.ts';
import { setHeaderProvider } from './proxy.ts';
import { emulateurActif, surArret, MagStoppedError } from './emulateur.ts';

// ---------------------------------------------------------------------------
// Clients persistants (portail MAG : un client par source, donc un seul jeton)
// ---------------------------------------------------------------------------
const magClients = new Map<number, { key: string; client: MagClient }>();

export function magClient(src: Source): MagClient {
  const cfg = src.config as MagConfig;
  const k = `${cfg.portal}|${cfg.mac}|${cfg.model}`;
  const cur = magClients.get(src.id);
  if (cur && cur.key === k) return cur.client;
  const client = new MagClient(cfg);
  magClients.set(src.id, { key: k, client });
  setHeaderProvider(`mag:${src.id}`, () => client.playbackHeaders());
  return client;
}

// Émulateur arrêté : jetons du portail oubliés (le prochain usage refera un handshake, une fois réactivé).
surArret(() => magClients.clear());

export function forgetSource(id: number): void {
  magClients.delete(id);
  setHeaderProvider(`mag:${id}`, null);
}

/** Déclare les secrets des sources au démarrage (pour masquer les journaux). */
export function registerSourceSecrets(): void {
  for (const s of db.listSources({ comptes: false })) {
    if (s.type === 'mag') { registerSecret(s.config.portal); registerSecret(s.config.mac); }
    if (s.type === 'jellyfin') registerSecret(s.config.apiKey);
  }
}

// ---------------------------------------------------------------------------
// Rafraîchissement d'une source
// ---------------------------------------------------------------------------
const FRENCH_RE = /\b(fr|fra|french|francais|français)\b|\.fr(@|$)|\[fr\]/i;

function finalize(raw: RawEntry[], opts: { liveOnly?: boolean; frenchOnly?: boolean }): (RawEntry & { kind: Kind; quality: Quality })[] {
  const out: (RawEntry & { kind: Kind; quality: Quality })[] = [];
  const seen = new Set<string>();
  for (const e of raw) {
    if (opts.frenchOnly && !(FRENCH_RE.test(e.tvgId || '') || FRENCH_RE.test(e.name) || FRENCH_RE.test(e.group || ''))) continue;
    if (seen.has(e.url) || isSeparator(e.name)) continue;
    seen.add(e.url);
    const kind = classify(e, { liveOnly: opts.liveOnly });
    const r: RawEntry & { kind: Kind; quality: Quality } = { ...e, kind, quality: e.quality || detectQuality(`${e.name} ${e.tvgId ?? ''}`) };
    if (kind !== 'live' && !r.year) r.year = extractYear(e.name);
    if (kind === 'series' && (r.season == null || r.episode == null)) {
      const se = parseSeasonEpisode(e.name);
      if (!se) continue;
      r.season = se.season; r.episode = se.episode; r.seriesName = r.seriesName || se.show || e.group || e.name;
    }
    out.push(r);
  }
  return out;
}

const refreshing = new Map<number, Promise<Source>>();

/** Rafraîchit une source ; un second appel pendant un rafraîchissement attend le premier. */
export function refreshSource(id: number): Promise<Source> {
  const cur = refreshing.get(id);
  if (cur) return cur;
  const p = doRefresh(id).finally(() => refreshing.delete(id));
  refreshing.set(id, p);
  return p;
}

async function doRefresh(id: number): Promise<Source> {
  const src = db.getSource(id);
  if (!src) throw new Error('Source introuvable');
  let rien = false;
  try {
    let raw: RawEntry[] = [];
    const c = src.config;
    switch (src.type) {
      case 'm3u-url': raw = parseM3U(await fetchText(c.url, { timeoutMs: 60000 }), c.url); break;
      case 'm3u-file': raw = parseImport(readFileSync(c.path), c.file || c.path); break;
      case 'blender': raw = blenderFilms(); break;
      case 'archive': raw = await fetchArchiveFilms(Number(c.maxItems) || 300); break;
      case 'jellyfin': {
        const r = await fetchJellyfinLibrary(c as JellyfinConfig, id);
        // Relit la config : elle a pu être modifiée pendant le rafraîchissement.
        const now = db.getSource(id)?.config;
        if (now && !now.userId && now.url === c.url && now.apiKey === c.apiKey && now.userName === c.userName) {
          db.updateSource(id, { config: { ...now, userId: r.userId } });
        }
        raw = r.entries;
        break;
      }
      case 'mag': {
        // Les chaînes s'affichent dès qu'elles sont reçues, puis films et séries au fil de l'eau.
        // Mise à jour partielle : la liste déjà en cache reste entière pendant le rechargement.
        // Seulement au tout premier chargement : ensuite la liste en cache reste affichée telle quelle et
        // seules les différences sont écrites à la fin (le NAS n'a pas le temps de tout recalculer en route).
        const firstLoad = db.countEntries(id) === 0;
        let last = 0;
        let directsEcrits = false;
        const onProgress = (partial: RawEntry[]) => {
          // Rechargement : les chaînes (rubriques nouvelles comme les adultes comprises) sont ajoutées dès qu'elles
          // sont reçues, une seule fois, sans attendre les centaines de milliers d'épisodes de séries (16/12 : plus
          // d'une demi-heure). Écriture partielle : rien n'est retiré avant la fin.
          if (!firstLoad) {
            if (directsEcrits) return;
            directsEcrits = true;
            const directs = partial.filter((e) => e.kind === 'live');
            const d = db.replaceEntries(id, finalize(directs, { liveOnly: !!c.liveOnly, frenchOnly: !!c.frenchOnly }).filter((e) => e.kind === 'live'), { partial: true });
            log.info(`Source « ${src.name} » : ${directs.length} chaînes reçues (${d.added} nouvelles), films et séries en cours…`);
            invalidateCatalog({ background: true });   // toujours : un écart de comptage ne doit pas cacher les chaînes reçues
            return;
          }
          if (Date.now() - last < 30000) return;
          last = Date.now();
          db.replaceEntries(id, finalize(partial, {}), { partial: true });
          invalidateCatalog({ background: true });
        };
        raw = await magClient(src).fetchCatalog({ vod: c.vod !== false, series: c.series !== false, onProgress });
        break;
      }
    }
    const tw = Date.now();
    const diff = db.replaceEntries(id, finalize(raw, { liveOnly: !!c.liveOnly, frenchOnly: !!c.frenchOnly }));
    log.info(`Source « ${src.name} » : écriture en base ${Date.now() - tw} ms`);
    db.markRefreshed(id, null);
    // Case « Vérifier les flux » : chaque flux est sondé, ceux qui ne répondent pas sont écartés du catalogue.
    if (c.checkStreams) void testStreams({ sourceId: id });
    lastDiffs.set(id, diff);
    rien = diff.added + diff.removed + (diff.changed ?? 0) === 0;
    log.info(`Source « ${src.name} » rafraîchie : ${raw.length} entrées (+${diff.added} / -${diff.removed})`);
  } catch (err) {
    const msg = err instanceof MacRefusedError || err instanceof MagStoppedError ? err.message : `Échec du rafraîchissement : ${err instanceof Error ? err.message : String(err)}`;
    db.markRefreshed(id, msg);
    log.warn(`Source « ${src.name} » :`, msg);
    throw new Error(msg);
  } finally {
    // Rien n'a changé : le catalogue en mémoire reste bon. Le reconstruire figeait le NAS 15 à 20 s à chaque mise à jour.
    if (!rien) invalidateCatalog({ background: true });
  }
  return db.getSource(id)!;
}

export function isRefreshing(id: number): boolean { return refreshing.has(id); }

// ---------------------------------------------------------------------------
// Bouton « Mettre à jour » : toutes les sources, en différentiel
// ---------------------------------------------------------------------------
const lastDiffs = new Map<number, db.EntryDiff>();
export interface UpdateState {
  running: boolean; startedAt: string | null; finishedAt: string | null;
  sources: { id: number; name: string; state: 'en cours' | 'terminée' | 'erreur'; added?: number; removed?: number; error?: string }[];
  added: Record<'live' | 'movie' | 'series', number>; removed: number;
}
let update: UpdateState = { running: false, startedAt: null, finishedAt: null, sources: [], added: { live: 0, movie: 0, series: 0 }, removed: 0 };
export function updateState(): UpdateState { return update; }

/** Recharge toutes les sources actives ; seules les différences sont écrites, et les fiches des nouveautés passent en premier. */
export function updateAll(): UpdateState {
  if (update.running) return update;
  // Émulateur MAG arrêté : le portail n'est pas interrogé (la liste en cache reste affichée).
  const sources = db.listSources({ comptes: false }).filter((s) => s.enabled && (s.type !== 'mag' || emulateurActif()));
  const state: UpdateState = {
    running: true, startedAt: new Date().toISOString(), finishedAt: null,
    sources: sources.map((s) => ({ id: s.id, name: s.name, state: 'en cours' })), added: { live: 0, movie: 0, series: 0 }, removed: 0,
  };
  update = state;
  void Promise.all(sources.map(async (s, i) => {
    const row = state.sources[i];
    try {
      await refreshSource(s.id);
      const d = lastDiffs.get(s.id);
      row.state = 'terminée';
      row.added = d?.added ?? 0;
      row.removed = d?.removed ?? 0;
      if (d) {
        for (const k of ['live', 'movie', 'series'] as const) state.added[k] += d.addedByKind[k];
        state.removed += d.removed;
      }
    } catch (err) {
      row.state = 'erreur';
      row.error = err instanceof Error ? err.message : String(err);
    }
  })).then(() => {
    state.running = false;
    state.finishedAt = new Date().toISOString();
    // Chaque source a déjà mis le catalogue à jour si elle a changé : pas de reconstruction en plus.
    onUpdated?.();
  });
  return state;
}
let onUpdated: (() => void) | null = null;
/** Appelé à la fin d'une mise à jour (ex. : récupérer d'abord les fiches des nouveautés). */
export function setOnUpdated(fn: () => void): void { onUpdated = fn; }

// ---------------------------------------------------------------------------
// Catalogue fusionné (mis en cache, reconstruit après chaque changement)
// ---------------------------------------------------------------------------
type Catalog = { items: Item[]; byKey: Map<string, Item> };
let catalog: Catalog | null = null;

let rebuildTimer: ReturnType<typeof setTimeout> | null = null;
let onRebuilt: ((next: Catalog) => Promise<void> | void) | null = null;
let afterSwap: (() => void) | null = null;
/**
 * `prepare` : appelé avec le nouveau catalogue avant qu'il ne soit servi (cartes préparées en tâche de fond) ;
 * `done` : juste après qu'il est servi.
 */
export function setOnCatalogRebuilt(prepare: (next: Catalog) => Promise<void> | void, done?: () => void): void { onRebuilt = prepare; afterSwap = done ?? null; }

/**
 * Démarrage : le catalogue est préparé dans un fil à part (avant : 40 s de lecture et de regroupement puis 15 s de cartes
 * sur le fil principal, le serveur ne répondait plus pendant une minute et gardait 1,1 Go de mémoire ensuite).
 */
let premier: Promise<void> | null = null;
export function startCatalog(): Promise<void> {
  if (!premier) {
    premier = new Promise((r) => waiters.push(r));
    rebuildInWorker();
  }
  return premier;
}
/** Catalogue pas encore prêt après le démarrage : promesse à attendre, sinon null. */
export function catalogPending(): Promise<void> | null { return catalog ? null : premier; }

/**
 * Catalogue à refaire. Par défaut tout de suite (action de l'utilisateur) ; en tâche de fond
 * (rechargement d'une source en cours), l'ancien reste servi le temps de préparer le nouveau.
 */
export function invalidateCatalog(opts: { background?: boolean } = {}): void {
  if (!opts.background || !catalog) { catalog = null; return; }
  // Tâche de fond : l'ancien catalogue reste servi pendant que le nouveau se prépare dans un fil à part.
  if (rebuildTimer) return;
  rebuildTimer = setTimeout(() => { rebuildTimer = null; rebuildInWorker(); }, 3000);
}

let workerRunning = false;
let workerAgain = false;
const waiters: (() => void)[] = [];
/** Attend la fin de la reconstruction en cours (rafraîchissement manuel : la réponse montre déjà le nouveau contenu). */
export function catalogReady(): Promise<void> {
  if (!rebuildTimer && !workerRunning) return Promise.resolve();
  if (rebuildTimer) { clearTimeout(rebuildTimer); rebuildTimer = null; rebuildInWorker(); }
  return new Promise((r) => waiters.push(r));
}
function wakeWaiters(): void { if (!workerRunning && !rebuildTimer) for (const r of waiters.splice(0)) r(); }
function rebuildInWorker(): void {
  if (db.dbFile === ':memory:') {   // tests : base en mémoire, pas de fil possible
    catalog = null; getCatalog(); afterSwap?.(); wakeWaiters(); return;
  }
  if (workerRunning) { workerAgain = true; return; }
  workerRunning = true;
  const t0 = Date.now();
  const w = new Worker(new URL('./catalog-worker.ts', import.meta.url), { workerData: { file: db.dbFile } });
  const done = () => {
    workerRunning = false;
    if (workerAgain) { workerAgain = false; rebuildInWorker(); } else wakeWaiters();
  };
  let recu = false;
  w.once('message', (m: { items: Item[]; entries: number; readMs: number; buildMs: number }) => {
    recu = true;
    const t1 = Date.now();
    const next: Catalog = { items: m.items, byKey: new Map(m.items.map((i) => [i.key, i])) };
    log.info(`Catalogue (fil à part) : ${m.entries} entrées lues en ${m.readMs} ms, ${m.items.length} titres en ${m.buildMs} ms, reçu en ${Date.now() - t1} ms, total ${Date.now() - t0} ms`);
    // L'ancien catalogue (et ses cartes) reste servi pendant que les cartes du nouveau se préparent.
    void Promise.resolve().then(() => onRebuilt?.(next)).catch((err) => log.warn('Cartes :', String(err))).then(() => {
      catalog = next;
      try { afterSwap?.(); } catch (err) { log.warn('Cartes :', String(err)); }
      done();
    });
  });
  w.once('error', (err) => {
    log.warn('Catalogue (fil à part) :', String(err));
    if (!recu) { if (!catalog) getCatalog(); done(); }   // repli : construit ici plutôt que de rester sans catalogue
  });
  w.once('exit', () => { if (workerRunning && !recu) done(); });
}

export function getCatalog(): { items: Item[]; byKey: Map<string, Item> } {
  if (!catalog) {
    const t0 = Date.now();
    const entries = db.listEnabledEntries();
    const t1 = Date.now();
    const sources = db.listSources({ comptes: false }).filter((s) => s.enabled).map((s) => ({ id: s.id, name: s.name, type: s.type }));
    const items = buildCatalog(entries, sources, db.allStreamChoices());
    catalog = { items, byKey: new Map(items.map((i) => [i.key, i])) };
    log.info(`Catalogue : ${entries.length} entrées lues en ${t1 - t0} ms, ${items.length} titres en ${Date.now() - t1} ms`);
  }
  return catalog;
}

export function entryById(id: number): Entry | undefined {
  // Lu en base : le catalogue ne garde pas les 300 000+ entrées en mémoire.
  return db.getEntry(id);
}

// ---------------------------------------------------------------------------
// Test des flux
// ---------------------------------------------------------------------------
export interface ProbeResult { ok: boolean; quality?: Quality }

/** Teste une adresse : réponse HTTP valide, et pour le HLS la meilleure résolution annoncée. */
export async function probeUrl(url: string, headers: Record<string, string> = {}, timeoutMs = 10000): Promise<ProbeResult> {
  try {
    const r = await fetchWithTimeout(url, { headers: { 'User-Agent': 'Mozilla/5.0 (Videoflix)', Range: 'bytes=0-65535', ...headers }, timeoutMs });
    if (!(r.ok || r.status === 206)) { await r.body?.cancel(); return { ok: false }; }
    const ct = r.headers.get('content-type') || '';
    if (/mpegurl/i.test(ct) || /\.m3u8?(\?|$)/i.test(r.url || url)) {
      const text = (await r.text()).slice(0, 200000);
      if (!text.includes('#EXTM3U')) return { ok: false };
      const heights = [...text.matchAll(/RESOLUTION=\d+x(\d+)/gi)].map((m) => Number(m[1]));
      return { ok: true, quality: heights.length ? qualityFromHeight(Math.max(...heights)) : undefined };
    }
    if (/text\/html/i.test(ct)) { await r.body?.cancel(); return { ok: false }; }
    await r.body?.cancel();
    return { ok: true };
  } catch {
    return { ok: false };
  }
}

let testState = { running: false, done: 0, total: 0, dead: 0, startedAt: '' as string, finishedAt: '' as string, stopped: false };
let stopRequested = false;
/** État du test, avec une estimation du temps restant d'après le rythme observé. */
export function testStatus() {
  const elapsed = testState.running && testState.startedAt ? (Date.now() - Date.parse(testState.startedAt)) / 1000 : 0;
  const rate = elapsed > 3 && testState.done ? testState.done / elapsed : 0;
  const remainingSec = testState.running ? Math.round(rate ? (testState.total - testState.done) / rate : (testState.total * 10) / 8) : 0;
  return { ...testState, remainingSec };
}
/** Bouton « Arrêter le test » : plus aucun flux n'est lancé ; ceux en cours finissent (10 s au plus). */
export function stopTests(): void {
  if (!testState.running) return;
  stopRequested = true;
  pendingTests.clear();
}

/**
 * Teste les flux des sources actives. Les flux NAS (Jellyfin) et du portail MAG ne sont pas
 * sondés un par un : le NAS est local, et un portail payant n'apprécie pas des centaines de
 * create_link d'affilée. Ils sont considérés valides tant que la source se rafraîchit.
 */
const pendingTests = new Set<number>();
export async function testStreams(opts: { sourceId?: number; concurrency?: number } = {}): Promise<void> {
  // Un test déjà en cours : la source attend son tour au lieu d'être oubliée.
  if (testState.running) { if (opts.sourceId) pendingTests.add(opts.sourceId); return; }
  const sources = new Map(db.listSources({ comptes: false }).map((s) => [s.id, s]));
  const entries = db.listEnabledEntries().filter((e) => {
    const s = sources.get(e.sourceId);
    if (!s || s.type === 'jellyfin' || s.type === 'mag') return false;
    return opts.sourceId ? e.sourceId === opts.sourceId : true;
  });
  stopRequested = false;
  testState = { running: true, done: 0, total: entries.length, dead: 0, startedAt: new Date().toISOString(), finishedAt: '', stopped: false };
  let i = 0;
  const conc = opts.concurrency ?? 8;
  let changes = 0;
  try {
    await Promise.all(Array.from({ length: conc }, async () => {
      while (i < entries.length && !stopRequested) {
        const e = entries[i++];
        const r = await probeUrl(e.url);
        const status = r.ok ? 'ok' : 'dead';
        if (status !== e.status || (r.ok && r.quality && r.quality !== e.quality)) changes++;
        db.setEntryStatus(e.id, status, r.ok ? r.quality : undefined);
        testState.done++;
        if (!r.ok) testState.dead++;
      }
    }));
  } finally {
    testState.running = false;
    testState.stopped = stopRequested;
    testState.finishedAt = new Date().toISOString();
    if (!opts.sourceId && !stopRequested) db.setSetting('lastStreamTest', testState.finishedAt);
    if (changes) invalidateCatalog({ background: true });   // mêmes résultats qu'avant : catalogue inchangé
    log.info(`Test des flux ${stopRequested ? 'arrêté' : 'terminé'} : ${testState.done} testés, ${testState.dead} morts`);
    const next = pendingTests.values().next();
    if (!next.done) { pendingTests.delete(next.value); setTimeout(() => void testStreams({ sourceId: next.value }), 0); }
  }
}
