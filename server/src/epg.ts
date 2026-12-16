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
const cache = new Map<string, { progs: Programme[]; at: number }>();
const enCours = new Map<string, Promise<Programme[]>>();
const NOUVEL_ESSAI_MS = 10 * 60_000;   // guide vide ou court : pas plus d'une demande toutes les 10 min par chaîne
const SIMULTANEES = 4;                 // le portail n'est pas inondé
let actives = 0;
const file: (() => void)[] = [];

async function limiter<T>(fn: () => Promise<T>): Promise<T> {
  if (actives >= SIMULTANEES) await new Promise<void>((r) => file.push(r));
  actives++;
  try { return await fn(); } finally { actives--; file.shift()?.(); }
}

/** Chaîne du portail MAG d'une chaîne du catalogue (le flux le mieux classé, hors flux morts). */
function chaineMag(item: Item): { sourceId: number; ch: string } | null {
  for (const s of rankStreams(item.streams)) {
    if (s.sourceType !== 'mag' || s.status === 'dead') continue;
    const ch = entryById(s.id)?.url.match(/^mag:itv:(.+)$/)?.[1];
    if (ch) return { sourceId: s.sourceId, ch };
  }
  return null;
}

async function programmesDe(sourceId: number, ch: string, now: number): Promise<Programme[]> {
  const cle = `${sourceId}:${ch}`;
  const c = cache.get(cle);
  const aVenir = (l: Programme[]) => l.filter((p) => p.fin > now / 1000);
  const restant = c ? aVenir(c.progs) : [];
  if ((c && (restant.length >= 2 || now - c.at < NOUVEL_ESSAI_MS)) || !emulateurActif()) return restant;
  const src = db.getSource(sourceId);
  if (!src || !src.enabled || src.type !== 'mag') return restant;
  let p = enCours.get(cle);
  if (!p) {
    p = limiter(() => magClient(src).programmes(ch, 10))
      .then((progs) => { cache.set(cle, { progs, at: Date.now() }); return progs; })
      .catch((err) => { log.warn('Guide des programmes :', String(err)); cache.set(cle, { progs: c?.progs ?? [], at: Date.now() }); return c?.progs ?? []; })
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
    const mag = item?.kind === 'live' ? chaineMag(item) : null;
    out[key] = mag ? await programmesDe(mag.sourceId, mag.ch, now) : [];
  }));
  return out;
}

/** Pour les tests. */
export function viderGuide(): void { cache.clear(); }
