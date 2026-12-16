import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.ts';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { proxyUrl, decodeProxyToken, rewritePlaylist, remuxUrl, filmAacUrl, handleRemux, hasFfmpeg } from '../src/proxy.ts';

openDb(':memory:');

test('adresses du relais chiffrées et authentifiées', () => {
  const p = proxyUrl('http://cdn/live/index.m3u8', 'mag:1');
  const token = p.split('/')[3];
  assert.deepEqual(decodeProxyToken(token), { u: 'http://cdn/live/index.m3u8', h: 'mag:1' });
  assert.equal(decodeProxyToken(token.slice(0, -2) + 'xx'), null);
  assert.ok(!Buffer.from(token, 'base64url').toString('latin1').includes('cdn'), 'adresse illisible côté navigateur');
  assert.ok(p.endsWith('/index.m3u8'));
});

test('playlist HLS réécrite (segments, sous-playlists, clés)', () => {
  const out = rewritePlaylist('#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="key.bin"\n#EXTINF:6,\nseg1.ts\nhttp://other/seg2.ts\n', 'http://cdn/live/index.m3u8');
  const lines = out.split('\n');
  assert.match(lines[1], /URI="\/api\/proxy\/[^"]+\/key\.bin"/);
  const seg = decodeProxyToken(lines[3].split('/')[3]);
  assert.equal(seg!.u, 'http://cdn/live/seg1.ts');
  assert.equal(decodeProxyToken(lines[4].split('/')[3])!.u, 'http://other/seg2.ts');
});

test('direct MPEG-TS au son E-AC-3 : image copiée, son converti en AAC', { skip: !hasFfmpeg() && 'ffmpeg absent' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'vfx-ts-'));
  const src = join(dir, 'in.ts');
  execFileSync('ffmpeg', ['-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc=size=320x240:rate=25', '-f', 'lavfi', '-i', 'sine=frequency=440',
    '-t', '3', '-c:v', 'libx264', '-g', '25', '-c:a', 'eac3', '-f', 'mpegts', src]);
  const upstream: Server = createServer((_req, res) => { res.writeHead(200, { 'Content-Type': 'video/mp2t' }); res.end(readFileSync(src)); });
  const app: Server = createServer((req, res) => { void handleRemux(req, res, req.url!.split('/')[3]); });
  const listen = async (s: Server) => { await new Promise<void>((r) => s.listen(0, '127.0.0.1', r)); return `http://127.0.0.1:${(s.address() as AddressInfo).port}`; };
  const up = await listen(upstream), base = await listen(app);
  try {
    const r = await fetch(base + remuxUrl(`${up}/live/chaine`));
    assert.equal(r.status, 200);
    const out = join(dir, 'out.ts');
    (await import('node:fs')).writeFileSync(out, Buffer.from(await r.arrayBuffer()));
    const codecs = [...new Set(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_name', '-of', 'csv=p=0', out]).toString().trim().split(/\s+/))].sort();
    assert.deepEqual(codecs, ['aac', 'h264']);
  } finally {
    upstream.close(); app.close();
  }
});

test('direct HLS : la même adresse donne toujours le même lien relais (sinon hls.js rejette la playlist rafraîchie et le direct s\'arrête après 10 s)', () => {
  assert.equal(proxyUrl('http://cdn/live/seg187429.ts', 'mag:1'), proxyUrl('http://cdn/live/seg187429.ts', 'mag:1'));
  assert.notEqual(proxyUrl('http://cdn/live/seg187429.ts'), proxyUrl('http://cdn/live/seg187430.ts'));
  const pl = '#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:187429\n#EXTINF:3,\nseg187429.ts\n#EXTINF:3,\nseg187430.ts\n';
  assert.equal(rewritePlaylist(pl, 'http://cdn/live/index.m3u8'), rewritePlaylist(pl, 'http://cdn/live/index.m3u8'));
});

