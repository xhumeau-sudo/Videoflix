export type SourceType = 'm3u-file' | 'm3u-url' | 'jellyfin' | 'mag' | 'archive' | 'blender';
export type Kind = 'live' | 'movie' | 'series';
export type Quality = '4K' | 'FHD' | 'HD' | 'SD' | '';
export type StreamStatus = 'unknown' | 'ok' | 'dead';

export interface Source {
  id: number;
  name: string;
  type: SourceType;
  config: Record<string, any>;
  enabled: boolean;
  lastRefresh: string | null;
  lastError: string | null;
  entryCount: number;
  deadCount?: number;   // flux qui ne répondent pas (écartés du catalogue)
}

/** Une entrée brute issue d'une source (une ligne M3U, un élément Jellyfin, une chaîne MAG…). */
export interface RawEntry {
  name: string;
  url: string;              // adresse de lecture, ou référence interne (jellyfin:ID, mag:…)
  tvgId?: string;
  group?: string;
  logo?: string;
  kind?: Kind;              // imposé par la source si connu
  quality?: Quality;
  year?: number;
  seriesName?: string;
  season?: number;
  episode?: number;
  episodeTitle?: string;
  extra?: Record<string, any>;
}

export interface Entry extends RawEntry {
  id: number;
  sourceId: number;
  kind: Kind;
  status: StreamStatus;
  checkedAt: string | null;
  quality: Quality;
  addedAt?: string | null;        // arrivée lors d'une mise à jour (null = premier chargement)
}
