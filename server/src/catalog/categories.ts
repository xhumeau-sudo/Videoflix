import { stripAccents } from './normalize.ts';

/** Catégories Vidéoflix, dans l'ordre d'affichage des rangées. */
export const CATEGORY_ORDER = [
  'Films anciens', 'Action', 'Aventure', 'Animation', 'Comédie', 'Policier', 'Thriller', 'Horreur',
  'Science-fiction', 'Fantastique', 'Drame', 'Romance', 'Documentaire', 'Jeunesse', 'Histoire',
  'Guerre', 'Western', 'Musique', 'Téléréalité', 'Autres',
];

/** Genres TMDB (films et séries) → catégories. */
const TMDB_GENRE_TO_CATEGORY: Record<number, string[]> = {
  28: ['Action'], 12: ['Aventure'], 16: ['Animation'], 35: ['Comédie'], 80: ['Policier'],
  99: ['Documentaire'], 18: ['Drame'], 10751: ['Jeunesse'], 14: ['Fantastique'], 36: ['Histoire'],
  27: ['Horreur'], 10402: ['Musique'], 9648: ['Policier'], 10749: ['Romance'], 878: ['Science-fiction'],
  53: ['Thriller'], 10752: ['Guerre'], 37: ['Western'], 10770: [],
  10759: ['Action', 'Aventure'], 10762: ['Jeunesse'], 10763: [], 10764: ['Téléréalité'],
  10765: ['Science-fiction', 'Fantastique'], 10766: ['Drame'], 10767: [], 10768: ['Guerre'],
};

/** Noms de genres (Jellyfin, en français ou en anglais) → catégories. */
const NAME_TO_CATEGORY: [RegExp, string[]][] = [
  [/action/, ['Action']], [/aventure|adventure/, ['Aventure']], [/animation|anime/, ['Animation']],
  [/comedie|comedy/, ['Comédie']], [/policier|crime|mystere|mystery|polar/, ['Policier']],
  [/thriller|suspense/, ['Thriller']], [/horreur|horror|epouvante/, ['Horreur']],
  [/science.?fiction|sci.?fi/, ['Science-fiction']], [/fantastique|fantasy/, ['Fantastique']],
  [/drame|drama|soap/, ['Drame']], [/romance|romantique/, ['Romance']],
  [/documentaire|documentary/, ['Documentaire']], [/jeunesse|famil|kids|enfant|children/, ['Jeunesse']],
  [/histoire|history|historique/, ['Histoire']], [/guerre|war/, ['Guerre']], [/western/, ['Western']],
  [/musique|music|musical/, ['Musique']], [/reality|realite/, ['Téléréalité']],
];

export function categoriesFromTmdbGenres(ids: number[]): string[] {
  const out = new Set<string>();
  for (const id of ids) for (const c of TMDB_GENRE_TO_CATEGORY[id] ?? []) out.add(c);
  return [...out];
}

export function categoriesFromGenreNames(names: string[]): string[] {
  const out = new Set<string>();
  for (const n of names) {
    const s = stripAccents(n).toLowerCase();
    for (const [re, cats] of NAME_TO_CATEGORY) if (re.test(s)) cats.forEach((c) => out.add(c));
  }
  return [...out];
}

/** Catégories finales d'un film ou d'une série. */
export function computeCategories(opts: { genreIds?: number[]; genreNames?: string[]; year?: number; fromArchive?: boolean; kind: 'movie' | 'series' }): string[] {
  const set = new Set<string>([
    ...categoriesFromTmdbGenres(opts.genreIds ?? []),
    ...categoriesFromGenreNames(opts.genreNames ?? []),
  ]);
  if (opts.kind === 'movie' && ((opts.year && opts.year < 1970) || opts.fromArchive)) set.add('Films anciens');
  if (set.size === 0) set.add('Autres');
  return CATEGORY_ORDER.filter((c) => set.has(c));
}

/** Catégories d'une chaîne en direct : son group-title (plusieurs séparés par « ; »). */
export function liveCategories(group: string | undefined): string[] {
  if (!group) return ['Autres'];
  const parts = group.split(/[;|]/).map((g) => g.trim()).filter(Boolean);
  return parts.length ? parts.map(translateLiveGroup) : ['Autres'];
}

const LIVE_GROUP_FR: Record<string, string> = {
  general: 'Généraliste', news: 'Information', kids: 'Jeunesse', animation: 'Animation', movies: 'Cinéma',
  series: 'Séries', sports: 'Sport', music: 'Musique', documentary: 'Documentaire', classic: 'Classiques',
  entertainment: 'Divertissement', culture: 'Culture', lifestyle: 'Art de vivre', religious: 'Religion',
  business: 'Économie', education: 'Éducation', comedy: 'Comédie', family: 'Famille', legislative: 'Parlementaire',
  undefined: 'Autres', travel: 'Voyage', science: 'Science', outdoor: 'Nature', cooking: 'Cuisine', shop: 'Téléachat',
  weather: 'Météo', auto: 'Auto', relax: 'Détente',
};
function translateLiveGroup(g: string): string {
  return LIVE_GROUP_FR[g.toLowerCase()] ?? g;
}
