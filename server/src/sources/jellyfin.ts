import type { RawEntry } from '../types.ts';
import { fetchWithTimeout } from '../http.ts';
import { qualityFromHeight } from '../catalog/normalize.ts';

export interface JellyfinConfig { url: string; apiKey: string; userName?: string; userId?: string }

const CLIENT = 'MediaBrowser Client="Videoflix", Device="Videoflix", DeviceId="videoflix-server", Version="0.1.0"';

function base(cfg: JellyfinConfig): string { return cfg.url.replace(/\/+$/, ''); }

function headers(cfg: JellyfinConfig): Record<string, string> {
  return { Authorization: `${CLIENT}, Token="${cfg.apiKey}"`, Accept: 'application/json' };
}

export async function jfFetch(cfg: JellyfinConfig, path: string, init: RequestInit & { timeoutMs?: number } = {}): Promise<Response> {
  const r = await fetchWithTimeout(`${base(cfg)}${path}`, { ...init, headers: { ...headers(cfg), ...(init.headers as any) } });
  if (r.status === 401) throw new Error('Jellyfin a refusé la clé API (401)');
  if (!r.ok) throw new Error(`Jellyfin : HTTP ${r.status}`);
  return r;
}

async function jfJson<T = any>(cfg: JellyfinConfig, path: string): Promise<T> {
  return (await (await jfFetch(cfg, path, { timeoutMs: 60000 })).json()) as T;
}

/** Un élément vu par l'utilisateur (route récente, puis route historique). */
async function getItem(cfg: JellyfinConfig, userId: string, id: string): Promise<any> {
  try {
    return await jfJson(cfg, `/Items/${id}?userId=${userId}`);
  } catch (err) {
    if (!/HTTP 404|HTTP 405/.test(String(err))) throw err;
    return await jfJson(cfg, `/Users/${userId}/Items/${id}`);
  }
}

/** Utilisateur Jellyfin dont on lit la bibliothèque et la reprise (nommé, sinon le premier administrateur). */
export async function resolveUserId(cfg: JellyfinConfig): Promise<string> {
  if (cfg.userId) return cfg.userId;
  const users = await jfJson<any[]>(cfg, '/Users');
  const u = (cfg.userName && users.find((x) => x.Name?.toLowerCase() === cfg.userName!.toLowerCase()))
    || users.find((x) => x.Policy?.IsAdministrator) || users[0];
  if (!u) throw new Error('Aucun utilisateur Jellyfin');
  return u.Id;
}

const FIELDS = 'Overview,Genres,ProductionYear,CommunityRating,RunTimeTicks,MediaStreams,ProviderIds,Path,UserData';

function height(item: any): number | undefined {
  const v = (item.MediaStreams ?? []).find((s: any) => s.Type === 'Video');
  return v?.Height;
}

function itemMeta(it: any, sourceId: number) {
  return {
    id: it.Id,
    overview: it.Overview,
    genres: it.Genres ?? [],
    rating: it.CommunityRating,
    runtimeMin: it.RunTimeTicks ? Math.round(it.RunTimeTicks / 600_000_000) : undefined,
    year: it.ProductionYear,
    poster: `/api/jellyfin/image/${sourceId}/${it.Id}`,
    tmdbId: it.ProviderIds?.Tmdb ? Number(it.ProviderIds.Tmdb) : undefined,
  };
}

/** Lit la bibliothèque : films → Films, épisodes → Séries (badge NAS). */
export async function fetchJellyfinLibrary(cfg: JellyfinConfig, sourceId: number): Promise<{ entries: RawEntry[]; userId: string }> {
  const userId = await resolveUserId(cfg);
  const entries: RawEntry[] = [];

  const movies = await jfJson<any>(cfg, `/Items?userId=${userId}&IncludeItemTypes=Movie&Recursive=true&Fields=${FIELDS}&EnableImageTypes=Primary`);
  for (const m of movies.Items ?? []) {
    entries.push({
      name: m.Name, kind: 'movie', url: `jellyfin:${m.Id}`, year: m.ProductionYear,
      logo: `/api/jellyfin/image/${sourceId}/${m.Id}`, quality: qualityFromHeight(height(m)),
      extra: { jellyfinId: m.Id, item: itemMeta(m, sourceId), userData: m.UserData },
    });
  }

  const series = await jfJson<any>(cfg, `/Items?userId=${userId}&IncludeItemTypes=Series&Recursive=true&Fields=${FIELDS}`);
  const seriesById = new Map<string, any>((series.Items ?? []).map((s: any) => [s.Id, s]));
  const episodes = await jfJson<any>(cfg, `/Items?userId=${userId}&IncludeItemTypes=Episode&Recursive=true&Fields=${FIELDS},SeriesId,ParentIndexNumber,IndexNumber`);
  for (const ep of episodes.Items ?? []) {
    if (ep.ParentIndexNumber == null || ep.IndexNumber == null) continue;
    const show = seriesById.get(ep.SeriesId);
    // Épisode pas encore rattaché à sa série (analyse Jellyfin en cours) : on l'ignore.
    const seriesName = ep.SeriesName || show?.Name;
    if (!seriesName || !ep.SeriesId) continue;
    entries.push({
      name: `${seriesName} S${String(ep.ParentIndexNumber).padStart(2, '0')}E${String(ep.IndexNumber).padStart(2, '0')}`,
      kind: 'series', url: `jellyfin:${ep.Id}`, seriesName, season: ep.ParentIndexNumber,
      episode: ep.IndexNumber, episodeTitle: ep.Name, year: show?.ProductionYear,
      logo: `/api/jellyfin/image/${sourceId}/${ep.SeriesId}`, quality: qualityFromHeight(height(ep)),
      extra: { jellyfinId: ep.Id, overview: ep.Overview, userData: ep.UserData, item: show ? itemMeta(show, sourceId) : undefined },
    });
  }
  return { entries, userId };
}

