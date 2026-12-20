import { spawn, type ChildProcess } from 'node:child_process';
import { createReadStream, existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { headersFor } from './proxy.ts';
import { suivreFlux } from './emulateur.ts';
import { log } from './log.ts';

/**
 * Cast vers la TV (Chromecast intégré) : le récepteur ne lit ni le MPEG-TS brut des directs ni le son AC3 / E-AC3
 * de beaucoup de flux. Pour un direct, ffmpeg en fait ici une playlist HLS (image copiée, son converti en AAC),
 * servie par Vidéoflix à la TV. Une seule TV à la fois : un nouveau cast arrête le précédent.
 * Plus aucune requête de la TV pendant 45 s (cast arrêté, TV éteinte) : ffmpeg est arrêté et les fichiers effacés.
 */

const DOSSIER = join(tmpdir(), 'videoflix-cast');
const INACTIF_MS = 45_000;

interface Session { id: string; dir: string; ff: ChildProcess; vu: number; fin: () => void; timer: NodeJS.Timeout }
let session: Session | null = null;

export function arreterCast(): void {
  const s = session;
  if (!s) return;
  session = null;
  clearInterval(s.timer);
  s.ff.kill('SIGKILL');
  s.fin();
  try { rmSync(s.dir, { recursive: true, force: true }); } catch { /* déjà effacé */ }
}

function argsEntree(url: string, headerSet?: string): string[] {
  const { 'User-Agent': _ua, ...extra } = { 'User-Agent': '', ...headersFor(headerSet) };
  const h = Object.entries(extra).map(([k, v]) => `${k}: ${v}\r\n`).join('');
  const args = ['-hide_banner', '-loglevel', 'error', '-user_agent', 'Mozilla/5.0 (Videoflix)'];
  if (h) args.push('-headers', h);
  // Flux HTTP continu (MPEG-TS) : reconnexion si le fournisseur coupe. Pas pour une playlist HLS (ffmpeg la suit).
  if (!/\.m3u8?(\?|$)/i.test(url)) args.push('-reconnect', '1', '-reconnect_streamed', '1', '-reconnect_delay_max', '5');
  args.push('-fflags', '+genpts+discardcorrupt', '-i', url);
  return args;
}

/**
 * Lance la conversion d'un direct en HLS et attend la playlist (au plus 25 s).
 * Rend le chemin de la playlist, à servir à la TV.
 */
export async function demarrerDirect(url: string, headerSet?: string): Promise<string> {
  arreterCast();
  let fin = () => {};
  if (headerSet?.startsWith('mag:')) fin = suivreFlux(() => arreterCast()).fin;   // refuse si l'émulateur MAG est arrêté
  const id = randomBytes(9).toString('base64url');
  const dir = join(DOSSIER, id);
  mkdirSync(dir, { recursive: true });
  const args = [...argsEntree(url, headerSet), '-map', '0:v:0?', '-map', '0:a:0?', '-sn', '-dn',
    '-c:v', 'copy', '-af', 'aresample=async=1', '-c:a', 'aac', '-ac', '2', '-b:a', '160k',
    '-f', 'hls', '-hls_time', '2', '-hls_list_size', '12', '-hls_flags', 'delete_segments+omit_endlist+independent_segments',
    '-hls_segment_filename', join(dir, 's%05d.ts'), join(dir, 'index.m3u8')];
  const ff = spawn('ffmpeg', args, { stdio: ['ignore', 'ignore', 'pipe'] });
  // Les messages d'ffmpeg peuvent contenir l'adresse du flux : on ne les recopie pas dans le journal.
  ff.stderr!.on('data', () => {});
  const s: Session = { id, dir, ff, vu: Date.now(), fin, timer: setInterval(() => {
    if (Date.now() - s.vu > INACTIF_MS) { log.info('Cast : plus de demande de la TV, conversion arrêtée'); arreterCast(); }
  }, 5000) };
  s.timer.unref();
  session = s;
  let fini = false;
  ff.on('error', () => { fini = true; });
  ff.on('close', () => { fini = true; if (session === s) { log.warn('Cast : le direct s\'est arrêté'); arreterCast(); } });
  const playlist = join(dir, 'index.m3u8');
  const debut = Date.now();
  // La TV ne démarre bien qu'avec deux segments prêts.
  while (Date.now() - debut < 25_000) {
    if (session !== s || fini) break;
    if (existsSync(playlist) && (readFileSync(playlist, 'utf8').match(/#EXTINF/g) || []).length >= 2) return `/api/cast/hls/${id}/index.m3u8`;
    await new Promise((r) => setTimeout(r, 300));
  }
  if (session === s) arreterCast();
  throw new Error('Ce direct ne démarre pas pour la TV (pas d\'image du fournisseur ?). Essayez une autre version.');
}

/** Fichiers de la conversion en cours, demandés par la TV. */
export function servirHls(req: IncomingMessage, res: ServerResponse, id: string, fichier: string): void {
  const s = session;
  if (!s || s.id !== id || !/^(index\.m3u8|s\d{5}\.ts)$/.test(fichier)) { res.writeHead(404).end(); return; }
  s.vu = Date.now();
  const f = join(s.dir, fichier);
  if (!existsSync(f)) { res.writeHead(404).end(); return; }
  const playlist = fichier.endsWith('.m3u8');
  res.writeHead(200, { 'Content-Type': playlist ? 'application/vnd.apple.mpegurl' : 'video/mp2t', 'Cache-Control': playlist ? 'no-cache' : 'max-age=60' });
  if (req.method === 'HEAD') { res.end(); return; }
  createReadStream(f).on('error', () => res.destroy()).pipe(res);
}

/** Durée d'un film (secondes), lue par ffprobe ; 0 si inconnue. */
export function dureeFilm(url: string, headerSet?: string): Promise<number> {
  return new Promise((resolve) => {
    const h = Object.entries(headersFor(headerSet)).filter(([k]) => k !== 'User-Agent').map(([k, v]) => `${k}: ${v}\r\n`).join('');
    const args = ['-v', 'error', '-user_agent', 'Mozilla/5.0 (Videoflix)', ...(h ? ['-headers', h] : []),
      '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', url];
    const p = spawn('ffprobe', args, { stdio: ['ignore', 'pipe', 'ignore'] });
    let out = '';
    const t = setTimeout(() => p.kill('SIGKILL'), 12_000);
    p.stdout.on('data', (d) => { out += d; });
    p.on('error', () => { clearTimeout(t); resolve(0); });
    p.on('close', () => { clearTimeout(t); const n = Number(out.trim()); resolve(Number.isFinite(n) && n > 0 ? Math.floor(n) : 0); });
  });
}

