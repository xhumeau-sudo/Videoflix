import { createHash, randomBytes } from 'node:crypto';
import type { RawEntry } from '../types.ts';
import { fetchWithTimeout } from '../http.ts';
import { viaPortail, MagStoppedError } from '../emulateur.ts';
import { log, registerSecret } from '../log.ts';
import { detectQuality } from '../catalog/normalize.ts';

/**
 * Client de portail MAG (Stalker/Ministra) pour l'abonnement IPTV payant de l'utilisateur.
 * Une seule MAC, celle enregistrée chez le fournisseur : ce module n'en génère jamais
 * d'autre et n'en essaie jamais plusieurs.
 */

export const MAG_MODELS = ['MAG250', 'MAG254', 'MAG256', 'MAG322', 'MAG324', 'MAG351'] as const;
export type MagModel = typeof MAG_MODELS[number];
export const MAC_PREFIX = '00:1A:79';
export const MAC_REFUSED = 'MAC non autorisée : à faire enregistrer chez votre fournisseur';

export interface MagConfig { portal: string; mac: string; model: MagModel }

export class MacRefusedError extends Error {
  constructor() { super(MAC_REFUSED); this.name = 'MacRefusedError'; }
}

export function isValidMac(mac: string): boolean {
  return /^00:1A:79(:[0-9A-F]{2}){3}$/.test(mac.toUpperCase());
}

/** Propose UNE adresse MAC (préfixe 00:1A:79), uniquement à la création de la source. */
export function proposeMac(): string {
  const b = randomBytes(3);
  return `${MAC_PREFIX}:${[...b].map((x) => x.toString(16).padStart(2, '0').toUpperCase()).join(':')}`;
}

const FIRMWARE: Record<MagModel, { image: string; hw: string; ua: string }> = {
  MAG250: { image: '218', hw: '1.7-BD-00', ua: 'MAG200 stbapp ver: 2 rev: 250 Safari/533.3' },
  MAG254: { image: '218', hw: '2.6-IB-00', ua: 'MAG200 stbapp ver: 4 rev: 2116 Mobile Safari/533.3' },
  MAG256: { image: '218', hw: '2.6-IB-00', ua: 'MAG200 stbapp ver: 4 rev: 2116 Mobile Safari/533.3' },
  MAG322: { image: '218', hw: '2.6-IB-00', ua: 'MAG200 stbapp ver: 4 rev: 2116 Mobile Safari/533.3' },
  MAG324: { image: '218', hw: '2.6-IB-00', ua: 'MAG200 stbapp ver: 4 rev: 2116 Mobile Safari/533.3' },
  MAG351: { image: '218', hw: '2.6-IB-00', ua: 'MAG200 stbapp ver: 4 rev: 2116 Mobile Safari/533.3' },
};

/** Candidats d'adresse de l'API à partir de l'adresse saisie (…/c/, …/stalker_portal/…). */
export function apiCandidates(portal: string): string[] {
  const u = new URL(portal.trim());
  const path = u.pathname.replace(/\/+$/, '');
  const root = `${u.protocol}//${u.host}`;
  const out: string[] = [];
  if (/\.php$/i.test(path)) out.push(`${root}${path}`);
  const prefix = path.replace(/\/c$/i, '').replace(/\/(server\/load|portal)\.php$/i, '');
  if (/stalker_portal/i.test(prefix)) out.push(`${root}${prefix}/server/load.php`);
  out.push(`${root}${prefix}/portal.php`, `${root}${prefix}/server/load.php`, `${root}/stalker_portal/server/load.php`);
  return [...new Set(out)];
}

export class MagClient {
  private cfg: MagConfig;
  private api: string | null = null;
  private token: string | null = null;
  private tokenAt = 0;
  private sn: string;
  private deviceId: string;
  private refreshing: Promise<void> | null = null;
  /** Émulateur arrêté pendant un chargement : le catalogue partiel ne doit jamais remplacer celui en cache. */
  private interrompu = false;
  static TOKEN_TTL_MS = 30 * 60 * 1000;

