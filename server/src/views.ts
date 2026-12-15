import type { Kind } from './types.ts';
import type { Item } from './catalog/merge.ts';
import { CATEGORY_ORDER, computeCategories, liveCategories } from './catalog/categories.ts';
import { normalizeName, QUALITY_RANK } from './catalog/normalize.ts';
import { enqueue, lookupCached, type Meta } from './tmdb.ts';
import { tmdbOverrideGet } from './db.ts';
import { getCatalog } from './services.ts';

export interface Card {
  key: string;
  kind: Kind;
  title: string;
  image?: string;
  year?: number;
  quality: string;
  nas: boolean;
  categories: string[];
  genres: string[];
  rating?: number;
  streams: number;
  episodes?: number;
}

/** Métadonnées affichables : Jellyfin pour le NAS (sauf correction manuelle), sinon TMDB (cache). */
export function metaFor(item: Item): { meta: Partial<Meta> | null; source: 'jellyfin' | 'tmdb' | 'none' } {
  if (item.kind === 'live') return { meta: null, source: 'none' };
  const mediaType = item.kind === 'movie' ? 'movie' : 'tv';
  if (item.jellyfin && !tmdbOverrideGet(item.key)) {
    const j = item.jellyfin;
    return { meta: { title: item.title, overview: j.overview, year: j.year, genres: j.genres ?? [], genreIds: [], rating: j.rating, runtimeMin: j.runtimeMin, poster: j.poster }, source: 'jellyfin' };
  }
  const m = lookupCached(item.key, mediaType, item.title, item.year);
  if (m === undefined) enqueue(item.key, mediaType, item.title, item.year);
  return { meta: m ?? null, source: m ? 'tmdb' : 'none' };
}

export function toCard(item: Item): Card {
  if (item.kind === 'live') {
    return {
      key: item.key, kind: 'live', title: item.title, image: item.logo, quality: item.quality, nas: false,
      categories: [...new Set(item.groups.flatMap(liveCategories))].sort(), genres: [], streams: item.streams.length,
    };
  }
  const { meta } = metaFor(item);
  const year = meta?.year ?? item.year;
  const genres = meta?.genres ?? [];
  return {
    key: item.key, kind: item.kind, title: item.title, image: meta?.poster ?? item.logo, year, quality: item.quality,
    nas: item.nas, genres, rating: meta?.rating,
    categories: computeCategories({ kind: item.kind, genreIds: meta?.genreIds, genreNames: genres, year, fromArchive: item.fromArchive }),
    streams: item.streams.length, episodes: item.episodes?.length,
  };
}

export interface Filters { quality?: string; category?: string; genre?: string; q?: string }

function matches(card: Card, f: Filters): boolean {
  if (f.quality && card.quality !== f.quality) return false;
  if (f.category && !card.categories.includes(f.category)) return false;
  if (f.genre && !card.genres.includes(f.genre)) return false;
  if (f.q) {
    const q = normalizeName(f.q);
    if (q && !normalizeName(card.title).includes(q)) return false;
  }
  return true;
}

// Cartes mises en cache tant que le catalogue et les fiches ne changent pas.
let cardCache: { catalog: object; cards: Map<Kind, Card[]> } | null = null;
export function invalidateCards(): void { cardCache = null; }

export function cardsOf(kind: Kind): Card[] {
  const cat = getCatalog();
  if (!cardCache || cardCache.catalog !== cat) cardCache = { catalog: cat, cards: new Map() };
  let cards = cardCache.cards.get(kind);
  if (!cards) {
    cards = cat.items.filter((i) => i.kind === kind).map(toCard);
    cardCache.cards.set(kind, cards);
  }
  return cards;
}

export type SortKey = 'title' | 'year' | 'rating';
export function sortCards(cards: Card[], sort: SortKey = 'title'): Card[] {
  const byTitle = (a: Card, b: Card) => a.title.localeCompare(b.title, 'fr', { sensitivity: 'base', numeric: true });
  return [...cards].sort((a, b) =>
    sort === 'year' ? (b.year ?? 0) - (a.year ?? 0) || byTitle(a, b)
      : sort === 'rating' ? (b.rating ?? 0) - (a.rating ?? 0) || byTitle(a, b)
        : byTitle(a, b));
}

function orderCategories(names: string[], kind: Kind): string[] {
  if (kind === 'live') return [...names].sort((a, b) => (a === 'Autres' ? 1 : b === 'Autres' ? -1 : a.localeCompare(b, 'fr')));
  return CATEGORY_ORDER.filter((c) => names.includes(c));
}

/** Page d'un onglet : rangées par catégorie (les vides sont masquées) + filtres disponibles. */
export function tabView(kind: Kind, f: Filters, rowLimit = 40) {
  const all = cardsOf(kind);
  const filtered = all.filter((c) => matches(c, f));
  const catNames = new Set(filtered.flatMap((c) => c.categories));
  const rows = orderCategories([...catNames], kind).map((cat) => {
    const inCat = sortCards(filtered.filter((c) => c.categories.includes(cat)), kind === 'live' ? 'title' : 'rating');
    return { category: cat, total: inCat.length, items: inCat.slice(0, rowLimit) };
  }).filter((r) => r.total > 0);
  return {
    kind,
    total: filtered.length,
    rows,
    filters: {
      qualities: ['4K', 'FHD', 'HD', 'SD'].filter((q) => all.some((c) => c.quality === q)),
      categories: orderCategories([...new Set(all.flatMap((c) => c.categories))], kind),
      genres: kind === 'live' ? [] : [...new Set(all.flatMap((c) => c.genres))].sort((a, b) => a.localeCompare(b, 'fr')),
    },
  };
}

export function categoryView(kind: Kind, category: string, f: Filters, sort: SortKey) {
  const cards = cardsOf(kind).filter((c) => c.categories.includes(category) && matches(c, f));
  return { kind, category, total: cards.length, items: sortCards(cards, sort) };
}

/** Recherche par titre ou nom de chaîne dans toutes les sources ajoutées. */
export function searchView(q: string, limit = 60) {
  const nq = normalizeName(q);
  if (!nq) return { q, results: { live: [], movie: [], series: [] } };
  const score = (t: string) => { const n = normalizeName(t); return n === nq ? 0 : n.startsWith(nq) ? 1 : 2; };
  const out: Record<string, Card[]> = { live: [], movie: [], series: [] };
  for (const kind of ['live', 'movie', 'series'] as Kind[]) {
    out[kind] = cardsOf(kind).filter((c) => normalizeName(c.title).includes(nq))
      .sort((a, b) => score(a.title) - score(b.title) || QUALITY_RANK[b.quality] - QUALITY_RANK[a.quality] || a.title.localeCompare(b.title, 'fr'))
      .slice(0, limit);
  }
  return { q, results: out };
}
