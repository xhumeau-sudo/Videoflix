import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { openDb, createSource, replaceEntries, setSetting } from '../src/db.ts';

// Guide des programmes (demande de Xavier, 16/12) : TF1 et M6 restaient vides sur le NAS, car seule la première
// version de la chaîne (4K, sans guide chez le fournisseur) était demandée au portail.
openDb(':memory:');
setSetting('magEmulateur', true);
const { getCatalog } = await import('../src/services.ts');
const { guide } = await import('../src/epg.ts');

const demandes: string[] = [];
const portail = createServer((req, res) => {
  const q = Object.fromEntries(new URL(req.url!, 'http://x').searchParams);
  const send = (js: unknown) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ js })); };
  if (q.action === 'handshake') return send({ token: 't' });
  if (q.action === 'get_profile') return send({ id: '1', status: 0 });
  if (q.action === 'get_short_epg') {
    demandes.push(q.ch_id);
    if (q.ch_id !== '2') return send([]);   // seule la version HD a un guide
    const t0 = Math.floor(Date.now() / 1000) - 60;
    return send([{ name: 'Journal', start_timestamp: t0, stop_timestamp: t0 + 1800 }, { name: 'Météo', start_timestamp: t0 + 1800, stop_timestamp: t0 + 2000 }]);
  }
  send(null);
});
await new Promise<void>((r) => portail.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${(portail.address() as AddressInfo).port}`;
const src = createSource('Box', 'mag', { portal: `${base}/stalker_portal/c/`, mac: '00:1A:79:12:34:56', model: 'MAG351' });
replaceEntries(src.id, [
  { name: '|FR| TF1 4K', url: 'mag:itv:1', kind: 'live', quality: '4K', group: 'FR', extra: { cmd: 'ffrt x', type: 'itv' } },
  { name: '|FR| TF1 HD', url: 'mag:itv:2', kind: 'live', quality: 'HD', group: 'FR', extra: { cmd: 'ffrt y', type: 'itv' } },
] as any);

test('guide : la version de la chaîne qui a un guide est trouvée (la 4K n\'en a pas)', async () => {
  try {
    const tf1 = getCatalog().items.filter((i) => i.kind === 'live');
    assert.equal(tf1.length, 1, 'une seule chaîne TF1');
    assert.equal(tf1[0].streams.length, 2);
    const g = await guide([tf1[0].key]);
    assert.deepEqual(g[tf1[0].key].map((p) => p.titre), ['Journal', 'Météo']);
    // Ensuite, la bonne version est demandée directement (pas de nouvelle demande pour la 4K vide).
    const n = demandes.length;
    await guide([tf1[0].key], Date.now() + 1900_000);
    assert.ok(demandes.slice(n).every((ch) => ch === '2'), `demandes suivantes : ${demandes.slice(n)}`);
  } finally { portail.close(); }
});
