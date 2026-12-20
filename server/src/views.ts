import type { Kind } from './types.ts';
import type { Item } from './catalog/merge.ts';
import { CATEGORY_ORDER, computeCategories, liveCategories, LIVE_DEFAULT } from './catalog/categories.ts';
import { CONTINENTS, countriesOf } from './catalog/countries.ts';
import { normalizeName, QUALITY_RANK, stripAccents } from './catalog/normalize.ts';
import { enqueue, lookupCached, takeEnrichedKeys, type Meta } from './tmdb.ts';
import { tmdbOverrideGet, getSetting, setSetting } from './db.ts';
import { adultesVisibles } from './adultes.ts';
import { getCatalog } from './services.ts';
import { log } from './log.ts';
import { CONTINUER, enCours, versionSuite } from './suite.ts';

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
  countries?: string[];            // chaînes en direct
  continents?: string[];
  isNew?: boolean;
  fav?: boolean;                   // dans les favoris (catégorie « Favoris »)
  vu?: number;                     // en cours : pourcentage regardé (catégorie « Continuer à regarder »)
  tmdbId?: number;                 // films / séries : regroupement des versions (langues, qualités)
  aka?: string[];                  // autres titres regroupés sous cette carte (recherche)
}

/** Arrivé lors d'une mise à jour de moins de 14 jours. */
const NEW_DAYS = 14;
function isRecent(addedAt?: string): boolean {
  return !!addedAt && Date.now() - Date.parse(addedAt) < NEW_DAYS * 86400e3;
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
  if (m === undefined) enqueue(item.key, mediaType, item.title, item.year, isRecent(item.addedAt));
  return { meta: m ?? null, source: m ? 'tmdb' : 'none' };
}

export function toCard(item: Item, titres?: Map<string, string>): Card {
  if (item.kind === 'live') {
    const names = item.streams.map((s) => s.name);
    const countries = countriesOf(names, item.tvgId, item.groups);
    const cats = new Set(item.groups.length ? item.groups.flatMap((g) => liveCategories(g, names)) : liveCategories(undefined, names));
    if (cats.size > 1) cats.delete(LIVE_DEFAULT);
    return {
      key: item.key, kind: 'live', title: item.title, image: item.logo, quality: item.quality, nas: false,
      categories: [...cats].sort(), genres: [], streams: item.streams.length,
      countries: countries.length ? countries.map((c) => c.name) : ['Autres pays'],
      continents: countries.length ? countries.map((c) => c.continent) : ['International'], // aligné sur countries
      isNew: isRecent(item.addedAt),
    };
  }
  const { meta, source } = metaFor(item);
  if (titres && meta?.title) titres.set(item.key, meta.title);
  const year = meta?.year ?? item.year;
  const genres = meta?.genres ?? [];
  return {
    key: item.key, kind: item.kind, title: item.title, image: meta?.poster ?? item.logo, year, quality: item.quality,
    nas: item.nas, genres, rating: meta?.rating,
    categories: computeCategories({ kind: item.kind, title: item.title, genreIds: meta?.genreIds, genreNames: genres, groups: item.groups, year, fromArchive: item.fromArchive, isNew: isRecent(item.addedAt) }),
    isNew: isRecent(item.addedAt),
    streams: item.streams.length, episodes: item.episodes?.length,
    tmdbId: source === 'tmdb' ? meta?.tmdbId : undefined,
  };
}

// ---------------------------------------------------------------------------
// Un film = une carte (demande de Xavier, 16/12) : les versions d'un même film en d'autres langues ou qualités
// (« Apocalipsis Z: Nuevo mundo », « Apocalypse Z : Nouveau Monde », … (DV)) ont la même fiche TMDB :
// elles sont regroupées sous une seule carte, au titre français de la fiche, et la fiche propose toutes les versions.
// ---------------------------------------------------------------------------
/** Regroupement d'un onglet : clé de la carte → clés de tous les titres regroupés (la première est la carte), et l'inverse. */
interface Regroupement { groups: Map<string, string[]>; memberOf: Map<string, string> }
const regroupements = new Map<Kind, Regroupement>();

/**
 * Regroupe les cartes d'un onglet. `titres` : titre français de la fiche de chaque titre, relevé en faisant les cartes
 * (sans lui, la fiche est relue en base pour chaque version : des secondes de plus sur le NAS).
 */
