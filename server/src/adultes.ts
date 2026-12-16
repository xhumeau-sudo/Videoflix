import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import { getSetting, setSetting } from './db.ts';
import { log } from './log.ts';

/**
 * Contenu adultes affiché ou masqué (demande de Xavier, 16/12), choix protégé par un code à 4 chiffres.
 * - Tant qu'aucun code n'existe, le contenu est affiché ; le premier changement fait choisir le code.
 * - Ensuite, chaque changement demande le code. 5 codes faux de suite : 1 minute d'attente.
 * Le code n'est jamais enregistré en clair (scrypt + sel).
 */
export class CodeError extends Error {}

const CODE_RE = /^\d{4}$/;
let echecs = 0;
let bloqueJusqua = 0;

export function adultesVisibles(): boolean { return getSetting<boolean>('adultesVisibles', true) !== false; }
export function codeDefini(): boolean { return !!getSetting<{ sel: string; hash: string } | null>('codeAdultes', null)?.hash; }
export function etatAdultes() { return { visibles: adultesVisibles(), codeDefini: codeDefini() }; }

function empreinte(code: string, sel: string): string { return scryptSync(code, sel, 32).toString('hex'); }

function verifier(code: string): boolean {
  const c = getSetting<{ sel: string; hash: string } | null>('codeAdultes', null);
  if (!c) return false;
  const a = Buffer.from(empreinte(code, c.sel), 'hex'), b = Buffer.from(c.hash, 'hex');
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Change l'affichage (et, au premier usage ou sur demande, le code). Lève CodeError si le code est faux. */
export function reglerAdultes(b: { visibles: boolean; code?: string; nouveauCode?: string }, now = Date.now()): { visibles: boolean; codeDefini: boolean } {
  if (now < bloqueJusqua) throw new CodeError(`Trop d'essais : réessayez dans ${Math.ceil((bloqueJusqua - now) / 1000)} s`);
  if (codeDefini()) {
    if (!verifier(String(b.code ?? ''))) {
      echecs++;
      if (echecs >= 5) { bloqueJusqua = now + 60_000; echecs = 0; log.warn('Contenu adultes : 5 codes faux, réglage bloqué 1 minute'); }
      throw new CodeError('Code incorrect');
    }
  } else if (!CODE_RE.test(String(b.nouveauCode ?? ''))) {
    throw new CodeError('Choisissez un code à 4 chiffres');
  }
  echecs = 0;
  if (b.nouveauCode !== undefined) {
    if (!CODE_RE.test(String(b.nouveauCode))) throw new CodeError('Le code doit faire 4 chiffres');
    const sel = randomBytes(16).toString('hex');
    setSetting('codeAdultes', { sel, hash: empreinte(String(b.nouveauCode), sel) });
  }
  setSetting('adultesVisibles', !!b.visibles);
  return etatAdultes();
}
