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

/** File d'enrichissement en tâche de fond (3 requêtes en parallèle, nouveautés en tête de file). */
const queue: { itemKey: string; mediaType: 'movie' | 'tv'; title: string; year?: number }[] = [];
const queued = new Set<string>();
let workers = 0;
const WORKERS = 3;
let done = 0;
let onDone: (() => void) | null = null;

export function setEnrichmentListener(fn: () => void): void { onDone = fn; }

export function enqueue(itemKey: string, mediaType: 'movie' | 'tv', title: string, year?: number, priority = false): void {
  if (!tmdbEnabled()) return;
  if (queued.has(itemKey)) {
    if (!priority) return;
    const i = queue.findIndex((j) => j.itemKey === itemKey);
    if (i <= 0) return;
    queue.unshift(...queue.splice(i, 1));
    return;
  }
  queued.add(itemKey);
  const job = { itemKey, mediaType, title, year };
  if (priority) queue.unshift(job); else queue.push(job);
  while (workers < WORKERS) { workers++; void drain(); }
}

export function enrichmentPending(): number { return queue.length; }

async function drain(): Promise<void> {
  while (queue.length) {
    const job = queue.shift()!;
    try {
      await lookup(job.itemKey, job.mediaType, job.title, job.year);
    } catch (err) {
      log.warn('TMDB :', job.title, String(err));
      if (/clé TMDB absente|HTTP 401/.test(String(err))) {
        for (const j of queue) queued.delete(j.itemKey);
        queue.length = 0;
        break;
      }
    } finally {
      queued.delete(job.itemKey);
    }
    if (++done % 50 === 0) onDone?.();
    await new Promise((r) => setTimeout(r, 100));
  }
  workers--;
  if (workers === 0) onDone?.();
}