export function groupCards(cards: Card[], titres?: Map<string, string>, reg: Regroupement = { groups: new Map(), memberOf: new Map() }): Card[] {
  const { groups, memberOf } = reg;
  const frTitle = (c: Card): string | undefined => {
    if (titres) return titres.get(c.key);
    const it = getCatalog().byKey.get(c.key);
    return it ? metaFor(it).meta?.title : undefined;
  };
  const byId = new Map<number, Card[]>();
  const out: (Card | number)[] = [];
  for (const c of cards) {
    if (c.tmdbId == null || c.kind === 'live') { out.push(c); continue; }
    let g = byId.get(c.tmdbId);
    if (!g) { g = []; byId.set(c.tmdbId, g); out.push(c.tmdbId); }
    g.push(c);
  }
  return out.map((x) => {
    if (typeof x !== 'number') return x;
    const members = byId.get(x)!;
    if (members.length === 1) return members[0];
    const fr = frTitle(members[0]);
    const nfr = fr ? normalizeName(fr) : '';
    // Carte principale : NAS, sinon la version au titre français, sinon celle qui a le plus de flux.
    const rep = [...members].sort((a, b) => Number(b.nas) - Number(a.nas)
      || Number(normalizeName(b.title) === nfr) - Number(normalizeName(a.title) === nfr) || b.streams - a.streams)[0];
    const keys = [rep.key, ...members.filter((m) => m !== rep).map((m) => m.key)];
    groups.set(rep.key, keys);
    for (const k of keys) memberOf.set(k, rep.key);
    const best = members.reduce((q, m) => (QUALITY_RANK[m.quality as keyof typeof QUALITY_RANK] ?? 0) > (QUALITY_RANK[q as keyof typeof QUALITY_RANK] ?? 0) ? m.quality : q, rep.quality);
    return {
      ...rep,
      title: fr || rep.title,
      quality: best,
      nas: members.some((m) => m.nas),
      streams: members.reduce((n, m) => n + m.streams, 0),
      episodes: rep.episodes != null ? Math.max(...members.map((m) => m.episodes ?? 0)) : undefined,
      categories: [...new Set(members.flatMap((m) => m.categories))].filter((cat) => cat !== 'Adultes' || rep.categories.includes('Adultes')),
      isNew: members.some((m) => m.isNew),
      aka: [...new Set(members.map((m) => m.title))].filter((t) => t !== (fr || rep.title)),
    };
  });
}

/** Clés de tous les titres regroupés avec celui-ci (lui seul s'il n'est pas regroupé). */
export function groupKeys(key: string): string[] {
  for (const r of regroupements.values()) {
    const rep = r.memberOf.get(key);
    if (rep) return r.groups.get(rep) ?? [key];
  }
  return [key];
}
/** Carte qui représente ce titre (lui-même s'il n'est pas regroupé). */
export function groupRep(key: string): string {
  for (const r of regroupements.values()) { const rep = r.memberOf.get(key); if (rep) return rep; }
  return key;
}

export interface Filters { quality?: string; category?: string; genre?: string; q?: string; continent?: string; country?: string; sort?: SortKey }

export const NO_QUALITY = 'Autres / NA';
export const ALL_QUALITIES = 'Toutes';
function matches(card: Card, f: Filters): boolean {
  if (f.continent && !card.continents?.includes(f.continent)) return false;
  if (f.country && !card.countries?.includes(f.country)) return false;
  if (f.quality && f.quality !== ALL_QUALITIES && (f.quality === NO_QUALITY ? !!card.quality : card.quality !== f.quality)) return false;
  if (f.category && !card.categories.includes(f.category)) return false;
  if (f.genre && !card.genres.includes(f.genre)) return false;
  if (f.q) {
    const q = normalizeName(f.q);
    if (q && !normalizeName(card.title).includes(q) && !card.aka?.some((t) => normalizeName(t).includes(q))) return false;
  }
  return true;
}

// Cartes mises en cache tant que le catalogue et les fiches ne changent pas.
interface CartesOnglet { raw: Card[]; cards: Card[]; titres: Map<string, string>; reg: Regroupement }
type Catalogue = ReturnType<typeof getCatalog>;
let cardCache: { catalog: object; onglets: Map<Kind, CartesOnglet> } | null = null;
export function invalidateCards(): void { cardCache = null; }

const KINDS: Kind[] = ['live', 'movie', 'series'];

