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
 * - Actif : toutes les 30 s, un ordre d'arrêt est envoyé à la prise « Box Maroc » par Maison Plaisir
 *   (POST /api/ext/prises/<id>/eteindre, clé de service), le premier dès l'activation.
 */

export const MAG_ARRETE = 'Émulateur MAG arrêté : activez-le dans Paramètres';
export class MagStoppedError extends Error {
  constructor() { super(MAG_ARRETE); this.name = 'MagStoppedError'; }
}

export const PRISE_INTERVALLE_MS = 30_000;
const PRISE_DEFAUT = { url: 'http://192.168.1.49:8080', id: 'prise-box' };

let ctrl = new AbortController();
const flux = new Set<() => void>();
let enVol = 0;
let refusees = 0;
let derniereRequete: string | null = null;
let arreteA: string | null = null;
const auArret: (() => void)[] = [];

export function emulateurActif(): boolean {
  return getSetting<boolean>('magEmulateur', false) === true;
}

/** Appelé à chaque arrêt (ex. : oublier les jetons du portail). */
export function surArret(fn: () => void): void { auArret.push(fn); }

/** Toute requête vers le portail passe ici : refusée si l'émulateur est arrêté, interrompue s'il s'arrête en route. */
export async function viaPortail<T>(fn: (signal: AbortSignal) => Promise<T>): Promise<T> {
  if (!emulateurActif()) { refusees++; throw new MagStoppedError(); }
  const signal = ctrl.signal;
  enVol++;
  derniereRequete = new Date().toISOString();
  try {
    const r = await fn(signal);
    if (signal.aborted) throw new MagStoppedError();
    return r;
  } catch (err) {
    if (signal.aborted) throw new MagStoppedError();
    throw err;
  } finally {
    enVol--;
  }
}

/** Lecture relayée depuis le portail : `couper` est appelé à l'arrêt. Renvoie la fonction à appeler à la fin de la lecture. */
export function suivreFlux(couper: () => void): { signal: AbortSignal; fin: () => void } {
  if (!emulateurActif()) { refusees++; throw new MagStoppedError(); }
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
  prise: EtatPrise;
}

export function etatEmulateur(): EtatEmulateur {
  const actif = emulateurActif();
  const connexions = flux.size + enVol;
  return {
    actif, lecturesEnCours: flux.size, requetesEnCours: enVol, connexions, coupe: !actif && connexions === 0,
    derniereRequete, arreteA, refuseesDepuisArret: refusees, prise: { ...prise, configuree: priseConfiguree() },
  };
}

/** Arrêt : plus rien ne part, tout ce qui est en cours est interrompu ; attend (5 s au plus) que tout soit fermé. */
export async function arreterEmulateur(): Promise<EtatEmulateur> {
  setSetting('magEmulateur', false);
  arreteA = new Date().toISOString();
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
  log.info(`Émulateur MAG arrêté : ${coupees} lecture(s) coupée(s), ${etat.connexions} connexion(s) restante(s)`);
  return etat;
}

export async function activerEmulateur(): Promise<EtatEmulateur> {
  setSetting('magEmulateur', true);
  arreteA = null;
  log.info('Émulateur MAG activé');
  demarrerPrise();
  await eteindrePrise();
  return etatEmulateur();
}

// ---------------------------------------------------------------------------
// Prise « Box Maroc » (Maison Plaisir)
// ---------------------------------------------------------------------------
export interface EtatPrise {
  configuree?: boolean;
  dernierEnvoi: string | null;
  dernierSucces: string | null;
  derniereErreur: string | null;
  echecsDeSuite: number;
}
const prise: EtatPrise = { dernierEnvoi: null, dernierSucces: null, derniereErreur: null, echecsDeSuite: 0 };
let minuterie: ReturnType<typeof setInterval> | null = null;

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

/** Envoie un ordre d'arrêt à la prise (sans lire son état d'abord). */
export async function eteindrePrise(): Promise<boolean> {
  const r = priseReglages();
  prise.dernierEnvoi = new Date().toISOString();
  if (!r.cle) {
    prise.derniereErreur = 'clé de Maison Plaisir non renseignée';
    prise.echecsDeSuite++;
    return false;
  }
  try {
    const res = await fetchWithTimeout(`${r.url}/api/ext/prises/${encodeURIComponent(r.id)}/eteindre`, {
      method: 'POST', headers: { 'X-Service-Key': r.cle }, timeoutMs: 15000,
    });
    if (!res.ok) {
      let msg = `HTTP ${res.status}`;
      try { msg = (await res.json() as any)?.error || msg; } catch { /* corps vide */ }
      throw new Error(msg);
    }
    prise.dernierSucces = prise.dernierEnvoi;
    prise.derniereErreur = null;
    if (prise.echecsDeSuite) log.info('Prise Box Maroc : ordre d\'arrêt de nouveau accepté');
    prise.echecsDeSuite = 0;
    return true;
  } catch (err) {
    prise.derniereErreur = err instanceof Error ? err.message : String(err);
    prise.echecsDeSuite++;
    if (prise.echecsDeSuite === 1 || prise.echecsDeSuite % 10 === 0) log.warn(`Prise Box Maroc : ordre d'arrêt non accepté (${prise.echecsDeSuite} de suite) :`, prise.derniereErreur);
    return false;
  }
}

export function demarrerPrise(): void {
  if (minuterie) return;
  minuterie = setInterval(() => {
    if (!emulateurActif()) { stopPrise(); return; }
    void eteindrePrise();
  }, PRISE_INTERVALLE_MS);
  minuterie.unref?.();
}

export function stopPrise(): void {
  if (minuterie) clearInterval(minuterie);
  minuterie = null;
}

/** Au démarrage du serveur : reprend l'envoi si l'émulateur était actif. */
export function initEmulateur(): void {
  const c = priseReglages().cle;
  if (c) registerSecret(c);
  if (emulateurActif()) { demarrerPrise(); void eteindrePrise(); }
}
