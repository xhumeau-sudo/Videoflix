import { getSetting, setSetting } from './db.ts';
import { fetchWithTimeout } from './http.ts';
import { log, registerSecret } from './log.ts';

/**
 * Interrupteur de l'émulateur MAG (demande de Xavier, 16/12) : le vrai boîtier MAG et Vidéoflix ne doivent jamais
 * utiliser l'abonnement en même temps.
 *
 * - Arrêté (par défaut) : AUCUNE requête ne part vers le portail. Chaque appel du client MAG et chaque lecture relayée
 *   passe par ce module, qui refuse ; à l'arrêt, les requêtes en cours sont interrompues et les lectures coupées
 *   (relais fermé, ffmpeg tué). L'état confirme qu'il ne reste aucune connexion.
 * - Actif : toutes les 30 s, l'état de la prise « Box Maroc » est lu par Maison Plaisir (GET /api/ext/prises/<id>/etat,
 *   clé de service). Allumée : un ordre d'arrêt part (POST /api/ext/prises/<id>/eteindre). Éteinte : rien n'est
 *   envoyé. À l'activation (et au redémarrage du serveur émulateur actif), l'ordre d'arrêt part d'emblée, sans lire
 *   l'état d'abord (demande de Xavier, 20/12). Le contrôle toutes les 30 s se choisit à chaque activation (réglage
 *   priseControle) ; sans contrôle, seul l'ordre d'arrêt de l'activation part.
 * - Arrêt automatique après 30 min sans activité (demande de Xavier, 16/12) : l'activité, c'est une requête au portail
 *   ou un lecteur qui joue vraiment (signal envoyé par le lecteur). Un film en pause ne compte pas, même si sa
 *   connexion reste ouverte : il est coupé au bout de 30 min.
 */

export const MAG_ARRETE = 'Émulateur MAG arrêté : activez-le dans Paramètres';
export class MagStoppedError extends Error {
  constructor() { super(MAG_ARRETE); this.name = 'MagStoppedError'; }
}

export const PRISE_INTERVALLE_MS = 30_000;
export const INACTIVITE_MS = 30 * 60_000;
const PRISE_DEFAUT = { url: 'http://192.168.1.49:8080', id: 'prise-box' };

let ctrl = new AbortController();
const flux = new Set<() => void>();
let enVol = 0;
let refusees = 0;
let derniereRequete: string | null = null;
let arreteA: string | null = null;
let arretAuto = false;
// Dernier signe d'activité : activation, requête au portail (lien de lecture, catalogue), signal « en lecture » du lecteur.
let derniereActivite = Date.now();
const activite = () => { derniereActivite = Date.now(); };
const auArret: (() => void)[] = [];

export function emulateurActif(): boolean {
  return getSetting<boolean>('magEmulateur', false) === true;
}

/** Appelé à chaque arrêt (ex. : oublier les jetons du portail). */
export function surArret(fn: () => void): void { auArret.push(fn); }

/**
 * Toute requête vers le portail passe ici : refusée si l'émulateur est arrêté, interrompue s'il s'arrête en route.
 * compter = false : requête de fond (guide des programmes) qui ne retarde pas l'arrêt automatique.
 */
export async function viaPortail<T>(fn: (signal: AbortSignal) => Promise<T>, compter = true): Promise<T> {
  if (!emulateurActif()) { refusees++; throw new MagStoppedError(); }
  const signal = ctrl.signal;
  enVol++;
  derniereRequete = new Date().toISOString();
  if (compter) activite();
  try {
    const r = await fn(signal);
    if (signal.aborted) throw new MagStoppedError();
    return r;
  } catch (err) {
    if (signal.aborted) throw new MagStoppedError();
    throw err;
  } finally {
    enVol--;
    if (compter) activite();
  }
}

