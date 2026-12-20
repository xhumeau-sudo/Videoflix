import { api, toast } from './api.js';

// Lecteur unique : HLS (hls.js), MPEG-TS (mpegts.js) ou fichier direct.
const el = () => document.getElementById('player');
const video = () => document.getElementById('video');
// Mémoire tampon des directs : la lecture démarre quand BUFFER_SEC d'avance sont chargées
// (10 s par défaut, réglable dans Paramètres → Lecture, demande de Xavier du 20/12).
let BUFFER_SEC = 10;
let tamponLu = false;
/** Durée de la mémoire tampon (secondes), après un changement dans Paramètres. */
export function reglerTampon(sec) { BUFFER_SEC = Math.min(60, Math.max(0, Number(sec) || 0)); tamponLu = true; }
async function lireTampon() {
  if (tamponLu) return;
  try { const s = await api('/api/settings'); if (s.tamponSec != null) reglerTampon(s.tamponSec); } catch { /* garde 10 s */ }
}
let zapper = null, playSeq = 0;
// Film ou épisode en cours : { key, kind, title, season, episode } (reprise de lecture, épisode suivant). null pour un direct.
let media = null;
let nextTimer = null;
let hls = null, ts = null, progressTimer = null, imageTimer = null, bufferTimer = null, silenceTimer = null, magTimer = null, current = null;

function cleanup() {
  castCourant = null;
  clearInterval(nextTimer);
  document.getElementById('player-next').hidden = true;
  clearInterval(castMag);
  el().classList.remove('casting');
  document.getElementById('player-cast-panel').hidden = true;
  clearInterval(progressTimer);
  clearTimeout(silenceTimer);
  clearInterval(magTimer);
  document.getElementById('player-seek').hidden = true;
  clearTimeout(imageTimer);
  clearTimeout(bufferTimer);
  if (hls) { hls.destroy(); hls = null; }
  if (ts) { try { ts.destroy(); } catch {} ts = null; }
  const v = video();
  v.pause();
  v.removeAttribute('src');
  v.load();
}

function bufferedAhead(v) {
  for (let i = 0; i < v.buffered.length; i++) {
    if (v.buffered.end(i) > v.currentTime) return v.buffered.end(i) - Math.max(v.currentTime, v.buffered.start(i));
  }
  return 0;
}

// Attend BUFFER_SEC d'avance (au plus 20 s de plus que prévu) avant de lancer un direct.
function playWhenBuffered(v, entryId) {
  const status = document.getElementById('player-error');
  const started = Date.now();
  const tick = () => {
    if (current?.entryId !== entryId) return;
    const ahead = bufferedAhead(v);
    if (ahead >= BUFFER_SEC || (Date.now() - started > Math.max(30, BUFFER_SEC + 20) * 1000 && ahead > 0)) {
      if (status.dataset.buffering) { status.hidden = true; delete status.dataset.buffering; }
      if (v.buffered.length && v.currentTime < v.buffered.start(0)) v.currentTime = v.buffered.start(0);
      v.play().catch(() => {});
      return;
    }
    if (status.hidden || status.dataset.buffering) {
      status.dataset.buffering = '1';
      status.textContent = `Mise en mémoire tampon… ${Math.floor(ahead)} / ${BUFFER_SEC} s`;
      status.hidden = false;
    }
    bufferTimer = setTimeout(tick, 250);
  };
  tick();
}

// L'image avance : un message d'erreur affiché plus tôt (coupure passagère, reconnexion) ne veut plus rien dire.
let lastProgress = 0;
let lastTime = -1;
function watchProgress(v) {
  v.addEventListener('timeupdate', () => {
    if (v.currentTime === lastTime) return;
    lastTime = v.currentTime;
    lastProgress = Date.now();
    const p = document.getElementById('player-error');
    if (!p.hidden && !p.dataset.buffering && p.dataset.kind === 'flux') showError('');
  });
}
/** Erreur de flux : ignorée tant que l'image avance (erreurs passagères des lecteurs HLS / MPEG-TS). */
function streamError() {
  if (Date.now() - lastProgress < 4000) return;
  showError('Ce flux ne répond pas. Essayez un autre flux depuis la fiche.', 'flux');
}

