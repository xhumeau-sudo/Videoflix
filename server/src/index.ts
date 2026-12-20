import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createReadStream, existsSync, mkdirSync, readFileSync, statSync, writeFileSync, unlinkSync } from 'node:fs';
import { extname, join, normalize, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as db from './db.ts';
import type { Kind, SourceType } from './types.ts';
import { log, mask } from './log.ts';
import { suggestions } from './sources/suggested.ts';
import { parseImport, detectFormat } from './sources/table.ts';
import { proposeMac, isValidMac, MAG_MODELS, MacRefusedError, MAC_REFUSED, lastLinkFailure } from './sources/mag.ts';
import { scanLibrary, needsTranscode, getUserData, streamPath, savePosition, setPlayed, jfFetch, resolveUserId, type JellyfinConfig } from './sources/jellyfin.ts';
import { etatAdultes, reglerAdultes, CodeError } from './adultes.ts';
import { filmAacUrl, handleProxy, handleRemux, hasFfmpeg, proxyUrl, remuxUrl } from './proxy.ts';
import * as svc from './services.ts';
import { activerEmulateur, arreterEmulateur, etatEmulateur, initEmulateur, MagStoppedError, priseReglages, setPriseReglages, emulateurActif, signalerLecture } from './emulateur.ts';
import { tabView, categoryView, searchView, preparerCartes, rafraichirCartes, rafraichirCartesDe, refreshFicheCards, warmCards, groupRep, setFavori, estMasque, type SortKey } from './views.ts';
import { itemDetail } from './detail.ts';
import { arreterCast, demarrerDirect, dureeFilm, servirHls } from './cast.ts';
import { guide } from './epg.ts';
import * as sauvegarde from './sauvegarde.ts';
import { enregistrer, episodeSuivant, oublier, reprise, catalogueChange } from './suite.ts';
import { search as tmdbSearch, setEnrichmentListener, enrichmentPending, tmdbEnabled } from './tmdb.ts';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const WEB = join(ROOT, 'web');
const DATA = resolve(process.env.VIDEOFLIX_DATA ?? join(ROOT, 'data'));
const PORT = Number(process.env.PORT ?? 8100); // Jellyfin utilise 8096

db.openDb(join(DATA, 'videoflix.db'));
mkdirSync(join(DATA, 'uploads'), { recursive: true });
sauvegarde.dossierSauvegarde(resolve(process.env.VIDEOFLIX_BACKUP_DIR ?? join(DATA, 'sauvegardes')));
svc.registerSourceSecrets();
setEnrichmentListener(() => refreshFicheCards());
svc.setOnCatalogRebuilt(preparerCartes, () => { catalogueChange(); warmCards(); });

// ---------------------------------------------------------------------------
// Petit routeur
// ---------------------------------------------------------------------------
type Handler = (ctx: { req: IncomingMessage; res: ServerResponse; params: string[]; query: URLSearchParams; body: () => Promise<any> }) => Promise<unknown> | unknown;
const routes: { method: string; re: RegExp; fn: Handler }[] = [];
function route(method: string, path: string, fn: Handler) {
  routes.push({ method, re: new RegExp(`^${path.replace(/:\w+/g, '([^/]+)')}$`), fn });
}

class HttpError extends Error { status: number; constructor(status: number, msg: string) { super(msg); this.status = status; } }

async function readBody(req: IncomingMessage, limit = 50 * 1024 * 1024): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > limit) throw new HttpError(413, 'Fichier trop volumineux');
    chunks.push(c as Buffer);
  }
  return Buffer.concat(chunks);
}

function json(res: ServerResponse, status: number, data: unknown) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(data));
}

// ---------------------------------------------------------------------------
// Sources
// ---------------------------------------------------------------------------
const SOURCE_TYPES: SourceType[] = ['m3u-file', 'm3u-url', 'jellyfin', 'mag', 'archive', 'blender'];

function publicSource(s: ReturnType<typeof db.listSources>[number]) {
  const c = { ...s.config };
  if (s.type === 'jellyfin' && c.apiKey) c.apiKey = '••••' + String(c.apiKey).slice(-4);
  if (s.type === 'm3u-file') delete c.path;
  return { ...s, config: c, refreshing: svc.isRefreshing(s.id) };
}

