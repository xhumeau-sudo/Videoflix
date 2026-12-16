import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { detectFormat, parseImport } from '../src/sources/table.ts';

// Import de fichiers (16/12) : M3U, Excel, CSV (dont l'export Vidéoflix) et simples listes d'adresses.
const FIX = join(dirname(fileURLToPath(import.meta.url)), 'fixtures');

test('Excel (.xlsx) : en-têtes reconnus, première feuille, lignes sans adresse ignorées', () => {
  const buf = readFileSync(join(FIX, 'liste.xlsx'));
  assert.equal(detectFormat(buf, 'liste.xlsx'), 'xlsx');
  const e = parseImport(buf, 'liste.xlsx');
  assert.equal(e.length, 2);
  assert.deepEqual(e[0], { name: 'France 24', url: 'https://exemple.org/f24/index.m3u8', group: 'Info', kind: 'live', quality: 'FHD' });
  assert.equal(e[1].name, 'Nosferatu');
  assert.equal(e[1].kind, 'movie');
});

test('CSV de l\'export Vidéoflix réimporté tel quel (point-virgule, BOM, guillemets, séries)', () => {
  const csv = '﻿Titre;Série;Saison;Épisode;Catégorie;Onglet;Qualité;État;Adresse\r\n'
    + 'TF1 HD;;;;General;TV en direct;HD;testé;http://cdn/tf1.m3u8\r\n'
    + '"Film; avec ""guillemets""";;;;Films;Films;;non testé;http://cdn/f.mp4\r\n'
    + 'Le pilote;Kaamelott;1;1;Séries;Séries;SD;non testé;http://cdn/k101.mkv\r\n'
    + 'Chaîne MAG;;;;Info;TV en direct;;non testé;ffrt http://localhost/ch/1\r\n';
  const e = parseImport(Buffer.from(csv), 'export.csv');
  assert.equal(e.length, 3, 'commande interne du portail MAG ignorée');
  assert.equal(e[0].kind, 'live');
  assert.equal(e[1].name, 'Film; avec "guillemets"');
  assert.equal(e[2].name, 'Kaamelott S01E01');
  assert.equal(e[2].episodeTitle, 'Le pilote');
  assert.equal(e[2].kind, 'series');
});

test('CSV enregistré par Excel en Windows-1252 et séparé par des virgules', () => {
  const csv = Buffer.from('Nom,Adresse,Catégorie\r\nTélé Matin,http://cdn/tm.m3u8,Généraliste\r\n', 'latin1');
  const e = parseImport(csv, 'chaines.csv');
  assert.deepEqual(e, [{ name: 'Télé Matin', url: 'http://cdn/tm.m3u8', group: 'Généraliste' }]);
});

test('tableau sans en-tête : la colonne d\'adresses est trouvée toute seule', () => {
  const e = parseImport(Buffer.from('Arte;https://cdn/arte.m3u8\nLCP;https://cdn/lcp.m3u8\n'), 'x.csv');
  assert.deepEqual(e.map((x) => [x.name, x.url]), [['Arte', 'https://cdn/arte.m3u8'], ['LCP', 'https://cdn/lcp.m3u8']]);
});

test('liste simple : une adresse par ligne, nom avant ou après, sinon tiré de l\'adresse', () => {
  const txt = '# mes chaînes\nhttps://cdn/a/euronews.m3u8\nFrance Info - https://cdn/fi.m3u8\nhttps://cdn/b.ts | Bloomberg\n\npas une adresse\n';
  assert.equal(detectFormat(Buffer.from(txt), 'liste.txt'), 'liste');
  const e = parseImport(Buffer.from(txt), 'liste.txt');
  assert.deepEqual(e.map((x) => x.name), ['euronews', 'France Info', 'Bloomberg']);
});

test('playlist M3U toujours reconnue', () => {
  const e = parseImport(Buffer.from('#EXTM3U\n#EXTINF:-1 group-title="Info",France 24\nhttp://cdn/f24.m3u8\n'), 'a.txt');
  assert.equal(e[0].name, 'France 24');
});