function showError(msg, kind = '') {
  const p = document.getElementById('player-error');
  p.dataset.kind = kind;
  delete p.dataset.buffering;
  p.textContent = msg;
  p.hidden = !msg;
}

function playHls(url) {
  const v = video();
  if (window.Hls && Hls.isSupported()) {
    hls = new Hls({ enableWorker: true, lowLatencyMode: false, liveSyncDuration: BUFFER_SEC + 4, maxBufferLength: Math.max(30, BUFFER_SEC + 20),
      manifestLoadingMaxRetry: 6, levelLoadingMaxRetry: 6, fragLoadingMaxRetry: 6 });
    // Reprise automatique (coupure du fournisseur ou NAS occupé quelques secondes) : on relance le chargement
    // au lieu d'abandonner ; message seulement après 6 essais ratés de suite.
    let retries = 0;
    hls.on(Hls.Events.FRAG_LOADED, () => { retries = 0; });
    hls.on(Hls.Events.ERROR, (_e, d) => {
      if (!d.fatal) return;
      if (++retries > 6) { streamError(); return; }
      if (d.type === Hls.ErrorTypes.MEDIA_ERROR) hls.recoverMediaError();
      else setTimeout(() => { if (hls) hls.startLoad(); }, Math.min(1000 * retries, 5000));
    });
    hls.loadSource(url);
    hls.attachMedia(v);
  } else if (v.canPlayType('application/vnd.apple.mpegurl')) {
    v.src = url;
  } else return false;
  return true;
}

function playTs(url, retries = 0) {
  if (!window.mpegts || !mpegts.isSupported()) return false;
  // Pas de rattrapage du direct : on garde la mémoire tampon pour absorber les à-coups du fournisseur.
  const entryId = current?.entryId;
  ts = mpegts.createPlayer({ type: 'mpegts', isLive: true, url }, { enableStashBuffer: true, liveBufferLatencyChasing: false, lazyLoad: false });
  const started = Date.now();
  ts.on(mpegts.Events.ERROR, () => {
    // Reprise automatique : le direct est relancé (6 essais ; le compteur repart après une minute de lecture).
    const n = Date.now() - started > 60000 ? 0 : retries;
    if (n >= 6 || current?.entryId !== entryId) { streamError(); return; }
    setTimeout(() => {
      if (current?.entryId !== entryId) return;
      try { ts.destroy(); } catch {}
      ts = null;
      playTs(url, n + 1);
      video().play().catch(() => {});
    }, Math.min(1000 * (n + 1), 5000));
  });
  ts.attachMediaElement(video());
  ts.load();
  return true;
}

async function detectType(url) {
  // Type inconnu : on regarde le début de la réponse.
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 8000);
  try {
    // Un direct infini ignore souvent Range : on ne lit que le premier morceau.
    const r = await fetch(url, { headers: { Range: 'bytes=0-511' }, signal: ctrl.signal });
    const reader = r.body.getReader();
    const { value } = await reader.read();
    reader.cancel().catch(() => {});
    const buf = value || new Uint8Array();
    const head = new TextDecoder().decode(buf.slice(0, 16));
    if (head.includes('#EXTM3U')) return 'hls';
    if (buf[0] === 0x47) return 'ts';
  } catch {} finally { clearTimeout(timer); ctrl.abort(); }
  return 'file';
}

/**
 * Lance la lecture d'un flux (id d'entrée).
 * options.zap(sens) : chaîne suivante (+1) ou précédente (−1) pendant un direct ; rend { entryId, title } ou null.
 * options.media : { key, kind, title, season, episode } d'un film ou d'un épisode (reprise là où on s'était arrêté).
 */
