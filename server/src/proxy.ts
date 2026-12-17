import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import { spawn, spawnSync } from 'node:child_process';
import { getSetting, setSetting } from './db.ts';
import { fetchWithTimeout } from './http.ts';
import { log } from './log.ts';
import { suivreFlux, MAG_ARRETE } from './emulateur.ts';

/**
 * Relais de lecture : contourne les blocages CORS des flux publics, cache les
 * identifiants (Jellyfin, portail MAG) et réécrit les playlists HLS pour que
 * tous les segments passent aussi par le relais. Les adresses sont chiffrées
 * (AES-256-GCM) : le navigateur ne voit jamais l'adresse réelle ni les clés qu'elle
 * contient, et le relais ne sert que ce que Vidéoflix a lui-même produit.
 */

let secret: Buffer | null = null;
const headerProviders = new Map<string, () => Record<string, string>>();

function getSecret(): Buffer {
  if (!secret) {
    let s = getSetting<string>('proxySecret', '');
    if (!s) { s = randomBytes(32).toString('hex'); setSetting('proxySecret', s); }
    secret = Buffer.from(s, 'hex');
  }
  return secret;
}

/** Enregistre une fonction qui fournit les en-têtes à envoyer pour un groupe de flux (ex. portail MAG). */
export function setHeaderProvider(id: string, fn: (() => Record<string, string>) | null): void {
  if (fn) headerProviders.set(id, fn); else headerProviders.delete(id);
}

/** En-têtes à envoyer au fournisseur pour un groupe de flux (vide si inconnu). */
export function headersFor(id?: string): Record<string, string> {
  return id ? headerProviders.get(id)?.() ?? {} : {};
}

function key(): Buffer { return createHash('sha256').update(getSecret()).digest(); }

function encrypt(text: string): string {
  // IV tiré du contenu (façon SIV) : la même adresse donne toujours le même lien. Avec un IV au hasard, chaque
  // rafraîchissement d'une playlist en direct changeait l'adresse des mêmes segments, hls.js la rejetait
  // (« media sequence mismatch ») et le direct s'arrêtait après la mémoire tampon (CNews, 16/12).
  const iv = createHmac('sha256', key()).update(text).digest().subarray(0, 12);
  const c = createCipheriv('aes-256-gcm', key(), iv);
  const body = Buffer.concat([c.update(text, 'utf8'), c.final()]);
  return Buffer.concat([iv, body, c.getAuthTag()]).toString('base64url');
}

function decrypt(token: string): string | null {
  try {
    const buf = Buffer.from(token, 'base64url');
    if (buf.length < 29) return null;
    const d = createDecipheriv('aes-256-gcm', key(), buf.subarray(0, 12));
    d.setAuthTag(buf.subarray(buf.length - 16));
    return Buffer.concat([d.update(buf.subarray(12, buf.length - 16)), d.final()]).toString('utf8');
  } catch { return null; }
}

export function proxyUrl(target: string, headerSet?: string): string {
  const token = encrypt(JSON.stringify(headerSet ? { u: target, h: headerSet } : { u: target }));
  let name = 'flux';
  try {
    const last = new URL(target).pathname.split('/').pop() || '';
    if (/\.[a-z0-9]{2,5}$/i.test(last)) name = last.replace(/[^a-zA-Z0-9._-]/g, '_').slice(-60);
  } catch { /* ignore */ }
  return `/api/proxy/${token}/${name}`;
}

/** Même adresse que proxyUrl, mais le son est converti en AAC par ffmpeg (image copiée telle quelle). */
export function remuxUrl(target: string, headerSet?: string): string {
  return proxyUrl(target, headerSet).replace('/api/proxy/', '/api/remux/');
}

/**
 * Film (mkv, mp4, avi…) dont le son n'est pas lisible par le navigateur (AC3, E-AC3, DTS…) :
 * ffmpeg lit le fichier à partir de startSec, copie l'image et convertit le son en AAC stéréo (MP4 fragmenté).
 */
export function filmAacUrl(target: string, headerSet: string | undefined, startSec = 0): string {
  const t = Math.max(0, Math.floor(startSec));
  return proxyUrl(target, headerSet).replace('/api/proxy/', '/api/remux/').replace(/\/[^/]*$/, '/film.mp4') + `?f=mp4${t ? `&t=${t}` : ''}`;
}

let ffmpegOk: boolean | null = null;
/** ffmpeg est-il installé (image Docker) ? Vérifié une seule fois. */
export function hasFfmpeg(): boolean {
  if (ffmpegOk === null) {
    try { ffmpegOk = spawnSync('ffmpeg', ['-version'], { stdio: 'ignore', timeout: 5000 }).status === 0; } catch { ffmpegOk = false; }
  }
  return ffmpegOk;
}

export function decodeProxyToken(token: string): { u: string; h?: string } | null {
  const text = decrypt(token);
  if (!text) return null;
  try { return JSON.parse(text); } catch { return null; }
}

export function isHlsPlaylist(contentType: string | null, url: string): boolean {
  return /mpegurl/i.test(contentType || '') || /\.m3u8?(\?|$)/i.test(url);
}