/**
 * Cartes d'un onglet, faites par petits morceaux (`yield` entre deux) : sur le NAS, les 55 000 cartes de films
 * prenaient 9 à 19 s d'un bloc, pendant lesquelles le serveur ne répondait plus (« Serveur occupé »).
 */
function* fabriquer(cat: Catalogue, kind: Kind): Generator<void, CartesOnglet> {
  const raw: Card[] = [];
  const titres = new Map<string, string>();
  let n = 0;
  for (const it of cat.items) {
    if (it.kind !== kind) continue;
    raw.push(toCard(it, titres));
    if (++n % 200 === 0) yield;
  }
  yield;
  const reg: Regroupement = { groups: new Map(), memberOf: new Map() };
  const cards = kind === 'live' ? raw : groupCards(raw, titres, reg);
  return { raw, cards, titres, reg };
}

function poser(cat: Catalogue, onglets: Map<Kind, CartesOnglet>): void {
  cardCache = { catalog: cat, onglets };
  for (const [kind, o] of onglets) regroupements.set(kind, o.reg);
}

/**
 * Prépare les cartes des trois onglets pour ce catalogue sans bloquer le serveur : les anciennes restent servies
 * jusqu'à ce que tout soit prêt, puis tout change d'un coup.
 */
export async function preparerCartes(cat: Catalogue): Promise<void> {
  const onglets = new Map<Kind, CartesOnglet>();
  for (const kind of KINDS) {
    const t0 = Date.now();
    const g = fabriquer(cat, kind);
    let pause = Date.now();
    for (;;) {
      const r = g.next();
      if (r.done) { onglets.set(kind, r.value); break; }
      // Rend la main au serveur toutes les 30 ms environ.
      if (Date.now() - pause > 30) { await new Promise((ok) => setImmediate(ok)); pause = Date.now(); }
    }
    log.info(`Cartes ${kind} : ${onglets.get(kind)!.cards.length} en ${Date.now() - t0} ms (en tâche de fond)`);
  }
  poser(cat, onglets);
}

let refaire: Promise<void> | null = null;
let refaireEncore = false;
/** Cartes à refaire (clé TMDB, sauvegarde restaurée…) : en tâche de fond, les actuelles restent servies. */
export function rafraichirCartes(): void {
  if (refaire) { refaireEncore = true; return; }
  refaire = preparerCartes(getCatalog()).catch((err) => log.warn('Cartes :', String(err))).finally(() => {
    refaire = null;
    if (refaireEncore) { refaireEncore = false; rafraichirCartes(); }
  });
}

/** Refait les cartes de ces titres seulement (fiche arrivée ou corrigée), puis le regroupement de leur onglet. */
export function rafraichirCartesDe(keys: Set<string>): void {
  if (!cardCache || !keys.size) return;
  const cat = getCatalog();
  if (cardCache.catalog !== cat) return;
  for (const kind of ['movie', 'series'] as Kind[]) {
    const o = cardCache.onglets.get(kind);
    if (!o) continue;
    let changed = false;
    const next = o.raw.slice();
    for (let i = 0; i < next.length; i++) {
      if (!keys.has(next[i].key)) continue;
      const item = cat.byKey.get(next[i].key);
      if (item) { o.titres.delete(item.key); next[i] = toCard(item, o.titres); changed = true; }
    }
    if (!changed) continue;
    // Nouveau tableau : les pages d'onglet en cache sont recalculées (regroupement compris).
    const reg: Regroupement = { groups: new Map(), memberOf: new Map() };
    const cards = groupCards(next, o.titres, reg);
    cardCache.onglets.set(kind, { raw: next, cards, titres: o.titres, reg });
    regroupements.set(kind, reg);
  }
}

/**
 * Fiches arrivées en tâche de fond : les cartes films/séries sont refaites au plus une fois par
 * minute, et l'ancienne version reste servie pendant ce temps (les chaînes ne sont pas touchées).
 */
let fichesTimer: ReturnType<typeof setTimeout> | null = null;
export function refreshFicheCards(): void {
  if (fichesTimer) return;
  fichesTimer = setTimeout(() => {
    fichesTimer = null;
    // Seulement les cartes des titres dont la fiche vient d'arriver (avant : 94 000 cartes recalculées chaque minute,
    // le NAS se figeait quelques secondes à chaque fois pendant les heures de récupération des fiches).
    rafraichirCartesDe(takeEnrichedKeys());
  }, 60000);
}