/** Lecture relayée depuis le portail : `couper` est appelé à l'arrêt. Renvoie la fonction à appeler à la fin de la lecture. */
export function suivreFlux(couper: () => void): { signal: AbortSignal; fin: () => void } {
  if (!emulateurActif()) { refusees++; throw new MagStoppedError(); }
  // Pas compté comme activité : un direct en pause continue de recharger sa playlist par le relais.
  derniereRequete = new Date().toISOString();
  flux.add(couper);
  return { signal: ctrl.signal, fin: () => { flux.delete(couper); } };
}

export interface EtatEmulateur {
  actif: boolean;
  lecturesEnCours: number;
  requetesEnCours: number;
  connexions: number;
  coupe: boolean;
  derniereRequete: string | null;
  arreteA: string | null;
  refuseesDepuisArret: number;
  /** Arrêté automatiquement faute d'activité. */
  arretAuto: boolean;
  /** Actif : secondes avant l'arrêt automatique si rien ne se passe. */
  arretAutoDansSec: number | null;
  /** Contrôle de la prise toutes les 30 s (choisi à l'activation). */
  controle: boolean;
  prise: EtatPrise;
}

/** Contrôle de la prise toutes les 30 s : choisi à l'activation, modifiable ensuite (par défaut : oui). */
export function controleActif(): boolean {
  return getSetting<boolean>('priseControle', true) !== false;
}
export function setControle(on: boolean): void { setSetting('priseControle', on); }

export function etatEmulateur(): EtatEmulateur {
  const actif = emulateurActif();
  const connexions = flux.size + enVol;
  return {
    actif, lecturesEnCours: flux.size, requetesEnCours: enVol, connexions, coupe: !actif && connexions === 0,
    derniereRequete, arreteA, refuseesDepuisArret: refusees, arretAuto: !actif && arretAuto,
    arretAutoDansSec: actif ? Math.max(0, Math.ceil((derniereActivite + INACTIVITE_MS - Date.now()) / 1000)) : null,
    controle: controleActif(),
    prise: { ...prise, configuree: priseConfiguree() },
  };
}

/** Arrêt : plus rien ne part, tout ce qui est en cours est interrompu ; attend (5 s au plus) que tout soit fermé. */
export async function arreterEmulateur(auto = false): Promise<EtatEmulateur> {
  setSetting('magEmulateur', false);
  arreteA = new Date().toISOString();
  arretAuto = auto;
  refusees = 0;
  stopPrise();
  const old = ctrl;
  ctrl = new AbortController();
  old.abort(new MagStoppedError());
  const coupees = flux.size;
  for (const couper of [...flux]) {
    try { couper(); } catch { /* déjà fermé */ }
  }
  flux.clear();
  for (const fn of auArret) {
    try { fn(); } catch (err) { log.warn('Arrêt de l\'émulateur MAG :', String(err)); }
  }
  const limite = Date.now() + 5000;
  while (enVol > 0 && Date.now() < limite) await new Promise((r) => setTimeout(r, 50));
  const etat = etatEmulateur();
  log.info(`Émulateur MAG arrêté${auto ? ' automatiquement (30 min sans activité)' : ''} : ${coupees} lecture(s) coupée(s), ${etat.connexions} connexion(s) restante(s)`);
  return etat;
}

export async function activerEmulateur(opts: { controle?: boolean } = {}): Promise<EtatEmulateur> {
  if (typeof opts.controle === 'boolean') setControle(opts.controle);
  setSetting('magEmulateur', true);
  arreteA = null;
  arretAuto = false;
  activite();
  log.info(`Émulateur MAG activé (${controleActif() ? 'avec' : 'sans'} contrôle de la prise toutes les 30 s)`);
  prise.echecsDeSuite = 0;                     // compteur d'échecs propre à cette activation
  demarrerPrise();
  await controlerPrise(true);
  return etatEmulateur();
}

