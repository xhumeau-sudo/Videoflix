import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.ts';
import { proxyUrl, decodeProxyToken, rewritePlaylist } from '../src/proxy.ts';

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