  constructor(cfg: MagConfig) {
    if (!isValidMac(cfg.mac)) throw new Error('Adresse MAC invalide (préfixe 00:1A:79 attendu)');
    this.cfg = { ...cfg, mac: cfg.mac.toUpperCase(), model: (MAG_MODELS as readonly string[]).includes(cfg.model) ? cfg.model : 'MAG250' };
    registerSecret(cfg.portal);
    registerSecret(this.cfg.mac);
    this.sn = createHash('md5').update(this.cfg.mac).digest('hex').toUpperCase().slice(0, 13);
    this.deviceId = createHash('sha256').update(this.cfg.mac).digest('hex').toUpperCase();
    registerSecret(this.sn);
    registerSecret(this.deviceId);
  }

  private headers(): Record<string, string> {
    const fw = FIRMWARE[this.cfg.model];
    const h: Record<string, string> = {
      'User-Agent': `Mozilla/5.0 (QtEmbedded; U; Linux; C) AppleWebKit/533.3 (KHTML, like Gecko) ${fw.ua}`,
      'X-User-Agent': `Model: ${this.cfg.model}; Link: Ethernet`,
      Cookie: `mac=${encodeURIComponent(this.cfg.mac)}; stb_lang=fr; timezone=Europe%2FParis`,
      Referer: this.cfg.portal,
      Accept: '*/*',
    };
    if (this.token) h.Authorization = `Bearer ${this.token}`;
    return h;
  }

  /** En-têtes à utiliser pour lire un flux (le portail les attend souvent). */
  playbackHeaders(): Record<string, string> {
    const h = this.headers();
    return { 'User-Agent': h['User-Agent'], 'X-User-Agent': h['X-User-Agent'], Cookie: h.Cookie, Referer: h.Referer };
  }

  private async raw(api: string, params: Record<string, string | number>, compter = true): Promise<any> {
    const qs = new URLSearchParams({ ...Object.fromEntries(Object.entries(params).map(([k, v]) => [k, String(v)])), JsHttpRequest: '1-xml' });
    // Interrupteur de l'émulateur : rien ne part s'il est arrêté, et l'arrêt interrompt la requête en cours.
    const { r, text } = await viaPortail(async (signal) => {
      const r = await fetchWithTimeout(`${api}?${qs}`, { headers: this.headers(), timeoutMs: 20000, signal });
      return { r, text: await r.text() };
    }, compter).catch((err) => { if (err instanceof MagStoppedError) this.interrompu = true; throw err; });
    if (r.status === 401 || r.status === 403 || /authorization failed|access denied|unauthorized/i.test(text.slice(0, 300))) {
      const e: any = new Error(`refus du portail (HTTP ${r.status})`);
      e.auth = true;
      throw e;
    }
    if (!r.ok) throw new Error(`portail : HTTP ${r.status}`);
    try {
      return JSON.parse(text)?.js;
    } catch {
      throw new Error('réponse du portail illisible');
    }
  }