export async function play(entryId, title, options = {}) {
  const seq = ++playSeq;
  await lireTampon();
  if (seq !== playSeq) return;
  cleanup();
  zapper = options.zap || null;
  media = options.media && options.media.kind !== 'live' ? options.media : null;
  for (const id of ['zap-prev', 'zap-next']) document.getElementById(id).hidden = !zapper;
  showError('');
  document.getElementById('player-restart').hidden = true;
  document.getElementById('player-origin').textContent = '';
  el().hidden = false;
  document.getElementById('player-title').textContent = title || '';
  majBoutonCast();
  // TV connectée : tout ce qu'on lance (fiche, chaîne + / −) part sur la TV.
  if (castTv) { await castEntry(entryId, title, 0, seq); return; }
  let info;
  try {
    const q = media ? `?key=${encodeURIComponent(media.key)}${media.season != null ? `&s=${media.season}&e=${media.episode}` : ''}` : '';
    info = await api(`/api/play/${entryId}${q}`, { background: true });
  } catch (err) {
    if (seq === playSeq) showError(err.message);
    return;
  }
  if (seq !== playSeq) return;   // chaîne changée ou lecteur fermé entre-temps
  current = { entryId, info };
  let type = info.type;
  if (type === 'auto') type = await detectType(info.url);
  if (seq !== playSeq) return;
  const FORMAT = { hls: 'HLS (m3u8)', ts: 'MPEG-TS', file: 'Fichier vidéo' };
  document.getElementById('player-origin').textContent = [info.source, (FORMAT[type] || type) + (info.audioAac ? ' (son converti en AAC)' : ''), info.origin].filter(Boolean).join(' · ');
  const v = video();
  lastProgress = 0; lastTime = -1;
  if (!v.dataset.watched) { v.dataset.watched = '1'; watchProgress(v); }
  let started = false;
  if (type === 'hls') started = playHls(info.url);
  else if (type === 'ts') started = playTs(info.url);
  if (!started) v.src = info.url;
  v.onerror = () => {
    if (Date.now() - lastProgress <= 4000) return;
    // Film refusé par le navigateur (souvent à cause du son) : un essai avec le son converti en AAC.
    if (type === 'file' && !info.converted && !info.triedAac) { info.triedAac = true; playConverted(entryId, 0); return; }
    showError('Lecture impossible dans ce navigateur. Essayez un autre flux depuis la fiche.', 'flux');
  };
  if (type === 'file') {
    if (info.converted || info.transcode) showSeek(info);
    else watchSilence(v, entryId);
  }
  // Direct sans image 15 s après la mémoire tampon : la chaîne n'envoie rien d'exploitable (souvent côté fournisseur).
  if (type !== 'file') {
    imageTimer = setTimeout(() => {
      if (current?.entryId === entryId && !v.videoWidth) {
        showError('Cette chaîne n\'envoie pas d\'image pour le moment (souci chez le fournisseur). Essayez une autre version depuis la fiche.');
      }
    }, (BUFFER_SEC + 15) * 1000);
  }

  if (info.jellyfin) {
    if (info.resumeSec > 30) {
      if (!info.transcode) v.addEventListener('loadedmetadata', () => { v.currentTime = info.resumeSec; }, { once: true });
      showRestart(info);
      toast(`Reprise à ${fmtTime(info.resumeSec)} (synchronisée avec Jellyfin)`);
    }
  } else if (info.resumeSec > 30 && type === 'file') {
    // Reprise là où on s'était arrêté (portail MAG, listes M3U…).
    v.addEventListener('loadedmetadata', () => { v.currentTime = info.resumeSec; }, { once: true });
    showRestart(info);
    toast(`Reprise à ${fmtTime(info.resumeSec)}`);
  }
  if (info.jellyfin || media) progressTimer = setInterval(() => report(), 15000);
  // Portail MAG : signal « en lecture » chaque minute, jamais en pause (l'émulateur s'arrête après 30 min sans activité).
  if (info.mag) {
    magTimer = setInterval(() => {
      if (current?.entryId === entryId && !v.paused && !v.ended) api('/api/mag/lecture', { method: 'POST', background: true }).catch(() => {});
    }, 60000);
  }
  if (type === 'hls' || type === 'ts') playWhenBuffered(v, entryId);
  else v.play().catch(() => {});
}

