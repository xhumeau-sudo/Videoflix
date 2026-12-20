import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { getDb } from './db.ts';
import { log } from './log.ts';

/**
 * Sauvegarde automatique de ce qui ne se retrouve pas en rechargeant les sources : réglages (clé TMDB, favoris,
 * code adultes, prise Box Maroc…), sources (adresses, portail MAG, Jellyfin), flux choisis à la main, fiches corrigées
 * et positions de lecture. Un petit fichier JSON par jour dans le dossier de sauvegarde (docker\videoflix\sauvegardes
 * sur le NAS), les 14 derniers gardés. Les listes de flux, elles, sont rechargées depuis les sources.
 */

export const GARDER = 14;
const TABLES = ['settings', 'sources', 'stream_choice', 'tmdb_override', 'progress'] as const;
/** Réglages propres à cette installation, jamais restaurés (passages des tâches automatiques, clé du relais, émulateur MAG arrêté). */
const NON_RESTAURES = /^(lastAttempt:|loaded:|lastStreamTest$|addedAtFixed$|proxySecret$|magEmulateur$)/;

let dossier = '';
export function dossierSauvegarde(d: string): void { dossier = d; }

export interface Sauvegarde { version: number; date: string; tables: Record<string, Record<string, unknown>[]> }

export function exporter(): Sauvegarde {
  const db = getDb();
  const tables: Sauvegarde['tables'] = {};
  for (const t of TABLES) tables[t] = db.prepare(`SELECT * FROM ${t}`).all() as Record<string, unknown>[];
  return { version: 1, date: new Date().toISOString(), tables };
}

/** Écrit la sauvegarde du jour (remplace celle du jour si elle existe) et efface les plus anciennes. */
export function sauvegarder(): string | null {
  if (!dossier) return null;
  try {
    mkdirSync(dossier, { recursive: true });
    const jour = new Date().toISOString().slice(0, 10);
    const fichier = join(dossier, `videoflix-${jour}.json`);
    const tmp = fichier + '.tmp';
    writeFileSync(tmp, JSON.stringify(exporter()));
    renameSync(tmp, fichier);
    for (const f of liste().slice(GARDER)) { try { unlinkSync(join(dossier, f)); } catch { /* déjà effacé */ } }
    return fichier;
  } catch (err) {
    log.warn('Sauvegarde impossible :', String(err));
    return null;
  }
}

/** Fichiers de sauvegarde, le plus récent d'abord. */
export function liste(): string[] {
  if (!dossier || !existsSync(dossier)) return [];
  return readdirSync(dossier).filter((f) => /^videoflix-\d{4}-\d{2}-\d{2}\.json$/.test(f)).sort().reverse();
}

export function etat(): { dossier: string; derniere: string | null; nombre: number } {
  const l = liste();
  return { dossier, derniere: l[0]?.slice(10, 20) ?? null, nombre: l.length };
}

export function lireFichier(nom: string): Sauvegarde | null {
  if (!liste().includes(nom)) return null;
  return JSON.parse(readFileSync(join(dossier, nom), 'utf8'));
}

/**
 * Restauration : réglages, flux choisis, fiches corrigées et positions remplacés ; sources absentes recréées
 * (même numéro), les sources déjà là sont gardées telles quelles. Renvoie les numéros des sources recréées.
 */
export function restaurer(s: Sauvegarde): { sourcesAjoutees: number[] } {
  if (!s || s.version !== 1 || typeof s.tables !== 'object') throw new Error('Fichier de sauvegarde Vidéoflix non reconnu');
  const db = getDb();
  const ajoutees: number[] = [];
  db.exec('BEGIN');
  try {
    for (const r of s.tables.settings ?? []) {
      if (NON_RESTAURES.test(String(r.key))) continue;
      db.prepare('INSERT INTO settings(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(String(r.key), String(r.value));
    }
    for (const r of s.tables.sources ?? []) {
      if (db.prepare('SELECT 1 FROM sources WHERE id = ?').get(Number(r.id))) continue;
      db.prepare('INSERT INTO sources(id, name, type, config, enabled) VALUES (?, ?, ?, ?, ?)').run(Number(r.id), String(r.name), String(r.type), String(r.config ?? '{}'), Number(r.enabled ?? 1));
      ajoutees.push(Number(r.id));
    }
    db.exec('DELETE FROM stream_choice; DELETE FROM tmdb_override; DELETE FROM progress;');
    for (const r of s.tables.stream_choice ?? []) db.prepare('INSERT INTO stream_choice(item_key, source_id, url) VALUES (?, ?, ?)').run(String(r.item_key), Number(r.source_id), String(r.url));
    for (const r of s.tables.tmdb_override ?? []) db.prepare('INSERT INTO tmdb_override(item_key, tmdb_id, media_type) VALUES (?, ?, ?)').run(String(r.item_key), Number(r.tmdb_id), String(r.media_type));
    for (const r of s.tables.progress ?? []) {
      db.prepare('INSERT INTO progress(pkey, item_key, kind, entry_id, season, episode, position_sec, duration_sec, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(String(r.pkey), String(r.item_key), String(r.kind), (r.entry_id as number) ?? null, (r.season as number) ?? null, (r.episode as number) ?? null,
          Number(r.position_sec) || 0, (r.duration_sec as number) ?? null, String(r.updated_at));
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
  return { sourcesAjoutees: ajoutees };
}
