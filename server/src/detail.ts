import { rankStreams, type Episode, type Item, type StreamInfo } from './catalog/merge.ts';
import { cardsOf, groupKeys, isFavori, metaFor, toCard } from './views.ts';
import { season as tmdbSeason, tmdbEnabled, lookup } from './tmdb.ts';
import { getSource, getStreamChoice } from './db.ts';
import { entryById, getCatalog } from './services.ts';
import { log } from './log.ts';
import { avancementEpisodes, suiteDe } from './suite.ts';

/** D'où vient un flux : adresse réelle pour les listes, description pour le NAS et le portail. */
function originOf(s: StreamInfo): string {
  const e = entryById(s.id);
  if (!e) return '';
  if (s.sourceType === 'jellyfin') return `Jellyfin (NAS), élément ${e.extra?.jellyfinId ?? '?'}`;
  if (s.sourceType === 'mag') return `Portail MAG « ${s.sourceName} » : lien temporaire créé au lancement de la lecture`;
  return e.url;
}

function streamView(s: StreamInfo) {
  const src = getSource(s.sourceId);
  return {
    origin: originOf(s),
    id: s.id, source: s.sourceName, sourceType: s.sourceType, quality: s.quality || '?', status: s.status, nas: s.nas,
    label: [s.sourceName, s.name, s.quality, s.status === 'dead' ? 'hors service' : s.status === 'ok' ? 'testé' : '']
      .filter((x, i, a) => x && a.indexOf(x) === i).join(' · '),
    sourceEnabled: !!src?.enabled,
  };
}

/** Flux classés, le choix manuel (s'il est parmi eux) en tête, les flux hors service à la fin. */
function ordered(streams: StreamInfo[], choiceKey: string): { best: StreamInfo | null; streams: StreamInfo[]; manual: boolean } {
  const c = getStreamChoice(choiceKey);
  const chosen = c ? streams.find((s) => s.sourceId === c.sourceId && s.status !== 'dead' && entryById(s.id)?.url === c.url) : undefined;
  const ranked = rankStreams(streams);
  const best = chosen ?? ranked[0] ?? null;
  return { best, manual: !!chosen, streams: [...(best ? [best] : []), ...ranked.filter((s) => s !== best), ...streams.filter((s) => s.status === 'dead')] };
}

/**
 * Titre regroupé avec ses autres versions (langues, qualités : même fiche TMDB) : un seul élément avec
 * tous les flux (et, pour une série, les épisodes de toutes les versions). Clé et fiche : celles de la carte.
 */
export function groupedItem(item: Item): Item {
  cardsOf(item.kind);   // regroupement à jour
  const keys = groupKeys(item.key);
  if (keys.length < 2) return item;
  const cat = getCatalog();
  const members = keys.map((k) => cat.byKey.get(k)).filter((x): x is Item => !!x);
  const rep = members[0];
  if (!rep || members.length < 2) return item;
  const all = members.flatMap((m) => m.streams);
  const o = ordered(all, rep.key);
  const merged: Item = {
    ...rep, streams: o.streams, best: o.best, manualStream: o.manual, quality: o.best?.quality ?? rep.quality,
    nas: members.some((m) => m.nas), groups: [...new Set(members.flatMap((m) => m.groups))],
  };
  if (rep.kind === 'series') {
    const eps = new Map<string, Episode>();
    for (const m of members) for (const ep of m.episodes ?? []) {
      const k = `${ep.season}x${ep.episode}`;
      const cur = eps.get(k);
      if (!cur) eps.set(k, { ...ep, streams: [...ep.streams] });
      else { cur.streams.push(...ep.streams); cur.title ??= ep.title; cur.jellyfinId ??= ep.jellyfinId; }
    }
    merged.episodes = [...eps.values()].map((ep) => {
      const r = ordered(ep.streams, `${rep.key}#${ep.season}x${ep.episode}`);
      return { ...ep, streams: r.streams, best: r.best };
    }).filter((ep) => ep.best).sort((a, b) => a.season - b.season || a.episode - b.episode);
  }
  return merged;
}

/** Fiche complète : métadonnées, flux disponibles et, pour une série, épisodes par saison. */
export async function itemDetail(item: Item) {
  item = groupedItem(item);
  const grouped = groupKeys(item.key).length > 1;
  const mediaType = item.kind === 'movie' ? 'movie' : 'tv';
  let { meta, source } = metaFor(item);
  if (item.kind !== 'live' && source === 'none' && tmdbEnabled()) {
    try { meta = await lookup(item.key, mediaType, item.title, item.year); source = meta ? 'tmdb' : 'none'; }
    catch (err) { log.warn('TMDB :', String(err)); }
  }
  const card = { ...toCard(item), title: (grouped && source === 'tmdb' && meta?.title) || item.title };
  const base = {
    ...card,
    overview: meta?.overview,
    runtimeMin: meta?.runtimeMin,
    backdrop: meta?.backdrop,
    tmdbId: source === 'tmdb' ? meta?.tmdbId : undefined,
    metaSource: source,
    manualStream: !!item.manualStream,
    favori: isFavori(item.key),
    suite: item.kind === 'live' ? null : suiteDe(item.key),
    best: item.best ? streamView(item.best) : null,
    streams: item.streams.map(streamView),
    groups: item.groups,
  };
  if (item.kind !== 'series') return base;

  const seasons = new Map<number, any[]>();
  const avancement = avancementEpisodes(item.key);
  for (const ep of item.episodes ?? []) {
    const av = avancement.get(`${ep.season}x${ep.episode}`);
    if (!seasons.has(ep.season)) seasons.set(ep.season, []);
    const e = entryById(ep.best!.id);
    seasons.get(ep.season)!.push({
      season: ep.season, episode: ep.episode, title: ep.title, overview: e?.extra?.overview,
      best: streamView(ep.best!), streams: ep.streams.map(streamView),
      played: !!e?.extra?.userData?.Played || !!av?.vu, progress: av && !av.vu ? av.pct : e?.extra?.userData?.PlayedPercentage,
    });
  }
  // Titres et résumés des épisodes par TMDB (si la fiche vient de TMDB).
  if (source === 'tmdb' && meta?.tmdbId) {
    await Promise.all([...seasons.keys()].map(async (n) => {
      try {
        const sm = await tmdbSeason(meta!.tmdbId!, n);
        for (const ep of seasons.get(n)!) {
          const t = sm.episodes.find((x) => x.episode === ep.episode);
          if (t) { ep.title = t.title || ep.title; ep.overview = t.overview || ep.overview; ep.still = t.still; }
        }
      } catch (err) { log.warn('TMDB saison', n, String(err)); }
    }));
  }
  return {
    ...base,
    seasons: [...seasons.entries()].sort((a, b) => a[0] - b[0]).map(([n, eps]) => ({ season: n, episodes: eps })),
  };
}