/**
 * Film qui défile sans son : le navigateur ne sait pas lire la piste audio (AC3, E-AC3, DTS…).
 * Chrome et Edge comptent les octets audio décodés, Firefox dit s'il y a du son : s'il n'y a rien
 * après 3 s d'image, on relance au même endroit avec le son converti en AAC par le serveur.
 */
function watchSilence(v, entryId) {
  const check = () => {
    if (current?.entryId !== entryId || current.info.converted) return;
    if (v.currentTime < 3 || v.paused) { silenceTimer = setTimeout(check, 1000); return; }
    const silent = v.webkitAudioDecodedByteCount === 0 || v.mozHasAudio === false;
    if (silent) playConverted(entryId, (current.info.offsetSec || 0) + v.currentTime);
  };
  silenceTimer = setTimeout(check, 1000);
}

async function playConverted(entryId, fromSec) {
  const v = video();
  const known = current?.info?.durationSec || (Number.isFinite(v.duration) ? Math.floor(v.duration) : 0);
  let info;
  try {
    info = await api(`/api/play/${entryId}?aac=1&t=${Math.floor(fromSec)}`, { background: true });
  } catch (err) { showError(err.message); return; }
  if (current?.entryId !== entryId) return;
  if (!info.transcode && !info.converted) return;
  if (!info.durationSec && known) info.durationSec = known;
  const jellyfin = current.info.jellyfin;
  current.info = { ...current.info, ...info, jellyfin, converted: true };
  v.src = info.url;
  v.play().catch(() => {});
  showSeek(current.info);
  const o = document.getElementById('player-origin');
  if (!o.textContent.includes('son converti')) o.textContent = o.textContent.replace('Fichier vidéo', 'Fichier vidéo (son converti en AAC)');
  if (!fromSec) return;
  toast('Son du film converti en AAC pour ce navigateur');
}

// Film converti à la volée : le navigateur ne connaît ni la durée ni les positions, on les gère ici.
function showSeek(info) {
  const bar = document.getElementById('player-seek');
  const range = document.getElementById('seek-range');
  const v = video();
  if (!info.durationSec) { bar.hidden = true; return; }
  bar.hidden = false;
  range.max = String(info.durationSec);
  document.getElementById('seek-dur').textContent = clock(info.durationSec);
  let dragging = false;
  const pos = () => (current?.info?.offsetSec || 0) + v.currentTime;
  v.ontimeupdate = () => {
    if (dragging || !current?.info?.converted) return;
    range.value = String(Math.floor(pos()));
    document.getElementById('seek-pos').textContent = clock(pos());
  };
  range.oninput = () => { dragging = true; document.getElementById('seek-pos').textContent = clock(Number(range.value)); };
  range.onchange = () => { dragging = false; playConverted(current.entryId, Number(range.value)); };
}

function clock(sec) {
  sec = Math.max(0, Math.floor(sec));
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
  return (h ? `${h}:${String(m).padStart(2, '0')}` : String(m)) + ':' + String(s).padStart(2, '0');
}

function fmtTime(sec) {
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = Math.floor(sec % 60);
  return h ? `${h} h ${String(m).padStart(2, '0')}` : `${m} min ${String(s).padStart(2, '0')}`;
}

// Bouton « Reprendre au début » dans la barre du lecteur.
function showRestart(info) {
  const btn = document.getElementById('player-restart');
  btn.hidden = false;
  btn.onclick = () => {
    btn.hidden = true;
    const v = video();
    if (info.restartUrl) { current.info.offsetSec = 0; v.src = info.restartUrl; v.play().catch(() => {}); }
    else if (current?.info?.converted) playConverted(current.entryId, 0);
    else v.currentTime = 0;
  };
}

