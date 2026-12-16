import { readFileSync } from 'node:fs';
import * as db from './db.ts';
import type { Entry, Kind, Quality, RawEntry, Source } from './types.ts';
import { parseM3U } from './sources/m3u.ts';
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

export function forgetSource(id: number): void {
  magClients.delete(id);
  setHeaderProvider(`mag:${id}`, null);
}

/** Déclare les secrets des sources au démarrage (pour masquer les journaux). */
export function registerSourceSecrets(): void {
  for (const s of db.listSources()) {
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
  try {
    let raw: RawEntry[] = [];
    const c = src.config;
    switch (src.type) {
      case 'm3u-url': raw = parseM3U(await fetchText(c.url, { timeoutMs: 60000 }), c.url); break;
      case 'm3u-file': raw = parseM3U(readFileSync(c.path, 'utf8')); break;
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
        let last = 0;
        const onProgress = (partial: RawEntry[]) => {
          if (Date.now() - last < 5000) return;
          last = Date.now();
          db.replaceEntries(id, finalize(partial, {}));
          invalidateCatalog();
        };
        raw = await magClient(src).fetchCatalog({ vod: c.vod !== false, series: c.series !== false, onProgress });
        break;
      }
    }
    db.replaceEntries(id, finalize(raw, { liveOnly: !!c.liveOnly, frenchOnly: !!c.frenchOnly }));
    db.markRefreshed(id, null);
    log.info(`Source « ${src.name} » rafraîchie : ${raw.length} entrées`);
  } catch (err) {
    const msg = err instanceof MacRefusedError ? err.message : `Échec du rafraîchissement : ${err instanceof Error ? err.message : String(err)}`;
    db.markRefreshed(id, msg);
    log.warn(`Source « ${src.name} » :`, msg);
    throw new Error(msg);
  } finally {
    invalidateCatalog();
  }
  return db.getSource(id)!;
}

export function isRefreshing(id: number): boolean { return refreshing.has(id); }

// ---------------------------------------------------------------------------
// Catalogue fusionné (mis en cache, reconstruit après chaque changement)
// ---------------------------------------------------------------------------
let catalog: { items: Item[]; byKey: Map<string, Item> } | null = null;
let entriesById = new Map<number, Entry>();

export function invalidateCatalog(): void { catalog = null; }

export function getCatalog(): { items: Item[]; byKey: Map<string, Item> } {
  if (!catalog) {
    const entries = db.listEnabledEntries();
    entriesById = new Map(entries.map((e) => [e.id, e]));
    const sources = db.listSources().filter((s) => s.enabled).map((s) => ({ id: s.id, name: s.name, type: s.type }));
    const items = buildCatalog(entries, sources, db.allStreamChoices());
    catalog = { items, byKey: new Map(items.map((i) => [i.key, i])) };
  }
  return catalog;
}

export function entryById(id: number): Entry | undefined {
  getCatalog();
  return entriesById.get(id) ?? db.getEntry(id);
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

let testState = { running: false, done: 0, total: 0, dead: 0, startedAt: '' as string, finishedAt: '' as string };
export function testStatus() { return { ...testState }; }

/**
 * Teste les flux des sources actives. Les flux NAS (Jellyfin) et du portail MAG ne sont pas
 * sondés un par un : le NAS est local, et un portail payant n'apprécie pas des centaines de
 * create_link d'affilée. Ils sont considérés valides tant que la source se rafraîchit.
 */
export async function testStreams(opts: { sourceId?: number; concurrency?: number } = {}): Promise<void> {
  if (testState.running) return;
  const sources = new Map(db.listSources().map((s) => [s.id, s]));
  const entries = db.listEnabledEntries().filter((e) => {
    const s = sources.get(e.sourceId);
    if (!s || s.type === 'jellyfin' || s.type === 'mag') return false;
    return opts.sourceId ? e.sourceId === opts.sourceId : true;
  });
  testState = { running: true, done: 0, total: entries.length, dead: 0, startedAt: new Date().toISOString(), finishedAt: '' };
  let i = 0;
  const conc = opts.concurrency ?? 8;
  try {
    await Promise.all(Array.from({ length: conc }, async () => {
      while (i < entries.length) {
        const e = entries[i++];
        const r = await probeUrl(e.url);
        db.setEntryStatus(e.id, r.ok ? 'ok' : 'dead', r.ok ? r.quality : undefined);
        testState.done++;
        if (!r.ok) testState.dead++;
      }
    }));
  } finally {
    testState.running = false;
    testState.finishedAt = new Date().toISOString();
    if (!opts.sourceId) db.setSetting('lastStreamTest', testState.finishedAt);
    invalidateCatalog();
    log.info(`Test des flux terminé : ${testState.done} testés, ${testState.dead} morts`);
  }
}
