// Appels au serveur Vidéoflix.
// Clics rapides (16/12) : une nouvelle page annule les lectures encore en route pour la page d'avant,
// le serveur du NAS ne calcule plus des listes que personne ne verra.
let nav = new AbortController();
export function newNavigation() { nav.abort(); nav = new AbortController(); }
export const isAbort = (err) => err?.name === 'AbortError';

export async function api(path, { method = 'GET', body, raw, type, background = false } = {}) {
  const init = { method, headers: {} };
  if (method === 'GET' && !background) init.signal = nav.signal;
  if (raw !== undefined) { init.body = raw; init.headers['Content-Type'] = type || 'text/plain; charset=utf-8'; }
  else if (body !== undefined) { init.body = JSON.stringify(body); init.headers['Content-Type'] = 'application/json'; }
  const r = await fetch(path, init);
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data.error || `Erreur ${r.status}`);
  return data;
}

export const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

export function toast(msg, error = false) {
  const t = document.getElementById('toast');
  // Fenêtre ouverte (showModal) : le message doit être dans la fenêtre, sinon il reste caché derrière.
  const host = document.querySelector('dialog[open]') || document.body;
  if (t.parentNode !== host) host.appendChild(t);
  t.textContent = msg;
  t.className = `show${error ? ' error' : ''}`;
  clearTimeout(toast._t);
  toast._t = setTimeout(() => { t.className = ''; }, error ? 6000 : 3500);
}

export function fmtDate(iso) {
  if (!iso) return 'jamais';
  return new Date(iso).toLocaleString('fr-FR', { dateStyle: 'medium', timeStyle: 'short' });
}
