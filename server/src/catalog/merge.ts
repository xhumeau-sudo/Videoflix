import type { Entry, Kind, Quality, SourceType, StreamStatus } from '../types.ts';
import { isSeparator, normalizeName, QUALITY_RANK } from './normalize.ts';

export interface StreamInfo {
  id: number;           // id de l'entrée
  sourceId: number;
  sourceName: string;
  sourceType: SourceType;
  name: string;
  quality: Quality;
  status: StreamStatus;
  nas: boolean;
}

export interface Episode {
  season: number;
  episode: number;
  title?: string;
  streams: StreamInfo[];
  best: StreamInfo | null;
  jellyfinId?: string;
}

export interface Item {
  key: string;
  kind: Kind;
  title: string;
  logo?: string;
  year?: number;
  groups: string[];
  streams: StreamInfo[];           // films et chaînes
  best: StreamInfo | null;
  quality: Quality;                // qualité du meilleur flux
  nas: boolean;
  fromArchive: boolean;
  episodes?: Episode[];            // séries
  tvgId?: string;
  jellyfin?: { id: string; overview?: string; genres?: string[]; rating?: number; runtimeMin?: number; year?: number; poster?: string };
  manualStream?: boolean;
  addedAt?: string;                // arrivée la plus récente d'un de ses flux (mise à jour)
}

export interface SourceInfo { id: number; name: string; type: SourceType }

/** Version française (« |FR| Léon (4K) », « FR: … », « … VF », « … (VFF) », « FRENCH »). */
export function isFrench(name: string): boolean {
  return /(^|[\s|[(:-])(FR|VF|VFF|VFQ|VOSTFR|FRENCH|TRUEFRENCH)([\s|\]):-]|$)/i.test(name);
}

/** Classement des flux : NAS d'abord, puis version française, puis qualité, puis flux testé OK. Les flux morts sont écartés. */
export function rankStreams(streams: StreamInfo[]): StreamInfo[] {
  return streams
    .filter((s) => s.status !== 'dead')
    .sort((a, b) =>
      Number(b.nas) - Number(a.nas) ||
      Number(isFrench(b.name)) - Number(isFrench(a.name)) ||
      QUALITY_RANK[b.quality] - QUALITY_RANK[a.quality] ||
      Number(b.status === 'ok') - Number(a.status === 'ok') ||
      a.id - b.id);
}

export function pickBest(streams: StreamInfo[], choice?: { sourceId: number; url: string }, urlOf?: (id: number) => string | undefined): { best: StreamInfo | null; manual: boolean } {
  if (choice && urlOf) {
    const chosen = streams.find((s) => s.sourceId === choice.sourceId && urlOf(s.id) === choice.url && s.status !== 'dead');
    if (chosen) return { best: chosen, manual: true };
  }
  return { best: rankStreams(streams)[0] ?? null, manual: false };
}

function tvgKey(id: string | undefined): string | undefined {
  if (!id) return undefined;
  const k = id.trim().toLowerCase().replace(/@.*$/, '');
  return k || undefined;
}

/**
 * Fusionne les entrées de toutes les sources actives :
 * une chaîne/un titre = un seul élément, reconnu par tvg-id sinon par nom normalisé.
 */