/** Prépare les vues des trois onglets (favoris, « Continuer à regarder ») une fois les cartes prêtes. */
export function warmCards(): void {
  for (const kind of KINDS) cardsOf(kind);
}

// ---------------------------------------------------------------------------
// Favoris (demande de Xavier, 16/12) : enregistrés sur le serveur (mêmes favoris sur le PC et le téléphone),
// catégorie « Favoris » en tête de liste dans TV, Séries et Films.
// ---------------------------------------------------------------------------
export const FAVORIS = 'Favoris';
let favVersion = 0;
function favKeys(): Set<string> { return new Set(getSetting<string[]>('favoris', []) || []); }
export function isFavori(key: string): boolean { return favKeys().has(groupRep(key)); }
export function setFavori(key: string, on: boolean): boolean {
  const k = groupRep(key);
  const s = favKeys();
  if (on) s.add(k); else s.delete(k);
  setSetting('favoris', [...s]);
  favVersion++;
  return on;
}
const favView = new Map<Kind, { base: Card[]; version: number; suite: number; adultes: boolean; out: Card[] }>();
function withFavs(kind: Kind, base: Card[]): Card[] {
  const adultes = adultesVisibles();
  const v = favView.get(kind);
  const suite = versionSuite();
  if (v && v.base === base && v.version === favVersion && v.suite === suite && v.adultes === adultes) return v.out;
  const favs = favKeys();
  // Un favori enregistré sur une version regroupée depuis compte pour la carte qui la représente.
  const reps = new Set([...favs].map(groupRep));
  // Contenu adultes masqué (Paramètres, code à 4 chiffres) : absent des onglets, des catégories et de la recherche.
  const visibles = adultes ? base : base.filter((c) => !c.categories.includes('Adultes'));
  // Films et séries commencés : catégorie « Continuer à regarder », en tête.
  const encours = enCours(kind);
  const out = reps.size || encours.ordre.length ? visibles.map((c) => {
    const fav = reps.has(c.key), suite = encours.rang.has(c.key);
    if (!fav && !suite) return c;
    return { ...c, ...(fav ? { fav: true } : {}), ...(suite ? { vu: encours.pct.get(c.key) } : {}),
      categories: [...(suite ? [CONTINUER] : []), ...(fav ? [FAVORIS] : []), ...c.categories] };
  }) : visibles;
  favView.set(kind, { base, version: favVersion, suite, adultes, out });
  return out;
}

/** Titre masqué (contenu adultes caché) : sa fiche n'est pas servie. */
export function estMasque(key: string, kind: Kind): boolean {
  if (adultesVisibles()) return false;
  const rep = groupRep(key);
  return !cardsOf(kind).some((c) => c.key === rep);
}

export function cardsOf(kind: Kind): Card[] {
  return withFavs(kind, baseCardsOf(kind));
}

function baseCardsOf(kind: Kind): Card[] {
  const cat = getCatalog();
  if (!cardCache || cardCache.catalog !== cat) poser(cat, new Map());
  let o = cardCache!.onglets.get(kind);
  if (!o) {
    // Pas encore préparées (tests, ou réglage changé à l'instant) : faites d'un bloc.
    const t0 = Date.now();
    const g = fabriquer(cat, kind);
    let r = g.next();
    while (!r.done) r = g.next();
    o = r.value;
    cardCache!.onglets.set(kind, o);
    regroupements.set(kind, o.reg);
    log.info(`Cartes ${kind} : ${o.cards.length} en ${Date.now() - t0} ms`);
  }
  return o.cards;
}

export type SortKey = 'title' | 'year' | 'rating';
// Tri rapide : un comparateur Intl réutilisé et une clé de tri calculée une fois par carte.
const collator = new Intl.Collator('fr', { sensitivity: 'base', numeric: true });
const sortKeys = new WeakMap<Card, string>();
function titleKey(c: Card): string {
  let k = sortKeys.get(c);
  if (k === undefined) { k = stripAccents(c.title).toLowerCase(); sortKeys.set(c, k); }
  return k;
}
export function sortCards(cards: Card[], sort: SortKey = 'title'): Card[] {
  const byTitle = (a: Card, b: Card) => { const x = titleKey(a), y = titleKey(b); return x === y ? 0 : collator.compare(x, y); };
  return [...cards].sort((a, b) =>
    sort === 'year' ? (b.year ?? 0) - (a.year ?? 0) || byTitle(a, b)
      : sort === 'rating' ? (b.rating ?? 0) - (a.rating ?? 0) || byTitle(a, b)
        : byTitle(a, b));
}