/**
 * Adresse de lecture : /Videos/{id}/stream. En lecture directe si le navigateur sait lire
 * le conteneur, sinon conversion à la volée (H.264/AAC en MP4 fragmenté).
 */
export function streamPath(id: string, opts: { transcode: boolean; startTicks?: number }): string {
  const p = new URLSearchParams();
  if (opts.transcode) {
    p.set('container', 'mp4');
    p.set('VideoCodec', 'h264');
    p.set('AudioCodec', 'aac');
    p.set('MaxAudioChannels', '2');
    p.set('VideoBitRate', '12000000');
    p.set('BreakOnNonKeyFrames', 'true');
    if (opts.startTicks) p.set('StartTimeTicks', String(opts.startTicks));
    return `/Videos/${id}/stream.mp4?${p}`;
  }
  p.set('static', 'true');
  return `/Videos/${id}/stream?${p}`;
}

export async function needsTranscode(cfg: JellyfinConfig, userId: string, id: string): Promise<boolean> {
  const it = await getItem(cfg, userId, id);
  const src = it.MediaSources?.[0];
  const container = String(src?.Container || '').toLowerCase();
  const v = (src?.MediaStreams ?? it.MediaStreams ?? []).find((s: any) => s.Type === 'Video');
  const a = (src?.MediaStreams ?? it.MediaStreams ?? []).find((s: any) => s.Type === 'Audio');
  const okContainer = ['mp4', 'm4v', 'mov', 'webm'].includes(container.split(',')[0]);
  const okVideo = !v || ['h264', 'vp9', 'av1'].includes(String(v.Codec).toLowerCase());
  const okAudio = !a || ['aac', 'mp3', 'opus', 'vorbis', 'flac'].includes(String(a.Codec).toLowerCase());
  return !(okContainer && okVideo && okAudio);
}

export async function getUserData(cfg: JellyfinConfig, userId: string, id: string): Promise<{ positionTicks: number; played: boolean; runTimeTicks?: number }> {
  const it = await getItem(cfg, userId, id);
  return { positionTicks: it.UserData?.PlaybackPositionTicks ?? 0, played: !!it.UserData?.Played, runTimeTicks: it.RunTimeTicks };
}

/**
 * Synchronise la position de reprise de l'utilisateur Jellyfin.
 * Une clé API n'ouvre pas de session utilisateur : on écrit donc directement ses données
 * de lecture (Jellyfin 10.9+ : /UserItems/{id}/UserData, avant : /Users/{uid}/Items/{id}/UserData).
 */
export async function savePosition(cfg: JellyfinConfig, userId: string, id: string, positionTicks: number): Promise<void> {
  const body = JSON.stringify({ PlaybackPositionTicks: Math.max(0, Math.round(positionTicks)), LastPlayedDate: new Date().toISOString() });
  const init = { method: 'POST', headers: { 'Content-Type': 'application/json' }, body };
  try {
    await jfFetch(cfg, `/UserItems/${id}/UserData?userId=${userId}`, init);
  } catch (err) {
    if (!/HTTP 404|HTTP 405/.test(String(err))) throw err;
    await jfFetch(cfg, `/Users/${userId}/Items/${id}/UserData`, init);
  }
}

export async function setPlayed(cfg: JellyfinConfig, userId: string, id: string, played: boolean): Promise<void> {
  const method = played ? 'POST' : 'DELETE';
  try {
    await jfFetch(cfg, `/UserPlayedItems/${id}?userId=${userId}`, { method });
  } catch (err) {
    if (!/HTTP 404|HTTP 405/.test(String(err))) throw err;
    await jfFetch(cfg, `/Users/${userId}/PlayedItems/${id}`, { method });
  }
}

export async function scanLibrary(cfg: JellyfinConfig): Promise<void> {
  await jfFetch(cfg, '/Library/Refresh', { method: 'POST' });
}
