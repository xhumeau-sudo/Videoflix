import type { Quality } from '../types.ts';

const QUALITY_TOKENS = /\b(?:4k|uhd|2160p?|fhd|1080[pi]?|hd|720p?|sd|576[pi]?|480[pi]?|360p|hevc|h\.?26[45]|x26[45]|hdr|10bit|backup|multi|vostfr|vf|vo)\b/gi;
const LANG = '(?:fr|fra|fre|french|francais|en|eng|english|de|ger|es|spa|it|ita|pt|ar|ara|nl|vf|vo|vostfr|multi|tr|pl|ru)';

export function stripAccents(s: string): string {
  return s.normalize('NFD').replace(/[̀-ͯ]/g, '');
}

/**
 * Année entre parenthèses/crochets, ou séparée par des points (« le.film.1999.mkv »).
 * Un nombre nu en fin de titre (« Blade Runner 2049 », « 1917 ») n'est pas une année.
 */
export function extractYear(name: string): number | undefined {
  const m = name.match(/[[(]\s*((?:19|20)\d{2})\s*[\])]/) || name.match(/[._]((?:19|20)\d{2})(?:[._]|$)/);
  if (!m) return undefined;
  const y = Number(m[1]);
  return y >= 1880 && y <= new Date().getFullYear() + 1 ? y : undefined;
}

export function detectQuality(text: string): Quality {
  const t = text.toLowerCase();
  if (/\b(4k|uhd|2160p?)\b/.test(t)) return '4K';
  if (/\b(fhd|1080[pi]?)\b/.test(t)) return 'FHD';
  if (/\b(hd|720p?)\b/.test(t)) return 'HD';
  if (/\b(sd|576[pi]?|480[pi]?|360p)\b/.test(t)) return 'SD';
  return '';
}

export function qualityFromHeight(h: number | undefined | null): Quality {
  if (!h) return '';
  if (h >= 1800) return '4K';
  if (h >= 1000) return 'FHD';
  if (h >= 700) return 'HD';
  return 'SD';
}

export const QUALITY_RANK: Record<string, number> = { '4K': 4, FHD: 3, HD: 2, SD: 1, '': 0 };

/** Saison/épisode : S01E02, 1x02, « Saison 1 Épisode 2 ». */
export function parseSeasonEpisode(name: string): { season: number; episode: number; show: string } | null {
  const pats = [
    /^(.*?)[\s._\-–:|]*\bS(\d{1,2})\s*[._\-]?\s*E(\d{1,3})\b/i,
    /^(.*?)[\s._\-–:|]*\b(\d{1,2})x(\d{1,3})\b/i,
    /^(.*?)[\s._\-–:|]*\bsaison\s*(\d{1,2})\s*[,._\-–:|]?\s*[ée]pisode\s*(\d{1,3})\b/i,
  ];
  for (const p of pats) {
    const m = name.match(p);
    if (m) return { show: m[1].replace(/[\s._\-–:|]+$/, '').trim(), season: Number(m[2]), episode: Number(m[3]) };
  }
  return null;
}

/**
 * Nom normalisé pour la fusion des doublons : sans accents, sans majuscules,
 * sans mentions de qualité, sans langue ni année entre crochets/parenthèses.
 */
export function normalizeName(name: string): string {
  let s = stripAccents(name).toLowerCase();
  // Préfixes de fournisseurs « FR: », « |FR| », « FR - »
  s = s.replace(new RegExp(`^(?:\\s*(?:\\|\\s*)?${LANG}\\s*(?:\\||:|-|–)\\s*)+`, 'i'), '');
  // Contenu entre crochets : toujours retiré (langue, année, « Geo-blocked »…)
  s = s.replace(/\[[^\]]*\]/g, ' ');
  // Parenthèses : retirées si elles contiennent une langue, une année ou une qualité
  s = s.replace(/\(([^)]*)\)/g, (all, inner: string) => {
    const i = inner.trim();
    if (new RegExp(`^${LANG}$`, 'i').test(i) || /^(19|20)\d{2}$/.test(i) || detectQuality(i) || /^\d{3,4}[pi]$/.test(i)) return ' ';
    return all;
  });
  s = s.replace(QUALITY_TOKENS, ' ');
  s = s.replace(/&/g, ' et ');
  s = s.replace(/[^a-z0-9+]+/g, ' ');
  s = s.replace(/\s+/g, ' ').trim();
  return s;
}

/** Nom nettoyé pour la recherche TMDB (garde la casse, retire le bruit). */
export function cleanTitle(name: string): string {
  let s = name;
  s = s.replace(new RegExp(`^(?:\\s*(?:\\|\\s*)?${LANG}\\s*(?:\\||:|-|–)\\s*)+`, 'i'), '');
  s = s.replace(/\[[^\]]*\]/g, ' ').replace(/\((?:19|20)\d{2}\)/g, ' ');
  s = s.replace(/\(([^)]*)\)/g, (all, inner: string) => (detectQuality(inner) || new RegExp(`^${LANG}$`, 'i').test(inner.trim()) ? ' ' : all));
  s = s.replace(/\.(mp4|mkv|avi|m4v|ts|webm)$/i, '');
  s = s.replace(/[._](?:19|20)\d{2}(?:[._].*)?$/, ''); // « le.film.1999.1080p » : tout ce qui suit l'année
  s = s.replace(/[._]+/g, ' ');
  s = s.replace(QUALITY_TOKENS, ' ');
  s = s.replace(/\s+/g, ' ').trim();
  return s;
}

/**
 * Faux intitulés de rubrique glissés par les fournisseurs dans leurs listes
 * (« ★-|FR| DIVERTISSEMENT FHD |FR|-★ », « ##### SPORT ##### », « ----- »).
 */
export function isSeparator(name: string): boolean {
  const n = name.trim();
  if (!n) return true;
  if (/[★☆●•◆◇■□▶►✦✪✯✰♠♣♥♦♤♧♡♢]/.test(n)) return true;
  if (/(?:#{3,}|={3,}|-{3,}|\*{3,}|_{4,}|~{3,}|\.{5,})/.test(n)) return true;
  return !/[\p{L}\p{N}]/u.test(n);
}
