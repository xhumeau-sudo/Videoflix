import type { Kind, RawEntry } from '../types.ts';
import { parseSeasonEpisode, stripAccents } from './normalize.ts';

const MOVIE_RE = /\b(movies?|films?|cinemas?|vod)\b/;
const SERIES_RE = /\b(series?|tv shows?|feuilletons?)\b/;

function ext(url: string): string {
  try {
    const p = new URL(url).pathname.toLowerCase();
    const m = p.match(/\.([a-z0-9]{2,4})$/);
    return m ? m[1] : '';
  } catch { return ''; }
}

/**
 * Classe une entrée dans TV en direct, Films ou Séries.
 * 1) group-title et nom ; 2) à défaut, l'adresse.
 * Une source peut forcer « TV en direct uniquement » (listes de chaînes).
 */
export function classify(e: RawEntry, opts: { liveOnly?: boolean } = {}): Kind {
  if (e.kind) return e.kind;
  if (opts.liveOnly) return 'live';
  const se = parseSeasonEpisode(e.name);
  const group = stripAccents(e.group || '').toLowerCase();
  const name = stripAccents(e.name).toLowerCase();
  if (se) return 'series';
  if (SERIES_RE.test(group)) return 'series';
  if (MOVIE_RE.test(group) || /^(films?|movies?|cinema)\s*[:|-]/.test(name)) return 'movie';
  const x = ext(e.url);
  if (x === 'm3u8' || x === 'ts' || x === 'm3u') return 'live';
  if (['mp4', 'mkv', 'avi', 'm4v', 'webm', 'mov'].includes(x)) return 'movie';
  return 'live';
}