test('film MKV au son AC3 : image copiée, son converti en AAC, départ à la position demandée', { skip: !hasFfmpeg() && 'ffmpeg absent' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'vfx-film-'));
  const src = join(dir, 'film.mkv');
  execFileSync('ffmpeg', ['-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc=size=320x240:rate=25', '-f', 'lavfi', '-i', 'sine=frequency=440',
    '-t', '6', '-c:v', 'libx264', '-g', '25', '-c:a', 'ac3', src]);
  const data = readFileSync(src);
  const upstream: Server = createServer((req, res) => {
    const m = /bytes=(\d+)-/.exec(req.headers.range || '');
    const from = m ? Number(m[1]) : 0;
    res.writeHead(m ? 206 : 200, { 'Content-Type': 'video/x-matroska', 'Accept-Ranges': 'bytes', 'Content-Length': data.length - from,
      ...(m ? { 'Content-Range': `bytes ${from}-${data.length - 1}/${data.length}` } : {}) });
    res.end(data.subarray(from));
  });
  const app: Server = createServer((req, res) => { void handleRemux(req, res, req.url!.split('/')[3]); });
  const listen = async (s: Server) => { await new Promise<void>((r) => s.listen(0, '127.0.0.1', r)); return `http://127.0.0.1:${(s.address() as AddressInfo).port}`; };
  const up = await listen(upstream), base = await listen(app);
  try {
    const r = await fetch(base + filmAacUrl(`${up}/vod/leon.mkv`, undefined, 4));
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('content-type'), 'video/mp4');
    const out = join(dir, 'out.mp4');
    (await import('node:fs')).writeFileSync(out, Buffer.from(await r.arrayBuffer()));
    const codecs = [...new Set(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_name', '-of', 'csv=p=0', out]).toString().trim().split(/\s+/))].sort();
    assert.deepEqual(codecs, ['aac', 'h264']);
    const dur = Number(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', out]).toString());
    assert.ok(dur > 1 && dur < 3.6, `départ à 4 s sur 6 (image copiée : depuis l'image clé précédente) : reste 2 à 3 s (obtenu ${dur})`);
  } finally {
    upstream.close(); app.close();
  }
});

test('film converti : en avançant, le son repart du même point que l\'image (image clé précédente), sans décalage', { skip: !hasFfmpeg() && 'ffmpeg absent' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'vfx-sync-'));
  const src = join(dir, 'film.mkv');
  // Images clés à 0, 10 et 20 s ; son : bip de 0 à 12 s, puis silence.
  execFileSync('ffmpeg', ['-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc=size=160x120:rate=25', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=12',
    '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=mono', '-filter_complex', '[1][2]concat=n=2:v=0:a=1[a]', '-map', '0:v', '-map', '[a]',
    '-t', '24', '-c:v', 'libx264', '-g', '250', '-keyint_min', '250', '-sc_threshold', '0', '-c:a', 'ac3', src]);
  const data = readFileSync(src);
  const upstream: Server = createServer((req, res) => {
    const m = /bytes=(\d+)-/.exec(req.headers.range || '');
    const from = m ? Number(m[1]) : 0;
    res.writeHead(m ? 206 : 200, { 'Content-Type': 'video/x-matroska', 'Accept-Ranges': 'bytes', 'Content-Length': data.length - from,
      ...(m ? { 'Content-Range': `bytes ${from}-${data.length - 1}/${data.length}` } : {}) });
    res.end(data.subarray(from));
  });
  const app: Server = createServer((req, res) => { void handleRemux(req, res, req.url!.split('/')[3]); });
  const listen = async (s: Server) => { await new Promise<void>((r) => s.listen(0, '127.0.0.1', r)); return `http://127.0.0.1:${(s.address() as AddressInfo).port}`; };
  const up = await listen(upstream), base = await listen(app);
  try {
    const r = await fetch(base + filmAacUrl(`${up}/vod/leon.mkv`, undefined, 14));
    const out = join(dir, 'out.mp4');
    (await import('node:fs')).writeFileSync(out, Buffer.from(await r.arrayBuffer()));
    // L'image repart de 10 s : le son doit aussi repartir de 10 s, donc 2 s de bip avant le silence.
    const err = (await import('node:child_process')).spawnSync('ffmpeg', ['-hide_banner', '-i', out, '-af', 'silencedetect=d=0.5', '-f', 'null', '-'], { encoding: 'utf8' }).stderr;
    const m = /silence_start: ([\d.]+)/.exec(err);
    assert.ok(m, 'silence trouvé');
    assert.ok(Math.abs(Number(m![1]) - 2) < 0.3, `son calé sur l'image (silence attendu à 2 s, obtenu ${m![1]})`);
  } finally {
    upstream.close(); app.close();
  }
});