  /** Handshake → jeton, puis profil. Détecte une MAC non enregistrée. */
  async authenticate(): Promise<void> {
    this.token = null;
    const candidates = this.api ? [this.api] : apiCandidates(this.cfg.portal);
    let lastErr: unknown = null;
    let refused = false;
    for (const api of candidates) {
      try {
        const js = await this.raw(api, { type: 'stb', action: 'handshake', token: '', prehash: '' });
        if (!js?.token) { refused = true; continue; }
        this.api = api;
        this.token = js.token;
        registerSecret(this.token);
        break;
      } catch (err: any) {
        if (err instanceof MagStoppedError) throw err;
        if (err?.auth) refused = true;
        else lastErr = err;
      }
    }
    if (!this.api || !this.token) throw refused ? new MacRefusedError() : (lastErr ?? new Error('portail injoignable'));

    const fw = FIRMWARE[this.cfg.model];
    const profile = await this.call({
      type: 'stb', action: 'get_profile', hd: 1, ver: `ImageDescription: 0.2.18-r23-${this.cfg.model.slice(3)}; ImageDate: Wed Aug 29 10:49:53 EEST 2018; PORTAL version: 5.6.1; API Version: JS API version: 343; STB API version: 146; Player Engine version: 0x58c`,
      num_banks: 2, sn: this.sn, stb_type: this.cfg.model, client_type: 'STB', image_version: fw.image, video_out: 'hdmi',
      device_id: this.deviceId, device_id2: this.deviceId, signature: '', auth_second_step: 1, hw_version: fw.hw,
      not_valid_token: 0, metrics: JSON.stringify({ mac: this.cfg.mac, sn: this.sn, model: this.cfg.model, type: 'STB', uid: '', random: '' }),
      hw_version_2: createHash('sha1').update(this.cfg.mac).digest('hex'), timestamp: Math.floor(Date.now() / 1000), api_signature: 262, prehash: '',
    }, false);
    // Un portail qui ne reconnaît pas la MAC renvoie un profil vide, bloqué ou un statut d'erreur.
    if (!profile || typeof profile !== 'object' || String(profile.blocked) === '1' || Number(profile.status) === 2) {
      this.token = null;
      throw new MacRefusedError();
    }
    this.tokenAt = Date.now();
    log.info('Portail MAG : session ouverte');
  }

  private async ensureToken(): Promise<void> {
    if (this.token && Date.now() - this.tokenAt < MagClient.TOKEN_TTL_MS) return;
    if (!this.refreshing) this.refreshing = this.authenticate().finally(() => { this.refreshing = null; });
    await this.refreshing;
  }

  /** Appel authentifié ; le jeton est renouvelé automatiquement s'il a expiré. */
  async call(params: Record<string, string | number>, retry = true, compter = true): Promise<any> {
    if (retry) await this.ensureToken();
    try {
      return await this.raw(this.api!, params, compter);
    } catch (err: any) {
      if (err?.auth && retry) {
        log.warn('Portail MAG : jeton expiré, renouvellement');
        this.tokenAt = 0;
        await this.ensureToken();
        return await this.raw(this.api!, params, compter);
      }
      if (err?.auth) throw new MacRefusedError();
      throw err;
    }
  }

  private async paged(params: Record<string, string | number>, maxPages = 300): Promise<any[]> {
    const out: any[] = [];
    for (let p = 1; p <= maxPages; p++) {
      const js = await this.call({ ...params, p });
      const data: any[] = js?.data ?? [];
      out.push(...data);
      const total = Number(js?.total_items ?? 0);
      const per = Number(js?.max_page_items ?? data.length) || data.length;
      if (!data.length || out.length >= total || per === 0 || p >= Math.ceil(total / per)) break;
    }
    return out;
  }

