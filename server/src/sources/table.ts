import { inflateRawSync } from 'node:zlib';
import type { Kind, Quality, RawEntry } from '../types.ts';
import { parseM3U } from './m3u.ts';

/**
 * Import de fichiers (demande de Xavier, 16/12) : playlist M3U, tableau Excel (.xlsx), tableau CSV (dont l'export
 * Vidéoflix) ou simple liste d'adresses (une par ligne, avec ou sans nom). Les lignes sans adresse lisible sont ignorées.
 */

const URL_RE = /\b(?:https?|rtmps?|rtsp):\/\/[^\s"';<>]+/i;

export type ImportFormat = 'm3u' | 'xlsx' | 'csv' | 'liste';

export function detectFormat(buf: Buffer, filename = ''): ImportFormat {
  if (buf.length > 4 && buf[0] === 0x50 && buf[1] === 0x4b) return 'xlsx';
  const text = decodeText(buf);
  if (/#EXTM3U|#EXTINF/i.test(text.slice(0, 20000))) return 'm3u';
  if (/\.(csv|tsv)$/i.test(filename)) return 'csv';
  const first = text.split(/\r?\n/).find((l) => l.trim()) ?? '';
  if (/[;\t]/.test(first) || (first.includes(',') && headerIndex(splitCsvLine(first, ',')).url >= 0)) return 'csv';
  return 'liste';
}

export function parseImport(buf: Buffer, filename = ''): RawEntry[] {
  const f = detectFormat(buf, filename);
  if (f === 'xlsx') return tableToEntries(readXlsx(buf));
  const text = decodeText(buf);
  if (f === 'm3u') return parseM3U(text);
  if (f === 'csv') return tableToEntries(parseCsv(text));
  return parseList(text);
}

/** UTF-8 (avec ou sans BOM), sinon Windows-1252 (CSV enregistré par Excel). */
export function decodeText(buf: Buffer): string {
  const utf8 = buf.toString('utf8').replace(/^﻿/, '');
  if (!utf8.includes('�')) return utf8;
  return new TextDecoder('windows-1252').decode(buf);
}

// ---------------------------------------------------------------------------
// CSV
// ---------------------------------------------------------------------------
function splitCsvLine(line: string, sep: string): string[] {
  return parseCsv(line, sep)[0] ?? [];
}

export function parseCsv(text: string, sep?: string): string[][] {
  if (!sep) {
    const first = text.split(/\r?\n/, 1)[0] ?? '';
    const counts = [';', '\t', ','].map((s) => [s, first.split(s).length] as const).sort((a, b) => b[1] - a[1]);
    sep = counts[0][1] > 1 ? counts[0][0] : ';';
  }
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"') { if (text[i + 1] === '"') { cell += '"'; i++; } else quoted = false; }
      else cell += ch;
    } else if (ch === '"' && cell === '') quoted = true;
    else if (ch === sep) { row.push(cell); cell = ''; }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(cell); cell = '';
      if (row.some((c) => c.trim())) rows.push(row);
      row = [];
    } else cell += ch;
  }
  row.push(cell);
  if (row.some((c) => c.trim())) rows.push(row);
  return rows;
}

// ---------------------------------------------------------------------------
// Excel (.xlsx) : archive zip + XML, première feuille
// ---------------------------------------------------------------------------
function unzip(buf: Buffer): Map<string, Buffer> {
  const out = new Map<string, Buffer>();
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) throw new Error('Fichier Excel illisible');
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  for (let n = 0; n < count; n++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) break;
    const method = buf.readUInt16LE(p + 10);
    const size = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28), extraLen = buf.readUInt16LE(p + 30), commentLen = buf.readUInt16LE(p + 32);
    const local = buf.readUInt32LE(p + 42);
    const name = buf.subarray(p + 46, p + 46 + nameLen).toString('utf8');
    p += 46 + nameLen + extraLen + commentLen;
    if (!/^xl\/(sharedStrings\.xml|workbook\.xml|_rels\/workbook\.xml\.rels|worksheets\/[^/]+\.xml)$/.test(name)) continue;
    const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    const data = buf.subarray(start, start + size);
    out.set(name, method === 8 ? inflateRawSync(data) : Buffer.from(data));
  }
  return out;
}

