import { parentPort, workerData } from 'node:worker_threads';
import * as db from './db.ts';
import { buildCatalog } from './catalog/merge.ts';

/**
 * Reconstruction du catalogue dans un fil à part (16/12) : sur le NAS, lire 375 000 entrées et les regrouper prenait
 * 15 à 20 s pendant lesquelles le serveur ne répondait plus et les lectures en cours se coupaient.
 * Le fil lit la base de son côté (lecture seule) et renvoie les titres ; le serveur continue de servir l'ancien catalogue.
 */
db.openDbReadOnly(workerData.file);
const t0 = Date.now();
const entries = db.listEnabledEntries();
const t1 = Date.now();
const sources = db.listSources({ comptes: false }).filter((s) => s.enabled).map((s) => ({ id: s.id, name: s.name, type: s.type }));
const items = buildCatalog(entries, sources, db.allStreamChoices());
parentPort!.postMessage({ items, entries: entries.length, readMs: t1 - t0, buildMs: Date.now() - t1 });