/**
 * Listes de choix (catégories, rubriques, continents, pays) : ordre alphabétique (demande de Xavier, 16/12),
 * les rubriques fourre-tout (« Autres… », « International ») à la fin.
 */
const FOURRE_TOUT = new Set([LIVE_DEFAULT, 'International']);
const enDernier = (n: string) => FOURRE_TOUT.has(n) || /^Autres\b/i.test(n);
export function alpha(names: string[]): string[] {
  return [...names].sort((a, b) => Number(enDernier(a)) - Number(enDernier(b)) || collator.compare(a, b));
}
function orderCategories(names: string[], _kind: Kind): string[] {
  const set = new Set(names);
  const suite = set.delete(CONTINUER);
  const fav = set.delete(FAVORIS);
  return [...(suite ? [CONTINUER] : []), ...(fav ? [FAVORIS] : []), ...alpha([...set])];
}

/** Page d'un onglet : rangées par catégorie (les vides sont masquées) + filtres disponibles. */
// Pages d'onglet mises en cache tant que les cartes ne changent pas.
const tabCache = new WeakMap<Card[], Map<string, ReturnType<typeof buildTab>>>();
export function tabView(kind: Kind, f: Filters, rowLimit = 40) {
  const all = cardsOf(kind);
  let m = tabCache.get(all);
  if (!m) { m = new Map(); tabCache.set(all, m); }
  const key = JSON.stringify([f, rowLimit]);
  let v = m.get(key);
  if (!v) { v = buildTab(kind, all, f, rowLimit); if (m.size > 200) m.clear(); m.set(key, v); }
  return v;
}

function buildTab(kind: Kind, all: Card[], f: Filters, rowLimit: number) {
  // Favoris des chaînes : tous pays confondus.
  const f0 = f;
  // Favoris et Adultes des chaînes : tous pays confondus (les chaînes « For Adults » du portail n'ont pas de pays).
  if ((f.category === FAVORIS || f.category === 'Adultes') && (f.continent || f.country)) f = { ...f, continent: undefined, country: undefined };
  const filtered = all.filter((c) => matches(c, f));
  // Rubrique choisie : une seule rangée, complète.
  // Catégorie choisie : une seule rangée, triée comme demandé (le nombre affiché est fixé par l'appelant).
  const catNames = f.category ? new Set([f.category]) : new Set(filtered.flatMap((c) => c.categories));
  // Rubriques et qualités proposées : celles du pays ou continent choisi.
  const inGeo = all.filter((c) => matches(c, { continent: f.continent, country: f.country }));
  const rows = orderCategories([...catNames], kind).map((cat) => {
    const inCat = cat === CONTINUER ? parRecence(kind, filtered.filter((c) => c.categories.includes(cat)))
      : sortCards(filtered.filter((c) => c.categories.includes(cat)), f.sort ?? (kind === 'live' ? 'title' : 'rating'));
    return { category: cat, total: inCat.length, items: inCat.slice(0, rowLimit) };
  }).filter((r) => r.total > 0);
  return {
    kind,
    total: filtered.length,
    rows,
    filters: {
      qualities: ['4K', 'FHD', 'HD', 'SD'].filter((q) => inGeo.some((c) => c.quality === q)),
      categories: orderCategories([...new Set(inGeo.flatMap((c) => c.categories))], kind),
      genres: kind === 'live' ? [] : alpha([...new Set(all.flatMap((c) => c.genres))]),
    },
    geo: kind === 'live' ? geoFacets(all, f0) : undefined,
    // Films et séries : bandeau « Continuer à regarder » au-dessus des listes, quels que soient les choix.
    continuer: kind === 'live' ? [] : parRecence(kind, all.filter((c) => c.categories[0] === CONTINUER)).slice(0, 20),
    steps: choiceSteps(kind, all, f0),
  };
}

/**
 * Choix pas à pas (avec nombres) : rubriques ou catégories (du pays choisi pour la TV), puis qualités
 * de la rubrique choisie.
 */