function validateConfig(type: SourceType, c: any): Record<string, any> {
  switch (type) {
    case 'm3u-url':
      if (!/^https?:\/\//i.test(c.url || '')) throw new HttpError(400, 'Adresse M3U invalide');
      return { url: String(c.url).trim(), liveOnly: !!c.liveOnly, frenchOnly: !!c.frenchOnly, checkStreams: !!c.checkStreams, theme: c.theme };
    case 'jellyfin':
      if (!/^https?:\/\//i.test(c.url || '')) throw new HttpError(400, 'Adresse du serveur Jellyfin invalide');
      if (!c.apiKey) throw new HttpError(400, 'Clé API Jellyfin requise');
      return { url: String(c.url).trim().replace(/\/+$/, ''), apiKey: String(c.apiKey).trim(), userName: c.userName ? String(c.userName).trim() : undefined };
    case 'mag': {
      if (!/^https?:\/\//i.test(c.portal || '')) throw new HttpError(400, 'Adresse du portail invalide');
      const mac = String(c.mac || '').trim().toUpperCase();
      if (!isValidMac(mac)) throw new HttpError(400, 'Adresse MAC invalide : format 00:1A:79:XX:XX:XX attendu');
      const model = String(c.model || 'MAG250').toUpperCase().replace(/\s+/g, '');
      if (!(MAG_MODELS as readonly string[]).includes(model)) throw new HttpError(400, 'Modèle de boîtier non pris en charge');
      return { portal: String(c.portal).trim(), mac, model, vod: c.vod !== false, series: c.series !== false };
    }
    case 'archive': return { maxItems: Math.min(1000, Math.max(10, Number(c.maxItems) || 300)) };
    case 'blender': return {};
    case 'm3u-file': return { path: c.path };
  }
}

route('GET', '/api/sources', () => db.listSources().map(publicSource));
route('GET', '/api/suggestions', () => {
  const existing = db.listSources({ comptes: false });
  return suggestions().map((s) => ({ ...s, added: existing.some((e) => e.type === s.type && (!s.config.url || e.config.url === s.config.url)) }));
});
route('GET', '/api/mag/propose-mac', () => ({ mac: proposeMac(), models: MAG_MODELS }));

route('POST', '/api/sources', async ({ body }) => {
  const b = await body();
  const type = b.type as SourceType;
  if (!SOURCE_TYPES.includes(type) || type === 'm3u-file') throw new HttpError(400, 'Type de source inconnu');
  const name = String(b.name || '').trim();
  if (!name) throw new HttpError(400, 'Donnez un nom à la source');
  const src = db.createSource(name, type, validateConfig(type, b.config ?? {}));
  svc.registerSourceSecrets();
  void svc.refreshSource(src.id).catch(() => {});
  return publicSource(db.getSource(src.id)!);
});

// Import d'un fichier : playlist M3U, tableau Excel (.xlsx) ou CSV, liste d'adresses. Le corps est le fichier tel quel.
route('POST', '/api/sources/upload', async ({ req, query }) => {
  const name = String(query.get('name') || '').trim();
  if (!name) throw new HttpError(400, 'Donnez un nom à la source');
  const file = String(query.get('file') || 'liste.m3u');
  const buf = await readBody(req);
  let entries;
  try { entries = parseImport(buf, file); } catch (err) { throw new HttpError(400, (err as Error).message); }
  if (!entries.length) throw new HttpError(400, 'Aucune adresse de flux trouvée dans ce fichier (M3U, Excel, CSV ou liste attendus)');
  const ext = { xlsx: 'xlsx', csv: 'csv', m3u: 'm3u', liste: 'txt' }[detectFormat(buf, file)];
  const src = db.createSource(name, 'm3u-file', {});
  const path = join(DATA, 'uploads', `${src.id}.${ext}`);
  writeFileSync(path, buf);
  db.updateSource(src.id, { config: { path, file, checkStreams: query.get('checkStreams') === '1' } });
  await svc.refreshSource(src.id).catch(() => {});
  await svc.catalogReady();
  return publicSource(db.getSource(src.id)!);
});

route('PATCH', '/api/sources/:id', async ({ params, body }) => {
  const id = Number(params[0]);
  const src = db.getSource(id);
  if (!src) throw new HttpError(404, 'Source introuvable');
  const b = await body();
  const patch: any = {};
  if (b.name !== undefined) {
    if (!String(b.name).trim()) throw new HttpError(400, 'Le nom ne peut pas être vide');
    patch.name = String(b.name).trim();
  }
  if (b.enabled !== undefined) patch.enabled = !!b.enabled;
  if (b.config !== undefined && src.type !== 'm3u-file') {
    const merged = { ...src.config, ...b.config };
    if (src.type === 'jellyfin' && (!b.config.apiKey || String(b.config.apiKey).startsWith('••••'))) merged.apiKey = src.config.apiKey;
    const sameJellyfin = src.type === 'jellyfin' && merged.url === src.config.url && merged.apiKey === src.config.apiKey && (merged.userName || undefined) === (src.config.userName || undefined);
    patch.config = { ...validateConfig(src.type, merged), ...(sameJellyfin ? { userId: src.config.userId } : {}) };
    svc.forgetSource(id);
  }
  db.updateSource(id, patch);
  svc.registerSourceSecrets();
  svc.invalidateCatalog({ background: true });   // préparé dans un fil à part : le serveur ne se fige pas
  await svc.catalogReady();
  return publicSource(db.getSource(id)!);
});

route('DELETE', '/api/sources/:id', async ({ params }) => {
  const id = Number(params[0]);
  const src = db.getSource(id);
  if (!src) throw new HttpError(404, 'Source introuvable');
  if (src.type === 'm3u-file' && src.config.path && existsSync(src.config.path)) unlinkSync(src.config.path);
  db.deleteSource(id);
  svc.forgetSource(id);
  svc.invalidateCatalog({ background: true });   // préparé dans un fil à part : le serveur ne se fige pas
  await svc.catalogReady();
  return { ok: true };
});

route('POST', '/api/sources/:id/refresh', async ({ params }) => {
  const id = Number(params[0]);
  try {
    await svc.refreshSource(id);
  } catch (err) {
    throw new HttpError(502, (err as Error).message);
  }
  await svc.catalogReady();   // préparé à part : le serveur reste disponible, et la réponse montre déjà le résultat
  // Source « Vérifier les flux » : la vérification est déjà partie avec le rafraîchissement.
  if (db.getSetting('testAfterRefresh', true) && !db.getSource(id)?.config.checkStreams) void svc.testStreams({ sourceId: id });
  return publicSource(db.getSource(id)!);
});

// Extraction de tous les flux d'une source : tableau CSV (Excel) ou playlist M3U.
const KIND_LABEL: Record<string, string> = { live: 'TV en direct', movie: 'Films', series: 'Séries' };
const STATUS_LABEL: Record<string, string> = { ok: 'testé', dead: 'hors service', unknown: 'non testé' };

function exportAddress(src: ReturnType<typeof db.listSources>[number], e: ReturnType<typeof db.listEntriesOfSource>[number]): string {
  if (src.type === 'jellyfin') return `${src.config.url}/Videos/${e.extra?.jellyfinId}/stream`;
  if (src.type === 'mag') return String(e.extra?.cmd ?? ''); // commande du portail ; le lien réel est créé à la lecture
  return e.url;
}

// 373 000 entrées sur le NAS : tri fait par SQLite, en-têtes envoyés tout de suite, lignes envoyées par paquets en
// laissant respirer le serveur entre deux paquets (avant : tout trié et assemblé d'abord, plus d'une minute sans réponse).
route('GET', '/api/sources/:id/export', async ({ params, query, req, res }) => {
  const src = db.getSource(Number(params[0]));
  if (!src) throw new HttpError(404, 'Source introuvable');
  const base = src.name.normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^\w.-]+/g, '_').slice(0, 60) || 'source';
  const m3u = query.get('format') === 'm3u';
  const cell = (v: unknown) => { const s = String(v ?? ''); return /[;"\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
  const line = m3u
    ? (e: ReturnType<typeof db.getEntry> & object) => {
      const attrs = [e.tvgId && `tvg-id="${e.tvgId}"`, e.logo && !e.logo.startsWith('/') && `tvg-logo="${e.logo}"`, `group-title="${(e.group ?? KIND_LABEL[e.kind]).replace(/"/g, "'")}"`].filter(Boolean).join(' ');
      return `#EXTINF:-1 ${attrs},${e.name}\n${exportAddress(src, e)}\n`;
    }
    : (e: ReturnType<typeof db.getEntry> & object) =>
      [e.kind === 'series' ? (e.episodeTitle || e.name) : e.name, e.seriesName, e.season, e.episode, e.group, KIND_LABEL[e.kind], e.quality, STATUS_LABEL[e.status], exportAddress(src, e)].map(cell).join(';') + '\r\n';
  res.writeHead(200, m3u
    ? { 'Content-Type': 'audio/x-mpegurl; charset=utf-8', 'Content-Disposition': `attachment; filename="${base}.m3u"` }
    : { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="${base}.csv"` });
  // BOM : accents lus correctement par Excel
  res.write(m3u ? '#EXTM3U\n' : '\uFEFF' + ['Titre', 'Série', 'Saison', 'Épisode', 'Catégorie', 'Onglet', 'Qualité', 'État', 'Adresse'].join(';') + '\r\n');
  await new Promise<void>((r) => setImmediate(r));   // en-têtes partis avant le tri par SQLite
  let closed = false;
  req.on('close', () => { closed = true; });
  let chunk: string[] = [];
  for (const e of db.iterateEntriesOfSource(src.id)) {
    if (closed) break;
    chunk.push(line(e));
    if (chunk.length >= 2000) {
      const ok = res.write(chunk.join(''));
      chunk = [];
      if (!ok) await new Promise<void>((r) => { res.once('drain', r); res.once('close', r); });
      else await new Promise<void>((r) => setImmediate(r));
    }
  }
  if (closed) { res.destroy(); return undefined; }
  res.end(chunk.join(''));
  return undefined;
});

route('POST', '/api/sources/:id/scan', async ({ params }) => {
  const src = db.getSource(Number(params[0]));
  if (!src || src.type !== 'jellyfin') throw new HttpError(404, 'Source Jellyfin introuvable');
  await scanLibrary(src.config as JellyfinConfig);
  return { ok: true, message: 'Scan de la bibliothèque lancé sur Jellyfin' };
});

// ---------------------------------------------------------------------------
// Catalogue
// ---------------------------------------------------------------------------
const KINDS: Kind[] = ['live', 'movie', 'series'];
function kindParam(s: string): Kind {
  if (!KINDS.includes(s as Kind)) throw new HttpError(404, 'Onglet inconnu');
  return s as Kind;
}
function filters(q: URLSearchParams) {
  return { quality: q.get('quality') || undefined, category: q.get('category') || undefined, genre: q.get('genre') || undefined, q: q.get('q') || undefined,
    continent: q.get('continent') || undefined, country: q.get('country') || undefined,
    sort: (['title', 'year', 'rating'].includes(q.get('sort') || '') ? q.get('sort') : undefined) as SortKey | undefined };
}

route('GET', '/api/tabs/:kind', ({ params, query }) => {
  const f = filters(query);
  // Liste d'une catégorie : par pages (« Afficher plus »), 40 par rangée sinon.
  const limit = f.category ? Math.min(Math.max(Number(query.get('limit')) || 200, 1), 100000) : 40;
  return { ...tabView(kindParam(params[0]), f, limit), enriching: enrichmentPending() };
});
route('GET', '/api/tabs/:kind/category/:name', ({ params, query }) => {
  const sort = (['title', 'year', 'rating'].includes(query.get('sort') || '') ? query.get('sort') : 'title') as SortKey;
  return categoryView(kindParam(params[0]), params[1], filters(query), sort);
});
// Bouton « Mettre à jour » : toutes les sources en différentiel (chaînes, films, séries, épisodes).
route('POST', '/api/update', () => svc.updateAll());
route('GET', '/api/update', () => svc.updateState());
route('GET', '/api/search', ({ query }) => searchView(query.get('q') || ''));

function itemOr404(key: string | null) {
  const item = key ? svc.getCatalog().byKey.get(key) : undefined;
  if (!item || estMasque(item.key, item.kind)) throw new HttpError(404, 'Titre introuvable (source désactivée ou flux hors service ?)');
  return item;
}
route('GET', '/api/item', ({ query }) => itemDetail(itemOr404(query.get('key'))));

// Choix manuel d'un flux (entryId null = retour au choix automatique).
route('POST', '/api/item/stream', async ({ body }) => {
  const b = await body();
  const item = itemOr404(b.key);
  const key = groupRep(item.key);   // titre regroupé : le choix vaut pour toutes ses versions
  const choiceKey = b.season != null ? `${key}#${b.season}x${b.episode}` : key;
  if (b.entryId == null) db.setStreamChoice(choiceKey, null);
  else {
    const e = svc.entryById(Number(b.entryId));
    if (!e) throw new HttpError(404, 'Flux introuvable');
    db.setStreamChoice(choiceKey, { sourceId: e.sourceId, url: e.url });
  }
  svc.invalidateCatalog({ background: true });   // préparé dans un fil à part : le serveur ne se fige pas
  await svc.catalogReady();
  return { ok: true };
});

// Contenu adultes affiché ou masqué, protégé par un code à 4 chiffres.
route('GET', '/api/adultes', () => etatAdultes());
route('POST', '/api/adultes', async ({ body }) => {
  const b = await body();
  try { return reglerAdultes({ visibles: !!b.visibles, code: b.code, nouveauCode: b.nouveauCode }); }
  catch (err) { if (err instanceof CodeError) throw new HttpError(403, err.message); throw err; }
});

// Favoris : ajout / retrait depuis la fiche.
route('POST', '/api/favoris', async ({ body }) => {
  const b = await body();
  const item = itemOr404(b.key);
  return { key: item.key, favori: setFavori(item.key, !!b.favori) };
});

// Guide des programmes des chaînes affichées (en cours, à suivre, et la suite pour la fiche).
route('POST', '/api/guide', async ({ body }) => {
  const b = await body();
  const keys = Array.isArray(b.keys) ? b.keys.map(String) : [];
  return { actif: emulateurActif(), guide: await guide(keys) };
});

// Correction manuelle de la fiche TMDB.
route('GET', '/api/tmdb/search', async ({ query }) => {
  if (!tmdbEnabled()) throw new HttpError(400, 'Réglez d\'abord votre clé TMDB dans les paramètres');
  const type = query.get('type') === 'tv' ? 'tv' : 'movie';
  return tmdbSearch(type, query.get('q') || '', Number(query.get('year')) || undefined);
});
route('POST', '/api/item/tmdb', async ({ body }) => {
  const b = await body();
  const item = itemOr404(b.key);
  db.tmdbOverrideSet(item.key, b.tmdbId == null ? null : Number(b.tmdbId), item.kind === 'series' ? 'tv' : 'movie');
  rafraichirCartesDe(new Set([item.key]));   // cette carte seulement (avant : toutes, 15 s de blocage sur le NAS)
  return { ok: true };
});

// ---------------------------------------------------------------------------
// Lecture
// ---------------------------------------------------------------------------
function streamType(url: string): 'hls' | 'ts' | 'file' | 'auto' {
  const p = (() => { try { return new URL(url).pathname.toLowerCase(); } catch { return url.toLowerCase(); } })();
  if (/\.m3u8?$/.test(p)) return 'hls';
  if (/\.ts$/.test(p) || /\/live\//.test(p) && !/\.\w{2,4}$/.test(p)) return 'ts';
  if (/\.(mp4|m4v|mkv|webm|mov|avi)$/.test(p)) return 'file';
  return 'auto';
}

route('GET', '/api/play/:entryId', async ({ params, query }) => {
  // ?aac=1&t=… : le lecteur n'entend pas de son (AC3, E-AC3, DTS…) : on relance avec le son converti en AAC.
  const wantAac = query.get('aac') === '1';
  const startSec = Math.max(0, Number(query.get('t')) || 0);
  // Reprise (toutes sources sauf Jellyfin, qui garde la sienne) : titre et épisode envoyés par le lecteur.
  const key = query.get('key');
  const resumeAt = () => (key && !wantAac ? reprise(key, query.get('s') ? Number(query.get('s')) : null, query.get('e') ? Number(query.get('e')) : null) : 0);
  const e = svc.entryById(Number(params[0]));
  if (!e) throw new HttpError(404, 'Flux introuvable');
  const src = db.getSource(e.sourceId);
  if (!src || !src.enabled) throw new HttpError(404, 'Source désactivée');
  const useProxy = db.getSetting('useProxy', true);

  if (src.type === 'jellyfin') {
    const cfg = src.config as JellyfinConfig;
    const userId = cfg.userId ?? await resolveUserId(cfg);
    const id = e.extra!.jellyfinId as string;
    const [needed, ud] = await Promise.all([needsTranscode(cfg, userId, id), getUserData(cfg, userId, id).catch(() => ({ positionTicks: 0, played: false }))]);
    const transcode = needed || wantAac;
    const resumeSec = wantAac ? Math.floor(startSec) : ud.positionTicks > 0 && !ud.played ? Math.floor(ud.positionTicks / 1e7) : 0;
    const durationSec = (ud as any).runTimeTicks ? Math.floor((ud as any).runTimeTicks / 1e7) : undefined;
    // Conversion à la volée : la reprise se fait côté Jellyfin (StartTimeTicks), et le lecteur
    // ajoute ce décalage à sa position pour la synchronisation.
    const startUrl = (fromSec: number) => proxyUrl(`${cfg.url}${streamPath(id, { transcode, startTicks: fromSec * 1e7 })}&api_key=${encodeURIComponent(cfg.apiKey)}`);
    return {
      url: startUrl(transcode ? resumeSec : 0), restartUrl: transcode && resumeSec ? startUrl(0) : undefined,
      type: 'file', transcode, resumeSec, offsetSec: transcode ? resumeSec : 0, durationSec, jellyfin: true, title: e.name,
      origin: `${cfg.url}/Videos/${id}/stream${transcode ? ' (conversion à la volée H.264/AAC)' : ' (lecture directe)'}`, source: src.name,
    };
  }

  if (src.type === 'mag') {
    try {
      const link = await svc.magClient(src).createLink(e.extra as any);
      // Le lien réel s'affiche dans le lecteur (jamais dans les journaux, où il reste masqué).
      const type = streamType(link) === 'hls' ? 'hls' : streamType(link) === 'file' ? 'file' : 'ts';
      if (type === 'file' && wantAac && hasFfmpeg()) return { ...filmAac(link, `mag:${src.id}`, startSec, e.name, src.name), mag: true };
      const aac = type === 'ts' && audioToAac();
      return { url: aac ? remuxUrl(link, `mag:${src.id}`) : proxyUrl(link, `mag:${src.id}`), type, audioAac: aac, title: e.name, origin: link, source: src.name, mag: true,
        resumeSec: type === 'file' ? resumeAt() : 0 };
    } catch (err) {
      if (err instanceof MacRefusedError || err instanceof MagStoppedError) throw new HttpError(403, err.message);
      throw new HttpError(502, `Lecture impossible : ${(err as Error).message}`);
    }
  }

  const type = streamType(e.url);
  if ((type === 'file' || type === 'auto') && wantAac && hasFfmpeg()) return filmAac(e.url, undefined, startSec, e.name, src.name);
  const aac = type === 'ts' && audioToAac();
  return { url: aac ? remuxUrl(e.url) : useProxy ? proxyUrl(e.url) : e.url, type, audioAac: aac, title: e.name, origin: e.url, source: src.name,
    resumeSec: type === 'file' || type === 'auto' ? resumeAt() : 0 };
});

/**
 * Cast vers la TV (Chromecast intégré, récepteur par défaut de Google) : adresse que la TV pourra lire.
 * Direct : converti en HLS avec le son AAC (cast.ts). Film : son converti en AAC (MP4), départ à ?t= ; la TV ne
 * peut pas s'y déplacer elle-même (seekable false) : l'appli relance au point voulu. Jellyfin : flux du NAS.
 */
route('GET', '/api/cast/:entryId', async ({ params, query }) => {
  const startSec = Math.max(0, Math.floor(Number(query.get('t')) || 0));
  const e = svc.entryById(Number(params[0]));
  if (!e) throw new HttpError(404, 'Flux introuvable');
  const src = db.getSource(e.sourceId);
  if (!src || !src.enabled) throw new HttpError(404, 'Source désactivée');
  if (!hasFfmpeg()) throw new HttpError(501, 'ffmpeg absent du serveur : cast impossible');
  const base = { title: e.name, source: src.name };

  if (src.type === 'jellyfin') {
    arreterCast();
    const cfg = src.config as JellyfinConfig;
    const userId = cfg.userId ?? await resolveUserId(cfg);
    const id = e.extra!.jellyfinId as string;
    const [transcode, ud] = await Promise.all([needsTranscode(cfg, userId, id), getUserData(cfg, userId, id).catch(() => ({ positionTicks: 0, played: false }) as any)]);
    const durationSec = ud.runTimeTicks ? Math.floor(ud.runTimeTicks / 1e7) : 0;
    // Fichier lisible tel quel (H.264/AAC…) : la TV s'y déplace elle-même. Sinon conversion H.264/AAC par Jellyfin,
    // au point demandé.
    const url = proxyUrl(`${cfg.url}${streamPath(id, { transcode, startTicks: transcode ? startSec * 1e7 : 0 })}&api_key=${encodeURIComponent(cfg.apiKey)}`);
    return { ...base, url, contentType: 'video/mp4', live: false, seekable: !transcode, offsetSec: transcode ? startSec : 0, startSec: transcode ? 0 : startSec, durationSec, jellyfin: true };
  }

  let link = e.url;
  let headerSet: string | undefined;
  if (src.type === 'mag') {
    try {
      link = await svc.magClient(src).createLink(e.extra as any);
    } catch (err) {
      if (err instanceof MacRefusedError || err instanceof MagStoppedError) throw new HttpError(403, err.message);
      throw new HttpError(502, `Lecture impossible : ${(err as Error).message}`);
    }
    headerSet = `mag:${src.id}`;
  }
  const type = streamType(link);
  const live = e.kind === 'live' || type === 'hls' || type === 'ts';
  try {
    if (live) return { ...base, url: await demarrerDirect(link, headerSet), contentType: 'application/x-mpegURL', live: true, mag: !!headerSet };
  } catch (err) {
    if (err instanceof MagStoppedError) throw new HttpError(403, err.message);
    throw new HttpError(502, (err as Error).message);
  }
  arreterCast();
  const durationSec = Number(query.get('d')) || await dureeFilm(link, headerSet);
  return { ...base, url: filmAacUrl(link, headerSet, startSec), contentType: 'video/mp4', live: false, seekable: false, offsetSec: startSec, durationSec, mag: !!headerSet };
});

route('POST', '/api/cast/stop', () => { arreterCast(); return { ok: true }; });

// Film relancé avec le son converti : le lecteur ajoute offsetSec à sa position (départ à startSec).
function filmAac(link: string, headerSet: string | undefined, startSec: number, title: string, source: string) {
  return { url: filmAacUrl(link, headerSet, startSec), type: 'file', audioAac: true, converted: true, offsetSec: Math.floor(startSec), title, origin: link, source };
}

// Son des directs MPEG-TS converti en AAC (lisible partout) quand ffmpeg est présent.
function audioToAac(): boolean { return db.getSetting('audioToAac', true) && hasFfmpeg(); }

// Reprise de lecture, toutes sources : position du film ou de l'épisode (rangée « Continuer à regarder »).
route('POST', '/api/progress', async ({ body }) => {
  const b = await body();
  if (!b.key) throw new HttpError(400, 'Titre manquant');
  return enregistrer({ key: String(b.key), entryId: b.entryId != null ? Number(b.entryId) : undefined, season: b.season, episode: b.episode,
    positionSec: Number(b.positionSec) || 0, durationSec: Number(b.durationSec) || null });
});
route('DELETE', '/api/progress', ({ query }) => { oublier(itemOr404(query.get('key')).key); return { ok: true }; });
// Épisode suivant (lecture enchaînée à la fin d'un épisode).
route('GET', '/api/next', ({ query }) => {
  const item = itemOr404(query.get('key'));
  return { next: episodeSuivant(item.key, Number(query.get('s')) || 0, Number(query.get('e')) || 0) };
});

// Sauvegarde (Paramètres) : état, sauvegarde immédiate, téléchargement et restauration.
route('GET', '/api/sauvegarde', () => ({ ...sauvegarde.etat(), fichiers: sauvegarde.liste() }));
route('POST', '/api/sauvegarde', () => {
  if (!sauvegarde.sauvegarder()) throw new HttpError(500, 'Sauvegarde impossible : voir le journal');
  return { ...sauvegarde.etat(), fichiers: sauvegarde.liste() };
});
route('GET', '/api/sauvegarde/fichier/:nom', ({ params, res }) => {
  const s = sauvegarde.lireFichier(params[0]);
  if (!s) throw new HttpError(404, 'Sauvegarde introuvable');
  res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Disposition': `attachment; filename="${params[0]}"` });
  res.end(JSON.stringify(s, null, 1));
  return undefined;
});
// Restauration : une sauvegarde du dossier (?nom=) ou un fichier envoyé tel quel.
route('POST', '/api/sauvegarde/restaurer', async ({ req, query }) => {
  const nom = query.get('nom');
  let data;
  try { data = nom ? sauvegarde.lireFichier(nom) : JSON.parse((await readBody(req, 20 * 1024 * 1024)).toString('utf8')); }
  catch { throw new HttpError(400, 'Fichier de sauvegarde illisible'); }
  if (!data) throw new HttpError(404, 'Sauvegarde introuvable');
  let r;
  try { r = sauvegarde.restaurer(data); } catch (err) { throw new HttpError(400, (err as Error).message); }
  svc.registerSourceSecrets();
  catalogueChange();
  svc.invalidateCatalog({ background: true });   // cartes refaites avec le nouveau catalogue
  await svc.catalogReady();
  for (const id of r.sourcesAjoutees) void svc.refreshSource(id).catch(() => {});
  return { ok: true, sourcesAjoutees: r.sourcesAjoutees.length };
});

// Reprise et épisodes vus, synchronisés avec Jellyfin.
route('POST', '/api/jellyfin/progress', async ({ body }) => {
  const b = await body();
  const e = svc.entryById(Number(b.entryId));
  if (!e?.extra?.jellyfinId) return { ok: false };
  const src = db.getSource(e.sourceId)!;
  const cfg = src.config as JellyfinConfig;
  const userId = cfg.userId ?? await resolveUserId(cfg);
  const pos = Math.max(0, Number(b.positionSec) || 0);
  const dur = Number(b.durationSec) || 0;
  const finished = dur > 0 && pos / dur >= 0.9;
  if (finished) {
    await setPlayed(cfg, userId, e.extra.jellyfinId, true);
    await savePosition(cfg, userId, e.extra.jellyfinId, 0);
  } else {
    await savePosition(cfg, userId, e.extra.jellyfinId, pos * 1e7);
  }
  db.updateEntryExtra(e.id, { userData: { ...(e.extra.userData ?? {}), Played: finished || !!e.extra.userData?.Played, PlaybackPositionTicks: finished ? 0 : pos * 1e7, PlayedPercentage: dur ? Math.round((pos / dur) * 100) : undefined } });
  // Vu / position : lus en base par la fiche, le catalogue n'a pas à être reconstruit (avant : catalogue entier refait toutes les 15 s pendant la lecture).
  return { ok: true, played: finished };
});

route('POST', '/api/jellyfin/played', async ({ body }) => {
  const b = await body();
  const e = svc.entryById(Number(b.entryId));
  if (!e?.extra?.jellyfinId) throw new HttpError(404, 'Épisode du NAS introuvable');
  const cfg = db.getSource(e.sourceId)!.config as JellyfinConfig;
  await setPlayed(cfg, cfg.userId ?? await resolveUserId(cfg), e.extra.jellyfinId, !!b.played);
  db.updateEntryExtra(e.id, { userData: { ...(e.extra.userData ?? {}), Played: !!b.played } });
  // Vu / position : lus en base par la fiche, le catalogue n'a pas à être reconstruit (avant : catalogue entier refait toutes les 15 s pendant la lecture).
  return { ok: true };
});

// Affiches Jellyfin, relayées pour ne pas exposer la clé API.
route('GET', '/api/jellyfin/image/:sourceId/:itemId', async ({ params, res }) => {
  const src = db.getSource(Number(params[0]));
  if (!src || src.type !== 'jellyfin' || !/^[0-9a-f-]{16,}$/i.test(params[1])) throw new HttpError(404, 'Image introuvable');
  const r = await jfFetch(src.config as JellyfinConfig, `/Items/${params[1]}/Images/Primary?maxHeight=480&quality=85`).catch(() => null);
  if (!r) throw new HttpError(404, 'Image introuvable');
  res.writeHead(200, { 'Content-Type': r.headers.get('content-type') || 'image/jpeg', 'Cache-Control': 'public, max-age=86400' });
  res.end(Buffer.from(await r.arrayBuffer()));
  return undefined;
});

// ---------------------------------------------------------------------------
// Test des flux et paramètres
// ---------------------------------------------------------------------------
route('POST', '/api/streams/test', async ({ body }) => {
  const b = await body().catch(() => ({}));
  if (b?.stop) { svc.stopTests(); return svc.testStatus(); }
  void svc.testStreams({ sourceId: b?.sourceId ? Number(b.sourceId) : undefined });
  return svc.testStatus();
});
route('GET', '/api/streams/test', () => ({ ...svc.testStatus(), last: db.getSetting('lastStreamTest', null) }));

const VERSION = (() => { try { return JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).version as string; } catch { return '?'; } })();

// Diagnostic du portail MAG : dernière réponse de create_link refusée (MAC, portail et liens masqués).
route('GET', '/api/diag/mag', () => (lastLinkFailure ? JSON.parse(mask(JSON.stringify(lastLinkFailure)).replace(/https?:\/\/[^"\s]+/g, (u) => u.replace(/\/\/[^/]+/, '//[hôte]'))) : { message: 'aucun échec enregistré' }));

// Mise à jour automatique du NAS : clé GitHub (lecture des images) rangée dans un fichier que lit update.sh.
const MAJ = resolve(process.env.VIDEOFLIX_MAJ_DIR ?? join(DATA, 'maj'));
const JETON = join(MAJ, 'ghcr-token');
function etatMaj() {
  let journal: string[] = [];
  try { journal = readFileSync(join(MAJ, 'maj.log'), 'utf8').trim().split('\n').filter(Boolean).slice(-3); } catch { /* pas encore de journal */ }
  return { cle: existsSync(JETON) && statSync(JETON).size > 0, journal };
}

function publicSettings() {
  const k = String(db.getSetting('tmdbKey', '') || '');
  return {
    version: VERSION,
    tmdbKeySet: k.length > 0,
    tmdbKeyHint: k ? '••••' + k.slice(-4) : '',
    autoTestHours: db.getSetting('autoTestHours', 24),
    autoRefreshHours: db.getSetting('autoRefreshHours', 12),
    testAfterRefresh: db.getSetting('testAfterRefresh', true),
    useProxy: db.getSetting('useProxy', true),
    tamponSec: Number(db.getSetting('tamponSec', 10)),
    tvContinent: String(db.getSetting('tvContinent', '') || ''),
    tvCountry: String(db.getSetting('tvCountry', '') || ''),
    majAuto: etatMaj(),
  };
}
route('GET', '/api/settings', publicSettings);

// Émulateur MAG : interrupteur, état (connexions restantes) et réglages de la prise Box Maroc (clé jamais renvoyée).
function etatMag() {
  const p = priseReglages();
  return { ...etatEmulateur(), priseUrl: p.url, priseId: p.id, priseCleHint: p.cle ? '••••' + p.cle.slice(-4) : '' };
}
route('GET', '/api/mag/emulateur', etatMag);
route('POST', '/api/mag/emulateur', async ({ body }) => {
  const b = await body();
  if (b.prise && typeof b.prise === 'object') setPriseReglages(b.prise);
  if (b.actif === true) await activerEmulateur();
  else if (b.actif === false) await arreterEmulateur();
  return etatMag();
});
// Le lecteur joue un flux du portail (pas en pause) : repousse l'arrêt automatique de l'émulateur.
route('POST', '/api/mag/lecture', () => { signalerLecture(); return { ok: true }; });
route('PUT', '/api/settings', async ({ body }) => {
  const b = await body();
  if (typeof b.tmdbKey === 'string' && !b.tmdbKey.startsWith('••••')) { db.setSetting('tmdbKey', b.tmdbKey.trim()); rafraichirCartes(); }
  if (b.tamponSec !== undefined) db.setSetting('tamponSec', Math.min(60, Math.max(0, Math.round(Number(b.tamponSec) || 0))));
  if (b.autoTestHours !== undefined) db.setSetting('autoTestHours', Math.max(0, Number(b.autoTestHours) || 0));
  if (b.autoRefreshHours !== undefined) db.setSetting('autoRefreshHours', Math.max(0, Number(b.autoRefreshHours) || 0));
  if (b.testAfterRefresh !== undefined) db.setSetting('testAfterRefresh', !!b.testAfterRefresh);
  if (b.useProxy !== undefined) db.setSetting('useProxy', !!b.useProxy);
  if (b.audioToAac !== undefined) db.setSetting('audioToAac', !!b.audioToAac);
  // TV en direct : continent et pays choisis une fois pour toutes dans Paramètres ('' = choisir dans l'onglet).
  if (typeof b.tvContinent === 'string') db.setSetting('tvContinent', b.tvContinent.trim().slice(0, 80));
  if (typeof b.tvCountry === 'string') db.setSetting('tvCountry', b.tvCountry.trim().slice(0, 80));
  if (typeof b.cleGithub === 'string' && b.cleGithub.trim() && !b.cleGithub.startsWith('••••')) {
    const cle = b.cleGithub.trim();
    if (!/^(ghp_|github_pat_)[A-Za-z0-9_]{20,}$/.test(cle)) throw new HttpError(400, 'Clé GitHub non reconnue (elle commence par ghp_)');
    try { mkdirSync(MAJ, { recursive: true }); writeFileSync(JETON, cle + '\n', { mode: 0o600 }); }
    catch (err) { throw new HttpError(500, `Clé non enregistrée : ${(err as Error).message}`); }
  }
  return publicSettings();
});

// ---------------------------------------------------------------------------
// Fichiers de l'interface
// ---------------------------------------------------------------------------
const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json', '.webmanifest': 'application/manifest+json',
};
const VENDOR: Record<string, string> = {
  '/vendor/hls.min.js': join(ROOT, 'node_modules/hls.js/dist/hls.min.js'),
  '/vendor/mpegts.js': join(ROOT, 'node_modules/mpegts.js/dist/mpegts.js'),
};

function serveStatic(pathname: string, res: ServerResponse): boolean {
  let file = VENDOR[pathname];
  if (!file) {
    const rel = normalize(decodeURIComponent(pathname)).replace(/^([/\\])+/, '');
    file = join(WEB, rel || 'index.html');
    if (!file.startsWith(WEB)) return false;
    if (!existsSync(file) || statSync(file).isDirectory()) file = join(WEB, 'index.html'); // routes de l'appli
  }
  if (!existsSync(file)) return false;
  res.writeHead(200, { 'Content-Type': MIME[extname(file)] ?? 'application/octet-stream', 'Cache-Control': 'no-cache' });
  createReadStream(file).pipe(res);
  return true;
}

// ---------------------------------------------------------------------------
// Serveur
// ---------------------------------------------------------------------------
const SANS_CATALOGUE = /^\/api\/(settings|mag\/|sauvegarde|jellyfin\/image|diag\/|suggestions|streams\/test|cast\/stop)/;
export const server = createServer(async (req, res) => {
  const url = new URL(req.url || '/', 'http://localhost');
  try {
    // La TV (récepteur Cast) lit les flux depuis une autre origine : CORS ouvert sur ce qui lui est servi.
    if (/^\/api\/(proxy|remux|cast\/hls)\//.test(url.pathname)) {
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Access-Control-Expose-Headers', 'Content-Length, Content-Range, Accept-Ranges');
      if (req.method === 'OPTIONS') {
        res.writeHead(204, { 'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS', 'Access-Control-Allow-Headers': 'Range, Content-Type', 'Access-Control-Max-Age': '86400' }).end();
        return;
      }
    }
    if (url.pathname.startsWith('/api/cast/hls/')) {
      const [, , , , id, fichier] = url.pathname.split('/');
      servirHls(req, res, id || '', fichier || '');
      return;
    }
    if (url.pathname.startsWith('/api/proxy/')) {
      const token = url.pathname.split('/')[3] || '';
      await handleProxy(req, res, token);
      return;
    }
    if (url.pathname.startsWith('/api/remux/')) {
      const token = url.pathname.split('/')[3] || '';
      await handleRemux(req, res, token);
      return;
    }
    if (url.pathname.startsWith('/api/')) {
      // Juste après le démarrage, le catalogue se prépare à part : ce qui en a besoin attend qu'il soit prêt
      // (le reste, réglages, lecture en cours, émulateur, répond tout de suite).
      const attente = svc.catalogPending();
      if (attente && !SANS_CATALOGUE.test(url.pathname)) await attente;
      for (const r of routes) {
        if (r.method !== req.method) continue;
        const m = url.pathname.match(r.re);
        if (!m) continue;
        let parsed: any;
        const body = async () => {
          if (parsed !== undefined) return parsed;
          const raw = (await readBody(req, 1024 * 1024)).toString('utf8');
          try { parsed = raw ? JSON.parse(raw) : {}; } catch { throw new HttpError(400, 'JSON invalide'); }
          return parsed;
        };
        const out = await r.fn({ req, res, params: m.slice(1).map(decodeURIComponent), query: url.searchParams, body });
        if (!res.headersSent) json(res, 200, out ?? { ok: true });
        return;
      }
      json(res, 404, { error: 'Route inconnue' });
      return;
    }
    if (req.method === 'GET' && serveStatic(url.pathname, res)) return;
    res.writeHead(404).end();
  } catch (err) {
    const status = err instanceof HttpError ? err.status : 500;
    if (status >= 500) log.error(req.method, url.pathname, err instanceof Error ? err.stack ?? err.message : String(err));
    if (!res.headersSent) json(res, status, { error: err instanceof Error ? err.message : String(err) });
    else res.destroy();
  }
});

// ---------------------------------------------------------------------------
// Tâches automatiques : rafraîchissement des sources et test des flux
// ---------------------------------------------------------------------------
function hoursSince(iso: string | null): number { return iso ? (Date.now() - Date.parse(iso)) / 3.6e6 : Infinity; }

async function scheduler(): Promise<void> {
  // Sauvegarde du jour (réglages, sources, favoris, positions de lecture), avant les rafraîchissements qui peuvent durer.
  if (sauvegarde.etat().derniere !== new Date().toISOString().slice(0, 10)) sauvegarde.sauvegarder();
  const refreshH = Number(db.getSetting('autoRefreshHours', 12));
  if (refreshH > 0) {
    for (const s of db.listSources({ comptes: false }).filter((x) => x.enabled)) {
      // Une MAC refusée attend un rafraîchissement manuel : pas de handshakes répétés.
      if (s.lastError === MAC_REFUSED) continue;
      if (s.type === 'mag' && !emulateurActif()) continue;   // émulateur arrêté : aucun appel au portail
      const lastAttempt = db.getSetting<string | null>(`lastAttempt:${s.id}`, null);
      // Après un échec, on attend au moins une heure avant de réessayer.
      const due = hoursSince(s.lastRefresh) >= refreshH && (!s.lastError || hoursSince(lastAttempt) >= 1);
      if (!due || svc.isRefreshing(s.id)) continue;
      db.setSetting(`lastAttempt:${s.id}`, new Date().toISOString());
      await svc.refreshSource(s.id).catch(() => {});
    }
  }
  const testH = Number(db.getSetting('autoTestHours', 24));
  if (testH > 0 && hoursSince(db.getSetting<string | null>('lastStreamTest', null)) >= testH) await svc.testStreams();
}

if (process.env.VIDEOFLIX_NO_LISTEN !== '1') {
  server.listen(PORT, () => log.info(`Vidéoflix ${VERSION} prêt sur http://localhost:${PORT}`));
  initEmulateur();   // émulateur MAG resté actif : l'ordre d'arrêt à la prise Box Maroc reprend tout de suite
  // Catalogue et cartes préparés à part dès le démarrage : le serveur répond pendant ce temps.
  void svc.startCatalog();
  // Surveillance : blocages du serveur et mémoire, dans le journal.
  let tick = Date.now();
  setInterval(() => {
    const lag = Date.now() - tick - 1000;
    tick = Date.now();
    if (lag > 1500) log.warn(`Serveur occupé pendant ${Math.round(lag / 1000)} s`);
  }, 1000).unref();
  setInterval(() => {
    const m = process.memoryUsage();
    log.info(`Mémoire : ${Math.round(m.rss / 1e6)} Mo (tas ${Math.round(m.heapUsed / 1e6)} Mo), fiches TMDB en attente : ${enrichmentPending()}`);
  }, 60000).unref();
  setTimeout(() => void scheduler().catch((e) => log.warn('Tâches automatiques :', String(e))), 5000);
  setInterval(() => void scheduler().catch((e) => log.warn('Tâches automatiques :', String(e))), 15 * 60 * 1000);
}
