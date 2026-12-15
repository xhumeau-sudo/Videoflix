import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import { getSetting, setSetting } from './db.ts';
import { fetchWithTimeout } from './http.ts';
import { log } from './log.ts';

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

function key(): Buffer { return createHash('sha256').update(getSecret()).digest(); }

function encrypt(text: string): string {
  const iv = randomBytes(12);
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
