import { api, toast } from './api.js';

// Lecteur unique : HLS (hls.js), MPEG-TS (mpegts.js) ou fichier direct.
const el = () => document.getElementById('player');
const video = () => document.getElementById('video');
// Mémoire tampon des directs : la lecture démarre quand 10 s d'avance sont chargées.
const BUFFER_SEC = 10;
let hls = null, ts = null, progressTimer = null, imageTimer = null, bufferTimer = null, current = null;

function cleanup() {
  clearInterval(progressTimer);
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

// Attend BUFFER_SEC d'avance (30 s au plus) avant de lancer un direct.
function playWhenBuffered(v, entryId) {
  const status = document.getElementById('player-error');
  const started = Date.now();
  const tick = () => {
    if (current?.entryId !== entryId) return;
    const ahead = bufferedAhead(v);
    if (ahead >= BUFFER_SEC || (Date.now() - started > 30000 && ahead > 0)) {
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
    hls = new Hls({ enableWorker: true, lowLatencyMode: false, liveSyncDuration: BUFFER_SEC + 4, maxBufferLength: 30,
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

/** Lance la lecture d'un flux (id d'entrée). */
export async function play(entryId, title) {
  cleanup();
  showError('');
  document.getElementById('player-restart').hidden = true;
  document.getElementById('player-origin').textContent = '';
  el().hidden = false;
  document.getElementById('player-title').textContent = title || '';
  let info;
  try {
    info = await api(`/api/play/${entryId}`, { background: true });
  } catch (err) {
    showError(err.message);
    return;
  }
  current = { entryId, info };
  let type = info.type;
  if (type === 'auto') type = await detectType(info.url);
  const FORMAT = { hls: 'HLS (m3u8)', ts: 'MPEG-TS', file: 'Fichier vidéo' };
  document.getElementById('player-origin').textContent = [info.source, (FORMAT[type] || type) + (info.audioAac ? ' (son converti en AAC)' : ''), info.origin].filter(Boolean).join(' · ');
  const v = video();
  lastProgress = 0; lastTime = -1;
  if (!v.dataset.watched) { v.dataset.watched = '1'; watchProgress(v); }
  let started = false;
  if (type === 'hls') started = playHls(info.url);
  else if (type === 'ts') started = playTs(info.url);
  if (!started) v.src = info.url;
  v.onerror = () => { if (Date.now() - lastProgress > 4000) showError('Lecture impossible dans ce navigateur. Essayez un autre flux depuis la fiche.', 'flux'); };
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
    progressTimer = setInterval(() => report(), 15000);
  }
  if (type === 'hls' || type === 'ts') playWhenBuffered(v, entryId);
  else v.play().catch(() => {});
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
    else v.currentTime = 0;
  };
}

async function report() {
  if (!current?.info?.jellyfin) return;
  const v = video();
  const duration = current.info.durationSec || (Number.isFinite(v.duration) ? v.duration : 0);
  if (!duration || !v.currentTime) return;
  const position = (current.info.offsetSec || 0) + v.currentTime;
  try {
    await api('/api/jellyfin/progress', { method: 'POST', body: { entryId: current.entryId, positionSec: Math.floor(position), durationSec: Math.floor(duration) } });
  } catch {}
}

export async function close() {
  await report();
  cleanup();
  current = null;
  el().hidden = true;
  window.dispatchEvent(new Event('player-closed'));
}

export function initPlayer() {
  document.getElementById('player-close').addEventListener('click', close);
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !el().hidden) close(); });
  video().addEventListener('ended', () => report());
}