// ---------------------------------------------------------------------------
// Prise « Box Maroc » (Maison Plaisir)
// ---------------------------------------------------------------------------
export interface EtatPrise {
  configuree?: boolean;
  /** Dernière lecture de l'état (réussie ou non). */
  dernierEnvoi: string | null;
  /** Dernière lecture réussie. */
  dernierSucces: string | null;
  derniereErreur: string | null;
  echecsDeSuite: number;
  /** État lu à la dernière lecture réussie : true = allumée, false = éteinte, null = inconnu. */
  allumee: boolean | null;
  /** Dernier ordre d'arrêt accepté (la prise était allumée). */
  derniereExtinction: string | null;
  /** Puissance lue (W) au dernier contrôle, si la prise la donne (en retard d'environ 20 s sur le relais). */
  puissanceW: number | null;
  /** 20 derniers contrôles (le plus récent en premier) : pour comprendre un essai raté. */
  historique: { a: string; origine: 'activation' | 'minuterie' | 'bouton'; on: boolean | null; w: number | null; action: string }[];
}
const prise: EtatPrise = { dernierEnvoi: null, dernierSucces: null, derniereErreur: null, echecsDeSuite: 0, allumee: null, derniereExtinction: null, puissanceW: null, historique: [] };
let minuterie: ReturnType<typeof setInterval> | null = null;
let controleEnCours: Promise<boolean> | null = null;

export function priseReglages(): { url: string; id: string; cle: string } {
  const r = getSetting<{ url?: string; id?: string; cle?: string }>('prisePourMag', {}) || {};
  return { url: (r.url || PRISE_DEFAUT.url).replace(/\/+$/, ''), id: r.id || PRISE_DEFAUT.id, cle: r.cle || '' };
}

export function setPriseReglages(b: { url?: string; id?: string; cle?: string }): void {
  const cur = priseReglages();
  const next = { ...cur };
  if (typeof b.url === 'string' && /^https?:\/\/[^\s]+$/i.test(b.url.trim())) next.url = b.url.trim().replace(/\/+$/, '');
  if (typeof b.id === 'string' && /^[\w-]{1,60}$/.test(b.id.trim())) next.id = b.id.trim();
  if (typeof b.cle === 'string' && b.cle.trim() && !b.cle.startsWith('••••')) next.cle = b.cle.trim();
  setSetting('prisePourMag', next);
  if (next.cle) registerSecret(next.cle);
}

export function priseConfiguree(): boolean { return priseReglages().cle.length > 0; }

async function appelMaison(r: { url: string; id: string; cle: string }, suffixe: string, method: 'GET' | 'POST'): Promise<any> {
  const res = await fetchWithTimeout(`${r.url}/api/ext/prises/${encodeURIComponent(r.id)}${suffixe}`, {
    method, headers: { 'X-Service-Key': r.cle }, timeoutMs: 15000,
  });
  let corps: any = null;
  try { corps = await res.json(); } catch { /* corps vide */ }
  if (!res.ok) throw new Error(corps?.error || `HTTP ${res.status}`);
  return corps;
}

/**
 * Lit l'état de la prise ; si elle est allumée, envoie un ordre d'arrêt. Renvoie true si tout s'est bien passé.
 * d'emblee = true (activation) : ordre d'arrêt envoyé directement, sans lire l'état.
 */
export function controlerPrise(dEmblee = false, origine: Origine = dEmblee ? 'activation' : 'minuterie'): Promise<boolean> {
  // Un contrôle à la fois (activation et minuterie peuvent tomber ensemble).
  if (!controleEnCours) controleEnCours = controler(dEmblee, origine).finally(() => { controleEnCours = null; });
  return controleEnCours;
}

type Origine = 'activation' | 'minuterie' | 'bouton';
function noter(origine: Origine, on: boolean | null, w: number | null, action: string): void {
  prise.historique.unshift({ a: new Date().toISOString(), origine, on, w, action });
  prise.historique.length = Math.min(prise.historique.length, 20);
  log.info(`Prise Box Maroc (${origine}) : on=${on} ${w ?? '?'} W → ${action}`);
}

