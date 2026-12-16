import { stripAccents } from './normalize.ts';

/**
 * Pays et continent des chaînes en direct, d'après (dans l'ordre) :
 *  1. le préfixe du nom chez les fournisseurs (« |FR| TF1 », « |EX-YU| … », « |ARG| … ») ;
 *  2. le suffixe de l'identifiant tvg-id des listes publiques (« TF1.fr ») ;
 *  3. le nom du groupe (« FRANCE HD | OTT », « SKY UK »).
 */
export const CONTINENTS = ['Europe', 'Afrique du Nord et Moyen-Orient', 'Afrique', 'Amérique du Nord', 'Amérique latine', 'Asie', 'Océanie', 'International'] as const;
export type Continent = typeof CONTINENTS[number];

const EU: Continent = 'Europe', MENA: Continent = 'Afrique du Nord et Moyen-Orient', AF: Continent = 'Afrique',
  NA: Continent = 'Amérique du Nord', LA: Continent = 'Amérique latine', AS: Continent = 'Asie', OC: Continent = 'Océanie', INT: Continent = 'International';

/** Code → [pays affiché, continent]. Codes ISO à 2 ou 3 lettres et codes maison des fournisseurs. */
const COUNTRIES: Record<string, [string, Continent]> = {
  fr: ['France', EU], be: ['Belgique', EU], ch: ['Suisse', EU], lu: ['Luxembourg', EU], mc: ['Monaco', EU],
  uk: ['Royaume-Uni', EU], gb: ['Royaume-Uni', EU], ie: ['Irlande', EU], de: ['Allemagne', EU], at: ['Autriche', EU],
  it: ['Italie', EU], es: ['Espagne', EU], pt: ['Portugal', EU], nl: ['Pays-Bas', EU], dk: ['Danemark', EU],
  se: ['Suède', EU], no: ['Norvège', EU], fi: ['Finlande', EU], is: ['Islande', EU], pl: ['Pologne', EU],
  cz: ['Tchéquie', EU], sk: ['Slovaquie', EU], hu: ['Hongrie', EU], ro: ['Roumanie', EU], bg: ['Bulgarie', EU],
  gr: ['Grèce', EU], cy: ['Chypre', EU], mt: ['Malte', EU], al: ['Albanie', EU], mk: ['Macédoine du Nord', EU],
  'ex-yu': ['Balkans (ex-Yougoslavie)', EU], rs: ['Serbie', EU], hr: ['Croatie', EU], ba: ['Bosnie-Herzégovine', EU],
  si: ['Slovénie', EU], me: ['Monténégro', EU], xk: ['Kosovo', EU], ru: ['Russie', EU], ua: ['Ukraine', EU],
  by: ['Biélorussie', EU], md: ['Moldavie', EU], blt: ['Pays baltes', EU], lt: ['Lituanie', EU], lv: ['Lettonie', EU],
  ee: ['Estonie', EU], tr: ['Turquie', EU], am: ['Arménie', EU], ge: ['Géorgie', EU], az: ['Azerbaïdjan', EU], ad: ['Andorre', EU],
  ar: ['Monde arabe', MENA], ara: ['Monde arabe', MENA], ma: ['Maroc', MENA], dz: ['Algérie', MENA], tn: ['Tunisie', MENA],
  ly: ['Libye', MENA], eg: ['Égypte', MENA], sa: ['Arabie saoudite', MENA], ae: ['Émirats arabes unis', MENA], qa: ['Qatar', MENA],
  kw: ['Koweït', MENA], bh: ['Bahreïn', MENA], om: ['Oman', MENA], ye: ['Yémen', MENA], iq: ['Irak', MENA], sy: ['Syrie', MENA],
  lb: ['Liban', MENA], jo: ['Jordanie', MENA], ps: ['Palestine', MENA], il: ['Israël', MENA], ir: ['Iran', MENA], krd: ['Kurdistan', MENA],
  af: ['Afrique', AF], sn: ['Sénégal', AF], ci: ['Côte d\'Ivoire', AF], cm: ['Cameroun', AF], cd: ['RD Congo', AF], cg: ['Congo', AF],
  ml: ['Mali', AF], bf: ['Burkina Faso', AF], ng: ['Nigeria', AF], gh: ['Ghana', AF], za: ['Afrique du Sud', AF], ke: ['Kenya', AF],
  et: ['Éthiopie', AF], ga: ['Gabon', AF], bj: ['Bénin', AF], tg: ['Togo', AF], gn: ['Guinée', AF], mg: ['Madagascar', AF], ht: ['Haïti', LA],
  us: ['États-Unis', NA], usa: ['États-Unis', NA], ca: ['Canada', NA],
  mx: ['Mexique', LA], mex: ['Mexique', LA], arg: ['Argentine', LA], br: ['Brésil', LA], bra: ['Brésil', LA], co: ['Colombie', LA], col: ['Colombie', LA],
  cl: ['Chili', LA], chl: ['Chili', LA], bo: ['Bolivie', LA], bol: ['Bolivie', LA], do: ['République dominicaine', LA], dom: ['République dominicaine', LA],
  pe: ['Pérou', LA], per: ['Pérou', LA], ec: ['Équateur', LA], ecu: ['Équateur', LA], cr: ['Costa Rica', LA], cri: ['Costa Rica', LA],
  gt: ['Guatemala', LA], gtm: ['Guatemala', LA], ve: ['Venezuela', LA], ven: ['Venezuela', LA], hn: ['Honduras', LA], hnd: ['Honduras', LA],
  py: ['Paraguay', LA], pry: ['Paraguay', LA], uy: ['Uruguay', LA], ury: ['Uruguay', LA], sv: ['Salvador', LA], slv: ['Salvador', LA],
  pa: ['Panama', LA], pan: ['Panama', LA], pr: ['Porto Rico', LA], pri: ['Porto Rico', LA], ni: ['Nicaragua', LA], nic: ['Nicaragua', LA],
  cu: ['Cuba', LA], cub: ['Cuba', LA], lat: ['Amérique latine', LA],
  in: ['Inde', AS], pk: ['Pakistan', AS], bd: ['Bangladesh', AS], lk: ['Sri Lanka', AS], af_: ['Afghanistan', AS], cn: ['Chine', AS],
  hk: ['Hong Kong', AS], tw: ['Taïwan', AS], jp: ['Japon', AS], kr: ['Corée du Sud', AS], th: ['Thaïlande', AS], vn: ['Viêt Nam', AS],
  ph: ['Philippines', AS], id: ['Indonésie', AS], my: ['Malaisie', AS], sg: ['Singapour', AS], kz: ['Kazakhstan', AS],
  au: ['Australie', OC], nz: ['Nouvelle-Zélande', OC],
  int: ['International', INT], en: ['International', INT],
};