async function report() {
  if (!current || castCourant) return;
  const v = video();
  const duration = current.info.durationSec || (Number.isFinite(v.duration) ? v.duration : 0);
  if (!v.currentTime) return;
  const position = (current.info.offsetSec || 0) + v.currentTime;
  // Reprise de lecture, toutes sources (rangée « Continuer à regarder »).
  if (media) {
    await api('/api/progress', { method: 'POST', background: true, body: { key: media.key, entryId: Number(current.entryId), season: media.season, episode: media.episode,
      positionSec: Math.floor(position), durationSec: duration ? Math.floor(duration) : undefined } }).catch(() => {});
  }
  if (!current.info.jellyfin || !duration) return;
  try {
    await api('/api/jellyfin/progress', { method: 'POST', body: { entryId: current.entryId, positionSec: Math.floor(position), durationSec: Math.floor(duration) } });
  } catch {}
}

/**
 * Chaîne + / chaîne − : on passe directement à la chaîne voisine de la liste d'où l'on vient.
 * Toujours possible, même si la chaîne en cours ne charge pas ou que le serveur tarde :
 * chaque appui avance d'une chaîne, la lecture précédente encore en attente est abandonnée.
 */
export async function zap(sens) {
  if (!zapper || el().hidden) return;
  const z = zapper;
  const seq = ++playSeq;
  cleanup();
  try {
    const next = await z(sens, (title) => {
      if (seq !== playSeq) return;
      document.getElementById('player-title').textContent = title;
      document.getElementById('player-origin').textContent = '';
      showError('Chargement de la chaîne…');
    });
    if (seq !== playSeq || el().hidden) return;
    if (next) await play(next.entryId, next.title, { zap: z });
    else showError('Aucun flux pour cette chaîne. Faites chaîne + ou chaîne −.');
  } catch (err) {
    if (seq === playSeq) showError(`${err.message} Faites chaîne + ou chaîne −.`);
  }
}

export async function close() {
  await report();
  // Lecteur fermé : la TV arrête la vidéo (elle reste connectée pour la prochaine lecture).
  if (castCourant) { castCmd('stop-media'); api('/api/cast/stop', { method: 'POST', background: true }).catch(() => {}); }
  playSeq++;
  cleanup();
  current = null;
  media = null;
  zapper = null;
  el().hidden = true;
  window.dispatchEvent(new Event('player-closed'));
}

export function initPlayer() {
  initCast();
  document.getElementById('player-close').addEventListener('click', close);
  document.getElementById('zap-prev').addEventListener('click', () => zap(-1));
  document.getElementById('zap-next').addEventListener('click', () => zap(1));
  document.addEventListener('keydown', (e) => {
    if (el().hidden) return;
    if (e.key === 'Escape') close();
    // Télécommande ou clavier : touches chaîne +/−, page haut/bas, + et −.
    else if (zapper && ['ChannelUp', 'PageUp', '+'].includes(e.key)) { e.preventDefault(); zap(1); }
    else if (zapper && ['ChannelDown', 'PageDown', '-'].includes(e.key)) { e.preventDefault(); zap(-1); }
  });
  video().addEventListener('ended', () => { report(); proposerSuivant(); });
  video().addEventListener('pause', () => { if (!video().ended) report(); });
  document.getElementById('next-cancel').addEventListener('click', () => { clearInterval(nextTimer); document.getElementById('player-next').hidden = true; });
}

/**
 * Fin d'un épisode : l'épisode suivant (saison suivante comprise) se lance après 10 s, sauf si on annule.
 */
async function proposerSuivant() {
  if (!media || media.kind !== 'series' || media.season == null || castCourant) return;
  const m = media, seq = playSeq;
  let r;
  try { r = await api(`/api/next?key=${encodeURIComponent(m.key)}&s=${m.season}&e=${m.episode}`, { background: true }); } catch { return; }
  if (seq !== playSeq || el().hidden || !r.next) return;
  const n = r.next;
  const box = document.getElementById('player-next');
  const titre = `${m.title} – S${n.season}E${n.episode}`;
  const lancer = () => play(n.entryId, titre, { media: { ...m, season: n.season, episode: n.episode } });
  let reste = 10;
  const maj = () => { document.getElementById('next-label').textContent = `Épisode suivant : S${n.season}E${n.episode} · ${n.title} — dans ${reste} s`; };
  maj();
  box.hidden = false;
  document.getElementById('next-go').onclick = lancer;
  clearInterval(nextTimer);
  nextTimer = setInterval(() => {
    if (seq !== playSeq || el().hidden) { clearInterval(nextTimer); return; }
    reste--;
    if (reste <= 0) { clearInterval(nextTimer); lancer(); } else maj();
  }, 1000);
}