export function buildCatalog(entries: Entry[], sources: SourceInfo[], choices: Map<string, { sourceId: number; url: string }> = new Map()): Item[] {
  const srcById = new Map(sources.map((s) => [s.id, s]));
  const urlById = new Map(entries.map((e) => [e.id, e.url]));
  const urlOf = (id: number) => urlById.get(id);
  const items = new Map<string, Item>();
  const nameIndex = new Map<string, string>(); // tvg-id ou kind:nom normalisé → clé de l'élément

  const toStream = (e: Entry): StreamInfo => {
    const src = srcById.get(e.sourceId);
    return {
      id: e.id, sourceId: e.sourceId, sourceName: src?.name ?? '?', sourceType: src?.type ?? 'm3u-url',
      name: e.name, quality: e.quality, status: e.status, nas: src?.type === 'jellyfin',
    };
  };

  // Entrées avec tvg-id d'abord, pour que les entrées sans tvg-id s'y rattachent par le nom.
  const sorted = [...entries].sort((a, b) => Number(!!tvgKey(b.tvgId)) - Number(!!tvgKey(a.tvgId)));

  for (const e of sorted) {
    if (!srcById.has(e.sourceId)) continue;
    // Intitulés de rubrique du fournisseur (« ♠♦♣---|FR| FRANCE HEVC |FR|---♠♣ ») déjà en base : jamais affichés,
    // sans attendre le prochain rechargement du portail.
    if (e.kind === 'live' && isSeparator(e.name)) continue;
    const kind = e.kind;
    const display = kind === 'series' ? (e.seriesName || e.name) : e.name;
    const norm = normalizeName(display);
    if (!norm) continue;
    const nameKey = `${kind}:${norm}`;
    const tk = kind === 'live' ? tvgKey(e.tvgId) : undefined;
    const tvgIndexKey = tk ? `live:tvg:${tk}` : undefined;
    // Même tvg-id OU même nom normalisé → même élément.
    let key = (tvgIndexKey && nameIndex.get(tvgIndexKey)) || nameIndex.get(nameKey) || tvgIndexKey || nameKey;
    if (tvgIndexKey && !nameIndex.has(tvgIndexKey)) nameIndex.set(tvgIndexKey, key);
    if (!nameIndex.has(nameKey)) nameIndex.set(nameKey, key);

    let item = items.get(key);
    const src = srcById.get(e.sourceId)!;
    if (!item) {
      item = {
        key, kind, title: cleanDisplay(display, kind), logo: e.logo, year: e.year, groups: [], streams: [], best: null,
        quality: '', nas: false, fromArchive: false, tvgId: e.tvgId,
      };
      if (kind === 'series') item.episodes = [];
      items.set(key, item);
    }
    if (!item.logo && e.logo) item.logo = e.logo;
    if (!item.year && e.year) item.year = e.year;
    if (e.addedAt && (!item.addedAt || e.addedAt > item.addedAt)) item.addedAt = e.addedAt;
    if (e.group && !item.groups.includes(e.group)) item.groups.push(e.group);
    if (src.type === 'archive') item.fromArchive = true;
    if (src.type === 'jellyfin') {
      item.nas = true;
      // Le titre et l'affiche du NAS priment.
      item.title = cleanDisplay(display, kind);
      if (e.logo) item.logo = e.logo;
      if (e.extra?.item) item.jellyfin = e.extra.item;
    }
    const stream = toStream(e);

    if (kind === 'series') {
      if (e.season == null || e.episode == null) continue;
      let ep = item.episodes!.find((x) => x.season === e.season && x.episode === e.episode);
      if (!ep) {
        ep = { season: e.season, episode: e.episode, title: e.episodeTitle, streams: [], best: null };
        item.episodes!.push(ep);
      }
      if (!ep.title && e.episodeTitle) ep.title = e.episodeTitle;
      if (src.type === 'jellyfin' && e.extra?.jellyfinId) ep.jellyfinId = e.extra.jellyfinId;
      ep.streams.push(stream);
    } else {
      item.streams.push(stream);
    }
  }

  const out: Item[] = [];
  for (const item of items.values()) {
    if (item.kind === 'series') {
      for (const ep of item.episodes!) {
        const r = pickBest(ep.streams, choices.get(`${item.key}#${ep.season}x${ep.episode}`), urlOf);
        ep.best = r.best;
      }
      item.episodes = item.episodes!.filter((ep) => ep.best).sort((a, b) => a.season - b.season || a.episode - b.episode);
      if (!item.episodes.length) continue;
      const all = item.episodes.flatMap((ep) => ep.streams).filter((s) => s.status !== 'dead');
      item.quality = all.reduce<Quality>((q, s) => (QUALITY_RANK[s.quality] > QUALITY_RANK[q] ? s.quality : q), '');
    } else {
      const r = pickBest(item.streams, choices.get(item.key), urlOf);
      item.best = r.best;
      item.manualStream = r.manual;
      if (!item.best) continue;
      item.quality = item.best.quality;
      item.streams = [item.best, ...rankStreams(item.streams).filter((s) => s !== item.best), ...item.streams.filter((s) => s.status === 'dead')];
    }
    out.push(item);
  }
  return out;
}

function cleanDisplay(name: string, kind: Kind): string {
  // Préfixes pays/langue des fournisseurs, parfois doublés : « |FR| |FR| Titre », « |EX-YU| … ».
  name = name.replace(/^(?:\s*\|\s*[A-Za-z]{2,3}(?:-[A-Za-z]{2})?\s*\|\s*)+/, '');
  // Films et séries : l'année est affichée à part.
  if (kind !== 'live') name = name.replace(/\s*[([]\s*(?:19|20)\d{2}\s*[)\]]\s*$/, '');
  // Retire les mentions techniques entre crochets/parenthèses à l'affichage (« (1080p) », « [Geo-blocked] »).
  return name
    .replace(/\s*\[[^\]]*\]/g, '')
    .replace(/\s*\((?:\d{3,4}[pi]|4k|uhd|fhd|hd|sd)\)/gi, '')
    .replace(/[\u24b6-\u24e9]/g, '') // Ⓖ, Ⓨ… (annotations des listes publiques)
    .replace(/(?:\s+(?:4k|uhd|fhd|hd|sd|\d{3,4}[pi]))+\s*$/i, '')
    .replace(/\s+/g, ' ').trim() || name.trim();
}