const xmlText = (s: string) => s.replace(/<[^>]+>/g, '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'")
  .replace(/&#(\d+);/g, (_m, d) => String.fromCodePoint(Number(d))).replace(/&#x([0-9a-f]+);/gi, (_m, h) => String.fromCodePoint(parseInt(h, 16))).replace(/&amp;/g, '&');

export function readXlsx(buf: Buffer): string[][] {
  const files = unzip(buf);
  const shared: string[] = [];
  const ss = files.get('xl/sharedStrings.xml')?.toString('utf8') ?? '';
  for (const m of ss.matchAll(/<si>([\s\S]*?)<\/si>/g)) shared.push([...m[1].matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)].map((t) => xmlText(t[1])).join(''));
  // Première feuille du classeur (ordre du classeur, sinon sheet1.xml).
  let sheetPath = 'xl/worksheets/sheet1.xml';
  const wb = files.get('xl/workbook.xml')?.toString('utf8') ?? '';
  const rels = files.get('xl/_rels/workbook.xml.rels')?.toString('utf8') ?? '';
  const rid = wb.match(/<sheet\b[^>]*\br:id="([^"]+)"/)?.[1];
  const target = rid && rels.match(new RegExp(`<Relationship\\b[^>]*Id="${rid}"[^>]*Target="([^"]+)"`))?.[1]
    || (rid && rels.match(new RegExp(`<Relationship\\b[^>]*Target="([^"]+)"[^>]*Id="${rid}"`))?.[1]);
  if (target) sheetPath = target.startsWith('/') ? target.slice(1) : `xl/${target}`;
  const sheet = (files.get(sheetPath) ?? [...files.entries()].find(([k]) => k.startsWith('xl/worksheets/'))?.[1])?.toString('utf8');
  if (!sheet) throw new Error('Aucune feuille dans ce fichier Excel');
  const rows: string[][] = [];
  for (const r of sheet.matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/g)) {
    const row: string[] = [];
    for (const c of r[1].matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
      const attrs = c[1], body = c[2] ?? '';
      const ref = attrs.match(/\br="([A-Z]+)\d+"/)?.[1];
      const col = ref ? [...ref].reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 64, 0) - 1 : row.length;
      const t = attrs.match(/\bt="([^"]+)"/)?.[1];
      const v = body.match(/<v>([\s\S]*?)<\/v>/)?.[1];
      let val = '';
      if (t === 's' && v != null) val = shared[Number(v)] ?? '';
      else if (t === 'inlineStr') val = [...body.matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)].map((x) => xmlText(x[1])).join('');
      else if (v != null) val = xmlText(v);
      row[col] = val;
    }
    for (let i = 0; i < row.length; i++) row[i] ??= '';
    if (row.some((x) => x.trim())) rows.push(row);
  }
  return rows;
}

// ---------------------------------------------------------------------------
// Tableau → entrées
// ---------------------------------------------------------------------------
const norm = (s: string) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const HEADERS: Record<string, string[]> = {
  name: ['titre', 'nom', 'name', 'title', 'chaine', 'channel', 'film'],
  url: ['adresse', 'url', 'lien', 'link', 'flux', 'stream', 'source url', 'adresse du flux'],
  group: ['categorie', 'category', 'groupe', 'group', 'group title', 'rubrique', 'genre'],
  kind: ['onglet', 'type', 'kind', 'section'],
  quality: ['qualite', 'quality', 'resolution'],
  logo: ['logo', 'tvg logo', 'image', 'affiche'],
  seriesName: ['serie', 'series', 'show'],
  season: ['saison', 'season'],
  episode: ['episode', 'ep'],
  tvgId: ['tvg id', 'tvgid', 'epg id'],
  year: ['annee', 'year'],
};

function headerIndex(row: string[]): Record<string, number> {
  const idx: Record<string, number> = {};
  for (const k of Object.keys(HEADERS)) idx[k] = -1;
  row.forEach((h, i) => {
    const n = norm(h);
    for (const [k, names] of Object.entries(HEADERS)) if (idx[k] < 0 && names.includes(n)) { idx[k] = i; break; }
  });
  return idx as any;
}

