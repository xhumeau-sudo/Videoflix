import type { RawEntry } from '../types.ts';

function attr(line: string, name: string): string | undefined {
  const m = line.match(new RegExp(`${name}\\s*=\\s*"([^"]*)"`, 'i')) || line.match(new RegExp(`${name}\\s*=\\s*([^\\s,]+)`, 'i'));
  return m ? m[1].trim() : undefined;
}

/** Analyse une playlist M3U/M3U8 « étendue » (#EXTINF + attributs tvg-*). */
export function parseM3U(text: string, baseUrl?: string): RawEntry[] {
  const out: RawEntry[] = [];
  const lines = text.replace(/^﻿/, '').split(/\r?\n/);
  let cur: Partial<RawEntry> | null = null;
  let group: string | undefined;
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith('#EXTINF')) {
      const comma = findTitleComma(line);
      const head = comma >= 0 ? line.slice(0, comma) : line;
      const title = comma >= 0 ? line.slice(comma + 1).trim() : '';
      cur = {
        name: title || attr(head, 'tvg-name') || '',
        tvgId: attr(head, 'tvg-id') || undefined,
        logo: attr(head, 'tvg-logo') || undefined,
        group: attr(head, 'group-title') || undefined,
      };
      group = undefined;
      continue;
    }
    if (line.startsWith('#EXTGRP:')) { group = line.slice(8).trim(); continue; }
    if (line.startsWith('#')) continue;
    // Ligne d'adresse
    let url = line;
    if (baseUrl && !/^[a-z][a-z0-9+.-]*:/i.test(url)) {
      try { url = new URL(url, baseUrl).toString(); } catch { /* garde tel quel */ }
    }
    if (!/^(https?|rtmp|rtsp|udp|rtp):/i.test(url)) { cur = null; continue; }
    const e: RawEntry = {
      name: (cur?.name || nameFromUrl(url)).trim(),
      url,
      tvgId: cur?.tvgId,
      logo: cur?.logo,
      group: cur?.group || group,
    };
    if (e.name) out.push(e);
    cur = null;
    group = undefined;
  }
  return out;
}

// La virgule qui sépare les attributs du titre est la première hors guillemets.
function findTitleComma(line: string): number {
  let inQ = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === '"') inQ = !inQ;
    else if (c === ',' && !inQ) return i;
  }
  return -1;
}

function nameFromUrl(url: string): string {
  try {
    const p = new URL(url).pathname.split('/').filter(Boolean).pop() || '';
    return decodeURIComponent(p).replace(/\.[a-z0-9]{2,4}$/i, '');
  } catch { return url; }
}
