import { appendFileSync, existsSync, renameSync, statSync } from 'node:fs';
// Journal de Vidéoflix : tout passe par mask() pour que la MAC et l'adresse
// du portail MAG n'apparaissent jamais en clair.

const secrets = new Set<string>();

const MAC_RE = /\b[0-9a-f]{2}(?:[:-][0-9a-f]{2}){5}\b/gi;
const MAC_ENC_RE = /\b[0-9a-f]{2}(?:%3a[0-9a-f]{2}){5}\b/gi;

/** Déclare une valeur sensible (adresse de portail, hôte, jeton…) à masquer. */
export function registerSecret(value: string | undefined | null): void {
  if (!value) return;
  const v = value.trim();
  if (v.length < 4) return;
  secrets.add(v);
  try {
    const u = new URL(v);
    if (u.host) secrets.add(u.host);
    if (u.hostname && u.hostname.length >= 4) secrets.add(u.hostname);
  } catch { /* pas une URL */ }
}

export function mask(input: unknown): string {
  let s = typeof input === 'string' ? input : input instanceof Error ? `${input.message}` : safeJson(input);
  // Les valeurs les plus longues d'abord, pour masquer l'URL complète avant l'hôte.
  const list = [...secrets].sort((a, b) => b.length - a.length);
  for (const secret of list) s = s.split(secret).join('[portail]');
  s = s.replace(MAC_RE, '**:**:**:**:**:**').replace(MAC_ENC_RE, '**%3A**%3A**%3A**%3A**%3A**');
  return s;
}

function safeJson(v: unknown): string {
  try { return JSON.stringify(v); } catch { return String(v); }
}

function line(level: string, args: unknown[]): string {
  return `${new Date().toISOString()} ${level} ${args.map(mask).join(' ')}`;
}

// Copie du journal dans un fichier lisible depuis le partage du NAS (VIDEOFLIX_LOGFILE), 2 Mo au plus.
const LOGFILE = process.env.VIDEOFLIX_LOGFILE;
function toFile(text: string): void {
  if (!LOGFILE) return;
  try {
    if (existsSync(LOGFILE) && statSync(LOGFILE).size > 2_000_000) renameSync(LOGFILE, LOGFILE + '.1');
    appendFileSync(LOGFILE, text + '\n');
  } catch { /* dossier non accessible : tant pis */ }
}
const out = (level: string, args: unknown[], fn: (s: string) => void) => { const l = line(level, args); fn(l); toFile(l); };

export const log = {
  info: (...args: unknown[]) => out('INFO ', args, console.log),
  warn: (...args: unknown[]) => out('WARN ', args, console.warn),
  error: (...args: unknown[]) => out('ERROR', args, console.error),
};
