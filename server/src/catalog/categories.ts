import { stripAccents } from './normalize.ts';

/** Catégories Vidéoflix, dans l'ordre d'affichage des rangées. */
export const CATEGORY_ORDER = [
  'Nouveautés', 'Films anciens', 'Action', 'Aventure', 'Animation', 'Comédie', 'Policier', 'Thriller', 'Horreur',
  'Science-fiction', 'Fantastique', 'Drame', 'Romance', 'Documentaire', 'Jeunesse', 'Histoire',
  'Guerre', 'Western', 'Musique', 'Super-héros', 'Arts martiaux', 'Films de Noël', 'Spectacles', 'Téléréalité', 'Autres', 'Adultes',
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
  // Rubriques des fournisseurs (portail MAG) : « |FR| ACTION | AVENTURE », « |FR| MANGA | ANIME »…
  [/manga/, ['Animation']], [/biopic/, ['Histoire']], [/arts? martiaux|martial/, ['Arts martiaux', 'Action']],
  [/marvel|dc comics|super.?hero|\bhero\b/, ['Super-héros']], [/noel|christmas/, ['Films de Noël']],
  [/spectacle|concert|stand.?up|one.?man/, ['Spectacles']], [/films? anciens?|classiques?/, ['Films anciens']],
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

/**
 * Catégories finales d'un film ou d'une série : d'après sa fiche (genres TMDB ou Jellyfin) ; tant
 * que la fiche manque, d'après la rubrique du fournisseur. « Nouveautés » si arrivé récemment.
 */
// Films érotiques et rubriques adultes du fournisseur (« |FR| EROTIQUE », « XXX », « +18 »…) : rangés dans « Adultes »
// et nulle part ailleurs (jamais dans Drame, Romance ou Nouveautés), demande de Xavier du 16/12.
const ADULT_RE = /\bxxx\b|\badult(?:es|s|e)?\b(?! swim| alternative| contemporary)|\b18 ?\+|\+ ?18\b|\bporn|\berotic|\berotique|\berotik|\bhentai\b|\bdorcel\b|\bhustler\b|\bbrazzers\b|\bplayboy\b|\bpour adultes\b/;
export function isAdult(texts: (string | undefined)[]): boolean {
  return ADULT_RE.test(stripAccents(texts.filter(Boolean).join(' | ')).toLowerCase());
}

export function computeCategories(opts: { genreIds?: number[]; genreNames?: string[]; groups?: string[]; year?: number; fromArchive?: boolean; isNew?: boolean; kind: 'movie' | 'series'; title?: string }): string[] {
  // Seulement la rubrique du fournisseur : un titre comme « xXx » ou « Playboy à saisir » ne dit rien (remarque de Xavier, 16/12).
  if (isAdult(opts.groups ?? [])) return ['Adultes'];
  const set = new Set<string>([
    ...categoriesFromTmdbGenres(opts.genreIds ?? []),
    ...categoriesFromGenreNames(opts.genreNames ?? []),
  ]);
  if (set.size === 0) categoriesFromGenreNames(opts.groups ?? []).forEach((c) => set.add(c));
  // Rubriques transverses du fournisseur, gardées en plus de la fiche.
  for (const c of categoriesFromGenreNames(opts.groups ?? [])) if (['Super-héros', 'Films de Noël', 'Spectacles', 'Arts martiaux'].includes(c)) set.add(c);
  if (opts.isNew) set.add('Nouveautés');
  if (opts.kind === 'movie' && ((opts.year && opts.year < 1970) || opts.fromArchive)) set.add('Films anciens');
  if (![...set].some((c) => c !== 'Nouveautés')) set.add('Autres');
  return CATEGORY_ORDER.filter((c) => set.has(c));
}

/** Rubriques d'une chaîne en direct : group-title des listes publiques, sinon mots-clés du groupe et du nom. */
export function liveCategories(group: string | undefined, names: string[] = []): string[] {
  if (isAdult([group, ...names])) return ['Adultes'];
  const out = new Set<string>();
  const parts = (group ?? '').split(/[;|]/).map((g) => g.trim()).filter(Boolean);
  for (const p of parts) { const t = LIVE_GROUP_FR[p.toLowerCase()]; if (t && t !== 'Autres') out.add(t); }
  const text = stripAccents([...parts, ...names].join(' ')).toLowerCase();
  for (const [re, cat] of LIVE_KEYWORDS) if (re.test(text)) out.add(cat);
  return out.size ? [...out] : [LIVE_DEFAULT];
}
export const LIVE_DEFAULT = 'Généralistes et autres';

const LIVE_KEYWORDS: [RegExp, string][] = [
  [/\bsports?\b|bein|eurosport|\bdazn\b|canal\+? ?foot|rmc sport|\bespn\b|golf|\bnba\b|\bufc\b|\bf1\b|racing|\bfoot(?:ball)?\b|\bad sports\b|ssc\b|arena sport/, 'Sport'],
  [/\bnews\b|\binfo\b|bfm|franceinfo|\blci\b|cnews|euronews|al jazeera|\bcnn\b|\bbbc news|sky news|al arabiya|france 24|tagesschau|\b24\/7\b/, 'Information'],
  [/\bkids?\b|junior|\bbaby\b|cartoon|disney|nick(?:elodeon|jr)?\b|boomerang|gulli|tiji|piwi|teletoon|jeunesse|enfants?|duck ?tv|\bjim jam\b|spacetoon|cbeebies/, 'Jeunesse'],
  [/cinema|\bcine\b|cine\+|\bmovies?\b|\bfilms?\b|ocs|\btcm\b|paramount|\bhbo\b|\bamc\b|\bmgm\b|action\b|\bstar ?movies?\b|\bpolar\b/, 'Cinéma'],
  [/\bseries?\b|serie club|\bnovela|\bfiction\b|comedy central|\bwarner\b|\bfox\b|\bsyfy\b|13e ?rue|\bdrama\b/, 'Séries'],
  [/music|musique|\bmtv\b|\bmcm\b|\bm6 music|trace|\bmezzo\b|\bradio\b|\bhits?\b|\b(?:70|80|90)'?s\b|clubbing|\bfm\b/, 'Musique'],
  [/docu|discovery|national geographic|nat ?geo|histoire|history|planete|ushuaia|animaux|animal|science|\bwild\b|\bnature\b|\bviasat (?:explore|history|nature)/, 'Documentaire'],
  [/quran|coran|islam|iqraa|\bgod\b|church|catholic|ktotv|\bemci\b|religio|bible|\bdaystar\b/, 'Religion'],
  [/cuisine|kitchen|\bfood\b|gastronom|cook/, 'Cuisine'],
  // « Adult Swim » (dessins animés) et « Adult Alternative » (musique) ne sont pas des chaînes pour adultes.
  [/\bxxx\b|\badult(?:es|s)?\b(?! swim| alternative| contemporary)|\b18 ?\+|\+ ?18\b|porn|\bdorcel\b|\bhustler\b|\bbrazzers\b|\bplayboy\b|\bredlight\b|\bvivid\b/, 'Adultes'],
];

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
