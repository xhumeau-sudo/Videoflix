import type { Kind } from './types.ts';
import type { Episode, Item } from './catalog/merge.ts';
import * as db from './db.ts';
import { getCatalog } from './services.ts';
import { groupKeys, groupRep } from './views.ts';

/**
 * Reprise de lecture pour toutes les sources (portail MAG, M3U, NAS…) : position par film et par épisode,
 * rangée « Continuer à regarder » dans Films et Séries, épisode suivant.
 * Les positions sont rangées sous le titre qui représente un titre regroupé (mêmes positions pour toutes ses versions).
 */

/** Position en dessous de laquelle on ne propose pas de reprendre (début du film). */
export const REPRISE_MIN_SEC = 30;
/** Film commencé : au moins une minute regardée pour entrer dans « Continuer à regarder ». */
const CONTINUER_MIN_SEC = 60;

function itemsOf(key: string): Item[] {
  const cat = getCatalog();
  const keys = [key, ...groupKeys(key).filter((k) => k !== key)];
  return keys.map((k) => cat.byKey.get(k)).filter((i): i is Item => !!i);
}

/** Position enregistrée pendant la lecture (toutes les 15 s, à la pause, à la fermeture). */
export function enregistrer(b: { key: string; entryId?: number; season?: number | null; episode?: number | null; positionSec: number; durationSec?: number | null }): { finished: boolean } {
  const item = getCatalog().byKey.get(b.key);
  if (!item || item.kind === 'live') return { finished: false };
  const itemKey = groupRep(item.key);
  const kind = item.kind;
  const season = kind === 'series' && b.season != null ? Number(b.season) : null;
  const episode = kind === 'series' && b.episode != null ? Number(b.episode) : null;
  const p = { itemKey, kind, entryId: b.entryId ?? null, season, episode, positionSec: Math.max(0, Math.floor(b.positionSec || 0)),
    durationSec: b.durationSec && b.durationSec > 0 ? Math.floor(b.durationSec) : null };
  const avant = db.getProgress(itemKey, season, episode);
  db.saveProgress(p);
  const finished = db.progressFinished({ positionSec: p.positionSec, durationSec: p.durationSec ?? avant?.durationSec ?? null });
  // La rangée change seulement si ce titre n'y était pas déjà en tête, ou s'il vient d'être fini.
  const liste = cache.get(kind);
  if (!liste || liste.ordre[0] !== itemKey || (avant && db.progressFinished(avant)) !== finished || !avant) changer();
  return { finished };
}

/** Position de reprise d'un film ou d'un épisode (0 si rien ou s'il a été vu en entier). */
export function reprise(key: string, season?: number | null, episode?: number | null): number {
  const p = db.getProgress(groupRep(key), season ?? null, episode ?? null);
  if (!p || db.progressFinished(p) || p.positionSec < REPRISE_MIN_SEC) return 0;
  return p.positionSec;
}

function episodesOf(key: string): Episode[] {
  const vus = new Set<string>();
  const out: Episode[] = [];
  for (const it of itemsOf(key)) {
    for (const ep of it.episodes ?? []) {
      const k = `${ep.season}x${ep.episode}`;
      if (vus.has(k) || !ep.best) continue;
      vus.add(k);
      out.push(ep);
    }
  }
  return out.sort((a, b) => a.season - b.season || a.episode - b.episode);
}

export interface EpisodeSuivant { entryId: number; season: number; episode: number; title: string }

/** Épisode qui suit (saison suivante comprise), ou null à la fin de la série. */
export function episodeSuivant(key: string, season: number, episode: number): EpisodeSuivant | null {
  const next = episodesOf(key).find((ep) => ep.season > season || (ep.season === season && ep.episode > episode));
  if (!next) return null;
  return { entryId: next.best!.id, season: next.season, episode: next.episode, title: next.title || `Épisode ${next.episode}` };
}

