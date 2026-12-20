import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import type { Entry, Kind, RawEntry, Source, SourceType, StreamStatus, Quality } from './types.ts';

let db: DatabaseSync;
/** Fichier de la base (le catalogue est reconstruit à part, dans un fil d'exécution qui la lit de son côté). */
export let dbFile = ':memory:';

/** Ouverture en lecture seule, sans migration (fil de reconstruction du catalogue). */
export function openDbReadOnly(file: string): void {
  db = new DatabaseSync(file, { readOnly: true });
  stmts.clear();
}

export function openDb(file: string): DatabaseSync {
  if (file !== ':memory:') mkdirSync(dirname(file), { recursive: true });
  dbFile = file;
  db = new DatabaseSync(file);
  stmts.clear();
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA foreign_keys = ON;
    CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS sources (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      type TEXT NOT NULL,
      config TEXT NOT NULL DEFAULT '{}',
      enabled INTEGER NOT NULL DEFAULT 1,
      last_refresh TEXT,
      last_error TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS entries (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      source_id INTEGER NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
      kind TEXT NOT NULL,
      name TEXT NOT NULL,
      url TEXT NOT NULL,
      tvg_id TEXT, grp TEXT, logo TEXT,
      quality TEXT NOT NULL DEFAULT '',
      year INTEGER, series_name TEXT, season INTEGER, episode INTEGER, episode_title TEXT,
      extra TEXT,
      status TEXT NOT NULL DEFAULT 'unknown',
      checked_at TEXT
    );
    CREATE INDEX IF NOT EXISTS entries_source ON entries(source_id);
    CREATE INDEX IF NOT EXISTS entries_source_url ON entries(source_id, url);
    -- Comptes par source (flux et flux morts) lus dans l'index : sans lui, toute la table était parcourue (2 à 14 s sur le NAS).
    CREATE INDEX IF NOT EXISTS entries_source_status ON entries(source_id, status);
    CREATE INDEX IF NOT EXISTS entries_export ON entries(source_id, kind, grp COLLATE NOCASE, name COLLATE NOCASE);
    CREATE TABLE IF NOT EXISTS tmdb_cache (key TEXT PRIMARY KEY, data TEXT NOT NULL, fetched_at TEXT NOT NULL DEFAULT (datetime('now')));
    CREATE TABLE IF NOT EXISTS tmdb_override (item_key TEXT PRIMARY KEY, tmdb_id INTEGER NOT NULL, media_type TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS stream_choice (item_key TEXT PRIMARY KEY, source_id INTEGER NOT NULL, url TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS progress (
      pkey TEXT PRIMARY KEY,              -- titre (film) ou titre#SxE (épisode)
      item_key TEXT NOT NULL,             -- titre (représentant d'un titre regroupé)
      kind TEXT NOT NULL,
      entry_id INTEGER,
      season INTEGER,
      episode INTEGER,
      position_sec REAL NOT NULL,
      duration_sec REAL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS progress_item ON progress(item_key, updated_at);
  `);
  // Migration : date d'arrivée d'un flux (rangée « Nouveautés »). NULL = chargé avec la source.
  const cols = (prep('PRAGMA table_info(entries)').all() as any[]).map((c) => c.name);
  if (!cols.includes('added_at')) db.exec('ALTER TABLE entries ADD COLUMN added_at TEXT');
  // 0.3.0 → 0.3.2 marquait à tort comme nouveautés les sources déjà chargées avant la mise à jour.
  if (!getSetting<boolean>('addedAtFixed', false)) {
    db.exec('UPDATE entries SET added_at = NULL');
    for (const r of prep('SELECT DISTINCT source_id FROM entries').all() as any[]) setSetting(`loaded:${r.source_id}`, true);
    setSetting('addedAtFixed', true);
  }
  return db;
}

export function getDb(): DatabaseSync { return db; }

// Requêtes préparées une seule fois (des dizaines de milliers d'appels par construction du catalogue).
const stmts = new Map<string, ReturnType<DatabaseSync['prepare']>>();
function prep(sql: string) {
  let st = stmts.get(sql);
  if (!st) { st = db.prepare(sql); stmts.set(sql, st); }
  return st;
}

// ---------- Paramètres ----------
export function getSetting<T = string>(key: string, fallback: T): T {
  const row = prep('SELECT value FROM settings WHERE key = ?').get(key) as { value: string } | undefined;
  if (!row) return fallback;
  try { return JSON.parse(row.value) as T; } catch { return fallback; }
}
export function setSetting(key: string, value: unknown): void {
  prep('INSERT INTO settings(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, JSON.stringify(value));
}

// ---------- Sources ----------
function rowToSource(r: any): Source {
  return {
    id: r.id, name: r.name, type: r.type as SourceType, config: JSON.parse(r.config || '{}'),
    enabled: !!r.enabled, lastRefresh: r.last_refresh, lastError: r.last_error, entryCount: r.cnt ?? 0, deadCount: r.dead ?? 0,
  };
}
/** `comptes: false` : sans le nombre de flux (tâches automatiques, construction du catalogue). */
export function listSources(opts: { comptes?: boolean } = {}): Source[] {
  if (opts.comptes === false) return (prep('SELECT * FROM sources ORDER BY id').all()).map(rowToSource);
  return (prep(`SELECT s.*, (SELECT COUNT(*) FROM entries e WHERE e.source_id = s.id) AS cnt, (SELECT COUNT(*) FROM entries e WHERE e.source_id = s.id AND e.status = 'dead') AS dead FROM sources s ORDER BY s.id`).all()).map(rowToSource);
}
export function getSource(id: number): Source | undefined {
  const r = prep(`SELECT s.*, (SELECT COUNT(*) FROM entries e WHERE e.source_id = s.id) AS cnt, (SELECT COUNT(*) FROM entries e WHERE e.source_id = s.id AND e.status = 'dead') AS dead FROM sources s WHERE s.id = ?`).get(id);
  return r ? rowToSource(r) : undefined;
}
export function createSource(name: string, type: SourceType, config: Record<string, any>): Source {
  const r = prep('INSERT INTO sources(name, type, config) VALUES (?, ?, ?)').run(name, type, JSON.stringify(config));
  return getSource(Number(r.lastInsertRowid))!;
}
export function updateSource(id: number, patch: { name?: string; enabled?: boolean; config?: Record<string, any> }): void {
  if (patch.name !== undefined) prep('UPDATE sources SET name = ? WHERE id = ?').run(patch.name, id);
  if (patch.enabled !== undefined) prep('UPDATE sources SET enabled = ? WHERE id = ?').run(patch.enabled ? 1 : 0, id);
  if (patch.config !== undefined) prep('UPDATE sources SET config = ? WHERE id = ?').run(JSON.stringify(patch.config), id);
}
export function deleteSource(id: number): void {
  prep('DELETE FROM sources WHERE id = ?').run(id);
}
export function markRefreshed(id: number, error: string | null): void {
  if (error) prep('UPDATE sources SET last_error = ? WHERE id = ?').run(error, id);
  else prep(`UPDATE sources SET last_refresh = strftime('%Y-%m-%dT%H:%M:%SZ','now'), last_error = NULL WHERE id = ?`).run(id);
}

// ---------- Entrées ----------
/** Remplace les entrées d'une source en conservant l'état des flux déjà testés. */
// Met à jour les entrées d'une source en différentiel : chaque flux déjà connu (repéré par son
// adresse) garde son identifiant et son état testé, seuls les nouveaux sont ajoutés et, sauf en
// mise à jour partielle (rafraîchissement en cours), les disparus supprimés.
export interface EntryDiff { added: number; removed: number; changed?: number; addedByKind: Record<Kind, number> }
export function countEntries(sourceId: number): number {
  return (prep('SELECT COUNT(*) AS n FROM entries WHERE source_id = ?').get(sourceId) as any).n;
}
export function replaceEntries(sourceId: number, entries: (RawEntry & { kind: Kind; quality: Quality })[], opts: { partial?: boolean } = {}): EntryDiff {
  const previous = new Map<string, any>();
  const stale: number[] = [];
  for (const r of prep(`SELECT id, url, kind, name, tvg_id, grp, logo, quality, year, series_name, season, episode, episode_title, extra
    FROM entries WHERE source_id = ?`).all(sourceId) as any[]) {
    if (previous.has(r.url)) stale.push(r.id);
    else previous.set(r.url, r);
  }
  const upd = prep(`UPDATE entries SET kind = ?, name = ?, tvg_id = ?, grp = ?, logo = ?, quality = ?, year = ?, series_name = ?,
    season = ?, episode = ?, episode_title = ?, extra = ? WHERE id = ?`);
  const ins = prep(`INSERT INTO entries(source_id, kind, name, url, tvg_id, grp, logo, quality, year, series_name, season, episode, episode_title, extra, added_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  // Premier chargement d'une source : rien n'est une « nouveauté ».
  const initial = previous.size === 0 && !getSetting<boolean>(`loaded:${sourceId}`, false);
  const now = new Date().toISOString();
  const diff: EntryDiff = { added: 0, removed: 0, changed: 0, addedByKind: { live: 0, movie: 0, series: 0 } };
  const del = prep('DELETE FROM entries WHERE id = ?');
  const seen = new Set<string>();
  db.exec('BEGIN');
  try {
    for (const e of entries) {
      if (seen.has(e.url)) continue;
      seen.add(e.url);
      const p = previous.get(e.url);
      const extra = e.extra ? JSON.stringify(e.extra) : null;
      if (p) {
        // N'écrit que ce qui a changé : un rechargement complet ne coûte presque rien au disque.
        const vals = [e.kind, e.name, e.tvgId ?? null, e.group ?? null, e.logo ?? null, p.quality || e.quality || '', e.year ?? null,
          e.seriesName ?? null, e.season ?? null, e.episode ?? null, e.episodeTitle ?? null, extra];
        const old = [p.kind, p.name, p.tvg_id, p.grp, p.logo, p.quality, p.year, p.series_name, p.season, p.episode, p.episode_title, p.extra];
        if (vals.some((v, i) => v !== old[i])) { upd.run(...vals, p.id); diff.changed!++; }
      } else {
        ins.run(sourceId, e.kind, e.name, e.url, e.tvgId ?? null, e.group ?? null, e.logo ?? null, e.quality || '', e.year ?? null,
          e.seriesName ?? null, e.season ?? null, e.episode ?? null, e.episodeTitle ?? null, extra, initial ? null : now);
        diff.added++;
        diff.addedByKind[e.kind]++;
      }
    }
    if (!opts.partial) for (const [url, p] of previous) if (!seen.has(url)) { del.run(p.id); diff.removed++; }
    for (const id of stale) { del.run(id); diff.removed++; }
    if (!opts.partial && entries.length) setSetting(`loaded:${sourceId}`, true);
    db.exec('COMMIT');
    return diff;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

function rowToEntry(r: any): Entry {
  return {
    id: r.id, sourceId: r.source_id, kind: r.kind, name: r.name, url: r.url, tvgId: r.tvg_id ?? undefined,
    group: r.grp ?? undefined, logo: r.logo ?? undefined, quality: r.quality as Quality, year: r.year ?? undefined,
    seriesName: r.series_name ?? undefined, season: r.season ?? undefined, episode: r.episode ?? undefined,
    episodeTitle: r.episode_title ?? undefined, extra: r.extra ? JSON.parse(r.extra) : undefined,
    status: r.status as StreamStatus, checkedAt: r.checked_at, addedAt: r.added_at ?? null,
  };
}
/** Entrées des sources actives, pour le catalogue : « extra » (volumineux sur un portail MAG) n'est lu que pour Jellyfin. */
export function listEnabledEntries(): Entry[] {
  return (prep(`SELECT e.id, e.source_id, e.kind, e.name, e.url, e.tvg_id, e.grp, e.logo, e.quality, e.year, e.series_name, e.season,
    e.episode, e.episode_title, CASE WHEN s.type = 'jellyfin' THEN e.extra END AS extra, e.status, e.checked_at, e.added_at
    FROM entries e JOIN sources s ON s.id = e.source_id WHERE s.enabled = 1`).all()).map(rowToEntry);
}
export function listEntriesOfSource(sourceId: number): Entry[] {
  return (prep('SELECT * FROM entries WHERE source_id = ?').all(sourceId)).map(rowToEntry);
}
/** Entrées d'une source triées par SQLite (onglet, catégorie, titre), lues une à une : rien n'est gardé en mémoire. */
export function* iterateEntriesOfSource(sourceId: number): Generator<Entry> {
  const st = prep('SELECT * FROM entries WHERE source_id = ? ORDER BY kind, grp COLLATE NOCASE, name COLLATE NOCASE');
  for (const r of st.iterate(sourceId)) yield rowToEntry(r);
}
export function getEntry(id: number): Entry | undefined {
  const r = prep('SELECT * FROM entries WHERE id = ?').get(id);
  return r ? rowToEntry(r) : undefined;
}
export function setEntryStatus(id: number, status: StreamStatus, quality?: Quality): void {
  if (quality) prep(`UPDATE entries SET status = ?, quality = ?, checked_at = strftime('%Y-%m-%dT%H:%M:%SZ','now') WHERE id = ?`).run(status, quality, id);
  else prep(`UPDATE entries SET status = ?, checked_at = strftime('%Y-%m-%dT%H:%M:%SZ','now') WHERE id = ?`).run(status, id);
}

// ---------- Choix manuel du flux ----------
export function getStreamChoice(itemKey: string): { sourceId: number; url: string } | undefined {
  const r = prep('SELECT source_id, url FROM stream_choice WHERE item_key = ?').get(itemKey) as any;
  return r ? { sourceId: r.source_id, url: r.url } : undefined;
}
export function setStreamChoice(itemKey: string, choice: { sourceId: number; url: string } | null): void {
  if (!choice) prep('DELETE FROM stream_choice WHERE item_key = ?').run(itemKey);
  else prep('INSERT INTO stream_choice(item_key, source_id, url) VALUES (?, ?, ?) ON CONFLICT(item_key) DO UPDATE SET source_id = excluded.source_id, url = excluded.url').run(itemKey, choice.sourceId, choice.url);
}
export function allStreamChoices(): Map<string, { sourceId: number; url: string }> {
  const m = new Map();
  for (const r of prep('SELECT * FROM stream_choice').all() as any[]) m.set(r.item_key, { sourceId: r.source_id, url: r.url });
  return m;
}

// ---------- Cache TMDB ----------
export function tmdbCacheGet(key: string, maxAgeDays = 30): any | undefined {
  const r = prep(`SELECT data FROM tmdb_cache WHERE key = ? AND fetched_at > datetime('now', ?)`).get(key, `-${maxAgeDays} days`) as any;
  return r ? JSON.parse(r.data) : undefined;
}
export function tmdbCacheSet(key: string, data: unknown): void {
  prep(`INSERT INTO tmdb_cache(key, data) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET data = excluded.data, fetched_at = datetime('now')`).run(key, JSON.stringify(data));
}
export function tmdbOverrideGet(itemKey: string): { tmdbId: number; mediaType: string } | undefined {
  const r = prep('SELECT tmdb_id, media_type FROM tmdb_override WHERE item_key = ?').get(itemKey) as any;
  return r ? { tmdbId: r.tmdb_id, mediaType: r.media_type } : undefined;
}
export function tmdbOverrideSet(itemKey: string, tmdbId: number | null, mediaType: string): void {
  if (tmdbId === null) prep('DELETE FROM tmdb_override WHERE item_key = ?').run(itemKey);
  else prep('INSERT INTO tmdb_override(item_key, tmdb_id, media_type) VALUES (?, ?, ?) ON CONFLICT(item_key) DO UPDATE SET tmdb_id = excluded.tmdb_id, media_type = excluded.media_type').run(itemKey, tmdbId, mediaType);
}

export function updateEntryExtra(id: number, patch: Record<string, any>): void {
  const e = getEntry(id);
  if (!e) return;
  prep('UPDATE entries SET extra = ? WHERE id = ?').run(JSON.stringify({ ...(e.extra ?? {}), ...patch }), id);
}

// ---------------------------------------------------------------------------
// Reprise de lecture (toutes sources) : position par film et par épisode
// ---------------------------------------------------------------------------
export interface Progress {
  itemKey: string; kind: Kind; entryId: number | null; season: number | null; episode: number | null;
  positionSec: number; durationSec: number | null; updatedAt: string;
}
/** Vu en entier : plus de 90 % du film ou de l'épisode. */
export function progressFinished(p: Pick<Progress, 'positionSec' | 'durationSec'>): boolean {
  return !!p.durationSec && p.positionSec / p.durationSec >= 0.9;
}
const rowToProgress = (r: any): Progress => ({ itemKey: r.item_key, kind: r.kind, entryId: r.entry_id ?? null, season: r.season ?? null, episode: r.episode ?? null,
  positionSec: r.position_sec, durationSec: r.duration_sec ?? null, updatedAt: r.updated_at });
export function progressKey(itemKey: string, season?: number | null, episode?: number | null): string {
  return season != null && episode != null ? `${itemKey}#${season}x${episode}` : itemKey;
}
export function saveProgress(p: Omit<Progress, 'updatedAt'> & { updatedAt?: string }): void {
  prep(`INSERT INTO progress (pkey, item_key, kind, entry_id, season, episode, position_sec, duration_sec, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(pkey) DO UPDATE SET item_key = excluded.item_key, kind = excluded.kind, entry_id = excluded.entry_id, position_sec = excluded.position_sec,
    duration_sec = COALESCE(excluded.duration_sec, progress.duration_sec), updated_at = excluded.updated_at`)
    .run(progressKey(p.itemKey, p.season, p.episode), p.itemKey, p.kind, p.entryId, p.season, p.episode, p.positionSec, p.durationSec, p.updatedAt ?? new Date().toISOString());
}
export function getProgress(itemKey: string, season?: number | null, episode?: number | null): Progress | undefined {
  const r = prep('SELECT * FROM progress WHERE pkey = ?').get(progressKey(itemKey, season, episode));
  return r ? rowToProgress(r) : undefined;
}
export function progressOfItem(itemKey: string): Progress[] {
  return (prep('SELECT * FROM progress WHERE item_key = ? ORDER BY updated_at DESC').all(itemKey) as any[]).map(rowToProgress);
}
/** Dernière lecture de chaque titre (le plus récent d'abord). */
export function latestProgress(kind: Kind): Progress[] {
  return (prep(`SELECT p.* FROM progress p JOIN (SELECT item_key, MAX(updated_at) AS u FROM progress WHERE kind = ? GROUP BY item_key) l
    ON p.item_key = l.item_key AND p.updated_at = l.u WHERE p.kind = ? ORDER BY p.updated_at DESC`).all(kind, kind) as any[]).map(rowToProgress);
}
/** Titre retiré de « Continuer à regarder » : ses positions sont oubliées. */
export function forgetProgress(itemKey: string): void {
  prep('DELETE FROM progress WHERE item_key = ?').run(itemKey);
}