/** Réécrit chaque adresse d'une playlist HLS (segments, sous-playlists, clés, sous-titres). */
export function rewritePlaylist(text: string, baseUrl: string, headerSet?: string): string {
  const abs = (u: string) => { try { return new URL(u, baseUrl).toString(); } catch { return u; } };
  return text.split(/\r?\n/).map((line) => {
    const t = line.trim();
    if (!t) return line;
    if (t.startsWith('#')) return line.replace(/URI="([^"]+)"/g, (_m, u) => `URI="${proxyUrl(abs(u), headerSet)}"`);
    return proxyUrl(abs(t), headerSet);
  }).join('\n');
}

export async function handleProxy(req: IncomingMessage, res: ServerResponse, token: string): Promise<void> {
  const decoded = decodeProxyToken(token);
  if (!decoded) { res.writeHead(403).end('Adresse inconnue'); return; }
  // identity : on relaie les octets tels quels, sans décompression (Content-Length exact).
  const headers: Record<string, string> = { 'User-Agent': 'Mozilla/5.0 (Videoflix)', Accept: '*/*', 'Accept-Encoding': 'identity' };
  if (decoded.h) Object.assign(headers, headerProviders.get(decoded.h)?.() ?? {});
  if (req.headers.range) headers.Range = String(req.headers.range);
  const ctrl = new AbortController();
  req.on('close', () => ctrl.abort());
  // Flux du portail MAG : refusé si l'émulateur est arrêté, coupé net s'il s'arrête pendant la lecture.
  if (decoded.h?.startsWith('mag:')) {
    let suivi;
    try { suivi = suivreFlux(() => { ctrl.abort(); res.destroy(); }); } catch { res.writeHead(403).end(MAG_ARRETE); return; }
    if (suivi.signal.aborted) ctrl.abort();
    suivi.signal.addEventListener('abort', () => ctrl.abort(), { once: true });
    res.on('close', suivi.fin);
  }
  const q = new URL(req.url || '/', 'http://localhost').searchParams;
  if (q.get('f') === 'mp4') {
    remuxFilm(req, res, decoded.u, headers, Number(q.get('t')) || 0, (stop) => { couperFf = stop; }, () => finSuivi?.());
    return;
  }
  let upstream: Response;
  try {
    upstream = await fetchWithTimeout(decoded.u, { headers, signal: ctrl.signal, timeoutMs: 30000 });
  } catch (err) {
    if (!res.headersSent) res.writeHead(502).end('Flux injoignable');
    log.warn('Relais : flux injoignable', decoded.u, String(err));
    return;
  }
  const ct = upstream.headers.get('content-type');
  if (upstream.ok && isHlsPlaylist(ct, upstream.url || decoded.u)) {
    const text = await upstream.text();
    if (text.trimStart().startsWith('#EXTM3U')) {
      const body = rewritePlaylist(text, upstream.url || decoded.u, decoded.h);
      res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl', 'Cache-Control': 'no-cache' });
      res.end(body);
      return;
    }
    res.writeHead(upstream.status, { 'Content-Type': ct || 'application/octet-stream' }).end(text);
    return;
  }
  const out: Record<string, string> = {};
  // fetch décompresse les corps gzip/br : les longueurs d'origine ne correspondent alors plus.
  const encoded = !!upstream.headers.get('content-encoding');
  for (const h of ['content-type', 'content-length', 'content-range', 'accept-ranges', 'last-modified']) {
    if (encoded && (h === 'content-length' || h === 'content-range')) continue;
    const v = upstream.headers.get(h);
    if (v) out[h] = v;
  }
  res.writeHead(upstream.status, out);
  if (!upstream.body) { res.end(); return; }
  const stream = Readable.fromWeb(upstream.body as any);
  stream.on('error', () => res.destroy());
  stream.pipe(res);
}

/**
 * Direct MPEG-TS dont le son (souvent E-AC-3 / AC-3 sur les chaînes FHD et 4K) n'est pas lisible
 * par les navigateurs : ffmpeg copie l'image et convertit le son en AAC stéréo, sans réencoder la vidéo.
 */