function toKind(v: string): Kind | undefined {
  const n = norm(v);
  if (!n) return undefined;
  if (/\b(tv|live|direct|chaine|chaines|channel)\b/.test(n)) return 'live';
  if (/\b(serie|series|show|episode)/.test(n)) return 'series';
  if (/\b(film|films|movie|movies|vod)\b/.test(n)) return 'movie';
  return undefined;
}

function toQuality(v: string): Quality {
  const n = v.toUpperCase().replace(/\s+/g, '');
  return (['4K', 'FHD', 'HD', 'SD'] as const).find((q) => n === q || (q === '4K' && /UHD|2160/.test(n)) || (q === 'FHD' && /1080/.test(n)) || (q === 'HD' && /^720/.test(n))) ?? '';
}

export function tableToEntries(rows: string[][]): RawEntry[] {
  if (!rows.length) return [];
  let idx = headerIndex(rows[0]);
  let body = rows.slice(1);
  if (idx.url < 0) {
    // Pas d'en-tête reconnu : la colonne d'adresses est celle qui en contient le plus, le nom la première autre colonne remplie.
    body = rows;
    const width = Math.max(...rows.map((r) => r.length));
    let best = -1, bestN = 0;
    for (let c = 0; c < width; c++) {
      const n = rows.filter((r) => URL_RE.test(r[c] ?? '')).length;
      if (n > bestN) { best = c; bestN = n; }
    }
    if (best < 0) return [];
    idx = Object.fromEntries(Object.keys(HEADERS).map((k) => [k, -1])) as any;
    idx.url = best;
    idx.name = [...Array(width).keys()].find((c) => c !== best && rows.some((r) => (r[c] ?? '').trim() && !URL_RE.test(r[c]))) ?? -1;
  }
  const get = (r: string[], k: string) => (idx[k] >= 0 ? String(r[idx[k]] ?? '').trim() : '');
  const out: RawEntry[] = [];
  for (const r of body) {
    const url = usable(get(r, 'url'));
    if (!url) continue;   // ex. export du portail MAG : commandes internes, pas d'adresse lisible
    const e: RawEntry = { name: get(r, 'name') || nameFromUrl(url), url };
    const group = get(r, 'group'); if (group) e.group = group;
    const kind = toKind(get(r, 'kind')); if (kind) e.kind = kind;
    const q = toQuality(get(r, 'quality')); if (q) e.quality = q;
    const logo = get(r, 'logo'); if (/^https?:\/\//i.test(logo)) e.logo = logo;
    const tvg = get(r, 'tvgId'); if (tvg) e.tvgId = tvg;
    const year = Number(get(r, 'year')); if (year > 1880 && year < 2100) e.year = year;
    const series = get(r, 'seriesName');
    const season = Number(get(r, 'season')), episode = Number(get(r, 'episode'));
    if (series && season > 0 && episode > 0) {
      Object.assign(e, { seriesName: series, season, episode, kind: 'series' as Kind, episodeTitle: e.name });
      e.name = `${series} S${String(season).padStart(2, '0')}E${String(episode).padStart(2, '0')}`;
    }
    out.push(e);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Liste simple : une adresse par ligne, éventuellement précédée ou suivie d'un nom
// ---------------------------------------------------------------------------
export function parseList(text: string): RawEntry[] {
  const out: RawEntry[] = [];
  for (const line of text.split(/\r?\n/)) {
    const t = line.trim();
    if (!t || t.startsWith('#')) continue;
    const url = usable(t);
    if (!url) continue;
    const name = t.replace(url, ' ').replace(/^[\s,;|:\t-]+|[\s,;|:\t-]+$/g, '').trim();
    out.push({ name: name || nameFromUrl(url), url });
  }
  return out;
}

/** Adresse lisible par un lecteur ; pas celles d'une machine locale (commandes internes d'un portail MAG). */
function usable(s: string): string | null {
  const url = s.match(URL_RE)?.[0];
  return url && !/^\w+:\/\/(localhost|127\.0\.0\.1)([:/]|$)/i.test(url) ? url : null;
}

function nameFromUrl(url: string): string {
  try {
    const last = decodeURIComponent(new URL(url).pathname.split('/').filter(Boolean).pop() || '');
    const base = last.replace(/\.[a-z0-9]{2,5}$/i, '').replace(/[._]+/g, ' ').trim();
    return base || new URL(url).hostname;
  } catch { return url; }
}
