import type { RawEntry } from '../types.ts';
import { fetchJson } from '../http.ts';
import { log } from '../log.ts';
import { detectQuality } from '../catalog/normalize.ts';

/**
 * Films du domaine public d'Archive.org : API de recherche (collection feature_films),
 * puis métadonnées de chaque film pour trouver un fichier .mp4 direct.
 */
export async function fetchArchiveFilms(maxItems = 300): Promise<RawEntry[]> {
  const q = encodeURIComponent('collection:(feature_films) AND mediatype:(movies)');
  const rows = Math.min(Math.max(maxItems, 1), 1000);
  const url = `https://archive.org/advancedsearch.php?q=${q}&fl[]=identifier&fl[]=title&fl[]=year&fl[]=date&sort[]=downloads+desc&rows=${rows}&page=1&output=json`;
  const res = await fetchJson<any>(url, { timeoutMs: 30000 });
  const docs: any[] = res?.response?.docs ?? [];
  const out: RawEntry[] = [];
  let i = 0;
  const workers = Array.from({ length: 6 }, async () => {
    while (i < docs.length) {
      const d = docs[i++];
      try {
        const e = await resolveFilm(d);
        if (e) out.push(e);
      } catch (err) {
        log.warn('Archive.org : métadonnées indisponibles pour', d.identifier, String(err));
      }
    }
  });
  await Promise.all(workers);
  return out;
}

async function resolveFilm(d: any): Promise<RawEntry | null> {
  const id = String(d.identifier);
  const meta = await fetchJson<any>(`https://archive.org/metadata/${encodeURIComponent(id)}`, { timeoutMs: 20000 });
  const files: any[] = meta?.files ?? [];
  const mp4s = files.filter((f) => typeof f.name === 'string' && /\.mp4$/i.test(f.name));
  if (!mp4s.length) return null;
  // Préfère le plus gros .mp4 (souvent l'original), hors extraits.
  mp4s.sort((a, b) => Number(b.size || 0) - Number(a.size || 0));
  const f = mp4s[0];
  const title = Array.isArray(d.title) ? d.title[0] : d.title;
  const year = Number(d.year) || Number(String(d.date || '').slice(0, 4)) || undefined;
  const height = Number(f.height) || undefined;
  return {
    name: String(title || id),
    year,
    kind: 'movie',
    group: 'Archive.org',
    url: `https://archive.org/download/${encodeURIComponent(id)}/${f.name.split('/').map(encodeURIComponent).join('/')}`,
    quality: height ? (height >= 1000 ? 'FHD' : height >= 700 ? 'HD' : 'SD') : detectQuality(f.name) || 'SD',
    extra: { archiveId: id },
  };
}