export interface Suite {
  /** Épisode ou film à lancer avec « Reprendre » / « Épisode suivant ». */
  entryId: number | null;
  season: number | null;
  episode: number | null;
  positionSec: number;
  durationSec: number | null;
  /** Le dernier épisode regardé est fini : on propose le suivant, depuis le début. */
  suivant: boolean;
  updatedAt: string;
}

/** Où en est-on de ce titre ? null si rien à reprendre. */
export function suiteDe(key: string): Suite | null {
  const itemKey = groupRep(key);
  const p = db.progressOfItem(itemKey)[0];
  if (!p) return null;
  if (!db.progressFinished(p)) {
    if (p.kind === 'movie' && p.positionSec < REPRISE_MIN_SEC) return null;
    // Épisode : on reprend le flux par défaut du moment (l'ancien peut avoir disparu).
    let entryId = p.entryId;
    if (p.kind === 'series' && p.season != null && p.episode != null) {
      const ep = episodesOf(itemKey).find((e) => e.season === p.season && e.episode === p.episode);
      if (ep?.best) entryId = ep.best.id;
    } else {
      const it = itemsOf(itemKey)[0];
      if (it?.best) entryId = it.best.id;
    }
    return { entryId, season: p.season, episode: p.episode, positionSec: p.positionSec, durationSec: p.durationSec, suivant: false, updatedAt: p.updatedAt };
  }
  if (p.kind !== 'series' || p.season == null || p.episode == null) return null;
  const next = episodeSuivant(itemKey, p.season, p.episode);
  if (!next) return null;
  return { entryId: next.entryId, season: next.season, episode: next.episode, positionSec: 0, durationSec: null, suivant: true, updatedAt: p.updatedAt };
}

/** Pourcentage regardé de chaque épisode (fiche d'une série). */
export function avancementEpisodes(key: string): Map<string, { pct: number; vu: boolean }> {
  const m = new Map<string, { pct: number; vu: boolean }>();
  for (const p of db.progressOfItem(groupRep(key))) {
    if (p.season == null || p.episode == null) continue;
    const pct = p.durationSec ? Math.min(100, Math.round((p.positionSec / p.durationSec) * 100)) : 0;
    m.set(`${p.season}x${p.episode}`, { pct, vu: db.progressFinished(p) });
  }
  return m;
}

// ---------------------------------------------------------------------------
// Rangée « Continuer à regarder »
// ---------------------------------------------------------------------------
export const CONTINUER = 'Continuer à regarder';
let version = 0;
const cache = new Map<Kind, { version: number; ordre: string[]; rang: Map<string, number>; pct: Map<string, number> }>();
function changer(): void { version++; }
export function versionSuite(): number { return version; }

/** Titres en cours (représentants), du plus récent au plus ancien, avec le pourcentage regardé. */
export function enCours(kind: Kind): { ordre: string[]; rang: Map<string, number>; pct: Map<string, number> } {
  const c = cache.get(kind);
  if (c && c.version === version) return c;
  const ordre: string[] = [];
  const pct = new Map<string, number>();
  if (kind !== 'live') {
    for (const p of db.latestProgress(kind)) {
      const k = groupRep(p.itemKey);
      if (pct.has(k)) continue;
      if (kind === 'movie') {
        if (db.progressFinished(p) || p.positionSec < CONTINUER_MIN_SEC) continue;
      } else if (db.progressFinished(p)) {
        if (p.season == null || p.episode == null || !episodeSuivant(k, p.season, p.episode)) continue;
      }
      ordre.push(k);
      pct.set(k, p.durationSec && !db.progressFinished(p) ? Math.min(99, Math.round((p.positionSec / p.durationSec) * 100)) : 0);
    }
  }
  const out = { version, ordre, rang: new Map(ordre.map((k, i) => [k, i])), pct };
  cache.set(kind, out);
  return out;
}

/** « Retirer de Continuer à regarder » (fiche). */
export function oublier(key: string): void {
  db.forgetProgress(groupRep(key));
  changer();
}

/** Catalogue reconstruit : les représentants des titres regroupés peuvent avoir changé. */
export function catalogueChange(): void { changer(); }
