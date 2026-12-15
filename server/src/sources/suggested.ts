import type { RawEntry, SourceType } from '../types.ts';

export interface Suggestion {
  id: string;
  name: string;
  description: string;
  type: SourceType;
  config: Record<string, any>;
}

export const IPTV_ORG_THEMES: Record<string, string> = {
  kids: 'Jeunesse', animation: 'Animation', movies: 'Cinéma', series: 'Séries', sports: 'Sport',
  classic: 'Classiques', documentary: 'Documentaire', music: 'Musique',
};

/**
 * Sources légales proposées par « Ajouter une source suggérée ».
 * Pluto TV, Plex, Tubi et Samsung TV Plus sont volontairement absents :
 * aucun flux officiel n'est lisible hors de leurs applis.
 */
export function suggestions(): Suggestion[] {
  const list: Suggestion[] = [
    {
      id: 'freetv-fr', name: 'Free-TV France', type: 'm3u-url',
      description: 'TF1, M6, France 3, France 5, TMC, TFX, W9, Gulli, Arte, L\'Équipe, BFM TV, LCI, franceinfo…',
      config: { url: 'https://raw.githubusercontent.com/Free-TV/IPTV/master/playlists/playlist_france.m3u8', liveOnly: true },
    },
    {
      id: 'iptvorg-fr', name: 'iptv-org France', type: 'm3u-url',
      description: 'Dont France 2, France 3 et ses éditions régionales, France 4, France 5, franceinfo, La 1ère.',
      config: { url: 'https://iptv-org.github.io/iptv/countries/fr.m3u', liveOnly: true },
    },
    {
      id: 'iptvorg-fra', name: 'iptv-org en français', type: 'm3u-url',
      description: 'Toutes les chaînes publiques en langue française.',
      config: { url: 'https://iptv-org.github.io/iptv/languages/fra.m3u', liveOnly: true },
    },
  ];
  for (const [theme, label] of Object.entries(IPTV_ORG_THEMES)) {
    list.push({
      id: `iptvorg-${theme}`, name: `iptv-org ${label}`, type: 'm3u-url',
      description: `Chaînes du thème « ${label} ». Option : ne garder que le français.`,
      config: { url: `https://iptv-org.github.io/iptv/categories/${theme}.m3u`, liveOnly: true, frenchOnly: true, theme },
    });
  }
  list.push(
    {
      id: 'archive-feature-films', name: 'Archive.org – films du domaine public', type: 'archive',
      description: 'Films du domaine public (collection feature_films) avec liens directs .mp4.',
      config: { maxItems: 300 },
    },
    {
      id: 'blender', name: 'Films libres Blender', type: 'blender',
      description: 'Big Buck Bunny, Sintel, Tears of Steel, Spring, Elephants Dream (Creative Commons).',
      config: {},
    },
  );
  return list;
}

/** Films libres de la Blender Foundation (licence Creative Commons). */
export function blenderFilms(): RawEntry[] {
  const g = 'https://commondatastorage.googleapis.com/gtv-videos-bucket/sample';
  const films: [string, number, string][] = [
    ['Big Buck Bunny', 2008, `${g}/BigBuckBunny.mp4`],
    ['Elephants Dream', 2006, `${g}/ElephantsDream.mp4`],
    ['Sintel', 2010, `${g}/Sintel.mp4`],
    ['Tears of Steel', 2012, `${g}/TearsOfSteel.mp4`],
    ['Spring', 2019, 'https://video.blender.org/download/web-videos/3d95fb3d-c866-42c8-9db1-fe82f48ccb95-804.mp4'],
  ];
  return films.map(([name, year, url]) => ({ name, year, url, kind: 'movie', group: 'Films libres Blender', quality: name === 'Spring' ? 'FHD' : 'HD' }));
}