  /**
   * Catalogue : chaînes (TV en direct), VOD (films) et séries.
   * onProgress reçoit la liste partielle au fil de l'eau (après les chaînes, puis après
   * chaque catégorie), pour que l'appli affiche le contenu sans attendre la fin.
   */
  async fetchCatalog(opts: { vod?: boolean; series?: boolean; onProgress?: (entries: RawEntry[]) => void } = {}): Promise<RawEntry[]> {
    this.interrompu = false;
    const verifier = () => { if (this.interrompu) throw new MagStoppedError(); };
    await this.ensureToken();
    const entries: RawEntry[] = [];

    const genresRaw: any = await this.call({ type: 'itv', action: 'get_genres' });
    const genres: any[] = Array.isArray(genresRaw) ? genresRaw : [];
    const genreName = new Map<string, string>(genres.map((g) => [String(g.id), String(g.title)]));
    const all = await this.call({ type: 'itv', action: 'get_all_channels' });
    const vus = new Set<string>();
    const genresVus = new Set<string>();
    const ajouter = (ch: any, genre?: string) => {
      if (!ch?.cmd || vus.has(String(ch.id))) return; // intitulé de rubrique, rien à lire ; ou déjà vue
      vus.add(String(ch.id));
      const g = String(ch.tv_genre_id ?? genre ?? '');
      genresVus.add(g);
      entries.push({
        name: String(ch.name), kind: 'live', url: `mag:itv:${ch.id}`, logo: ch.logo || undefined,
        group: genreName.get(g), tvgId: ch.xmltv_id || undefined, quality: detectQuality(String(ch.name)) || (ch.hd === '1' || ch.hd === 1 ? 'HD' : ''),
        extra: { cmd: ch.cmd, type: 'itv' },
      });
    };
    for (const ch of all?.data ?? []) ajouter(ch);
    // Rubriques absentes de la liste complète : souvent la rubrique adultes (« censored ») que le portail ne donne
    // que rubrique par rubrique, comme le fait le vrai boîtier quand on l'ouvre (demande de Xavier, 16/12).
    for (const g of genres) {
      const id = String(g.id);
      if (id === '*' || genresVus.has(id)) continue;
      verifier();
      const chs = await this.paged({ type: 'itv', action: 'get_ordered_list', genre: id, sortby: 'number', fav: 0, hd: 0 }, 50)
        .catch((e) => { if (e instanceof MagStoppedError) throw e; log.warn('MAG rubrique', String(g.title), String(e)); return []; });
      for (const ch of chs) ajouter(ch, id);
      log.info(`Portail MAG : rubrique absente de la liste complète « ${String(g.title)} » : ${chs.length} chaîne(s)`);
    }
    verifier();
    opts.onProgress?.(entries);

    if (opts.vod !== false) {
      const cats: any = await this.call({ type: 'vod', action: 'get_categories' }).catch(() => []);
      for (const c of Array.isArray(cats) ? cats : []) {
        if (String(c.id) === '*') continue;
        const items = await this.paged({ type: 'vod', action: 'get_ordered_list', category: c.id, sortby: 'added', genre: '*' }).catch((e) => { log.warn('MAG VOD', c.title, String(e)); return []; });
        for (const v of items) entries.push(...vodToEntries(v, String(c.title)));
        verifier();
        opts.onProgress?.(entries);
      }
    }

    if (opts.series !== false) {
      const cats: any = await this.call({ type: 'series', action: 'get_categories' }).catch(() => []);
      for (const c of Array.isArray(cats) ? cats : []) {
        if (String(c.id) === '*') continue;
        const shows = await this.paged({ type: 'series', action: 'get_ordered_list', category: c.id, sortby: 'added' }).catch(() => []);
        for (const show of shows) {
          verifier();
          const seasons = await this.paged({ type: 'series', action: 'get_ordered_list', movie_id: show.id, season_id: 0, episode_id: 0 }, 20).catch(() => []);
          for (const s of seasons) {
            const seasonNo = Number(s.season_number ?? String(s.name ?? '').match(/\d+/)?.[0] ?? 1);
            for (const ep of (s.series ?? []) as number[]) {
              entries.push({
                name: `${show.name} S${String(seasonNo).padStart(2, '0')}E${String(ep).padStart(2, '0')}`,
                kind: 'series', seriesName: String(show.name), season: seasonNo, episode: Number(ep), year: Number(show.year) || undefined,
                url: `mag:series:${show.id}:${seasonNo}:${ep}`, logo: show.screenshot_uri || undefined, group: String(c.title),
                extra: { cmd: s.cmd, series: ep, type: 'vod' },
              });
            }
          }
        }
        verifier();
        opts.onProgress?.(entries);
      }
    }
    verifier();
    return entries;
  }

  /** Guide des programmes d'une chaîne : requête de fond, sans compter comme activité de l'émulateur. */
  async programmes(chId: string, taille = 10): Promise<Programme[]> {
    return lireProgrammes(await this.call({ type: 'itv', action: 'get_short_epg', ch_id: chId, size: taille }, true, false));
  }

