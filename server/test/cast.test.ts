import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.ts';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { hasFfmpeg } from '../src/proxy.ts';
import { arreterCast, demarrerDirect, dureeFilm, servirHls } from '../src/cast.ts';

openDb(':memory:');

/** Petit serveur local : répond par une requête simulée à servirHls et rend le corps. */
async function lire(chemin: string): Promise<{ status: number; body: Buffer; type?: string }> {
  const srv = createServer((req, res) => { const [, , , , id, f] = (req.url || '').split('/'); servirHls(req, res, id, f); });
  await new Promise<void>((r) => srv.listen(0, r));
  try {
    const r = await fetch(`http://127.0.0.1:${(srv.address() as AddressInfo).port}${chemin}`);
    return { status: r.status, body: Buffer.from(await r.arrayBuffer()), type: r.headers.get('content-type') ?? undefined };
  } finally { srv.close(); }
}

test('cast : direct MPEG-TS au son AC3 converti en HLS au son AAC pour la TV', { skip: !hasFfmpeg() }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'vfx-cast-'));
  const src = join(dir, 'direct.ts');
  execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc=size=320x180:rate=25', '-f', 'lavfi', '-i', 'sine=frequency=440',
    '-t', '40', '-c:v', 'libx264', '-g', '25', '-preset', 'ultrafast', '-c:a', 'ac3', '-f', 'mpegts', src]);
  const data = readFileSync(src);
  // Le fournisseur envoie le direct au rythme de la lecture (≈ 1/40 du fichier par seconde, ici 4× plus vite).
  const fourn = createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'video/mp2t' });
    let i = 0;
    const pas = Math.ceil(data.length / 400);
    const t = setInterval(() => { if (i >= data.length) { clearInterval(t); res.end(); return; } res.write(data.subarray(i, i += pas)); }, 25);
    res.on('close', () => clearInterval(t));
  });
  await new Promise<void>((r) => fourn.listen(0, r));
  try {
    const chemin = await demarrerDirect(`http://127.0.0.1:${(fourn.address() as AddressInfo).port}/live/1`);
    assert.match(chemin, /^\/api\/cast\/hls\/[\w-]+\/index\.m3u8$/);
    const pl = await lire(chemin);
    assert.equal(pl.status, 200);
    assert.match(pl.type!, /mpegurl/);
    const texte = pl.body.toString();
    assert.match(texte, /#EXTINF/);
    const seg = texte.split('\n').find((l) => l.endsWith('.ts'))!;
    const s = await lire(chemin.replace('index.m3u8', seg));
    assert.equal(s.status, 200);
    const segFile = join(dir, 'seg.ts');
    (await import('node:fs')).writeFileSync(segFile, s.body);
    const codecs = execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_name', '-of', 'csv=p=0', segFile]).toString().trim().split('\n').filter(Boolean);
    assert.deepEqual([...new Set(codecs)].sort(), ['aac', 'h264']);
    // Fichiers hors de la conversion en cours : refusés.
    assert.equal((await lire(chemin.replace('index.m3u8', '../../etc/passwd'))).status, 404);
    assert.equal((await lire('/api/cast/hls/autre/index.m3u8')).status, 404);
    arreterCast();
    assert.equal((await lire(chemin)).status, 404, 'cast arrêté : plus rien servi');
  } finally { arreterCast(); fourn.closeAllConnections(); fourn.close(); }
});

test('cast : durée d\'un film lue par ffprobe', { skip: !hasFfmpeg() }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'vfx-cast-'));
  const f = join(dir, 'film.mkv');
  execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc=size=160x90:rate=10', '-t', '12', '-c:v', 'libx264', '-preset', 'ultrafast', f]);
  const fourn = createServer((_req, res) => { res.writeHead(200, { 'Content-Type': 'video/x-matroska' }); res.end(readFileSync(f)); });
  await new Promise<void>((r) => fourn.listen(0, r));
  try {
    assert.equal(await dureeFilm(`http://127.0.0.1:${(fourn.address() as AddressInfo).port}/film.mkv`), 12);
  } finally { fourn.close(); }
});