/** Noms de pays dans les groupes des fournisseurs (en anglais ou en français). */
const GROUP_WORDS: [RegExp, string][] = [
  [/\bfrance\b/, 'fr'], [/\b(?:usa|united states|etats.unis)\b/, 'us'], [/\b(?:uk|united kingdom|royaume.uni|sky uk)\b/, 'uk'],
  [/\b(?:germany|allemagne|deutschland)\b/, 'de'], [/\b(?:italy|italie|italia)\b/, 'it'], [/\b(?:spain|espagne|espana)\b/, 'es'],
  [/\bportugal\b/, 'pt'], [/\b(?:netherlands|pays.bas|nederland)\b/, 'nl'], [/\b(?:belgium|belgique)\b/, 'be'],
  [/\b(?:switzerland|suisse)\b/, 'ch'], [/\b(?:turkey|turquie)\b/, 'tr'], [/\b(?:albania|albanie)\b/, 'al'],
  [/\b(?:russia|russie)\b/, 'ru'], [/\bcanada\b/, 'ca'], [/\b(?:brazil|bresil)\b/, 'br'], [/\biran\b/, 'ir'],
  [/\b(?:india|inde)\b/, 'in'], [/\b(?:poland|pologne)\b/, 'pl'], [/\b(?:greece|grece)\b/, 'gr'], [/\b(?:romania|roumanie)\b/, 'ro'],
  [/\b(?:hungary|hongrie)\b/, 'hu'], [/\b(?:north macedonia|macedoine)\b/, 'mk'], [/\b(?:bulgaria|bulgarie)\b/, 'bg'],
  [/\bpakistan\b/, 'pk'], [/\b(?:ukraine)\b/, 'ua'], [/\b(?:belarus|bielorussie)\b/, 'by'], [/\b(?:baltics|pays baltes)\b/, 'blt'],
  [/\b(?:balkans|ex.yu)\b/, 'ex-yu'], [/\b(?:latin america|amerique latine)\b/, 'lat'], [/\b(?:arab|arabe|osn)\b/, 'ar'],
  [/\bmaghreb\b/, 'ar'], [/\b(?:africa|afrique)\b/, 'af'], [/\b(?:skylink|czech)\b/, 'cz'], [/\b(?:scandinavia|scandinavie)\b/, 'dk'],
  [/\b(?:maroc|morocco)\b/, 'ma'], [/\binternational\b/, 'int'],
];

export interface Country { code: string; name: string; continent: Continent }

function fromCode(code: string): Country | null {
  const c = code.toLowerCase();
  const hit = COUNTRIES[c];
  return hit ? { code: c, name: hit[0], continent: hit[1] } : null;
}

/** Préfixe « |FR| », « FR: », « FR | » d'un nom de chaîne (codes répertoriés seulement). */
export function countryFromName(name: string): Country | null {
  const m = name.trim().match(/^\|?\s*([A-Za-z]{2,3}(?:-[A-Za-z]{2})?)\s*(?:\||:)/);
  return m ? fromCode(m[1]) : null;
}

/** Suffixe pays d'un tvg-id des listes publiques : « TF1.fr », « BBCOne.uk@HD ». */
export function countryFromTvgId(tvgId: string | undefined): Country | null {
  const m = tvgId?.replace(/@.*$/, '').match(/\.([a-z]{2})$/i);
  return m ? fromCode(m[1]) : null;
}

export function countryFromGroup(group: string | undefined): Country | null {
  if (!group) return null;
  const g = stripAccents(group).toLowerCase();
  for (const [re, code] of GROUP_WORDS) if (re.test(g)) return fromCode(code);
  return null;
}

/** Pays d'une chaîne : préfixes des noms de ses flux, puis tvg-id, puis groupes. */
export function countriesOf(names: string[], tvgId: string | undefined, groups: string[]): Country[] {
  const out = new Map<string, Country>();
  const add = (c: Country | null) => { if (c && !out.has(c.name)) out.set(c.name, c); };
  names.forEach((n) => add(countryFromName(n)));
  if (!out.size) add(countryFromTvgId(tvgId));
  if (!out.size) groups.forEach((g) => add(countryFromGroup(g)));
  return [...out.values()];
}