// ---------------------------------------------------------------------------
// Cast vers la TV (Chromecast intégré), par l'appli Android
// ---------------------------------------------------------------------------
// L'appli Android (VideoflixAndroid) choisit la TV et lui envoie l'adresse ; le serveur prépare un flux que la TV
// sait lire (son AAC, directs en HLS). Le navigateur d'un ordinateur n'a pas ce pont : le bouton reste caché.
const pont = () => window.VideoflixAndroid;
let castTv = null;        // { nom } : TV connectée
let castCourant = null;   // { entryId, title, info, pos, enPause }
let castMag = null;

function castDispo() {
  try { return !!pont()?.castDispo?.(); } catch { return false; }
}

function castCmd(cmd) {
  try { pont()?.castCommande?.(cmd); } catch {}
}

function majBoutonCast() {
  const b = document.getElementById('player-cast');
  b.hidden = !castDispo();
  b.classList.toggle('on', !!castTv);
  document.getElementById('player-cast-label').textContent = castTv ? 'Sur la TV' : 'TV';
}

/** Position actuelle (secondes) de ce qui joue, sur le téléphone ou sur la TV. */
function positionActuelle() {
  if (castCourant) return (castCourant.info.offsetSec || 0) + (castCourant.pos || 0);
  const v = video();
  if (!current?.info || current.info.type === 'hls' || current.info.type === 'ts') return 0;
  return (current.info.offsetSec || 0) + v.currentTime;
}

async function castEntry(entryId, title, fromSec, seq = ++playSeq) {
  const ancien = castCourant;
  cleanup();
  el().classList.add('casting');
  document.getElementById('player-cast-panel').hidden = false;
  document.getElementById('cast-where').textContent = `Sur la TV « ${castTv?.nom || 'TV'} »`;
  document.getElementById('cast-state').textContent = 'Préparation du flux pour la TV…';
  document.getElementById('player-origin').textContent = '';
  showError('');
  const d = ancien?.entryId === entryId && ancien.info.durationSec ? `&d=${ancien.info.durationSec}` : '';
  let info;
  try {
    info = await api(`/api/cast/${entryId}?t=${Math.floor(fromSec)}${d}`, { background: true });
  } catch (err) {
    if (seq === playSeq) { document.getElementById('cast-state').textContent = ''; showError(err.message); }
    return;
  }
  if (seq !== playSeq || !castTv) return;
  castCourant = { entryId, title, info, pos: 0, enPause: false };
  current = { entryId, info: { ...info, type: info.live ? 'hls' : 'file' } };
  document.getElementById('player-origin').textContent = [info.source, info.live ? 'Direct converti pour la TV (son AAC)' : 'Film (son AAC)'].filter(Boolean).join(' · ');
  document.getElementById('cast-state').textContent = 'Envoi à la TV…';
  pont().castCharger(JSON.stringify({ path: info.url, contentType: info.contentType, live: !!info.live, title: title || info.title || '', startSec: info.startSec || 0, durationSec: info.durationSec || 0 }));
  for (const id of ['cast-back', 'cast-fwd']) document.getElementById(id).hidden = !!info.live;
  castSeek(info);
  // Portail MAG : signal « en lecture » chaque minute tant que la TV joue (arrêt automatique de l'émulateur).
  clearInterval(castMag);
  if (info.mag) castMag = setInterval(() => {
    if (castCourant?.entryId === entryId && !castCourant.enPause) api('/api/mag/lecture', { method: 'POST', background: true }).catch(() => {});
  }, 60000);
}