  /**
   * Lien de lecture éphémère (create_link) pour une entrée MAG.
   * Les portails varient : adresse dans js.cmd, js.url ou js lui-même, avec ou sans
   * préfixe (« ffmpeg », « ffrt »…). Si le portail refuse la commande telle quelle, on
   * réessaie une fois avec l'autre forme ; en dernier recours, on utilise l'adresse
   * directe contenue dans la commande de la chaîne quand il y en a une.
   */
  async createLink(extra: { cmd: string; type: 'itv' | 'vod'; series?: number }): Promise<string> {
    const raw = String(extra.cmd ?? '');
    const bare = raw.replace(/^\s*(ffmpeg|ffrt\d?|auto)\s+/i, '').trim();
    const variants = [...new Set([raw, raw === bare ? `ffmpeg ${bare}` : bare])];
    const responses: unknown[] = [];
    for (const cmd of variants) {
      const js = await this.call({
        type: extra.type, action: 'create_link', cmd, series: extra.series ?? '', forced_storage: 'undefined',
        disable_ad: 0, download: 0, force_ch_link_check: 0,
      }).catch((err) => { if (err instanceof MacRefusedError || err instanceof MagStoppedError) throw err; return { error: String(err) }; });
      responses.push(js);
      const url = linkFromResponse(js);
      if (url) { registerSecret(url); return url; }
    }
    const direct = extractUrl(bare);
    if (direct && !/\/\/(localhost|127\.0\.0\.1)[:/]/i.test(direct)) { registerSecret(direct); return direct; }
    lastLinkFailure = { at: new Date().toISOString(), type: extra.type, cmd: raw, responses };
    log.warn('Portail MAG : create_link sans adresse lisible', JSON.stringify(responses).slice(0, 400));
    throw new Error('lien de lecture refusé par le portail');
  }
}

export interface Programme { debut: number; fin: number; titre: string }

/** Programmes en cours et à venir d'une chaîne (secondes depuis 1970, heure universelle). */
export function lireProgrammes(js: any): Programme[] {
  const liste: any[] = Array.isArray(js) ? js : Array.isArray(js?.data) ? js.data : [];
  const out: Programme[] = [];
  for (const p of liste) {
    const debut = Number(p?.start_timestamp);
    const fin = Number(p?.stop_timestamp) || (debut && Number(p?.duration) ? debut + Number(p.duration) : 0);
    const titre = String(p?.name ?? '').trim();
    if (debut > 0 && fin > debut && titre) out.push({ debut, fin, titre });
  }
  return out.sort((a, b) => a.debut - b.debut);
}

/** Dernier échec de create_link (pour le diagnostic ; toujours masqué avant affichage). */
export let lastLinkFailure: { at: string; type: string; cmd: string; responses: unknown[] } | null = null;

export function extractUrl(s: string): string | null {
  const m = String(s ?? '').match(/(?:https?|rtmp|rtsp):\/\/[^\s"']+/i);
  return m ? m[0] : null;
}

export function linkFromResponse(js: any): string | null {
  if (!js) return null;
  const candidates = typeof js === 'string' ? [js] : [js.cmd, js.url, js.link, js.data?.cmd];
  for (const c of candidates) {
    const url = extractUrl(String(c ?? ''));
    if (url && !/\/\/(localhost|127\.0\.0\.1)[:/]/i.test(url)) return url;
  }
  return null;
}

function vodToEntries(v: any, category: string): RawEntry[] {
  const year = Number(v.year) || undefined;
  if (String(v.is_series) === '1' && Array.isArray(v.series) && v.series.length) {
    return v.series.map((ep: number) => ({
      name: `${v.name} S01E${String(ep).padStart(2, '0')}`, kind: 'series' as const, seriesName: String(v.name),
      season: Number(v.season ?? 1) || 1, episode: Number(ep), year, url: `mag:vod:${v.id}:${ep}`,
      logo: v.screenshot_uri || undefined, group: category, extra: { cmd: v.cmd, series: ep, type: 'vod' },
    }));
  }
  return [{
    name: String(v.name), kind: 'movie', year, url: `mag:vod:${v.id}`, logo: v.screenshot_uri || undefined, group: category,
    quality: detectQuality(String(v.name)) || (String(v.hd) === '1' ? 'HD' : ''), extra: { cmd: v.cmd, type: 'vod' },
  }];
}
