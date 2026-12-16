import { fetchWithTimeout } from './http.ts';
import { getSetting, tmdbCacheGet, tmdbCacheSet, tmdbOverrideGet } from './db.ts';
import { cleanTitle } from './catalog/normalize.ts';
import { log } from './log.ts';

const API = 'https://api.themoviedb.org/3';
export const IMG = 'https://image.tmdb.org/t/p';

export interface Meta {
  tmdbId: number;
  mediaType: 'movie' | 'tv';
  title: string;
  overview?: string;
  year?: number;
  genres: string[];
  genreIds: number[];
  rating?: number;
  runtimeMin?: number;
  poster?: string;
  backdrop?: string;
}

export interface SeasonMeta { season: number; episodes: { episode: number; title: string; overview?: string; still?: string }[] }

function key(): string { return String(getSetting('tmdbKey', '') || '').trim(); }
export function tmdbEnabled(): boolean { return key().length > 0; }

async function tmdb<T = any>(path: string, params: Record<string, string | number | undefined> = {}): Promise<T> {
  const k = key();
  if (!k) throw new Error('clé TMDB absente');
  const qs = new URLSearchParams({ language: 'fr-FR' });
  for (const [a, b] of Object.entries(params)) if (b !== undefined && b !== '') qs.set(a, String(b));
  const headers: Record<string, string> = { Accept: 'application/json' };
  // Clé v3 (32 caractères) ou jeton de lecture v4 (JWT).
  if (k.startsWith('eyJ')) headers.Authorization = `Bearer ${k}`;
  else qs.set('api_key', k);
  const r = await fetchWithTimeout(`${API}${path}?${qs}`, { headers, timeoutMs: 15000 });
  if (r.status === 429) {
    await new Promise((res) => setTimeout(res, 1500));
    return tmdb(path, params);
  }
  if (!r.ok) throw new Error(`TMDB : HTTP ${r.status}`);
  return (await r.json()) as T;
}

function toMeta(d: any, mediaType: 'movie' | 'tv'): Meta {
  const date = mediaType === 'movie' ? d.release_date : d.first_air_date;
  return {
    tmdbId: d.id, mediaType,
    title: mediaType === 'movie' ? d.title : d.name,
    overview: d.overview || undefined,
    year: date ? Number(String(date).slice(0, 4)) || undefined : undefined,
    genres: (d.genres ?? []).map((g: any) => g.name),
    genreIds: (d.genres ?? []).map((g: any) => g.id).concat(d.genre_ids ?? []),
    rating: d.vote_average ? Math.round(d.vote_average * 10) / 10 : undefined,
    runtimeMin: mediaType === 'movie' ? d.runtime || undefined : d.episode_run_time?.[0] || undefined,
    poster: d.poster_path ? `${IMG}/w342${d.poster_path}` : undefined,
    backdrop: d.backdrop_path ? `${IMG}/w780${d.backdrop_path}` : undefined,
  };
}

export async function details(mediaType: 'movie' | 'tv', id: number): Promise<Meta> {
  const ck = `d:${mediaType}:${id}`;
  const c = tmdbCacheGet(ck);
  if (c) return c;
  const d = await tmdb(`/${mediaType}/${id}`);
  const m = toMeta(d, mediaType);
  tmdbCacheSet(ck, m);
  return m;
}

export async function search(mediaType: 'movie' | 'tv', query: string, year?: number): Promise<Meta[]> {
  const params: Record<string, any> = { query, include_adult: 'false' };
  if (year) params[mediaType === 'movie' ? 'year' : 'first_air_date_year'] = year;
  const r = await tmdb<any>(`/search/${mediaType}`, params);
  return (r.results ?? []).map((x: any) => toMeta(x, mediaType));
}

/**
 * Fiche d'un titre : correction manuelle si elle existe, sinon recherche du nom nettoyé.
 * Le résultat (y compris « rien trouvé ») est mis en cache.
 */