function choiceSteps(kind: Kind, all: Card[], f: Filters) {
  const inCountry = kind !== 'live' ? all : f.country ? all.filter((c) => matches(c, { continent: f.continent, country: f.country })) : [];
  const cats = new Map<string, number>();
  for (const c of inCountry) for (const k of c.categories) cats.set(k, (cats.get(k) ?? 0) + 1);
  if (kind === 'live') {
    const n = all.filter((c) => c.fav).length; if (n) cats.set(FAVORIS, n); else cats.delete(FAVORIS);
    const a = all.filter((c) => c.categories.includes('Adultes')).length; if (a) cats.set('Adultes', a); else cats.delete('Adultes');
  }
  const categories = orderCategories([...cats.keys()], kind).map((name) => ({ name, count: cats.get(name)! }));
  const inCat = f.category === FAVORIS ? all.filter((c) => c.fav) : f.category === 'Adultes' && kind === 'live' ? all.filter((c) => c.categories.includes('Adultes')) : f.category ? inCountry.filter((c) => c.categories.includes(f.category!)) : [];
  const q = new Map<string, number>();
  for (const c of inCat) { const k = c.quality || NO_QUALITY; q.set(k, (q.get(k) ?? 0) + 1); }
  const qualities = ['4K', 'FHD', 'HD', 'SD', NO_QUALITY].filter((k) => q.has(k)).map((name) => ({ name, count: q.get(name)! }));
  if (inCat.length) qualities.unshift({ name: ALL_QUALITIES, count: inCat.length });
  return { categories, qualities };
}

/** Continents puis pays (avec nombre de chaînes) pour la navigation de la TV en direct. */
function geoFacets(all: Card[], f: Filters) {
  const count = (cards: Card[], pick: (c: Card) => string[] | undefined) => {
    const m = new Map<string, number>();
    for (const c of cards) for (const v of pick(c) ?? []) m.set(v, (m.get(v) ?? 0) + 1);
    return m;
  };
  const byContinent = count(all, (c) => [...new Set(c.continents)]);
  const continents = alpha(CONTINENTS.filter((c) => byContinent.has(c))).map((name) => ({ name, count: byContinent.get(name)! }));
  const inContinent = f.continent ? all.filter((c) => c.continents?.includes(f.continent!)) : [];
  // Pays du continent choisi seulement (une chaîne multi-pays n'apparaît pas sous un pays d'un autre continent).
  const byCountry = count(inContinent, (c) => c.countries);
  const countries = [...byCountry].filter(([n]) => inContinent.some((c) => c.countries?.includes(n) && countryContinent(c, n) === f.continent))
    .map(([name, n]) => ({ name, count: n }));
  countries.sort((a, b) => Number(enDernier(a.name)) - Number(enDernier(b.name)) || collator.compare(a.name, b.name));
  return { continents, countries, continent: f.continent ?? null, country: f.country ?? null };
}
function countryContinent(c: Card, country: string): string | undefined {
  const i = c.countries?.indexOf(country) ?? -1;
  return i >= 0 ? c.continents?.[i] : undefined;
}

export function categoryView(kind: Kind, category: string, f: Filters, sort: SortKey) {
  const cards = cardsOf(kind).filter((c) => c.categories.includes(category) && matches(c, f));
  return { kind, category, total: cards.length, items: category === CONTINUER ? parRecence(kind, cards) : sortCards(cards, sort) };
}

/** « Continuer à regarder » : le dernier regardé d'abord. */
function parRecence(kind: Kind, cards: Card[]): Card[] {
  const rang = enCours(kind).rang;
  return cards.slice().sort((a, b) => (rang.get(a.key) ?? 1e9) - (rang.get(b.key) ?? 1e9));
}

/** Recherche par titre ou nom de chaîne dans toutes les sources ajoutées. */
export function searchView(q: string, limit = 60) {
  const nq = normalizeName(q);
  if (!nq) return { q, results: { live: [], movie: [], series: [] } };
  const score = (t: string) => { const n = normalizeName(t); return n === nq ? 0 : n.startsWith(nq) ? 1 : 2; };
  const out: Record<string, Card[]> = { live: [], movie: [], series: [] };
  for (const kind of ['live', 'movie', 'series'] as Kind[]) {
    out[kind] = cardsOf(kind).filter((c) => normalizeName(c.title).includes(nq) || c.aka?.some((t) => normalizeName(t).includes(nq)))
      .sort((a, b) => score(a.title) - score(b.title) || QUALITY_RANK[b.quality] - QUALITY_RANK[a.quality] || a.title.localeCompare(b.title, 'fr'))
      .slice(0, limit);
  }
  return { q, results: out };
}
