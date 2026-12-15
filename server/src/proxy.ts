import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import { getSetting, setSetting } from './db.ts';
import { fetchWithTimeout } from './http.ts';
import { log } from './log.ts';

/**
 * Relais de lecture : contourne les blocages CORS des flux publics, cache les
 * identifiants (Jellyfin, portail MAG) et réécrit les playlists HLS pour que
 * tous les segments passent aussi par le relais. Les adresses sont signées :
 * le relais ne sert que ce que Vidéoflix a lui-même produit.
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

function sign(payload: string): string {
  return createHmac('sha256', getSecret()).update(payload).digest('base64url').slice(0, 32);
}

export function proxyUrl(target: string, headerSet?: string): string {
  const payload = Buffer.from(JSON.stringify(headerSet ? { u: target, h: headerSet } : { u: target })).toString('base64url');
  let name = 'flux';
  try {
    const last = new URL(target).pathname.split('/').pop() || '';
    if (/\.[a-z0-9]{2,5}$/i.test(last)) name = last.replace(/[^a-zA-Z0-9._-]/g, '_').slice(-60);
  } catch { /* ignore */ }
  return `/api/proxy/${payload}.${sign(payload)}/${name}`;
}

export function decodeProxyToken(token: string): { u: string; h?: string } | null {
  const dot = token.lastIndexOf('.');
  if (dot < 0) return null;
  const payload = token.slice(0, dot);
  const sig = Buffer.from(token.slice(dot + 1));
  const expected = Buffer.from(sign(payload));
  if (sig.length !== expected.length || !timingSafeEqual(sig, expected)) return null;
  try { return JSON.parse(Buffer.from(payload, 'base64url').toString()); } catch { return null; }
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
  if (!decoded) { res.writeHead(403).end('Adresse non signée'); return; }
  const headers: Record<string, string> = { 'User-Agent': 'Mozilla/5.0 (Videoflix)', Accept: '*/*' };
  if (decoded.h) Object.assign(headers, headerProviders.get(decoded.h)?.() ?? {});
  if (req.headers.range) headers.Range = String(req.headers.range);
  const ctrl = new AbortController();
  req.on('close', () => ctrl.abort());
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
  for (const h of ['content-type', 'content-length', 'content-range', 'accept-ranges', 'last-modified']) {
    const v = upstream.headers.get(h);
    if (v) out[h] = v;
  }
  if (!out['accept-ranges'] && out['content-length']) out['accept-ranges'] = 'bytes';
  res.writeHead(upstream.status, out);
  if (!upstream.body) { res.end(); return; }
  const stream = Readable.fromWeb(upstream.body as any);
  stream.on('error', () => res.destroy());
  stream.pipe(res);
}
