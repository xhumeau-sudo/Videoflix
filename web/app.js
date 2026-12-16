import { api, esc, toast, fmtDate } from './api.js';
import { play, initPlayer } from './player.js';

const view = document.getElementById('view');
const searchInput = document.getElementById('search-input');
const dialog = document.getElementById('dialog');
const TAB_KIND = { live: 'live', series: 'series', movies: 'movie' };
const KIND_TAB = { live: 'live', series: 'series', movie: 'movies' };
const KIND_LABEL = { live: 'TV en direct', series: 'Séries', movie: 'Films' };
const TYPE_LABEL = { 'm3u-file': 'Fichier M3U', 'm3u-url': 'Adresse M3U/M3U8', jellyfin: 'Bibliothèque Jellyfin (NAS)', mag: 'Portail MAG', archive: 'Archive.org', blender: 'Films libres Blender' };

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
    view.innerHTML = `<p class="empty">${esc(err.message)}</p>`;
  }
}
window.addEventListener('hashchange', () => { render(); view.focus({ preventScroll: true }); window.scrollTo(0, 0); });

function setQuery(params) {
  const { parts, query } = parseHash();
  for (const [k, v] of Object.entries(params)) { if (v) query.set(k, v); else query.delete(k); }
  const qs = query.toString();
  location.hash = `#/${parts.map(encodeURIComponent).join('/')}${qs ? `?${qs}` : ''}`;
}