export async function lookup(itemKey: string, mediaType: 'movie' | 'tv', rawTitle: string, year?: number): Promise<Meta | null> {
  const ov = tmdbOverrideGet(itemKey);
  if (ov) return details(ov.mediaType as 'movie' | 'tv', ov.tmdbId);
  const q = cleanTitle(rawTitle);
  const ck = `s:${mediaType}:${q.toLowerCase()}:${year ?? ''}`;
  const cached = tmdbCacheGet(ck, 14);
  if (cached !== undefined) return cached.id ? details(mediaType, cached.id) : null;
  let results = await search(mediaType, q, year);
  if (!results.length && year) results = await search(mediaType, q);
  const best = results[0];
  tmdbCacheSet(ck, { id: best?.tmdbId ?? null });
  return best ? details(mediaType, best.tmdbId) : null;
}

/** Version synchrone, depuis le cache uniquement (pour construire le catalogue sans attendre). */
export function lookupCached(itemKey: string, mediaType: 'movie' | 'tv', rawTitle: string, year?: number): Meta | null | undefined {
  const ov = tmdbOverrideGet(itemKey);
  if (ov) return tmdbCacheGet(`d:${ov.mediaType}:${ov.tmdbId}`);
  const q = cleanTitle(rawTitle);
  const s = tmdbCacheGet(`s:${mediaType}:${q.toLowerCase()}:${year ?? ''}`, 14);
  if (s === undefined) return undefined;
  if (!s.id) return null;
  return tmdbCacheGet(`d:${mediaType}:${s.id}`);
}

export async function season(tvId: number, n: number): Promise<SeasonMeta> {
  const ck = `season:${tvId}:${n}`;
  const c = tmdbCacheGet(ck, 7);
  if (c) return c;
  const d = await tmdb<any>(`/tv/${tvId}/season/${n}`);
  const m: SeasonMeta = {
    season: n,
    episodes: (d.episodes ?? []).map((e: any) => ({
      episode: e.episode_number, title: e.name, overview: e.overview || undefined,
      still: e.still_path ? `${IMG}/w300${e.still_path}` : undefined,
    })),
  };
  tmdbCacheSet(ck, m);
  return m;
}

/** File d'enrichissement en tâche de fond (2 requêtes en parallèle, nouveautés en tête de file). */
const queue: { itemKey: string; mediaType: 'movie' | 'tv'; title: string; year?: number }[] = [];
const queued = new Set<string>();
const urgent: typeof queue = [];   // nouveautés, servies en premier
let workers = 0;
const WORKERS = 2;
let done = 0;
let onDone: (() => void) | null = null;
/** Titres dont la fiche vient d'être récupérée : seules leurs cartes sont recalculées. */
const doneKeys = new Set<string>();
export function takeEnrichedKeys(): Set<string> { const s = new Set(doneKeys); doneKeys.clear(); return s; }

export function setEnrichmentListener(fn: () => void): void { onDone = fn; }

export function enqueue(itemKey: string, mediaType: 'movie' | 'tv', title: string, year?: number, priority = false): void {
  // Ajout en O(1) : des dizaines de milliers de titres passent ici à chaque préparation des cartes.
  if (!tmdbEnabled() || queued.has(itemKey)) return;
  queued.add(itemKey);
  (priority ? urgent : queue).push({ itemKey, mediaType, title, year });
  // Un travailleur de plus au plus par ajout (un « while » ici bouclait sans fin : un travailleur
  // sans travail s'arrête aussitôt et libère sa place).
  if (workers < WORKERS) { workers++; void drain(); }
}

export function enrichmentPending(): number { return queue.length - head + urgent.length; }

let head = 0; // position de lecture dans queue, partagée par les travailleurs
async function drain(): Promise<void> {
  while (urgent.length || head < queue.length) {
    const job = urgent.length ? urgent.shift()! : queue[head++];
    // Libère de temps en temps la partie déjà traitée de la file (shift() sur 60 000 éléments est lent).
    if (head > 5000) { queue.splice(0, head); head = 0; }
    try {
      await lookup(job.itemKey, job.mediaType, job.title, job.year);
    } catch (err) {
      log.warn('TMDB :', job.title, String(err));
      if (/clé TMDB absente|HTTP 401/.test(String(err))) {
        queued.clear();
        queue.length = 0;
        head = 0;
        urgent.length = 0;
        break;
      }
    } finally {
      queued.delete(job.itemKey);
      doneKeys.add(job.itemKey);
    }
    if (++done % 50 === 0) onDone?.();
    await new Promise((r) => setTimeout(r, 100));
  }
  workers--;
  if (workers === 0) onDone?.();
}
