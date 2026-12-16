import type { Item, StreamInfo } from './catalog/merge.ts';
import { metaFor, toCard } from './views.ts';
import { season as tmdbSeason, tmdbEnabled, lookup } from './tmdb.ts';
import { getSource } from './db.ts';
import { entryById } from './services.ts';
import { log } from './log.ts';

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

/** Fiche complète : métadonnées, flux disponibles et, pour une série, épisodes par saison. */
export async function itemDetail(item: Item) {
  const mediaType = item.kind === 'movie' ? 'movie' : 'tv';
  let { meta, source } = metaFor(item);
  if (item.kind !== 'live' && source === 'none' && tmdbEnabled()) {
    try { meta = await lookup(item.key, mediaType, item.title, item.year); source = meta ? 'tmdb' : 'none'; }
    catch (err) { log.warn('TMDB :', String(err)); }
  }
  const card = toCard(item);
  const base = {
    ...card,
    overview: meta?.overview,
    runtimeMin: meta?.runtimeMin,
    backdrop: meta?.backdrop,
    tmdbId: source === 'tmdb' ? meta?.tmdbId : undefined,
    metaSource: source,
    manualStream: !!item.manualStream,
    best: item.best ? streamView(item.best) : null,
    streams: item.streams.map(streamView),
    groups: item.groups,
  };
  if (item.kind !== 'series') return base;

  const seasons = new Map<number, any[]>();
  for (const ep of item.episodes ?? []) {
    if (!seasons.has(ep.season)) seasons.set(ep.season, []);
    const e = entryById(ep.best!.id);
    seasons.get(ep.season)!.push({
      season: ep.season, episode: ep.episode, title: ep.title, overview: e?.extra?.overview,
      best: streamView(ep.best!), streams: ep.streams.map(streamView),
      played: !!e?.extra?.userData?.Played, progress: e?.extra?.userData?.PlayedPercentage,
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