// ---------------------------------------------------------------------------
// Cartes
// ---------------------------------------------------------------------------
function card(c) {
  const img = c.image ? `<img src="${esc(c.image)}" alt="" loading="lazy" onerror="this.replaceWith(Object.assign(document.createElement('span'),{className:'fallback',textContent:this.closest('.card').dataset.title}))">` : `<span class="fallback">${esc(c.title)}</span>`;
  const badges = [c.isNew ? '<span class="badge new">Nouveau</span>' : '', c.nas ? '<span class="badge nas">NAS</span>' : '', c.quality ? `<span class="badge">${esc(c.quality)}</span>` : ''].join('');
  const sub = c.kind === 'live' ? '' : [c.year, c.rating ? `★ ${c.rating}` : '', c.kind === 'series' && c.episodes ? `${c.episodes} ép.` : ''].filter(Boolean).join(' · ');
  return `<a class="card ${c.kind}" href="#/item/${encodeURIComponent(c.key)}" data-title="${esc(c.title)}">
    <div class="art">${img}<div class="badges">${badges}</div></div>
    <div class="card-title">${esc(c.title)}</div>${sub ? `<div class="card-sub">${esc(sub)}</div>` : ''}</a>`;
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

// TV en direct : continent, puis pays, puis rubrique, puis qualité (choix obligatoires, dans cet ordre,
// mémorisés). La liste des chaînes n'apparaît qu'une fois les quatre choix faits.
const LIVE_STEPS = ['continent', 'country', 'category', 'quality'];
const LIVE_LABELS = { continent: 'Continent', country: 'Pays', category: 'Rubrique', quality: 'Qualité' };
const LIVE_HINTS = { continent: 'Choisis un continent.', country: 'Choisis un pays.', category: 'Choisis une rubrique.', quality: 'Choisis une qualité.' };
function liveQuery(query) {
  if (!LIVE_STEPS.some((k) => query.has(k))) {
    let saved = null;
    try { saved = JSON.parse(localStorage.getItem('vfx:live') || 'null'); } catch {}
    for (const k of LIVE_STEPS) if (saved?.[k]) query.set(k, saved[k]);
  }
}
function saveLive(choices) {
  try { localStorage.setItem('vfx:live', JSON.stringify(choices)); } catch {}
}
function liveChipRow(key, options, choices) {
  const href = (v) => {
    const q = new URLSearchParams();
    for (const k of LIVE_STEPS) { if (k === key) { q.set(k, v); break; } if (choices[k]) q.set(k, choices[k]); }
    return `#/live?${q}`;
  };
  return `<div class="geo-label">${LIVE_LABELS[key]}</div><div class="geo">${options.map((o) =>
    `<a class="chip ${choices[key] === o.name ? 'active' : ''}" href="${href(o.name)}">${esc(o.name)}<span class="n">${o.count}</span></a>`).join('')}</div>`;
}

async function renderLive(query) {
  liveQuery(query);
  const qs = new URLSearchParams();
  for (const k of LIVE_STEPS) if (query.get(k)) qs.set(k, query.get(k));
  const url = `/api/tabs/live?${qs}`;
  const draw = (data) => {
    // Chaque choix n'est gardé que s'il existe encore et que les précédents sont faits.
    const options = { continent: data.geo.continents, country: data.geo.countries, category: data.steps.categories, quality: data.steps.qualities };
    const choices = {};
    let missing = null;
    for (const k of LIVE_STEPS) {
      const v = query.get(k);
      if (!missing && v && options[k].some((o) => o.name === v)) choices[k] = v;
      else if (!missing) missing = k;
    }
    saveLive(choices);
    const bars = LIVE_STEPS.filter((k, i) => i === 0 || choices[LIVE_STEPS[i - 1]]).map((k) => liveChipRow(k, options[k], choices)).join('');
    const items = !missing ? (data.rows[0]?.items ?? []) : [];
    const where = [choices.country, choices.category, choices.quality].filter(Boolean).join(' · ');
    view.innerHTML = `<div class="page-head"><h1>TV en direct</h1>${where ? `<span class="muted">${esc(where)}</span>` : ''}</div>
      ${bars}
      ${missing ? `<p class="empty">${LIVE_HINTS[missing]}</p>`
        : `<div class="row-head"><h2>${items.length} ${items.length > 1 ? 'chaînes' : 'chaîne'}</h2></div><div class="grid live">${items.map(card).join('') || '<p class="empty">Aucune chaîne.</p>'}</div>`}`;
    view.dataset.tab = 'live';
  };
  const cached = tabCache(url);
  if (cached) draw(cached);
  else view.innerHTML = '<div class="page-head"><h1>TV en direct</h1><span class="muted">Chargement…</span></div>';
  const data = await api(url);
  if (location.hash.replace(/^#\/?/, '').split('?')[0] !== 'live') return;
  saveTabCache(url, data);
  if (!cached || JSON.stringify(cached) !== JSON.stringify(data)) draw(data);
}

// Rangées de boutons des onglets Films et Séries.
function chipRow(label, key, values, query, allLabel) {
  if (!values.length) return '';
  const { parts } = parseHash();
  const href = (v) => {
    const q = new URLSearchParams(query);
    if (v) q.set(key, v); else q.delete(key);
    const qs = q.toString();
    return `#/${parts.map(encodeURIComponent).join('/')}${qs ? `?${qs}` : ''}`;
  };
  const cur = query.get(key) || '';
  const chip = (v, text) => `<a class="chip ${cur === v ? 'active' : ''}" href="${href(v)}">${esc(text)}</a>`;
  return `<div class="geo-label">${label}</div><div class="geo">${chip('', allLabel)}${values.map((v) => chip(v, v)).join('')}</div>`;
}
function chipBars(kind, data, query) {
  return [
    chipRow('Catégorie', 'category', data.filters.categories, query, 'Toutes les catégories'),
    chipRow('Qualité', 'quality', data.filters.qualities, query, 'Toutes les qualités'),
  ].join('');
}

async function renderTab(kind, query) {
  if (kind === 'live') return renderLive(query);
  const qs = new URLSearchParams();
  for (const k of ['quality', 'category', 'genre']) if (query.get(k)) qs.set(k, query.get(k));
  const url = `/api/tabs/${kind}?${qs}`;
  const draw = (data) => {
    const rows = data.rows.map((r) => `<section class="row">
        <div class="row-head"><h2>${esc(r.category)}</h2>
          <a href="#/cat/${kind}/${encodeURIComponent(r.category)}${qs.toString() ? `?${qs}` : ''}">Tout voir (${r.total})</a></div>
        <div class="${query.get('category') ? 'grid' : 'strip'} ${kind === 'live' ? 'live' : ''}">${r.items.map(card).join('')}</div>
      </section>`).join('');
    const where = kind === 'live' && (query.get('country') || query.get('continent')) ? ` · ${esc(query.get('country') || query.get('continent'))}` : '';
    view.innerHTML = `<div class="page-head"><h1>${KIND_LABEL[kind]}</h1><span class="muted">${data.total} ${kind === 'live' ? (data.total > 1 ? 'chaînes' : 'chaîne') : (data.total > 1 ? 'titres' : 'titre')}${where}</span>
        ${data.enriching ? `<span class="muted small">Fiches en cours de récupération (${data.enriching} restantes)…</span>` : ''}</div>
      ${chipBars(kind, data, query)}
      ${kind !== 'live' ? filterBar(kind, data.filters, query, { withCategory: false, withQuality: false }) : ''}
      ${rows || `<p class="empty">Rien à afficher ici pour l'instant. Ajoutez des sources dans l'écran <a href="#/sources">Sources</a>.</p>`}`;
    bindFilters();
    view.dataset.tab = KIND_TAB[kind];
  };
  const cached = tabCache(url);
  if (cached) draw(cached);
  else view.innerHTML = `<div class="page-head"><h1>${KIND_LABEL[kind]}</h1><span class="muted">Chargement…</span></div>`;
  const data = await api(url);
  if (location.hash.replace(/^#\/?/, '').split('?')[0] !== KIND_TAB[kind]) return; // écran changé entre-temps
  saveTabCache(url, data);
  if (!cached || JSON.stringify(cached) !== JSON.stringify(data)) {
    const y = window.scrollY;
    draw(data);
    if (cached) window.scrollTo(0, y);
  }
}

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
document.getElementById('search-form').addEventListener('submit', (e) => { e.preventDefault(); searchInput.dispatchEvent(new Event('input')); });

async function renderSearch(q) {
  if (searchInput.value.trim() !== q) searchInput.value = q;
  const data = await api(`/api/search?q=${encodeURIComponent(q)}`);
  const section = (kind) => data.results[kind].length ? `<section class="row"><div class="row-head"><h2>${KIND_LABEL[kind]}</h2><span class="muted">${data.results[kind].length}</span></div>
    <div class="grid ${kind === 'live' ? 'live' : ''}">${data.results[kind].map(card).join('')}</div></section>` : '';
  const body = ['live', 'series', 'movie'].map(section).join('');
  view.innerHTML = `<div class="page-head"><h1>Recherche : « ${esc(q)} »</h1></div>${body || '<p class="empty">Aucun résultat dans vos sources.</p>'}`;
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
      <td class="actions"><button class="btn" data-play="${s.id}" ${s.status === 'dead' ? 'disabled' : ''}>Lire</button>
        ${s.id !== bestId && s.status !== 'dead' ? `<button class="btn" data-choose="${s.id}" ${ctx}>Choisir par défaut</button>` : ''}</td></tr>`).join('');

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
            ${ep.streams.length > 1 ? `<details><summary class="small muted">Autres flux (${ep.streams.length})</summary><table>${streamRows(ep.streams, ep.best.id, `data-season="${ep.season}" data-episode="${ep.episode}"`)}</table></details>` : ''}
          </div>
          <div class="actions"><button class="btn primary" data-play="${ep.best.id}" data-title="${esc(`${d.title} – S${ep.season}E${ep.episode}`)}">Lire</button>
            ${ep.best.nas ? `<button class="btn" data-played="${ep.best.id}" data-value="${ep.played ? 0 : 1}">${ep.played ? 'Marquer non vu' : 'Marquer vu'}</button>` : ''}</div>
        </div>`).join('')}</div>`).join('')}
    </section>`;
  }

  view.innerHTML = `<article class="detail ${d.kind}">
    <div>${poster}</div>
    <div>
      <h1>${esc(d.title)}</h1>
      <div class="facts">${facts.map((f) => `<span>${esc(f)}</span>`).join('')}</div>
      ${d.categories?.length ? `<div class="facts">${d.categories.map((c) => `<a href="#/cat/${d.kind}/${encodeURIComponent(c)}">${esc(c)}</a>`).join(' ')}</div>` : ''}
      ${d.overview ? `<p class="overview">${esc(d.overview)}</p>` : d.kind !== 'live' ? '<p class="muted">Pas de résumé pour ce titre.</p>' : ''}
      <div class="actions">
        ${d.best ? `<button class="btn primary" data-play="${d.best.id}">Lire</button>` : ''}
        ${d.kind !== 'live' ? '<button class="btn" id="fix-meta">Corriger la fiche</button>' : ''}
        ${d.manualStream ? '<button class="btn" id="auto-stream">Revenir au choix automatique</button>' : ''}
      </div>
      ${d.kind !== 'series' ? `<section class="streams"><h2>Flux disponibles (${d.streams.length})</h2><table>${streamRows(d.streams, d.best?.id, '')}</table></section>` : ''}
    </div>
  </article>${seasonsHtml}`;

  view.querySelectorAll('[data-play]').forEach((b) => b.addEventListener('click', () => play(b.dataset.play, b.dataset.title || d.title)));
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
}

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
async function renderSources() {
  const [sources, test] = await Promise.all([api('/api/sources'), api('/api/streams/test')]);
  const row = (s) => {
    const details = [];
    if (s.type === 'm3u-url') details.push(esc(s.config.url));
    if (s.type === 'jellyfin') details.push(`Serveur : ${esc(s.config.url)}`, `Clé API : ${esc(s.config.apiKey)}`);
    if (s.type === 'mag') details.push(`Boîtier émulé : ${esc(s.config.model)}`, `Adresse MAC à faire enregistrer chez le fournisseur : <span class="mac">${esc(s.config.mac)}</span>`);
    if (s.config.frenchOnly) details.push('Français uniquement');
    return `<div class="panel source ${s.enabled ? '' : 'disabled'}">
      <div>
        <h3>${esc(s.name)}</h3>
        <div class="muted small">${esc(TYPE_LABEL[s.type])} · ${s.entryCount} entrées · mise à jour : ${esc(fmtDate(s.lastRefresh))}${s.refreshing ? ' · rafraîchissement en cours…' : ''}</div>
        ${details.map((x) => `<div class="small">${x}</div>`).join('')}
        ${s.lastError ? `<div class="err small">${esc(s.lastError)}</div>` : ''}
      </div>
      <div class="actions">
        <button class="btn" data-act="toggle" data-id="${s.id}">${s.enabled ? 'Désactiver' : 'Activer'}</button>
        <button class="btn" data-act="refresh" data-id="${s.id}">Rafraîchir</button>
        <button class="btn" data-act="rename" data-id="${s.id}">Renommer</button>
        <a class="btn" href="/api/sources/${s.id}/export" download>Exporter (Excel)</a>
        ${s.type !== 'mag' && s.type !== 'jellyfin' ? `<a class="btn" href="/api/sources/${s.id}/export?format=m3u" download>Exporter (M3U)</a>` : ''}
        ${['jellyfin', 'mag', 'm3u-url', 'archive'].includes(s.type) ? `<button class="btn" data-act="edit" data-id="${s.id}">Modifier</button>` : ''}
        ${s.type === 'jellyfin' ? `<button class="btn" data-act="scan" data-id="${s.id}">Scanner la bibliothèque</button>` : ''}
        <button class="btn danger" data-act="delete" data-id="${s.id}">Supprimer</button>
      </div></div>`;
  };
  const pct = test.total ? Math.round((test.done / test.total) * 100) : 0;
  view.innerHTML = `<div class="page-head"><h1>Sources</h1><span class="muted">${sources.length} source(s)</span></div>
    <div class="actions" style="margin-bottom:16px">
      <button class="btn primary" id="add-source">Ajouter une source</button>
      <button class="btn" id="add-suggested">Ajouter une source suggérée</button>
      <button class="btn" id="test-streams" ${test.running ? 'disabled' : ''}>Tester les flux</button>
    </div>
    <div class="panel"><strong>Test des flux</strong>
      <div class="muted small">${test.running ? `En cours : ${test.done}/${test.total} (${test.dead} hors service)` : `Dernier test : ${esc(fmtDate(test.last))}${test.total ? ` · ${test.total} flux, ${test.dead} hors service écartés` : ''}`}.
      Les flux du NAS et du portail MAG ne sont pas sondés un par un.</div>
      ${test.running ? `<div class="progress"><span style="width:${pct}%"></span></div>` : ''}</div>
    ${sources.map(row).join('') || '<p class="empty">Aucune source. Commencez par « Ajouter une source suggérée ».</p>'}`;

  view.querySelector('#add-source').addEventListener('click', () => sourceDialog());
  view.querySelector('#add-suggested').addEventListener('click', suggestedDialog);
  view.querySelector('#test-streams').addEventListener('click', async () => { await api('/api/streams/test', { method: 'POST', body: {} }); toast('Test des flux lancé'); render(); });
  view.querySelectorAll('[data-act]').forEach((b) => b.addEventListener('click', () => sourceAction(b.dataset.act, sources.find((s) => s.id === Number(b.dataset.id)), b)));
  if (test.running || sources.some((s) => s.refreshing)) setTimeout(() => { if (parseHash().parts[0] === 'sources' && !dialog.open) render(); }, 3000);
}

async function sourceAction(act, s, btn) {
  try {
    if (act === 'toggle') await api(`/api/sources/${s.id}`, { method: 'PATCH', body: { enabled: !s.enabled } });
    if (act === 'refresh') {
      btn.disabled = true; btn.textContent = 'Rafraîchissement…';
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
        <option value="m3u-url">Adresse M3U/M3U8</option><option value="m3u-file">Fichier M3U importé</option>
        <option value="jellyfin">Bibliothèque Jellyfin (NAS)</option><option value="mag">Portail MAG (abonnement)</option></select></div>
      <div class="field"><label for="name">Nom de la source</label><input id="name" required></div>`}
      <div data-for="m3u-url"><div class="field"><label for="url">Adresse de la playlist</label><input id="url" type="url" value="${esc(c.url || '')}" placeholder="https://…/playlist.m3u8"></div>
        <label class="check"><input type="checkbox" id="liveOnly" ${c.liveOnly ? 'checked' : ''}> Liste de chaînes : tout ranger dans TV en direct</label>
        <label class="check"><input type="checkbox" id="frenchOnly" ${c.frenchOnly ? 'checked' : ''}> Ne garder que le français</label></div>
      <div data-for="m3u-file"><div class="field"><label for="file">Fichier .m3u / .m3u8</label><input id="file" type="file" accept=".m3u,.m3u8,audio/x-mpegurl,application/vnd.apple.mpegurl,text/plain"></div></div>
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
    const config = t === 'm3u-url' ? { url: $('url').value, liveOnly: $('liveOnly').checked, frenchOnly: $('frenchOnly').checked, theme: c.theme }
      : t === 'jellyfin' ? { url: $('jurl').value, apiKey: $('jkey').value, userName: $('juser').value }
        : t === 'mag' ? { portal: $('portal').value, mac: $('mac').value, model: $('model').value }
          : t === 'archive' ? { maxItems: Number($('max').value) } : {};
    try {
      if (existing) await api(`/api/sources/${existing.id}`, { method: 'PATCH', body: { config } });
      else if (t === 'm3u-file') {
        const f = $('file').files[0];
        if (!f) return toast('Choisissez un fichier', true);
        await api(`/api/sources/upload?name=${encodeURIComponent($('name').value)}`, { method: 'POST', raw: await f.text() });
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
async function renderSettings() {
  const s = await api('/api/settings');
  view.innerHTML = `<div class="page-head"><h1>Paramètres</h1></div>
    <form id="f" class="panel">
      <h2>Fiches TMDB</h2>
      <div class="field"><label for="tmdb">Clé API TMDB (gratuite, sur themoviedb.org → Paramètres → API)</label>
        <input id="tmdb" value="${esc(s.tmdbKeyHint)}" placeholder="Clé v3 ou jeton de lecture v4" autocomplete="off"></div>
      <h2>Automatismes</h2>
      <div class="field"><label for="refresh">Rafraîchir les sources toutes les (heures, 0 = jamais)</label><input id="refresh" type="number" min="0" value="${esc(s.autoRefreshHours)}"></div>
      <div class="field"><label for="test">Tester les flux toutes les (heures, 0 = jamais)</label><input id="test" type="number" min="0" value="${esc(s.autoTestHours)}"></div>
      <label class="check"><input type="checkbox" id="after" ${s.testAfterRefresh ? 'checked' : ''}> Tester les flux d'une source après chaque rafraîchissement manuel</label>
      <h2>Lecture</h2>
      <label class="check"><input type="checkbox" id="proxy" ${s.useProxy ? 'checked' : ''}> Faire passer les flux publics par le serveur Vidéoflix (évite les blocages du navigateur)</label>
      <div class="actions"><button class="btn primary">Enregistrer</button></div>
    </form>
    <p class="muted small">Vidéoflix version ${esc(s.version)}. Fiches des films et séries : TMDB (This product uses the TMDB API but is not endorsed or certified by TMDB).</p>`;
  const $ = (id) => view.querySelector(`#${id}`);
  $('f').onsubmit = async (e) => {
    e.preventDefault();
    try {
      await api('/api/settings', { method: 'PUT', body: { tmdbKey: $('tmdb').value, autoRefreshHours: Number($('refresh').value), autoTestHours: Number($('test').value), testAfterRefresh: $('after').checked, useProxy: $('proxy').checked } });
      toast('Paramètres enregistrés');
      render();
    } catch (err) { toast(err.message, true); }
  };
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
async function watchUpdate() {
  updateBtn.classList.add('running');
  for (;;) {
    const st = await api('/api/update').catch(() => null);
    if (!st) break;
    const left = st.sources.filter((s) => s.state === 'en cours').map((s) => s.name);
    if (!st.running) {
      updateBtn.classList.remove('running');
      updateBtn.textContent = 'Mettre à jour';
      toast(updateSummary(st), st.sources.some((s) => s.state === 'erreur'));
      render();
      return;
    }
    updateBtn.textContent = `Mise à jour… (${st.sources.length - left.length}/${st.sources.length})`;
    updateBtn.title = left.length ? `En cours : ${left.join(', ')}` : '';
    await new Promise((r) => setTimeout(r, 3000));
  }
  updateBtn.classList.remove('running');
  updateBtn.textContent = 'Mettre à jour';
}
updateBtn.addEventListener('click', async () => {
  if (updateBtn.classList.contains('running')) return;
  try { await api('/api/update', { method: 'POST' }); watchUpdate(); } catch (err) { toast(err.message, true); }
});
api('/api/update').then((st) => { if (st.running) watchUpdate(); }).catch(() => {});
