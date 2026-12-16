import { api, toast } from './api.js';

// Lecteur unique : HLS (hls.js), MPEG-TS (mpegts.js) ou fichier direct.
const el = () => document.getElementById('player');
const video = () => document.getElementById('video');
let hls = null, ts = null, progressTimer = null, imageTimer = null, current = null;

function cleanup() {
  clearInterval(progressTimer);
  clearTimeout(imageTimer);
  if (hls) { hls.destroy(); hls = null; }
  if (ts) { try { ts.destroy(); } catch {} ts = null; }
  const v = video();
  v.pause();
  v.removeAttribute('src');
  v.load();
}

function showError(msg) {
  const p = document.getElementById('player-error');
  p.textContent = msg;
  p.hidden = !msg;
}

function playHls(url) {
  const v = video();
  if (window.Hls && Hls.isSupported()) {
    hls = new Hls({ enableWorker: true, lowLatencyMode: false });
    hls.on(Hls.Events.ERROR, (_e, d) => { if (d.fatal) showError('Ce flux ne répond pas. Essayez un autre flux depuis la fiche.'); });
    hls.loadSource(url);
    hls.attachMedia(v);
  } else if (v.canPlayType('application/vnd.apple.mpegurl')) {
    v.src = url;
  } else return false;
  return true;
}

function playTs(url) {
  if (!window.mpegts || !mpegts.isSupported()) return false;
  ts = mpegts.createPlayer({ type: 'mpegts', isLive: true, url }, { enableStashBuffer: true, liveBufferLatencyChasing: true });
  ts.on(mpegts.Events.ERROR, () => showError('Ce flux ne répond pas. Essayez un autre flux depuis la fiche.'));
  ts.attachMediaElement(video());
  ts.load();
  ts.play();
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
    info = await api(`/api/play/${entryId}`);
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
  let started = false;
  if (type === 'hls') started = playHls(info.url);
  else if (type === 'ts') started = playTs(info.url);
  if (!started) v.src = info.url;
  v.onerror = () => showError('Lecture impossible dans ce navigateur. Essayez un autre flux depuis la fiche.');
  // Direct sans image au bout de 15 s : la chaîne n'envoie rien d'exploitable (souvent côté fournisseur).
  if (type !== 'file') {
    imageTimer = setTimeout(() => {
      if (current?.entryId === entryId && !v.videoWidth) {
        showError('Cette chaîne n\'envoie pas d\'image pour le moment (souci chez le fournisseur). Essayez une autre version depuis la fiche.');
      }
    }, 15000);
  }

  if (info.jellyfin) {
    if (info.resumeSec > 30) {
      if (!info.transcode) v.addEventListener('loadedmetadata', () => { v.currentTime = info.resumeSec; }, { once: true });
      showRestart(info);
      toast(`Reprise à ${fmtTime(info.resumeSec)} (synchronisée avec Jellyfin)`);
    }
    progressTimer = setInterval(() => report(), 15000);
  }
  v.play().catch(() => {});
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