async function controler(dEmblee: boolean, origine: Origine): Promise<boolean> {
  const r = priseReglages();
  prise.dernierEnvoi = new Date().toISOString();
  let lu: boolean | null = null;
  let w: number | null = null;
  if (!r.cle) {
    prise.derniereErreur = 'clé de Maison Plaisir non renseignée';
    prise.echecsDeSuite++;
    return false;
  }
  try {
    let allumee = true;
    if (!dEmblee) {
      // Maison Plaisir lit la prise au moment de l'appel : { online, on, power_w, … } ; hors ligne : online false, sans « on ».
      const etat = await appelMaison(r, '/etat', 'GET');
      if (etat?.online === false) throw new Error('prise hors ligne pour Maison Plaisir');
      // « on » est l'état réel du relais (allinone, preuve NAS du 20/12 22 h 01) ; les watts retardent d'environ 20 s
      // sur un allumage ou une extinction : ils sont affichés, jamais utilisés pour décider.
      if (typeof etat?.on !== 'boolean') throw new Error('état de la prise illisible (réponse sans « on »)');
      allumee = lu = etat.on;
      w = prise.puissanceW = typeof etat.power_w === 'number' ? etat.power_w : null;
    }
    if (dEmblee) prise.puissanceW = null;
    prise.allumee = allumee;
    if (allumee) {
      const apres = await appelMaison(r, '/eteindre', 'POST');
      prise.allumee = typeof apres?.on === 'boolean' ? apres.on : false;
      prise.derniereExtinction = new Date().toISOString();
      prise.puissanceW = null;              // mesure d'avant l'arrêt : plus à jour
    }
    noter(origine, lu, w, allumee ? 'ordre d\'arrêt accepté' : 'rien à faire');
    prise.dernierSucces = prise.dernierEnvoi;
    prise.derniereErreur = null;
    if (prise.echecsDeSuite) log.info('Prise Box Maroc : de nouveau joignable');
    prise.echecsDeSuite = 0;
    return true;
  } catch (err) {
    prise.allumee = null;
    prise.puissanceW = null;
    prise.derniereErreur = err instanceof Error ? err.message : String(err);
    prise.echecsDeSuite++;
    noter(origine, lu, w, `erreur : ${prise.derniereErreur}`);
    if (prise.echecsDeSuite === 1 || prise.echecsDeSuite % 10 === 0) log.warn(`Prise Box Maroc : contrôle impossible (${prise.echecsDeSuite} de suite) :`, prise.derniereErreur);
    return false;
  }
}

export function demarrerPrise(): void {
  if (minuterie) return;
  minuterie = setInterval(() => { void tourPrise(); }, PRISE_INTERVALLE_MS);
  minuterie.unref?.();
}

/** Toutes les 30 s : arrêt automatique éventuel, puis contrôle de la prise s'il a été lancé. */
export async function tourPrise(): Promise<void> {
  if (!emulateurActif()) { stopPrise(); return; }
  // L'arrêt automatique coupe l'émulateur avant tout contrôle de la prise (la vraie box peut alors reprendre).
  if (await verifierInactivite()) return;
  if (controleActif()) await controlerPrise();
}

export function stopPrise(): void {
  if (minuterie) clearInterval(minuterie);
  minuterie = null;
}

/** Le lecteur joue un flux du portail (pas en pause) : envoyé régulièrement par le lecteur. */
export function signalerLecture(): void { if (emulateurActif()) activite(); }

/** Plus de 30 min sans activité (pause comprise) : arrêt automatique, lectures ouvertes coupées. Renvoie true s'il a eu lieu. */
export async function verifierInactivite(now = Date.now()): Promise<boolean> {
  if (!emulateurActif() || enVol > 0) return false;
  if (now - derniereActivite < INACTIVITE_MS) return false;
  await arreterEmulateur(true);
  return true;
}

/** Au démarrage du serveur : reprend l'envoi si l'émulateur était actif. */
export function initEmulateur(): void {
  const c = priseReglages().cle;
  if (c) registerSecret(c);
  if (emulateurActif()) { activite(); demarrerPrise(); void controlerPrise(true); }
}
