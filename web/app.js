import { api, esc, toast, fmtDate, newNavigation, isAbort } from './api.js';
import { play, initPlayer, reglerTampon } from './player.js';

const view = document.getElementById('view');
const searchInput = document.getElementById('search-input');
const dialog = document.getElementById('dialog');
const TAB_KIND = { live: 'live', series: 'series', movies: 'movie' };
const KIND_TAB = { live: 'live', series: 'series', movie: 'movies' };
const KIND_LABEL = { live: 'TV en direct', series: 'Séries', movie: 'Films' };
const TYPE_LABEL = { 'm3u-file': 'Fichier importé', 'm3u-url': 'Adresse M3U/M3U8', jellyfin: 'Bibliothèque Jellyfin (NAS)', mag: 'Portail MAG', archive: 'Archive.org', blender: 'Films libres Blender' };

// ---------------------------------------------------------------------------
// Routeur
// ---------------------------------------------------------------------------
function parseHash() {
  const h = location.hash.replace(/^#\/?/, '');
  const [path, qs] = h.split('?');
  return { parts: path.split('/').map(decodeURIComponent), query: new URLSearchParams(qs || '') };
}

async function render() {
  const { parts, query } = parseHash();
  const [page, a, b] = parts;
  if (page !== 'search') searchInput.value = '';
  newNavigation();
  document.querySelectorAll('[data-tab]').forEach((n) => n.classList.toggle('active', n.dataset.tab === page || (page === 'cat' && KIND_TAB[a] === n.dataset.tab)));
  try {
    if (TAB_KIND[page]) await renderTab(TAB_KIND[page], query);
    else if (page === 'cat') await renderCategory(a, b, query);
    else if (page === 'item') await renderItem(a);
    else if (page === 'search') await renderSearch(query.get('q') || '');
    else if (page === 'sources') await renderSources();
    else if (page === 'settings') await renderSettings();
    else { location.hash = '#/live'; return; }
  } catch (err) {
    if (isAbort(err)) return;   // page quittée avant la réponse
    view.innerHTML = `<p class="empty">${esc(err.message)}</p>`;
  }
}
// « Afficher plus » : on reste à sa place dans la liste (demande de Xavier, 16/12) ; ailleurs, retour en haut.
let keepScroll = null;
document.addEventListener('click', (e) => { if (e.target.closest?.('a.more-btn')) keepScroll = window.scrollY; });
window.addEventListener('hashchange', async () => {
  const y = keepScroll;
  keepScroll = null;
  if (y == null) window.scrollTo(0, 0);
  const done = render();
  // Pendant la frappe dans la recherche, le focus reste au champ (sinon le clavier du téléphone se ferme à chaque lettre).
  if (document.activeElement !== searchInput) view.focus({ preventScroll: true });
  if (y != null) { await done; window.scrollTo(0, y); }
});

function setQuery(params) {
  const { parts, query } = parseHash();
  for (const [k, v] of Object.entries(params)) { if (v) query.set(k, v); else query.delete(k); }
  const qs = query.toString();
  location.hash = `#/${parts.map(encodeURIComponent).join('/')}${qs ? `?${qs}` : ''}`;
}

// ---------------------------------------------------------------------------
// Chaîne + / chaîne − : la liste des chaînes affichée au moment du choix sert à zapper.
// ---------------------------------------------------------------------------
document.addEventListener('click', (e) => {
  const a = e.target.closest?.('a.card.live');
  if (!a) return;
  const list = [...a.closest('.grid').querySelectorAll('a.card.live')].map((c) => ({
    key: decodeURIComponent(c.getAttribute('href').replace('#/item/', '')), title: c.dataset.title,
  }));
  try { sessionStorage.setItem('vfx:zap', JSON.stringify(list)); } catch {}
}, true);

/** Fonction de zapping pour le lecteur, ou undefined si la chaîne n'est pas dans une liste. */
function zapperFor(key) {
  let list = [];
  try { list = JSON.parse(sessionStorage.getItem('vfx:zap') || '[]'); } catch {}
  let i = list.findIndex((c) => c.key === key);
  if (i < 0 || list.length < 2) return undefined;
  return async (sens, onTitle) => {
    i = (i + sens + list.length) % list.length;   // on avance même si la chaîne précédente n'a pas chargé
    const c = list[i];
    onTitle(c.title);
    location.replace(`#/item/${encodeURIComponent(c.key)}`);   // la fiche derrière le lecteur suit la chaîne
    const d = await api(`/api/item?key=${encodeURIComponent(c.key)}`, { background: true });
    return d.best ? { entryId: d.best.id, title: d.title } : null;
  };
}

// ---------------------------------------------------------------------------
// Guide des programmes : en cours et à suivre sous les chaînes (petit, tronqué), horaires dans la fiche.
// ---------------------------------------------------------------------------
const hhmm = (sec) => new Date(sec * 1000).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' });
const ligneProg = (p, cls) => p ? `<div class="${cls}" title="${esc(`${hhmm(p.debut)} ${p.titre}`)}"><time>${hhmm(p.debut)}</time> ${esc(p.titre)}</div>` : '';

async function chargerGuide(root) {
  const els = [...root.querySelectorAll('.card-epg[data-guide]:not([data-charge])')];
  for (const el of els) el.dataset.charge = '1';
  // Par paquets de 10 : les lignes apparaissent au fur et à mesure.
  for (let i = 0; i < els.length; i += 10) {
    const lot = els.slice(i, i + 10).filter((el) => el.isConnected);
    if (!lot.length) continue;
    let r;
    try { r = await api('/api/guide', { method: 'POST', body: { keys: lot.map((el) => el.dataset.guide) }, background: true }); } catch { return; }
    const now = Date.now() / 1000;
    for (const el of lot) {
      const progs = (r.guide[el.dataset.guide] || []).filter((p) => p.fin > now);
      const enCours = progs[0] && progs[0].debut <= now ? progs[0] : null;
      const suivant = enCours ? progs[1] : progs[0];
      el.innerHTML = ligneProg(enCours, 'epg-now') + ligneProg(suivant, 'epg-next');
    }
  }
}

async function guideFiche(el, key) {
  let r;
  try { r = await api('/api/guide', { method: 'POST', body: { keys: [key] }, background: true }); } catch { el.remove(); return; }
  if (!el.isConnected) return;
  const now = Date.now() / 1000;
  const progs = (r.guide[key] || []).filter((p) => p.fin > now);
  el.innerHTML = `<h2>Programmes</h2>${progs.length
    ? `<ul class="guide-list">${progs.map((p) => `<li class="${p.debut <= now ? 'en-cours' : ''}"><time>${hhmm(p.debut)}</time><span>${esc(p.titre)}</span>${p.debut <= now ? '<span class="badge ok">en cours</span>' : ''}</li>`).join('')}</ul>`
    : `<p class="muted small">${r.actif ? 'Pas de guide des programmes pour cette chaîne.' : 'Guide des programmes : activez l\'émulateur MAG pour le recevoir.'}</p>`}`;
}

// ---------------------------------------------------------------------------
// Cartes
// ---------------------------------------------------------------------------
function card(c) {
  const img = c.image ? `<img src="${esc(c.image)}" alt="" loading="lazy" onerror="this.replaceWith(Object.assign(document.createElement('span'),{className:'fallback',textContent:this.closest('.card').dataset.title}))">` : `<span class="fallback">${esc(c.title)}</span>`;
  const badges = [c.fav ? '<span class="badge fav" title="Favori">★</span>' : '', c.isNew ? '<span class="badge new">Nouveau</span>' : '', c.nas ? '<span class="badge nas">NAS</span>' : '', c.quality ? `<span class="badge">${esc(c.quality)}</span>` : ''].join('');
  const sub = c.kind === 'live' ? '' : [c.year, c.rating ? `★ ${c.rating}` : '', c.kind === 'series' && c.episodes ? `${c.episodes} ép.` : ''].filter(Boolean).join(' · ');
  return `<a class="card ${c.kind}" href="#/item/${encodeURIComponent(c.key)}" data-title="${esc(c.title)}">
    <div class="art">${img}<div class="badges">${badges}</div>${c.vu ? `<div class="vu"><span style="width:${Math.max(3, Number(c.vu))}%"></span></div>` : ''}</div>
    <div class="card-title">${esc(c.title)}</div>${sub ? `<div class="card-sub">${esc(sub)}</div>` : ''}${c.kind === 'live' ? `<div class="card-epg" data-guide="${esc(c.key)}"></div>` : ''}</a>`;
}

/** Barre de filtres (qualité, catégorie, genre), partagée par les onglets et les pages de catégorie. */
function filterBar(kind, filters, query, { withCategory = true, withSort = false, withQuality = true } = {}) {
  const sel = (name, label, values) => values.length ? `<select data-filter="${name}" aria-label="${label}"><option value="">${label} : toutes</option>${values.map((v) => `<option ${query.get(name) === v ? 'selected' : ''}>${esc(v)}</option>`).join('')}</select>` : '';
  return `<div class="filters">
    ${withQuality ? sel('quality', 'Qualité', filters.qualities) : ''}
    ${withCategory ? sel('category', 'Catégorie', filters.categories) : ''}
    ${kind !== 'live' ? sel('genre', 'Genre', filters.genres) : ''}
    ${withSort ? `<select data-filter="sort" aria-label="Trier par">${[['title', 'Titre'], ['year', 'Année'], ['rating', 'Note']].map(([v, l]) => `<option value="${v}" ${(query.get('sort') || 'title') === v ? 'selected' : ''}>Trier par ${l.toLowerCase()}</option>`).join('')}</select>` : ''}
  </div>`;
}
function bindFilters() {
  view.querySelectorAll('[data-filter]').forEach((s) => s.addEventListener('change', () => setQuery({ [s.dataset.filter]: s.value })));
}

// ---------------------------------------------------------------------------
// Onglets
// ---------------------------------------------------------------------------
// Dernier écran de chaque onglet, affiché tout de suite au retour pendant que le serveur répond.
const tabCache = (url) => { try { return JSON.parse(localStorage.getItem(`vfx:${url}`) || 'null'); } catch { return null; } };
const saveTabCache = (url, data) => { try { localStorage.setItem(`vfx:${url}`, JSON.stringify(data)); } catch {} };

// Navigation par choix obligatoires, dans l'ordre (mémorisés par onglet), sans bouton « Tous » :
// TV : continent, pays, rubrique, qualité ; Films et Séries : catégorie, qualité.
// La liste n'apparaît qu'une fois tous les choix faits.
const STEPS = { live: ['continent', 'country', 'category', 'quality'], movie: ['category', 'quality'], series: ['category', 'quality'] };
const STEP_LABELS = { continent: 'Continent', country: 'Pays', category: 'Rubrique', quality: 'Qualité' };
const PAGE = 200;
function restoreChoices(kind, query) {
  if (STEPS[kind].some((k) => query.has(k))) return;
  let saved = null;
  try { saved = JSON.parse(localStorage.getItem(`vfx:choix:${kind}`) || 'null'); } catch {}
  for (const k of STEPS[kind]) if (saved?.[k]) query.set(k, saved[k]);
  if (saved?.sort) query.set('sort', saved.sort);
}
function stepHref(kind, key, value, choices) {
  const q = new URLSearchParams();
  for (const k of STEPS[kind]) { if (k === key) { q.set(k, value); break; } if (choices[k]) q.set(k, choices[k]); }
  if (choices.sort) q.set('sort', choices.sort);
  return `#/${KIND_TAB[kind]}?${q}`;
}
// Listes déroulantes sur une ligne (les pastilles prenaient trop de place, demande de Xavier du 16/12).
function stepSelect(kind, key, options, choices) {
  const label = key === 'category' && kind !== 'live' ? 'Catégorie' : STEP_LABELS[key];
  const cur = choices[key];
  return `<label class="step"><span class="geo-label">${label}</span><select data-step="${key}" aria-label="${label}">
    ${cur ? '' : `<option value="" selected disabled>Choisir…</option>`}
    ${options.map((o) => `<option value="${esc(o.name)}" ${cur === o.name ? 'selected' : ''}>${esc(o.name)} (${o.count})</option>`).join('')}
  </select></label>`;
}

// Même onglet déjà affiché avec sa liste : on la garde pendant le chargement de la suite (la page ne se replie pas).
function keepScrollPage(kind) { return view.dataset.tab === KIND_TAB[kind] && !!view.querySelector('.more-btn'); }

// TV en direct : continent et pays fixés dans Paramètres (demande de Xavier, 16/12) ; l'onglet ne montre alors que rubrique et qualité.
let tvPlace = null;
async function loadTvPlace() {
  if (!tvPlace) { try { const s = await api('/api/settings'); tvPlace = { continent: s.tvContinent || '', country: s.tvCountry || '' }; } catch { tvPlace = { continent: '', country: '' }; } }
  return tvPlace;
}

async function renderSteps(kind, query) {
  restoreChoices(kind, query);
  let steps = STEPS[kind];
  if (kind === 'live') {
    const place = await loadTvPlace();
    if (place.continent && place.country) {
      query.set('continent', place.continent); query.set('country', place.country);
      steps = steps.filter((k) => k !== 'continent' && k !== 'country');
    }
  }
  const fixed = kind === 'live' && steps.length < STEPS.live.length;
  // Qualité : « Toutes » choisie d'office dès que les choix précédents sont faits (demande de Xavier, 16/12).
  if (!query.get('quality') && steps.slice(0, -1).every((k) => query.get(k))) query.set('quality', 'Toutes');
  const limit = Number(query.get('limit')) || PAGE;
  const qs = new URLSearchParams();
  for (const k of [...(fixed ? ['continent', 'country'] : []), ...steps, 'sort']) if (query.get(k)) qs.set(k, query.get(k));
  if (limit !== PAGE) qs.set('limit', String(limit));
  const url = `/api/tabs/${kind}?${qs}`;
  const draw = (data) => {
    const options = { continent: data.geo?.continents, country: data.geo?.countries, category: data.steps.categories, quality: data.steps.qualities };
    // Un choix n'est gardé que s'il existe encore et que les précédents sont faits.
    const choices = {};
    let missing = null;
    for (const k of steps) {
      const v = query.get(k);
      if (!missing && v && options[k].some((o) => o.name === v)) choices[k] = v;
      else if (!missing) missing = k;
    }
    if (kind !== 'live' && query.get('sort')) choices.sort = query.get('sort');
    try { localStorage.setItem(`vfx:choix:${kind}`, JSON.stringify(choices)); } catch {}
    const bars = `<div class="steps">${steps.filter((k, i) => i === 0 || choices[steps[i - 1]]).map((k) => stepSelect(kind, k, options[k], choices)).join('')}</div>`;
    const row = !missing ? data.rows[0] : null;
    const items = row?.items ?? [];
    const total = row?.total ?? 0;
    const noun = kind === 'live' ? ['chaîne', 'chaînes'] : ['titre', 'titres'];
    const sortSel = kind !== 'live' ? `<select id="sort-select" aria-label="Trier par">${[['rating', 'note'], ['title', 'titre'], ['year', 'année']].map(([v, l]) =>
      `<option value="${v}" ${(choices.sort || 'rating') === v ? 'selected' : ''}>Trier par ${l}</option>`).join('')}</select>` : '';
    const more = items.length < total ? `<p><a class="btn more-btn" href="${stepHref(kind, steps[steps.length - 1], choices[steps[steps.length - 1]], choices)}&limit=${limit + PAGE}">Afficher plus (${total - items.length} restants)</a></p>` : '';
    // Pas de titre « Séries · Comédie · Toutes » ni de « Fiches en cours… » : place gagnée (demande de Xavier, 16/12).
    const suite = data.continuer?.length && choices.category !== 'Continuer à regarder'
      ? `<section class="continuer"><h2>Continuer à regarder</h2><div class="strip">${data.continuer.map(card).join('')}</div></section>` : '';
    view.innerHTML = `${suite}${bars}
      ${missing ? '' // pas de phrase « Choisis un pays… » : les listes déroulantes suffisent (demande de Xavier, 16/12)
        : `<div class="row-head"><h2>${total} ${total > 1 ? noun[1] : noun[0]}</h2>${sortSel}</div>
           <div class="grid ${kind === 'live' ? 'live' : ''}">${items.map(card).join('') || `<p class="empty">Aucun ${noun[0]}.</p>`}</div>${more}`}`;
    view.dataset.tab = KIND_TAB[kind];
    if (kind === 'live') chargerGuide(view);
    view.querySelectorAll('select[data-step]').forEach((el) => el.addEventListener('change', () => {
      location.hash = stepHref(kind, el.dataset.step, el.value, choices);
    }));
    const sel = document.getElementById('sort-select');
    if (sel) sel.addEventListener('change', () => { location.hash = stepHref(kind, steps[steps.length - 1], choices[steps[steps.length - 1]], { ...choices, sort: sel.value }); });
  };
  const cached = tabCache(url);
  if (cached) draw(cached);
  else if (keepScrollPage(kind)) view.querySelector('.more-btn')?.replaceWith(Object.assign(document.createElement('span'), { className: 'muted', textContent: 'Chargement…' }));
  else view.innerHTML = `<p class="muted">Chargement…</p>`;
  // Juste après un redémarrage du serveur, le catalogue se prépare (jusqu'à une minute sur le NAS) : on le dit.
  const lent = setTimeout(() => {
    const p = view.querySelector('p.muted');
    if (p && p.textContent === 'Chargement…') p.textContent = 'Vidéoflix vient de redémarrer : le catalogue se prépare, encore quelques secondes…';
  }, 5000);
  let data;
  try { data = await api(url); } finally { clearTimeout(lent); }
  if (location.hash.replace(/^#\/?/, '').split('?')[0] !== KIND_TAB[kind]) return;
  if (JSON.stringify(data).length < 400000) saveTabCache(url, data);
  if (!cached || JSON.stringify(cached) !== JSON.stringify(data)) draw(data);
}

function renderTab(kind, query) { return renderSteps(kind, query); }

async function renderCategory(kind, name, query) {
  const qs = new URLSearchParams();
  for (const k of ['quality', 'genre', 'sort', 'continent', 'country']) if (query.get(k)) qs.set(k, query.get(k));
  const back = new URLSearchParams();
  for (const k of ['continent', 'country']) if (query.get(k)) back.set(k, query.get(k));
  const [data, tab] = await Promise.all([api(`/api/tabs/${kind}/category/${encodeURIComponent(name)}?${qs}`), api(`/api/tabs/${kind}?${back}`)]);
  const where = query.get('country') || query.get('continent');
  view.innerHTML = `<div class="page-head"><h1>${esc(name)}</h1><span class="muted">${KIND_LABEL[kind]}${where ? ` · ${esc(where)}` : ''} · ${data.total} ${kind === 'live' ? 'chaînes' : 'titres'}</span>
      <a class="btn" href="#/${KIND_TAB[kind]}${back.toString() ? `?${back}` : ''}">Retour</a></div>
    ${filterBar(kind, tab.filters, query, { withCategory: false, withSort: true })}
    <div class="grid ${kind === 'live' ? 'live' : ''}">${data.items.map(card).join('') || '<p class="empty">Aucun titre.</p>'}</div>`;
  bindFilters();
  if (kind === 'live') chargerGuide(view);
}

// ---------------------------------------------------------------------------
// Recherche
// ---------------------------------------------------------------------------
let searchTimer;
searchInput.addEventListener('input', () => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => {
    const q = searchInput.value.trim();
    if (q) location.hash = `#/search?q=${encodeURIComponent(q)}`;
  }, 300);
});
document.getElementById('search-form').addEventListener('submit', (e) => { e.preventDefault(); searchInput.dispatchEvent(new Event('input')); searchInput.blur(); });

async function renderSearch(q) {
  if (searchInput.value.trim() !== q) searchInput.value = q;
  const data = await api(`/api/search?q=${encodeURIComponent(q)}`);
  const section = (kind) => data.results[kind].length ? `<section class="row"><div class="row-head"><h2>${KIND_LABEL[kind]}</h2><span class="muted">${data.results[kind].length}</span></div>
    <div class="grid ${kind === 'live' ? 'live' : ''}">${data.results[kind].map(card).join('')}</div></section>` : '';
  const body = ['live', 'series', 'movie'].map(section).join('');
  view.innerHTML = `<div class="page-head"><h1>Recherche : « ${esc(q)} »</h1></div>${body || '<p class="empty">Aucun résultat dans vos sources.</p>'}`;
  chargerGuide(view);
}

// ---------------------------------------------------------------------------
// Fiche
// ---------------------------------------------------------------------------
async function renderItem(key) {
  const d = await api(`/api/item?key=${encodeURIComponent(key)}`);
  const facts = [d.year, d.runtimeMin ? `${d.runtimeMin} min` : '', d.genres?.join(', '), d.rating ? `★ ${d.rating}/10` : '', d.quality, d.nas ? 'NAS' : ''].filter(Boolean);
  const poster = d.image ? `<img class="poster" src="${esc(d.image)}" alt="" onerror="this.removeAttribute('src')">` : '<div class="poster"></div>';
  const streamRows = (streams, bestId, ctx) => streams.map((s) => `<tr>
      <td>${esc(s.label)}${s.nas ? ' <span class="badge nas">NAS</span>' : ''}${s.id === bestId ? ' <span class="badge ok">par défaut</span>' : ''}
        ${s.origin ? `<div class="origin">${esc(s.origin)}</div>` : ''}</td>
      <td class="icon-cell"><div class="icon-grid two">
        <button class="icon-btn play" data-play="${s.id}" ${ctx} ${s.status === 'dead' ? 'disabled' : ''} title="Lire" aria-label="Lire">${ICONS.play}</button>
        ${s.id === bestId ? `<span class="icon-btn star on" title="Flux par défaut" aria-label="Flux par défaut">${ICONS.starOn}</span>`
          : s.status !== 'dead' ? `<button class="icon-btn star" data-choose="${s.id}" ${ctx} title="Choisir par défaut" aria-label="Choisir par défaut">${ICONS.star}</button>` : '<span class="icon-btn empty"></span>'}
      </div></td></tr>`).join('');

  let seasonsHtml = '';
  if (d.kind === 'series') {
    seasonsHtml = `<section class="seasons"><h2>Épisodes</h2>
      <div class="season-tabs">${d.seasons.map((s, i) => `<button class="btn ${i === 0 ? 'active' : ''}" data-season="${s.season}">Saison ${s.season}</button>`).join('')}</div>
      ${d.seasons.map((s, i) => `<div data-season-list="${s.season}" ${i ? 'hidden' : ''}>${s.episodes.map((ep) => `
        <div class="episode ${ep.played ? 'played' : ''}">
          <div class="num">${ep.episode}</div>
          <div><div class="ep-title">${esc(ep.title || `Épisode ${ep.episode}`)}</div>
            ${ep.overview ? `<div class="muted small">${esc(ep.overview)}</div>` : ''}
            <div class="muted small">${esc(ep.best.label)}${ep.best.nas ? ' <span class="badge nas">NAS</span>' : ''}</div>
            ${ep.progress && !ep.played ? `<div class="vu"><span style="width:${Math.max(3, ep.progress)}%"></span></div>` : ''}
            ${ep.streams.length > 1 ? `<details><summary class="small muted">Autres flux (${ep.streams.length})</summary><table>${streamRows(ep.streams, ep.best.id, `data-season="${ep.season}" data-episode="${ep.episode}"`)}</table></details>` : ''}
          </div>
          <div class="actions"><button class="btn primary" data-play="${ep.best.id}" data-season="${ep.season}" data-episode="${ep.episode}" data-title="${esc(`${d.title} – S${ep.season}E${ep.episode}`)}">Lire</button>
            ${ep.best.nas ? `<button class="btn" data-played="${ep.best.id}" data-value="${ep.played ? 0 : 1}">${ep.played ? 'Marquer non vu' : 'Marquer vu'}</button>` : ''}</div>
        </div>`).join('')}</div>`).join('')}
    </section>`;
  }

  // Reprise : « Reprendre à 23 min », « Reprendre S1E3 à 12 min » ou « Épisode suivant S1E4 ».
  const su = d.suite;
  const ouEnEtait = (sec) => sec >= 3600 ? `${Math.floor(sec / 3600)} h ${String(Math.floor((sec % 3600) / 60)).padStart(2, '0')}` : `${Math.max(1, Math.floor(sec / 60))} min`;
  const suiteBtn = su?.entryId ? `<button class="btn primary" data-play="${su.entryId}" ${su.season != null ? `data-season="${su.season}" data-episode="${su.episode}" data-title="${esc(`${d.title} – S${su.season}E${su.episode}`)}"` : ''}>${
    su.suivant ? `Épisode suivant S${su.season}E${su.episode}` : `Reprendre${su.season != null ? ` S${su.season}E${su.episode}` : ''}${su.positionSec >= 30 ? ` à ${ouEnEtait(su.positionSec)}` : ''}`}</button>` : '';
  view.innerHTML = `<article class="detail ${d.kind}">
    <div>${poster}</div>
    <div>
      <h1>${esc(d.title)}</h1>
      <div class="facts">${facts.map((f) => `<span>${esc(f)}</span>`).join('')}</div>
      ${d.categories?.length ? `<div class="facts">${d.categories.map((c) => `<a href="#/cat/${d.kind}/${encodeURIComponent(c)}">${esc(c)}</a>`).join(' ')}</div>` : ''}
      ${d.overview ? `<p class="overview">${esc(d.overview)}</p>` : d.kind !== 'live' ? '<p class="muted">Pas de résumé pour ce titre.</p>' : ''}
      <div class="actions">
        ${suiteBtn}
        ${d.best && !(d.suite && d.kind === 'movie') ? `<button class="btn ${d.suite ? '' : 'primary'}" data-play="${d.best.id}">Lire</button>` : ''}
        <button class="btn fav-btn ${d.favori ? 'on' : ''}" id="fav-btn" aria-pressed="${d.favori ? 'true' : 'false'}">${d.favori ? '★ Favori' : '☆ Ajouter aux favoris'}</button>
        ${d.kind !== 'live' ? '<button class="btn" id="fix-meta">Corriger la fiche</button>' : ''}
        ${d.manualStream ? '<button class="btn" id="auto-stream">Revenir au choix automatique</button>' : ''}
        ${d.suite ? '<button class="btn" id="suite-oublier">Retirer de « Continuer à regarder »</button>' : ''}
      </div>
      ${d.kind === 'live' ? '<section class="guide" id="guide-fiche"><p class="muted small">Programmes…</p></section>' : ''}
      ${d.kind !== 'series' ? `<section class="streams"><h2>Flux disponibles (${d.streams.length})</h2><table>${streamRows(d.streams, d.best?.id, '')}</table></section>` : ''}
    </div>
  </article>${seasonsHtml}`;

  const gf = view.querySelector('#guide-fiche');
  if (gf) guideFiche(gf, d.key);
  view.querySelectorAll('[data-play]').forEach((b) => b.addEventListener('click', () => play(b.dataset.play, b.dataset.title || d.title, d.kind === 'live' ? { zap: zapperFor(d.key) }
    : { media: { key: d.key, kind: d.kind, title: d.title, season: b.dataset.season ? Number(b.dataset.season) : undefined, episode: b.dataset.episode ? Number(b.dataset.episode) : undefined } })));
  view.querySelector('#suite-oublier')?.addEventListener('click', async () => {
    try { await api(`/api/progress?key=${encodeURIComponent(d.key)}`, { method: 'DELETE' }); toast('Retiré de « Continuer à regarder »'); render(); }
    catch (err) { toast(err.message, true); }
  });
  view.querySelectorAll('[data-choose]').forEach((b) => b.addEventListener('click', async () => {
    await api('/api/item/stream', { method: 'POST', body: { key: d.key, entryId: Number(b.dataset.choose), season: b.dataset.season ? Number(b.dataset.season) : undefined, episode: b.dataset.episode ? Number(b.dataset.episode) : undefined } });
    toast('Flux choisi par défaut');
    render();
  }));
  view.querySelector('#auto-stream')?.addEventListener('click', async () => {
    await api('/api/item/stream', { method: 'POST', body: { key: d.key, entryId: null } });
    render();
  });
  view.querySelectorAll('.season-tabs [data-season]').forEach((b) => b.addEventListener('click', () => {
    view.querySelectorAll('.season-tabs button').forEach((x) => x.classList.toggle('active', x === b));
    view.querySelectorAll('[data-season-list]').forEach((l) => { l.hidden = l.dataset.seasonList !== b.dataset.season; });
  }));
  view.querySelectorAll('[data-played]').forEach((b) => b.addEventListener('click', async () => {
    await api('/api/jellyfin/played', { method: 'POST', body: { entryId: Number(b.dataset.played), played: b.dataset.value === '1' } });
    render();
  }));
  view.querySelector('#fix-meta')?.addEventListener('click', () => fixMetaDialog(d));
  view.querySelector('#fav-btn')?.addEventListener('click', async (ev) => {
    const b = ev.currentTarget;
    try {
      const r = await api('/api/favoris', { method: 'POST', body: { key: d.key, favori: !d.favori } });
      d.favori = r.favori;
      b.classList.toggle('on', d.favori);
      b.setAttribute('aria-pressed', String(d.favori));
      b.textContent = d.favori ? '★ Favori' : '☆ Ajouter aux favoris';
      toast(d.favori ? 'Ajouté aux favoris (catégorie « Favoris »)' : 'Retiré des favoris');
    } catch (err) { toast(err.message, true); }
  });
}

// Lecteur fermé sur une fiche : « Reprendre » et l'avancement des épisodes sont remis à jour.
window.addEventListener('player-closed', () => { if (location.hash.startsWith('#/item/')) render(); });

function fixMetaDialog(d) {
  const type = d.kind === 'series' ? 'tv' : 'movie';
  dialog.innerHTML = `<h2>Corriger la fiche</h2>
    <p class="muted">Cherchez le bon titre sur TMDB et choisissez-le.</p>
    <form id="tmdb-form" class="actions"><input id="tmdb-q" value="${esc(d.title)}" style="flex:1;padding:8px;border-radius:8px;border:1px solid var(--line);background:var(--panel2)">
      <button class="btn primary">Chercher</button></form>
    <div class="results" id="tmdb-results"></div>
    <div class="actions" style="margin-top:14px">
      ${d.metaSource === 'tmdb' || d.tmdbId ? '<button class="btn" id="tmdb-reset">Revenir à la correspondance automatique</button>' : ''}
      <button class="btn" id="tmdb-close">Fermer</button></div>`;
  dialog.showModal();
  const results = dialog.querySelector('#tmdb-results');
  const search = async () => {
    results.innerHTML = '<p class="muted">Recherche…</p>';
    try {
      const list = await api(`/api/tmdb/search?type=${type}&q=${encodeURIComponent(dialog.querySelector('#tmdb-q').value)}`);
      results.innerHTML = list.map((m) => `<div class="result">${m.poster ? `<img src="${esc(m.poster)}" alt="">` : '<img alt="">'}
        <div><strong>${esc(m.title)}</strong> <span class="muted">${esc(m.year ?? '')}</span><div class="small muted">${esc((m.overview || '').slice(0, 220))}${(m.overview || '').length > 220 ? '…' : ''}</div></div>
        <button class="btn" data-pick="${m.tmdbId}">Choisir</button></div>`).join('') || '<p class="muted">Aucun résultat.</p>';
      results.querySelectorAll('[data-pick]').forEach((b) => b.addEventListener('click', async () => {
        await api('/api/item/tmdb', { method: 'POST', body: { key: d.key, tmdbId: Number(b.dataset.pick) } });
        dialog.close();
        toast('Fiche corrigée');
        render();
      }));
    } catch (err) { results.innerHTML = `<p class="muted">${esc(err.message)}</p>`; }
  };
  dialog.querySelector('#tmdb-form').addEventListener('submit', (e) => { e.preventDefault(); search(); });
  dialog.querySelector('#tmdb-close').addEventListener('click', () => dialog.close());
  dialog.querySelector('#tmdb-reset')?.addEventListener('click', async () => {
    await api('/api/item/tmdb', { method: 'POST', body: { key: d.key, tmdbId: null } });
    dialog.close();
    render();
  });
  search();
}

// ---------------------------------------------------------------------------
// Sources
// ---------------------------------------------------------------------------
// Actions d'une source : un picto par action, toujours dans la même colonne d'une source à l'autre
// (une case vide quand l'action n'existe pas pour ce type de source). Le nom s'affiche au survol.
const ICON = (d) => `<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`;
const ICONS = {
  on: ICON('<path d="M12 2v10"/><path d="M18.4 6.6a9 9 0 1 1-12.8 0"/>'),
  refresh: ICON('<path d="M21 12a9 9 0 1 1-2.6-6.4"/><path d="M21 3v6h-6"/>'),
  rename: ICON('<path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z"/>'),
  excel: ICON('<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8Z"/><path d="M14 2v6h6"/><path d="M8 13h8M8 17h8M12 11v8"/>'),
  m3u: ICON('<path d="M3 6h12M3 12h12M3 18h7"/><path d="M17 14v7l4-3.5Z"/>'),
  edit: ICON('<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1Z"/>'),
  scan: ICON('<circle cx="11" cy="11" r="7"/><path d="m21 21-4.3-4.3"/>'),
  play: ICON('<path d="M7 4v16l13-8Z" fill="currentColor"/>'),
  star: ICON('<path d="m12 3 2.8 5.7 6.2.9-4.5 4.4 1 6.2L12 17.3 6.5 20.2l1-6.2L3 9.6l6.2-.9Z"/>'),
  starOn: ICON('<path d="m12 3 2.8 5.7 6.2.9-4.5 4.4 1 6.2L12 17.3 6.5 20.2l1-6.2L3 9.6l6.2-.9Z" fill="currentColor"/>'),
  del: ICON('<path d="M3 6h18"/><path d="M8 6V4h8v2"/><path d="M19 6l-1 14H6L5 6"/><path d="M10 11v6M14 11v6"/>'),
};
function sourceActions(s) {
  const btn = (act, icon, label, cls = '') => `<button class="icon-btn ${cls}" data-act="${act}" data-id="${s.id}" title="${label}" aria-label="${label}">${ICONS[icon]}</button>`;
  const link = (href, icon, label) => `<a class="icon-btn" href="${href}" download title="${label}" aria-label="${label}">${ICONS[icon]}</a>`;
  const vide = '<span class="icon-btn empty"></span>';
  return [
    btn('toggle', 'on', s.enabled ? 'Désactiver' : 'Activer', s.enabled ? 'on' : ''),
    btn('refresh', 'refresh', 'Rafraîchir'),
    btn('rename', 'rename', 'Renommer'),
    link(`/api/sources/${s.id}/export`, 'excel', 'Exporter (Excel)'),
    s.type !== 'mag' && s.type !== 'jellyfin' ? link(`/api/sources/${s.id}/export?format=m3u`, 'm3u', 'Exporter (M3U)') : vide,
    ['jellyfin', 'mag', 'm3u-url', 'archive'].includes(s.type) ? btn('edit', 'edit', 'Modifier') : vide,
    s.type === 'jellyfin' ? btn('scan', 'scan', 'Scanner la bibliothèque') : vide,
    btn('delete', 'del', 'Supprimer', 'danger'),
  ].join('');
}

// Test des flux : progression en direct, temps restant estimé et bouton d'arrêt (demande de Xavier, 16/12).
const dureeTexte = (sec) => (sec >= 90 ? `${Math.round(sec / 60)} min` : `${Math.max(1, Math.round(sec))} s`);
function testPanel(t) {
  const pct = t.total ? Math.round((t.done / t.total) * 100) : 0;
  return `<div class="row-head"><strong>Test des flux</strong>
      ${t.running ? '<button class="btn danger small" id="stop-test">Arrêter le test</button>' : ''}</div>
    <div class="muted small">${t.running
      ? `En cours : ${t.done} / ${t.total} flux vérifiés (${t.dead} hors service) · encore ${dureeTexte(t.remainingSec)} environ. Vous pouvez quitter la page, le test continue sur le serveur.`
      : `${t.stopped ? 'Test arrêté' : 'Dernier test'} : ${esc(fmtDate(t.finishedAt || t.last))}${t.total ? ` · ${t.done} flux vérifiés, ${t.dead} hors service écartés` : ''}.`}
    Ne sont pas testés : les fichiers du NAS (toujours disponibles) et le portail MAG (des centaines de milliers d'appels avec ta MAC risqueraient un blocage de l'abonnement).</div>
    ${t.running ? `<div class="progress"><span style="width:${pct}%"></span></div>` : ''}`;
}
let testTimer = null;
function watchTest() {
  clearInterval(testTimer);
  const tick = async () => {
    const panel = document.getElementById('test-panel');
    if (!panel) { clearInterval(testTimer); return; }
    const t = await api('/api/streams/test', { background: true }).catch(() => null);
    if (!t) return;
    panel.innerHTML = testPanel(t);
    const btn = document.getElementById('test-streams');
    if (btn) btn.disabled = t.running;
    panel.querySelector('#stop-test')?.addEventListener('click', async (e) => {
      e.target.disabled = true; e.target.textContent = 'Arrêt…';
      await api('/api/streams/test', { method: 'POST', body: { stop: true } }).catch((err) => toast(err.message, true));
    });
    if (!t.running) { clearInterval(testTimer); if (t.stopped) toast('Test des flux arrêté'); }
  };
  tick();
  testTimer = setInterval(tick, 2000);
}

async function renderSources() {
  const [sources, test] = await Promise.all([api('/api/sources'), api('/api/streams/test')]);
  const row = (s) => {
    const details = [];
    if (s.type === 'm3u-url') details.push(esc(s.config.url));
    if (s.type === 'jellyfin') details.push(`Serveur : ${esc(s.config.url)}`, `Clé API : ${esc(s.config.apiKey)}`);
    if (s.type === 'mag') details.push(`Boîtier émulé : ${esc(s.config.model)}`, `Adresse MAC à faire enregistrer chez le fournisseur : <span class="mac">${esc(s.config.mac)}</span>`);
    if (s.config.frenchOnly) details.push('Français uniquement');
    if (s.config.checkStreams) details.push(`Flux vérifiés${s.deadCount ? ` : ${s.deadCount} ne répondent pas et sont écartés` : ''}`);
    return `<div class="panel source ${s.enabled ? '' : 'disabled'}">
      <div>
        <h3>${esc(s.name)}</h3>
        <div class="muted small">${esc(TYPE_LABEL[s.type])} · ${s.entryCount} entrées · mise à jour : ${esc(fmtDate(s.lastRefresh))}${s.refreshing ? ' · rafraîchissement en cours…' : ''}</div>
        ${details.map((x) => `<div class="small">${x}</div>`).join('')}
        ${s.lastError ? `<div class="err small">${esc(s.lastError)}</div>` : ''}
      </div>
      <div class="icon-grid">${sourceActions(s)}</div></div>`;
  };
  view.innerHTML = `<div class="page-head"><h1>Sources</h1><span class="muted">${sources.length} source(s)</span></div>
    <div class="actions" style="margin-bottom:16px">
      <button class="btn primary" id="add-source">Ajouter une source</button>
      <button class="btn" id="add-suggested">Ajouter une source suggérée</button>
      <button class="btn" id="test-streams" ${test.running ? 'disabled' : ''} title="Vérifie les listes M3U et Archive.org ; pas le NAS ni le portail MAG">Tester les flux</button>
    </div>
    <div class="panel" id="test-panel">${testPanel(test)}</div>
    ${sources.map(row).join('') || '<p class="empty">Aucune source. Commencez par « Ajouter une source suggérée ».</p>'}`;

  view.querySelector('#add-source').addEventListener('click', () => sourceDialog());
  view.querySelector('#add-suggested').addEventListener('click', suggestedDialog);
  view.querySelector('#test-streams').addEventListener('click', async () => {
    const t = await api('/api/streams/test', { method: 'POST', body: {} });
    toast(t.running ? `Test des flux lancé : ${t.total} flux à vérifier, ${dureeTexte(t.remainingSec)} environ (NAS et portail MAG non testés)` : 'Aucun flux à tester');
    watchTest();
  });
  if (test.running) watchTest();
  view.querySelectorAll('[data-act]').forEach((b) => b.addEventListener('click', () => sourceAction(b.dataset.act, sources.find((s) => s.id === Number(b.dataset.id)), b)));
  if (test.running || sources.some((s) => s.refreshing)) setTimeout(() => { if (parseHash().parts[0] === 'sources' && !dialog.open) render(); }, 3000);
}

async function sourceAction(act, s, btn) {
  try {
    if (act === 'toggle') await api(`/api/sources/${s.id}`, { method: 'PATCH', body: { enabled: !s.enabled } });
    if (act === 'refresh') {
      btn.disabled = true; btn.classList.add('spin'); toast(`Rafraîchissement de « ${s.name} »…`);
      await api(`/api/sources/${s.id}/refresh`, { method: 'POST' });
      toast(`« ${s.name} » est à jour`);
    }
    if (act === 'rename') return renameDialog(s);
    if (act === 'edit') return sourceDialog(s);
    if (act === 'scan') toast((await api(`/api/sources/${s.id}/scan`, { method: 'POST' })).message);
    if (act === 'delete') return confirmDialog(`Supprimer la source « ${s.name} » ?`, 'Supprimer', async () => { await api(`/api/sources/${s.id}`, { method: 'DELETE' }); render(); });
  } catch (err) { toast(err.message, true); }
  render();
}

function confirmDialog(text, label, onOk) {
  dialog.innerHTML = `<h2>${esc(text)}</h2><div class="actions"><button class="btn danger" id="ok">${esc(label)}</button><button class="btn" id="cancel">Annuler</button></div>`;
  dialog.showModal();
  dialog.querySelector('#cancel').onclick = () => dialog.close();
  dialog.querySelector('#ok').onclick = async () => { dialog.close(); try { await onOk(); } catch (err) { toast(err.message, true); } };
}

function renameDialog(s) {
  dialog.innerHTML = `<h2>Renommer la source</h2><form id="f"><div class="field"><label for="n">Nom</label><input id="n" required value="${esc(s.name)}"></div>
    <div class="actions"><button class="btn primary">Enregistrer</button><button type="button" class="btn" id="cancel">Annuler</button></div></form>`;
  dialog.showModal();
  dialog.querySelector('#cancel').onclick = () => dialog.close();
  dialog.querySelector('#f').onsubmit = async (e) => {
    e.preventDefault();
    try { await api(`/api/sources/${s.id}`, { method: 'PATCH', body: { name: dialog.querySelector('#n').value } }); dialog.close(); render(); }
    catch (err) { toast(err.message, true); }
  };
}

/** Formulaire d'ajout (ou de modification) d'une source. */
async function sourceDialog(existing) {
  const type = existing?.type || 'm3u-url';
  const c = existing?.config || {};
  dialog.innerHTML = `<h2>${existing ? 'Modifier la source' : 'Ajouter une source'}</h2>
    <form id="f">
      ${existing ? '' : `<div class="field"><label for="type">Type</label><select id="type">
        <option value="m3u-url">Adresse M3U/M3U8</option><option value="jellyfin">Bibliothèque Jellyfin (NAS)</option>
        <option value="m3u-file">Fichier importé (M3U, Excel, CSV, liste)</option><option value="mag">Portail MAG (abonnement)</option></select></div>
      <div class="field"><label for="name">Nom de la source</label><input id="name" required></div>`}
      <div data-for="m3u-url"><div class="field"><label for="url">Adresse de la playlist</label><input id="url" type="url" value="${esc(c.url || '')}" placeholder="https://…/playlist.m3u8"></div>
        <label class="check"><input type="checkbox" id="liveOnly" ${c.liveOnly ? 'checked' : ''}> Liste de chaînes : tout ranger dans TV en direct</label>
        <label class="check"><input type="checkbox" id="frenchOnly" ${c.frenchOnly ? 'checked' : ''}> Ne garder que le français</label>
        <label class="check"><input type="checkbox" id="checkUrl" ${c.checkStreams ? 'checked' : ''}> Vérifier les flux : ceux qui ne répondent pas ne sont pas pris en compte</label></div>
      <div data-for="m3u-file"><div class="field"><label for="file">Playlist M3U, tableau Excel (.xlsx) ou CSV, ou liste d'adresses (.txt, une par ligne)</label><input id="file" type="file" accept=".m3u,.m3u8,.xlsx,.csv,.tsv,.txt,audio/x-mpegurl,application/vnd.apple.mpegurl,text/plain,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"></div>
        <label class="check"><input type="checkbox" id="checkFile"> Vérifier les flux : ceux qui ne répondent pas ne sont pas pris en compte</label></div>
      <div data-for="jellyfin">
        <div class="field"><label for="jurl">Adresse du serveur Jellyfin</label><input id="jurl" type="url" value="${esc(c.url || '')}" placeholder="http://192.168.1.10:8096"></div>
        <div class="field"><label for="jkey">Clé API Jellyfin</label><input id="jkey" value="${esc(c.apiKey || '')}" placeholder="Tableau de bord Jellyfin → Clés API" autocomplete="off"></div>
        <div class="field"><label for="juser">Utilisateur Jellyfin (pour la reprise et les épisodes vus)</label><input id="juser" value="${esc(c.userName || '')}" placeholder="Vide = premier administrateur"></div></div>
      <div data-for="mag">
        <div class="field"><label for="portal">Adresse du portail</label><input id="portal" type="url" value="${esc(c.portal || '')}" placeholder="http://exemple:8080/c/" autocomplete="off"></div>
        <div class="field"><label for="mac">Adresse MAC enregistrée chez votre fournisseur</label>
          <div class="actions"><input id="mac" class="mac" value="${esc(c.mac || '')}" placeholder="00:1A:79:XX:XX:XX" style="flex:1" autocomplete="off">
          ${existing ? '' : '<button type="button" class="btn" id="propose-mac">Proposer une MAC</button>'}</div>
          <span class="muted small">Une seule MAC. Si l'appli en propose une, transmettez-la à votre fournisseur pour qu'il l'enregistre sur votre abonnement.</span></div>
        <div class="field"><label for="model">Boîtier émulé</label><select id="model">${['MAG250', 'MAG254', 'MAG256', 'MAG322', 'MAG324', 'MAG351'].map((m) => `<option value="${m}" ${c.model === m ? 'selected' : ''}>${m.replace('MAG', 'MAG ')}</option>`).join('')}</select></div></div>
      <div data-for="archive"><div class="field"><label for="max">Nombre de films à récupérer</label><input id="max" type="number" min="10" max="1000" value="${esc(c.maxItems || 300)}"></div></div>
      <div class="actions"><button class="btn primary">${existing ? 'Enregistrer' : 'Ajouter'}</button><button type="button" class="btn" id="cancel">Annuler</button></div>
    </form>`;
  dialog.showModal();
  const $ = (id) => dialog.querySelector(`#${id}`);
  const curType = () => existing ? type : $('type').value;
  const sync = () => dialog.querySelectorAll('[data-for]').forEach((n) => { n.hidden = n.dataset.for !== curType(); });
  sync();
  $('type')?.addEventListener('change', sync);
  $('cancel').onclick = () => dialog.close();
  $('propose-mac')?.addEventListener('click', async (e) => {
    if ($('mac').value.trim()) return toast('Une MAC est déjà saisie : elle est conservée.');
    $('mac').value = (await api('/api/mag/propose-mac')).mac;
    e.target.disabled = true; // une seule proposition
  });
  $('f').onsubmit = async (e) => {
    e.preventDefault();
    const t = curType();
    const config = t === 'm3u-url' ? { url: $('url').value, liveOnly: $('liveOnly').checked, frenchOnly: $('frenchOnly').checked, checkStreams: $('checkUrl').checked, theme: c.theme }
      : t === 'jellyfin' ? { url: $('jurl').value, apiKey: $('jkey').value, userName: $('juser').value }
        : t === 'mag' ? { portal: $('portal').value, mac: $('mac').value, model: $('model').value }
          : t === 'archive' ? { maxItems: Number($('max').value) } : {};
    try {
      if (existing) await api(`/api/sources/${existing.id}`, { method: 'PATCH', body: { config } });
      else if (t === 'm3u-file') {
        const f = $('file').files[0];
        if (!f) return toast('Choisissez un fichier', true);
        const r = await api(`/api/sources/upload?name=${encodeURIComponent($('name').value)}&file=${encodeURIComponent(f.name)}${$('checkFile').checked ? '&checkStreams=1' : ''}`, { method: 'POST', raw: await f.arrayBuffer(), type: 'application/octet-stream' });
        toast(`${r.entryCount} entrée(s) importée(s)`);
      } else await api('/api/sources', { method: 'POST', body: { name: $('name').value, type: t, config } });
      dialog.close();
      toast(existing ? 'Source modifiée : pensez à la rafraîchir' : 'Source ajoutée, récupération en cours…');
      render();
    } catch (err) { toast(err.message, true); }
  };
}

async function suggestedDialog() {
  const list = await api('/api/suggestions');
  dialog.innerHTML = `<h2>Ajouter une source suggérée</h2>
    <p class="muted small">Uniquement des sources légales et publiques. Pluto TV, Plex, Tubi et Samsung TV Plus ne sont pas proposés : leurs flux ne sont lisibles que dans leurs propres applis.</p>
    ${list.map((s) => `<div class="suggestion"><div><strong>${esc(s.name)}</strong><div class="muted small">${esc(s.description)}</div>
        ${s.config.theme ? `<label class="check small"><input type="checkbox" data-fr="${esc(s.id)}" checked> Français uniquement</label>` : ''}</div>
      <button class="btn" data-add="${esc(s.id)}" ${s.added ? 'disabled' : ''}>${s.added ? 'Déjà ajoutée' : 'Ajouter'}</button></div>`).join('')}
    <div class="actions" style="margin-top:14px"><button class="btn" id="close">Fermer</button></div>`;
  dialog.showModal();
  dialog.querySelector('#close').onclick = () => { dialog.close(); render(); };
  dialog.querySelectorAll('[data-add]').forEach((b) => b.addEventListener('click', async () => {
    const s = list.find((x) => x.id === b.dataset.add);
    const fr = dialog.querySelector(`[data-fr="${s.id}"]`);
    const config = { ...s.config, ...(fr ? { frenchOnly: fr.checked } : {}) };
    try {
      await api('/api/sources', { method: 'POST', body: { name: s.name, type: s.type, config } });
      b.disabled = true; b.textContent = 'Ajoutée';
      toast(`« ${s.name} » ajoutée, récupération en cours…`);
    } catch (err) { toast(err.message, true); }
  }));
}

// ---------------------------------------------------------------------------
// Paramètres
// ---------------------------------------------------------------------------
/** Paramètres › TV en direct : continent puis pays, enregistrés sur le serveur dès qu'on les choisit. */
async function renderTvPlace(el, s) {
  let continent = s.tvContinent || '', country = s.tvCountry || '';
  const box = el.querySelector('.steps');
  const draw = async () => {
    const geo = (await api(`/api/tabs/live?${new URLSearchParams(continent ? { continent } : {})}`)).geo || {};
    const opt = (list, cur, none) => `<option value="" ${cur ? '' : 'selected'}>${none}</option>` +
      (list || []).map((o) => `<option value="${esc(o.name)}" ${cur === o.name ? 'selected' : ''}>${esc(o.name)} (${o.count})</option>`).join('');
    box.innerHTML = `<label class="step"><span class="geo-label">Continent</span><select id="tv-continent">${opt(geo.continents, continent, 'Choisir dans l\'onglet')}</select></label>
      ${continent ? `<label class="step"><span class="geo-label">Pays</span><select id="tv-country">${opt(geo.countries, country, 'Choisir…')}</select></label>` : ''}`;
    const save = async () => {
      try {
        await api('/api/settings', { method: 'PUT', body: { tvContinent: continent, tvCountry: country } });
        tvPlace = { continent, country };
        toast(continent && country ? `TV en direct : ${country}` : 'TV en direct : continent et pays choisis dans l\'onglet');
      } catch (err) { toast(err.message, true); }
    };
    box.querySelector('#tv-continent').onchange = async (e) => { continent = e.target.value; country = ''; await save(); draw(); };
    const c = box.querySelector('#tv-country');
    if (c) c.onchange = async (e) => { country = e.target.value; await save(); };
  };
  try { await draw(); } catch (err) { box.innerHTML = `<p class="muted">${esc(err.message)}</p>`; }
}

async function renderSettings() {
  const s = await api('/api/settings');
  view.innerHTML = `<div class="page-head"><h1>Paramètres</h1></div>
    <section class="panel"><h2>Apparence</h2><div class="themes" id="themes"></div></section>
    <section class="panel" id="tv-place"><h2>TV en direct</h2><p class="muted small">Continent et pays des chaînes. L'onglet TV en direct ne propose plus ensuite que la rubrique et la qualité.</p><div class="steps"></div></section>
    <section class="panel" id="mag-panel"></section>
    <section class="panel" id="adultes-panel"></section>
    <section class="panel" id="sauvegarde-panel"></section>
    <form id="f" class="panel">
      <h2>Fiches TMDB</h2>
      <div class="field"><label for="tmdb">Clé API TMDB (gratuite, sur themoviedb.org → Paramètres → API)</label>
        <input id="tmdb" value="${esc(s.tmdbKeyHint)}" placeholder="Clé v3 ou jeton de lecture v4" autocomplete="off"></div>
      <h2>Automatismes</h2>
      <div class="field"><label for="refresh">Rafraîchir les sources toutes les (heures, 0 = jamais)</label><input id="refresh" type="number" min="0" value="${esc(s.autoRefreshHours)}"></div>
      <div class="field"><label for="test">Tester les flux toutes les (heures, 0 = jamais)</label><input id="test" type="number" min="0" value="${esc(s.autoTestHours)}"></div>
      <label class="check"><input type="checkbox" id="after" ${s.testAfterRefresh ? 'checked' : ''}> Tester les flux d'une source après chaque rafraîchissement manuel</label>
      <h2>Lecture</h2>
      <div class="field"><label for="tampon">Mémoire tampon des chaînes TV (secondes chargées avant de lancer, 0 à 60)</label><input id="tampon" type="number" min="0" max="60" value="${esc(s.tamponSec ?? 10)}"></div>
      <label class="check"><input type="checkbox" id="proxy" ${s.useProxy ? 'checked' : ''}> Faire passer les flux publics par le serveur Vidéoflix (évite les blocages du navigateur)</label>
      <h2>Mise à jour automatique du NAS</h2>
      <p class="muted small">GitHub prépare chaque nouvelle version de Vidéoflix ; le NAS la récupère tout seul (tâche « videoflix-update » planifiée
        toutes les 15 minutes dans DSM). Il lui faut une clé GitHub en lecture seule : github.com → Settings → Developer settings →
        Personal access tokens (classic) → Generate new token, case <strong>read:packages</strong> seule, sans expiration.</p>
      <div class="field"><label for="ghcr">Clé GitHub ${s.majAuto?.cle ? '(enregistrée)' : '(pas encore saisie)'}</label>
        <input id="ghcr" value="${s.majAuto?.cle ? '••••••••' : ''}" placeholder="ghp_…" autocomplete="off"></div>
      ${s.majAuto?.journal?.length ? `<p class="muted small">${s.majAuto.journal.map(esc).join('<br>')}</p>` : ''}
      <div class="actions"><button class="btn primary">Enregistrer</button></div>
    </form>
    <p class="muted small">Vidéoflix version ${esc(s.version)}. Fiches des films et séries : TMDB (This product uses the TMDB API but is not endorsed or certified by TMDB).</p>`;
  const $ = (id) => view.querySelector(`#${id}`);
  renderThemes($('themes'));
  renderTvPlace($('tv-place'), s);
  renderMagPanel($('mag-panel'));
  renderAdultesPanel($('adultes-panel'));
  renderSauvegarde($('sauvegarde-panel'));
  $('f').onsubmit = async (e) => {
    e.preventDefault();
    try {
      await api('/api/settings', { method: 'PUT', body: { tmdbKey: $('tmdb').value, autoRefreshHours: Number($('refresh').value), autoTestHours: Number($('test').value), testAfterRefresh: $('after').checked, useProxy: $('proxy').checked, tamponSec: Number($('tampon').value), cleGithub: $('ghcr').value } });
      reglerTampon(Number($('tampon').value));
      toast('Paramètres enregistrés');
      render();
    } catch (err) { toast(err.message, true); }
  };
}

// ---------------------------------------------------------------------------
// Sauvegarde : un fichier par jour sur le NAS (réglages, sources, favoris, positions de lecture)
// ---------------------------------------------------------------------------
async function renderSauvegarde(el) {
  let e;
  try { e = await api('/api/sauvegarde'); } catch (err) { el.innerHTML = `<h2>Sauvegarde</h2><p class="muted">${esc(err.message)}</p>`; return; }
  const jour = (d) => new Date(`${d}T12:00:00`).toLocaleDateString('fr-FR', { dateStyle: 'medium' });
  el.innerHTML = `<h2>Sauvegarde</h2>
    <p class="muted small">Chaque jour, Vidéoflix sauvegarde ses réglages, les sources, les favoris, les flux choisis et les positions de lecture
      dans le dossier <strong>docker\\videoflix\\sauvegardes</strong> du NAS (${e.nombre} fichier${e.nombre > 1 ? 's' : ''}, les 14 derniers jours gardés).
      Les listes de chaînes et de films se rechargent depuis les sources.</p>
    <p>${e.derniere ? `Dernière sauvegarde : <strong>${esc(jour(e.derniere))}</strong>` : 'Aucune sauvegarde pour l\'instant.'}</p>
    <div class="actions">
      <button type="button" class="btn" id="sv-now">Sauvegarder maintenant</button>
      ${e.fichiers.length ? `<select id="sv-file" aria-label="Sauvegarde à restaurer">${e.fichiers.map((f) => `<option value="${esc(f)}">${esc(jour(f.slice(10, 20)))}</option>`).join('')}</select>
        <button type="button" class="btn" id="sv-restore">Restaurer</button>
        <a class="btn" id="sv-dl" href="/api/sauvegarde/fichier/${encodeURIComponent(e.fichiers[0])}">Télécharger</a>` : ''}
    </div>`;
  const $ = (id) => el.querySelector(`#${id}`);
  $('sv-now').onclick = async () => {
    try { await api('/api/sauvegarde', { method: 'POST' }); toast('Sauvegarde faite'); renderSauvegarde(el); } catch (err) { toast(err.message, true); }
  };
  $('sv-file')?.addEventListener('change', () => { $('sv-dl').href = `/api/sauvegarde/fichier/${encodeURIComponent($('sv-file').value)}`; });
  $('sv-restore')?.addEventListener('click', async () => {
    const nom = $('sv-file').value;
    // Fenêtre de l'appli (pas de confirm() : la fenêtre native ne s'affiche pas dans l'appli Android).
    dialog.innerHTML = `<h2>Restaurer la sauvegarde ?</h2>
      <p>Sauvegarde du <strong>${esc(jour(nom.slice(10, 20)))}</strong> : réglages, favoris, flux choisis et positions de lecture seront remplacés.</p>
      <div class="actions"><button type="button" class="btn primary" id="sv-ok">Restaurer</button><button type="button" class="btn" id="sv-cancel">Annuler</button></div>`;
    dialog.showModal();
    dialog.querySelector('#sv-cancel').onclick = () => dialog.close();
    dialog.querySelector('#sv-ok').onclick = async () => {
      try {
        const r = await api(`/api/sauvegarde/restaurer?nom=${encodeURIComponent(nom)}`, { method: 'POST' });
        dialog.close();
        toast(`Sauvegarde restaurée${r.sourcesAjoutees ? ` (${r.sourcesAjoutees} source${r.sourcesAjoutees > 1 ? 's' : ''} recréée${r.sourcesAjoutees > 1 ? 's' : ''}, rechargement en cours)` : ''}`);
        render();
      } catch (err) { toast(err.message, true); }
    };
  });
}

// ---------------------------------------------------------------------------
// Thèmes : gardés sur cet appareil (chaque écran peut avoir le sien)
// ---------------------------------------------------------------------------
const THEMES = [
  ['', 'Nuit dorée', ['#0e0f13', '#20232c', '#e8b04a']],
  ['minuit', 'Bleu minuit', ['#0b1020', '#1a2440', '#5aa9ff']],
  ['cinema', 'Salle de cinéma', ['#0d0a0b', '#23191c', '#e5484d']],
  ['foret', 'Forêt', ['#0c120f', '#1b2820', '#5cc98a']],
  ['violet', 'Violet', ['#110d18', '#241c32', '#b98cff']],
  ['clair', 'Clair', ['#f4f5f8', '#ffffff', '#c98a12']],
  ['contraste', 'Contraste élevé', ['#000000', '#111111', '#ffd400']],
];
function applyTheme(t) {
  if (t) document.documentElement.dataset.theme = t; else delete document.documentElement.dataset.theme;
  try { if (t) localStorage.setItem('vfx:theme', t); else localStorage.removeItem('vfx:theme'); } catch {}
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', getComputedStyle(document.documentElement).getPropertyValue('--bg').trim());
}
function renderThemes(el) {
  const cur = document.documentElement.dataset.theme || '';
  el.innerHTML = THEMES.map(([id, label, sw]) => `<button type="button" class="theme-choice ${cur === id ? 'active' : ''}" data-theme-id="${id}">
    <div class="sw">${sw.map((c) => `<span style="background:${c}"></span>`).join('')}</div>${esc(label)}</button>`).join('');
  el.querySelectorAll('[data-theme-id]').forEach((b) => b.addEventListener('click', () => { applyTheme(b.dataset.themeId); renderThemes(el); }));
}

// ---------------------------------------------------------------------------
// Émulateur MAG : interrupteur, état des connexions, prise Box Maroc
// ---------------------------------------------------------------------------
const heure = (iso) => (iso ? new Date(iso).toLocaleTimeString('fr-FR') : '');
let magTimer = null;

function magStatus(e) {
  if (e.actif) {
    const p = e.prise;
    const prise = !p.configuree ? '<span class="bad">Prise Box Maroc : clé de Maison Plaisir non renseignée, aucun ordre d\'arrêt envoyé.</span>'
      : !e.controle ? `<span>Prise Box Maroc : ordre d'arrêt envoyé à l'activation${p.derniereExtinction ? ` (accepté à ${heure(p.derniereExtinction)})` : p.derniereErreur ? ` mais NON accepté (${esc(p.derniereErreur)})` : ''}. Contrôle toutes les 30 s non lancé.</span>`
      : p.derniereErreur ? `<span class="bad">Prise Box Maroc : état NON lu (${esc(p.derniereErreur)}) — ${p.echecsDeSuite} échec(s) de suite, dernier essai à ${heure(p.dernierEnvoi)}.</span>`
      : `<span class="ok">Prise Box Maroc : ${p.allumee ? 'allumée' : 'éteinte'}${p.puissanceW != null ? ` (${String(p.puissanceW).replace('.', ',')} W)` : ''} à ${heure(p.dernierSucces)}, état relu toutes les 30 s.${p.derniereExtinction ? ` Dernière extinction par Vidéoflix à ${heure(p.derniereExtinction)}.` : ''}</span>`;
    const auto = e.arretAutoDansSec != null ? ` Arrêt automatique dans ${Math.ceil(e.arretAutoDansSec / 60)} min sans activité.` : '';
    const h = (p.historique || []).slice(0, 10).map((x) => `<li>${heure(x.a)} · ${esc(x.origine)} · ${x.on == null ? '—' : x.on ? 'allumée' : 'éteinte'}${x.w != null ? ` (${String(x.w).replace('.', ',')} W)` : ''} → ${esc(x.action)}</li>`).join('');
    const hist = h ? `<details><summary class="small">Derniers contrôles de la prise</summary><ul class="small muted">${h}</ul></details>` : '';
    return `<p><strong class="ok">● Émulateur actif</strong> — ${e.lecturesEnCours} lecture(s) en cours.${auto}</p><p>${prise}</p>${hist}`;
  }
  const coupe = e.coupe
    ? `<strong class="ok">● Émulateur arrêté — coupure vérifiée : 0 connexion au portail, 0 lecture.</strong>`
    : `<strong class="bad">● Arrêt en cours : ${e.connexions} connexion(s) encore ouverte(s)…</strong>`;
  const refus = e.refuseesDepuisArret ? ` ${e.refuseesDepuisArret} demande(s) bloquée(s) depuis l'arrêt.` : '';
  return `<p>${coupe}</p><p class="muted small">Aucune requête ne part vers le portail.${refus}${e.arreteA ? ` Arrêté ${e.arretAuto ? 'automatiquement (30 min sans activité) ' : ''}à ${heure(e.arreteA)}.` : ''}</p>`;
}

/** Paramètres › Contenu adultes : afficher / masquer, et changer le code, avec le code à 4 chiffres (demande de Xavier, 16/12). */
async function renderAdultesPanel(el) {
  const draw = (e) => {
    el.innerHTML = `<h2>Contenu adultes</h2>
      <p>${e.visibles ? '<strong>Affiché</strong> : la catégorie « Adultes » apparaît dans TV, Séries et Films.' : '<strong>Masqué</strong> : chaînes, films et séries pour adultes n\'apparaissent nulle part, recherche comprise.'}</p>
      <p class="muted small">${e.codeDefini ? 'Chaque changement demande le code à 4 chiffres.' : 'Aucun code pour le moment : vous allez en choisir un.'}</p>
      <div class="actions"><button class="btn primary" id="adultes-bascule">${e.visibles ? 'Masquer' : 'Afficher'}</button>
      ${e.codeDefini ? '<button class="btn" id="adultes-code">Modifier le code</button>' : ''}</div>`;
    el.querySelector('#adultes-bascule').onclick = () => codeDialog(e, { visibles: !e.visibles });
    el.querySelector('#adultes-code')?.addEventListener('click', () => codeDialog(e, { visibles: e.visibles, changer: true }));
  };
  const codeDialog = (e, { visibles, changer = false }) => {
    const champ = (id, label) => `<div class="field"><label for="${id}">${label}</label><input id="${id}" type="password" inputmode="numeric" pattern="[0-9]{4}" maxlength="4" autocomplete="off" required></div>`;
    const nouveau = changer || !e.codeDefini;
    dialog.innerHTML = `<h2>${changer ? 'Modifier le code' : visibles ? 'Afficher le contenu adultes' : 'Masquer le contenu adultes'}</h2>
      <form id="cf" novalidate>${e.codeDefini ? champ('code', changer ? 'Code actuel' : 'Code à 4 chiffres') : ''}
      ${nouveau ? champ('n1', 'Nouveau code (4 chiffres)') + champ('n2', 'Nouveau code, encore une fois') : ''}
      <p class="bad" id="cf-err" hidden></p>
      <div class="actions"><button class="btn primary" id="cf-ok">Valider</button><button type="button" class="btn" id="cancel">Annuler</button></div></form>`;
    dialog.showModal();
    dialog.querySelector('#cancel').onclick = () => dialog.close();
    // Erreurs affichées dans la fenêtre : un toast passerait derrière, et la validation native du navigateur
    // ne s'affiche pas dans l'appli Android (« Valider ne fait rien », 16/12).
    const err = (m) => { const p = dialog.querySelector('#cf-err'); p.textContent = m; p.hidden = !m; };
    // Dernier chiffre du dernier champ tapé : on valide tout seul (sur le téléphone, le clavier qui se ferme
    // déplace la fenêtre au moment du toucher et « Valider » ne recevait pas le clic).
    const dernier = dialog.querySelector(nouveau ? '#n2' : '#code');
    dernier.addEventListener('input', () => { if (dernier.value.replace(/\D/g, '').length === 4) dialog.querySelector('#cf').requestSubmit(); });
    dialog.querySelector('#cf').onsubmit = async (ev) => {
      ev.preventDefault();
      const v = (id) => (dialog.querySelector(`#${id}`)?.value || '').replace(/\D/g, '');
      if (e.codeDefini && v('code').length !== 4) return err('Tapez le code à 4 chiffres');
      if (nouveau && v('n1').length !== 4) return err('Le nouveau code doit faire 4 chiffres');
      if (nouveau && v('n1') !== v('n2')) return err('Les deux nouveaux codes sont différents');
      err('');
      const ok = dialog.querySelector('#cf-ok');
      ok.disabled = true;
      ok.textContent = 'Enregistrement…';
      const lent = setTimeout(() => err('Le serveur est occupé (mise à jour en cours) : patientez, ça va passer.'), 4000);
      try {
        const r = await api('/api/adultes', { method: 'POST', body: { visibles, code: e.codeDefini ? v('code') : undefined, nouveauCode: nouveau ? v('n1') : undefined } });
        dialog.close();
        toast(changer ? 'Code modifié' : r.visibles ? 'Contenu adultes affiché' : 'Contenu adultes masqué');
        draw(r);
      } catch (x) { err(x.message); ok.disabled = false; ok.textContent = 'Valider'; }
      finally { clearTimeout(lent); }
    };
  };
  try { draw(await api('/api/adultes')); } catch (err) { el.innerHTML = `<p class="muted">${esc(err.message)}</p>`; }
}

async function renderMagPanel(el) {
  const draw = (e) => {
    el.innerHTML = `<h2>Émulateur MAG (abonnement Box Maroc)</h2>
      <p class="muted small">Le vrai boîtier et Vidéoflix ne doivent jamais utiliser l'abonnement en même temps. À l'activation, Vidéoflix éteint la prise Box Maroc, puis (si vous lancez le contrôle) relit son état toutes les 30 s et l'éteint si elle est rallumée. Arrêté : plus aucune requête vers le portail, lectures en cours coupées.</p>
      <div id="mag-state">${magStatus(e)}</div>
      <div class="actions">${e.actif
        ? '<button class="btn danger" id="mag-off">Arrêter l\'émulateur MAG</button>'
        : '<button class="btn primary" id="mag-on">Activer l\'émulateur MAG</button>'}
        ${e.actif ? `<button class="btn" id="mag-ctrl">${e.controle ? 'Arrêter le contrôle de la prise' : 'Lancer le contrôle de la prise'}</button>` : ''}</div>
      <details><summary class="small">Prise Box Maroc (Maison Plaisir)</summary>
        <div class="field"><label for="p-url">Adresse de Maison Plaisir</label><input id="p-url" value="${esc(e.priseUrl)}"></div>
        <div class="field"><label for="p-id">Identifiant de la prise</label><input id="p-id" value="${esc(e.priseId)}"></div>
        <div class="field"><label for="p-cle">Clé de service</label><input id="p-cle" value="${esc(e.priseCleHint)}" placeholder="Clé Vidéoflix de Maison Plaisir" autocomplete="off"></div>
        <div class="actions"><button class="btn" id="p-save">Enregistrer la prise</button></div>
      </details>`;
    const q = (id) => el.querySelector(`#${id}`);
    const send = async (body, msg) => {
      el.querySelectorAll('button').forEach((b) => { b.disabled = true; });
      try { const r = await api('/api/mag/emulateur', { method: 'POST', body }); draw(r); drawMagBtn(r); if (msg) toast(msg(r)); }
      catch (err) { toast(err.message, true); draw(await api('/api/mag/emulateur')); }
    };
    q('mag-on')?.addEventListener('click', () => magActiverDialog((controle) => send({ actif: true, controle }, () => `Émulateur MAG activé ${controle ? 'avec' : 'sans'} contrôle de la prise`)));
    q('mag-ctrl')?.addEventListener('click', () => send({ controle: !e.controle }, (r) => (r.controle ? 'Contrôle de la prise lancé (toutes les 30 s)' : 'Contrôle de la prise arrêté')));
    q('mag-off')?.addEventListener('click', () => send({ actif: false }, (r) => (r.coupe ? 'Émulateur MAG arrêté : 0 connexion restante' : `Attention : ${r.connexions} connexion(s) encore ouverte(s)`)));
    q('p-save').addEventListener('click', () => send({ prise: { url: q('p-url').value, id: q('p-id').value, cle: q('p-cle').value } }, () => 'Prise enregistrée'));
  };
  draw(await api('/api/mag/emulateur'));
  // État tenu à jour tant que la page est ouverte (état de la prise relu toutes les 30 s, connexions).
  clearInterval(magTimer);
  magTimer = setInterval(async () => {
    if (!document.body.contains(el)) { clearInterval(magTimer); return; }
    try { const e = await api('/api/mag/emulateur', { background: true }); const st = el.querySelector('#mag-state'); if (st) st.innerHTML = magStatus(e); } catch { /* serveur occupé */ }
  }, 5000);
}

initPlayer();
render();

// ---------------------------------------------------------------------------
// Bouton « Mettre à jour » : nouvelles chaînes, films, séries et épisodes depuis la dernière fois
// ---------------------------------------------------------------------------
const updateBtn = document.getElementById('update-btn');
function updateSummary(st) {
  const plural = (n, one, many) => `${n} ${n > 1 ? many : one}`;
  const parts = [[st.added.live, 'chaîne', 'chaînes'], [st.added.movie, 'film', 'films'], [st.added.series, 'épisode', 'épisodes']]
    .filter(([n]) => n > 0).map(([n, one, many]) => plural(n, one, many));
  const errors = st.sources.filter((s) => s.state === 'erreur').map((s) => s.name);
  return (parts.length ? `Mise à jour terminée. Nouveautés : ${parts.join(', ')}.` : 'Mise à jour terminée : rien de nouveau.')
    + (st.removed ? ` ${st.removed} flux disparus retirés.` : '') + (errors.length ? ` Échec : ${errors.join(', ')}.` : '');
}
// Pendant la mise à jour : bouton désactivé, sans compteur (« 13/14 » qui restait affiché pendant qu'Archive.org
// finissait faisait recliquer et relancer une mise à jour, remarque de Xavier du 16/12). Serveur lent à répondre :
// on attend et on redemande, sans jamais rendre le bouton tant que le serveur n'a pas dit « terminé ».
let watchingUpdate = false;
async function watchUpdate() {
  if (watchingUpdate) return;
  watchingUpdate = true;
  updateBtn.classList.add('running');
  updateBtn.disabled = true;
  updateBtn.textContent = 'Mise à jour…';
  for (let fails = 0; fails < 100;) {
    const st = await api('/api/update', { background: true }).catch(() => null);
    if (!st) { fails++; await new Promise((r) => setTimeout(r, 3000)); continue; }
    fails = 0;
    const left = st.sources.filter((s) => s.state === 'en cours').map((s) => s.name);
    if (!st.running) {
      toast(updateSummary(st), st.sources.some((s) => s.state === 'erreur'));
      render();
      break;
    }
    updateBtn.title = left.length ? `Encore en cours : ${left.join(', ')}` : '';
    await new Promise((r) => setTimeout(r, 3000));
  }
  watchingUpdate = false;
  updateBtn.classList.remove('running');
  updateBtn.disabled = false;
  updateBtn.textContent = 'Mettre à jour';
  updateBtn.title = 'Récupère les nouvelles chaînes, films, séries et épisodes depuis la dernière fois';
}
updateBtn.addEventListener('click', async () => {
  if (updateBtn.classList.contains('running') || watchingUpdate) return;
  try { await api('/api/update', { method: 'POST' }); watchUpdate(); } catch (err) { toast(err.message, true); }
});
api('/api/update', { background: true }).then((st) => { if (st.running) watchUpdate(); }).catch(() => {});

// ---------------------------------------------------------------------------
// Interrupteur MAG dans la barre du haut (à côté de « Mettre à jour »), demande de Xavier du 16/12
// ---------------------------------------------------------------------------
const magBtn = document.getElementById('mag-btn');
let wasActive = false;
function drawMagBtn(e) {
  if (!magBtn || !e) return;
  magBtn.dataset.actif = e.actif ? '1' : '';
  magBtn.classList.toggle('mag-on', e.actif);
  magBtn.classList.toggle('mag-warn', e.actif && !!e.prise?.derniereErreur);
  if (magBtn.dataset.actif === '' && wasActive && e.arretAuto) toast('Émulateur MAG arrêté automatiquement après 30 min sans activité');
  wasActive = !!e.actif;
  magBtn.textContent = e.actif ? '● MAG actif' : '○ MAG arrêté';
  magBtn.title = e.actif
    ? `Émulateur MAG actif${e.prise?.derniereErreur ? ` — prise Box Maroc : ${e.prise.derniereErreur}` : e.controle ? ' — prise Box Maroc contrôlée toutes les 30 s' : ' — prise Box Maroc éteinte à l\'activation, sans contrôle'}. Cliquer pour l'arrêter.`
    : `Émulateur MAG arrêté${e.arretAuto ? ' automatiquement (30 min sans activité)' : ''}${e.coupe ? ' — 0 connexion au portail' : ''}. Cliquer pour l'activer.`;
  if (e.actif && e.arretAutoDansSec != null) magBtn.title += ` Arrêt automatique dans ${Math.ceil(e.arretAutoDansSec / 60)} min sans activité.`;
}
/** Activation de l'émulateur : contrôle de la prise toutes les 30 s ou non (l'ordre d'arrêt initial part dans les deux cas). */
function magActiverDialog(onChoix) {
  dialog.innerHTML = `<h2>Activer l'émulateur MAG</h2>
    <p>La prise Box Maroc reçoit un ordre d'arrêt tout de suite. Ensuite, faut-il contrôler son état toutes les 30 s et l'éteindre si elle se rallume ?</p>
    <div class="actions"><button class="btn primary" id="mag-avec">Avec contrôle</button><button class="btn" id="mag-sans">Sans contrôle</button><button class="btn" id="cancel">Annuler</button></div>`;
  dialog.showModal();
  dialog.querySelector('#cancel').onclick = () => dialog.close();
  dialog.querySelector('#mag-avec').onclick = () => { dialog.close(); onChoix(true); };
  dialog.querySelector('#mag-sans').onclick = () => { dialog.close(); onChoix(false); };
}
async function refreshMagBtn() { try { drawMagBtn(await api('/api/mag/emulateur', { background: true })); } catch { /* serveur occupé */ } }
async function magBasculer(body) {
  magBtn.disabled = true;
  try {
    const r = await api('/api/mag/emulateur', { method: 'POST', body });
    drawMagBtn(r);
    toast(r.actif ? (r.prise?.derniereErreur ? `Émulateur actif, mais la prise n'a pas répondu : ${r.prise.derniereErreur}` : `Émulateur MAG activé : prise Box Maroc coupée, ${r.controle ? 'contrôlée toutes les 30 s' : 'sans contrôle'}`)
      : (r.coupe ? 'Émulateur MAG arrêté : 0 connexion restante' : `Attention : ${r.connexions} connexion(s) encore ouverte(s)`), r.actif && !!r.prise?.derniereErreur);
    if (location.hash.startsWith('#/settings')) render();
  } catch (err) { toast(err.message, true); }
  magBtn.disabled = false;
}
magBtn?.addEventListener('click', () => {
  if (magBtn.dataset.actif) return magBasculer({ actif: false });
  magActiverDialog((controle) => magBasculer({ actif: true, controle }));
});
refreshMagBtn();
setInterval(refreshMagBtn, 15000);

// Appli Android : son script ferme le clavier dès qu'on touche ailleurs qu'un champ ; dans une fenêtre, la fenêtre
// se recentre alors sous le doigt et le bouton touché ne reçoit pas le clic. Pas de fermeture du clavier dans une fenêtre.
// Le bouton touché agit donc dès le contact du doigt, avant que le clavier ne se ferme (« Valider ne fait rien », 16/12).
window.addEventListener('touchstart', (e) => {
  if (!e.target.closest?.('dialog')) return;
  e.stopPropagation();
  const btn = e.target.closest('button');
  if (!btn || btn.disabled || e.touches.length > 1) return;
  e.preventDefault();   // ni perte du focus du champ, ni clavier qui se ferme, ni second clic
  btn.click();
}, { capture: true, passive: false });

// Nouvelle version installée sur le NAS : la page se recharge seule (plus besoin de Ctrl+F5), hors lecture en cours.
let versionChargee = null;
async function verifierVersion() {
  try {
    const { version } = await api('/api/settings', { background: true });
    if (versionChargee === null) versionChargee = version;
    else if (version && version !== versionChargee && document.getElementById('player')?.hidden !== false) location.reload();
  } catch { /* serveur en cours de redémarrage */ }
}
verifierVersion();
setInterval(verifierVersion, 60000);
