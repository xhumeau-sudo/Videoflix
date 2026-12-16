import * as db from './db.ts';
import { emulateurActif } from './emulateur.ts';
import { getCatalog, entryById, magClient } from './services.ts';
import { rankStreams, type Item } from './catalog/merge.ts';
import type { Programme } from './sources/mag.ts';
import { log } from './log.ts';

/**
 * Guide des programmes (demande de Xavier, 16/12) : programme en cours et à suivre sous les chaînes,
 * horaires et titres dans la fiche. Pris au portail MAG (get_short_epg) quand l'émulateur est actif,
 * sans compter comme activité ; gardé en mémoire et montré même émulateur arrêté tant qu'il reste à jour.
 */
const cache = new Map<string, { progs: Programme[]; at: number; erreur?: boolean }>();
const enCours = new Map<string, Promise<Programme[]>>();
const NOUVEL_ESSAI_MS = 10 * 60_000;   // guide court ou erreur : pas plus d'une demande toutes les 10 min par chaîne
const SANS_GUIDE_MS = 60 * 60_000;     // version sans guide chez le fournisseur (souvent la 4K) : redemandée après 1 h
const versionAvecGuide = new Map<string, string>();   // chaîne du catalogue → version du portail qui a un guide
const SIMULTANEES = 4;                 // le portail n'est pas inondé
let actives = 0;
const file: (() => void)[] = [];

async function limiter<T>(fn: () => Promise<T>): Promise<T> {
  if (actives >= SIMULTANEES) await new Promise<void>((r) => file.push(r));
  actives++;
  try { return await fn(); } finally { actives--; file.shift()?.(); }
}

/**
 * Versions de la chaîne sur le portail MAG (4K, FHD, HD…), hors flux morts : le fournisseur ne donne
 * souvent le guide que pour certaines (TF1 et M6 vides sur le NAS le 16/12 : seule la 4K était demandée).
 * La version qui a déjà donné un guide passe en premier.
 */
function versionsMag(item: Item): { sourceId: number; ch: string }[] {
  const out: { sourceId: number; ch: string }[] = [];
  for (const s of rankStreams(item.streams)) {
    if (s.sourceType !== 'mag' || s.status === 'dead') continue;
    const ch = entryById(s.id)?.url.match(/^mag:itv:(.+)$/)?.[1];
    if (ch) out.push({ sourceId: s.sourceId, ch });
  }
  const connue = versionAvecGuide.get(item.key);
  const i = out.findIndex((v) => `${v.sourceId}:${v.ch}` === connue);
  if (i > 0) out.unshift(...out.splice(i, 1));
  return out.slice(0, 6);
}

async function programmesDe(sourceId: number, ch: string, now: number): Promise<Programme[]> {
  const cle = `${sourceId}:${ch}`;
  const c = cache.get(cle);
  const aVenir = (l: Programme[]) => l.filter((p) => p.fin > now / 1000);
  const restant = c ? aVenir(c.progs) : [];
  const delai = c && !c.progs.length && !c.erreur ? SANS_GUIDE_MS : NOUVEL_ESSAI_MS;
  if ((c && (restant.length >= 2 || now - c.at < delai)) || !emulateurActif()) return restant;
  const src = db.getSource(sourceId);
  if (!src || !src.enabled || src.type !== 'mag') return restant;
  let p = enCours.get(cle);
  if (!p) {
    p = limiter(() => magClient(src).programmes(ch, 10))
      .then((progs) => { cache.set(cle, { progs, at: Date.now() }); return progs; })
      .catch((err) => { log.warn('Guide des programmes :', String(err)); cache.set(cle, { progs: c?.progs ?? [], at: Date.now(), erreur: true }); return c?.progs ?? []; })
      .finally(() => enCours.delete(cle));
    enCours.set(cle, p);
  }
  return aVenir(await p);
}

/** Programmes en cours et à venir pour chaque chaîne demandée (clés du catalogue). */
export async function guide(keys: string[], now = Date.now()): Promise<Record<string, Programme[]>> {
  const out: Record<string, Programme[]> = {};
  const { byKey } = getCatalog();
  await Promise.all(keys.slice(0, 100).map(async (key) => {
    const item = byKey.get(key);
    out[key] = [];
    if (item?.kind !== 'live') return;
    for (const v of versionsMag(item)) {
      const progs = await programmesDe(v.sourceId, v.ch, now);
      if (progs.length) { versionAvecGuide.set(item.key, `${v.sourceId}:${v.ch}`); out[key] = progs; return; }
    }
  }));
  return out;
}

/** Pour les tests. */
export function viderGuide(): void { cache.clear(); versionAvecGuide.clear(); }