export async function handleRemux(req: IncomingMessage, res: ServerResponse, token: string): Promise<void> {
  const decoded = decodeProxyToken(token);
  if (!decoded) { res.writeHead(403).end('Adresse inconnue'); return; }
  const headers: Record<string, string> = { 'User-Agent': 'Mozilla/5.0 (Videoflix)', Accept: '*/*', 'Accept-Encoding': 'identity' };
  if (decoded.h) Object.assign(headers, headerProviders.get(decoded.h)?.() ?? {});
  const ctrl = new AbortController();
  let couperFf: (() => void) | null = null;
  let finSuivi: (() => void) | null = null;
  if (decoded.h?.startsWith('mag:')) {
    try {
      const suivi = suivreFlux(() => { ctrl.abort(); couperFf?.(); res.destroy(); });
      finSuivi = suivi.fin;
      suivi.signal.addEventListener('abort', () => ctrl.abort(), { once: true });
      res.on('close', suivi.fin);
    } catch { res.writeHead(403).end(MAG_ARRETE); return; }
  }
  const q = new URL(req.url || '/', 'http://localhost').searchParams;
  if (q.get('f') === 'mp4') {
    remuxFilm(req, res, decoded.u, headers, Number(q.get('t')) || 0, (stop) => { couperFf = stop; }, () => finSuivi?.());
    return;
  }
  let upstream: Response;
  try {
    upstream = await fetchWithTimeout(decoded.u, { headers, signal: ctrl.signal, timeoutMs: 30000 });
  } catch (err) {
    finSuivi?.();
    if (!res.headersSent) res.writeHead(502).end('Flux injoignable');
    log.warn('Relais : flux injoignable', decoded.u, String(err));
    return;
  }
  if (!upstream.ok || !upstream.body) {
    res.writeHead(upstream.status || 502).end('Flux refusé par le serveur');
    ctrl.abort();
    return;
  }
  const ff = spawn('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-fflags', '+genpts+discardcorrupt',
    '-i', 'pipe:0', '-map', '0:v:0?', '-map', '0:a:0?', '-c:v', 'copy', '-af', 'aresample=async=1', '-c:a', 'aac', '-ac', '2', '-b:a', '160k',
    '-f', 'mpegts', 'pipe:1'], { stdio: ['pipe', 'pipe', 'pipe'] });
  let stopped = false;
  const stop = () => {
    if (stopped) return;
    stopped = true;
    ctrl.abort();
    ff.kill('SIGKILL');
  };
  couperFf = stop;
  req.on('close', stop);
  ff.on('error', (err) => { log.warn('ffmpeg indisponible', String(err)); if (!res.headersSent) res.writeHead(500).end('Conversion impossible'); stop(); });
  ff.stderr.on('data', (d) => log.warn('ffmpeg :', String(d).trim().slice(0, 300)));
  ff.on('close', () => { stop(); res.end(); });
  const input = Readable.fromWeb(upstream.body as any);
  input.on('error', () => ff.stdin.destroy());
  ff.stdin.on('error', () => { /* ffmpeg arrêté */ });
  input.pipe(ff.stdin);
  res.writeHead(200, { 'Content-Type': 'video/mp2t', 'Cache-Control': 'no-cache' });
  ff.stdout.pipe(res);
}

/** Film : ffmpeg lit lui-même l'adresse (requêtes Range, donc départ rapide à startSec). */
function remuxFilm(req: IncomingMessage, res: ServerResponse, url: string, headers: Record<string, string>, startSec: number,
  onStop: (stop: () => void) => void, fin: () => void): void {
  const { 'User-Agent': ua, ...rest } = headers;
  const extra = Object.entries(rest).map(([k, v]) => `${k}: ${v}\r\n`).join('');
  const args = ['-hide_banner', '-loglevel', 'error', '-reconnect', '1', '-reconnect_delay_max', '5', '-user_agent', ua];
  if (extra) args.push('-headers', extra);
  // Image copiée : elle repart forcément de l'image clé précédente. -noaccurate_seek fait repartir le son
  // du même point (sinon le son part pile à startSec, jusqu'à plusieurs secondes avant l'image).
  if (startSec > 0) args.push('-noaccurate_seek', '-ss', String(startSec));
  // aresample async : comble les trous du son. Au début du film, first_pts=0 garde aussi le décalage d'origine
  // (piste audio qui commence après l'image) ; en reprise, il décalerait au contraire le son de l'écart à startSec.
  const af = startSec > 0 ? 'aresample=async=1' : 'aresample=async=1:first_pts=0';
  args.push('-i', url, '-map', '0:v:0?', '-map', '0:a:0?', '-sn', '-dn', '-c:v', 'copy', '-af', af, '-c:a', 'aac', '-ac', '2', '-b:a', '192k',
    '-f', 'mp4', '-movflags', 'frag_keyframe+empty_moov+default_base_moof', 'pipe:1');
  const ff = spawn('ffmpeg', args, { stdio: ['ignore', 'pipe', 'pipe'] });
  let stopped = false;
  const stop = () => { if (stopped) return; stopped = true; ff.kill('SIGKILL'); fin(); };
  onStop(stop);
  req.on('close', stop);
  ff.on('error', (err) => { log.warn('ffmpeg indisponible', String(err)); if (!res.headersSent) res.writeHead(500).end('Conversion impossible'); stop(); });
  // Les messages d'ffmpeg peuvent contenir l'adresse du flux : on ne les recopie pas dans le journal.
  ff.stderr.on('data', () => {});
  ff.on('close', (code) => { if (!res.headersSent) res.writeHead(502).end('Conversion impossible'); stop(); res.end(); if (code && !stopped) log.warn('ffmpeg : film non converti'); });
  ff.stdout.on('data', (d) => { if (!res.headersSent) res.writeHead(200, { 'Content-Type': 'video/mp4', 'Cache-Control': 'no-cache' }); res.write(d); });
}
