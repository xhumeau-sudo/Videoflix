// Vidéoflix sur une TV (appli Android TV) : tout se pilote à la télécommande.
// Flèches = déplacement vers l'élément le plus proche dans cette direction, OK = clic, focus bien visible.
// Dans le lecteur : gauche / droite = −10 s / +10 s, OK ou lecture/pause = pause, haut = boutons du lecteur.
// Active dans l'appli TV (« VideoflixTV » dans l'agent) ; pour essayer sur un ordinateur : adresse avec ?tv=1.
const actif = /VideoflixTV/.test(navigator.userAgent) || new URLSearchParams(location.search).has('tv');

const FOCUSABLES = 'a[href], button:not([disabled]), select:not([disabled]), input:not([disabled]):not([type=hidden]), textarea, [tabindex]:not([tabindex="-1"])';
const DIRS = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] };

function visible(el) {
  if (el.closest('[hidden]')) return false;
  const r = el.getBoundingClientRect();
  if (!r.width || !r.height) return false;
  const st = getComputedStyle(el);
  return st.visibility !== 'hidden' && st.display !== 'none';
}

/** Zone où l'on se déplace : la fenêtre ouverte, sinon le lecteur, sinon la page. */
function zone() {
  return document.querySelector('dialog[open]') || (document.getElementById('player')?.hidden === false ? document.getElementById('player') : document.body);
}

function candidats() {
  const z = zone();
  return [...z.querySelectorAll(FOCUSABLES)].filter((el) => !(z === document.body && el.closest('#player, dialog')) && visible(el));
}

const centre = (r) => ({ x: r.left + r.width / 2, y: r.top + r.height / 2 });

/** Élément le plus proche dans la direction (dx, dy) : la distance dans l'axe compte moins que l'écart sur le côté. */
export function voisin(depuis, dx, dy, liste) {
  const a = depuis.getBoundingClientRect();
  const ca = centre(a);
  let best = null, bestScore = Infinity;
  for (const el of liste) {
    if (el === depuis) continue;
    const b = el.getBoundingClientRect();
    const cb = centre(b);
    // Strictement de ce côté (bords comparés, pour les éléments alignés en grille).
    if (dx > 0 && b.left < a.right - 1) continue;
    if (dx < 0 && b.right > a.left + 1) continue;
    if (dy > 0 && b.top < a.bottom - 1) continue;
    if (dy < 0 && b.bottom > a.top + 1) continue;
    const axe = dx ? Math.abs(cb.x - ca.x) : Math.abs(cb.y - ca.y);
    // Écart sur le côté : nul si les éléments se chevauchent dans l'autre axe.
    const cote = dx ? Math.max(0, Math.max(a.top, b.top) - Math.min(a.bottom, b.bottom)) : Math.max(0, Math.max(a.left, b.left) - Math.min(a.right, b.right));
    const score = axe + cote * 3 + (dx ? Math.abs(cb.y - ca.y) : Math.abs(cb.x - ca.x)) * 0.3;
    if (score < bestScore) { bestScore = score; best = el; }
  }
  return best;
}

function aller(el) {
  if (!el) return false;
  el.focus({ preventScroll: true });
  el.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'smooth' });
  return true;
}

function premier() {
  const l = candidats();
  // Page : d'abord le contenu (fiche, liste), pas l'en-tête.
  if (zone() === document.body) {
    const vue = document.getElementById('view');
    const dedans = l.filter((el) => vue?.contains(el));
    const lire = dedans.find((el) => el.matches('[data-play]'));
    if (lire) return lire;
    const vu = dedans.find((el) => { const r = el.getBoundingClientRect(); return r.top >= 0 && r.bottom <= innerHeight; });
    if (vu) return vu;
  }
  // Le premier élément visible à l'écran (sinon le premier de la page).
  return l.find((el) => { const r = el.getBoundingClientRect(); return r.top >= 0 && r.bottom <= innerHeight; }) || l[0];
}

function lecteurOuvert() { return document.getElementById('player')?.hidden === false; }

function surTouche(e) {
  const v = document.getElementById('video');
  const act = document.activeElement;
  // Lecteur : la vidéo a la main tant qu'on n'est pas monté dans les boutons.
  if (lecteurOuvert() && v && (!act || act === document.body || act === v)) {
    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
      e.preventDefault();
      if (Number.isFinite(v.duration)) v.currentTime = Math.max(0, v.currentTime + (e.key === 'ArrowLeft' ? -10 : 10));
      return;
    }
    if (e.key === 'Enter' || e.key === ' ' || e.key === 'MediaPlayPause') {
      e.preventDefault();
      if (v.paused) v.play().catch(() => {}); else v.pause();
      return;
    }
    if (e.key === 'ArrowUp') {
      e.preventDefault();
      aller([...document.querySelectorAll('#player .player-bar button, #player-next button')].filter(visible).pop());
      return;
    }
  }
  if (e.key === 'MediaPlayPause' && v && lecteurOuvert()) { e.preventDefault(); if (v.paused) v.play().catch(() => {}); else v.pause(); return; }
  if (e.key === 'MediaPlay' && v) { v.play().catch(() => {}); return; }
  if (e.key === 'MediaPause' && v) { v.pause(); return; }
  const d = DIRS[e.key];
  if (!d) return;
  // Champ de saisie : gauche / droite déplacent le curseur tant qu'il n'est pas au bord.
  if (act && /^(INPUT|TEXTAREA)$/.test(act.tagName) && d[0] && act.selectionStart != null) {
    const bord = d[0] < 0 ? act.selectionStart === 0 : act.selectionEnd === act.value.length;
    if (!bord) return;
  }
  e.preventDefault();
  e.stopPropagation();
  const liste = candidats();
  if (!act || act === document.body || !liste.includes(act)) {
    // Dans le lecteur, vers le bas depuis les boutons : retour à la vidéo (flèches = avance / recul).
    aller(premier());
    return;
  }
  const next = voisin(act, d[0], d[1], liste);
  if (next) aller(next);
  else if (lecteurOuvert() && d[1] > 0) { act.blur(); v?.focus?.(); }
}

if (actif) {
  document.documentElement.classList.add('tv');
  document.addEventListener('keydown', surTouche, true);
  // Nouvelle page : le focus revient sur un élément visible (sinon la télécommande « ne fait plus rien »).
  const vue = document.getElementById('view');
  if (vue) new MutationObserver(() => {
    // Focus perdu, ou laissé à la page elle-même (l'appli met le focus sur la zone principale) : premier élément utile.
    const perdu = () => { const act = document.activeElement; return !act || act === document.body || !document.contains(act) || !candidats().includes(act); };
    if (perdu()) setTimeout(() => { if (perdu() && !lecteurOuvert()) aller(premier()); }, 80);
  }).observe(vue, { childList: true });
  // Lecteur ouvert : la vidéo prend le focus (flèches = avance / recul, OK = pause).
  const lecteur = document.getElementById('player');
  if (lecteur) new MutationObserver(() => {
    if (!lecteur.hidden) { document.activeElement?.blur?.(); }
    else setTimeout(() => aller(premier()), 50);
  }).observe(lecteur, { attributes: true, attributeFilter: ['hidden'] });
}