/** Aller à une position (secondes depuis le début du film). */
function castAller(sec) {
  const c = castCourant;
  if (!c || c.info.live) return;
  const dur = c.info.durationSec || Infinity;
  sec = Math.max(0, Math.min(sec, dur - 5));
  // Film converti à la volée : la TV ne peut pas s'y déplacer, on relance au bon endroit.
  if (c.info.seekable) castCmd(`seek:${Math.floor(sec)}`);
  else castEntry(c.entryId, c.title, sec);
}

function castSeek(info) {
  const bar = document.getElementById('player-seek');
  const range = document.getElementById('seek-range');
  if (info.live || !info.durationSec) { bar.hidden = true; return; }
  bar.hidden = false;
  range.max = String(info.durationSec);
  range.value = String(info.offsetSec || 0);
  document.getElementById('seek-pos').textContent = clock(info.offsetSec || 0);
  document.getElementById('seek-dur').textContent = clock(info.durationSec);
  range.oninput = () => { range.dataset.drag = '1'; document.getElementById('seek-pos').textContent = clock(Number(range.value)); };
  range.onchange = () => { delete range.dataset.drag; castAller(Number(range.value)); };
}

/** Messages de l'appli Android : connexion à la TV, état de la lecture sur la TV. */
function surCast(m) {
  if (m.type === 'session') {
    const avant = castTv;
    castTv = m.connecte ? { nom: m.nom || 'TV' } : null;
    majBoutonCast();
    if (el().hidden) return;
    if (castTv && !avant && current?.entryId && !castCourant) {
      // TV choisie pendant une lecture : elle reprend sur la TV au même endroit.
      const pos = positionActuelle();
      const title = document.getElementById('player-title').textContent;
      castEntry(current.entryId, title, pos);
    } else if (!castTv && castCourant) {
      // Cast arrêté : la lecture revient sur le téléphone.
      const { entryId, title } = castCourant;
      api('/api/cast/stop', { method: 'POST', background: true }).catch(() => {});
      clearInterval(castMag);
      play(entryId, title, { zap: zapper });
      toast('Cast arrêté : lecture sur le téléphone');
    }
    return;
  }
  if (m.type === 'media' && castCourant) {
    const c = castCourant;
    const st = document.getElementById('cast-state');
    if (m.erreur) { st.textContent = ''; showError(m.erreur); return; }
    if (typeof m.pos === 'number') c.pos = m.pos;
    c.enPause = m.etat === 'PAUSED';
    document.getElementById('cast-pause').textContent = c.enPause ? 'Lecture' : 'Pause';
    const lib = { PLAYING: 'Lecture en cours', PAUSED: 'En pause', BUFFERING: 'Chargement sur la TV…', LOADING: 'Chargement sur la TV…', IDLE: '' };
    if (m.etat in lib) st.textContent = lib[m.etat];
    if (m.etat === 'PLAYING') showError('');
    const range = document.getElementById('seek-range');
    if (!c.info.live && !range.dataset.drag && !document.getElementById('player-seek').hidden) {
      const p = (c.info.offsetSec || 0) + c.pos;
      range.value = String(Math.floor(p));
      document.getElementById('seek-pos').textContent = clock(p);
    }
  }
}

function initCast() {
  window.vfxCast = (m) => { try { surCast(typeof m === 'string' ? JSON.parse(m) : m); } catch (err) { console.warn('cast', err); } };
  try { const e = pont()?.castEtat?.(); if (e) surCast({ type: 'session', ...JSON.parse(e) }); } catch {}
  document.getElementById('player-cast').addEventListener('click', () => { try { pont().castChoisir(); } catch {} });
  document.getElementById('cast-pause').addEventListener('click', () => castCmd(castCourant?.enPause ? 'lecture' : 'pause'));
  document.getElementById('cast-back').addEventListener('click', () => castAller(positionActuelle() - 30));
  document.getElementById('cast-fwd').addEventListener('click', () => castAller(positionActuelle() + 30));
  document.getElementById('cast-end').addEventListener('click', () => castCmd('fin'));
}
