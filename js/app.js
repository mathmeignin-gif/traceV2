import { ACTIVITIES, MODES, planRoutes } from './engine.js';
import { createClient } from './ors.js';
import { createMap } from './map.js';
import { createTracker, findPosition, keepAwake } from './live.js';
import { settings, saveSettings, put, remove, all } from './store.js';
import { toGpx } from './gpx.js';
import { dist } from './geo.js';

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const icon = (name, cls = '') => `<svg aria-hidden="true" class="${cls}"><use href="icons/sprite.svg#${name}"/></svg>`;
const num = (v, d = 1) => v.toLocaleString('fr-FR', { maximumFractionDigits: d });
const kmText = (m) => `${(m / 1000).toLocaleString('fr-FR', { minimumFractionDigits: 1, maximumFractionDigits: 1 })} km`;
const duration = (min) => {
  const m = Math.max(0, Math.round(min));
  return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, '0')}`;
};
const dateText = (t) => new Date(t).toLocaleDateString('fr-FR', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' });
const speedOf = (a) => settings.speeds[a] ?? ACTIVITIES[a].speed;
const isIos = /iPhone|iPad|iPod/.test(navigator.userAgent);
const installed = matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;

const ACT_ICON = { marche: 'walk', course: 'run', rando: 'hiking', route: 'bike-fast', vtt: 'bike' };
const MODE_ICON = { boucle: 'sync', retour: 'swap-horizontal', arrivee: 'flag-checkered', surprise: 'dice-multiple' };
const KEY_URL = 'https://account.heigit.org';

const form = {
  km: 10, activity: 'course', mode: 'boucle', nature: true, quiet: true, relief: 'any',
  start: null, startName: '', gps: true, end: null, endName: '', via: null, viaName: '',
  ...settings.form,
};
// À chaque ouverture, le départ est la position actuelle. Le dernier départ ne sert que si elle est introuvable.
if (form.start && !settings.lastStart) saveSettings({ lastStart: { point: form.start, name: form.startName } });
Object.assign(form, { start: null, startName: '', gps: true });
let here = null; // dernière position GPS
let results = null; // { routes, notes, selected, saved }
let outing = null; // sortie en cours
let picking = null; // 'start' | 'end' | 'via' : choix sur la carte
let view = 'plan';
let favorites = new Set();

/* ---------- Divers ---------- */
let toastTimer;
function toast(text, ms = 4200) {
  // Au-dessus du panneau quand la carte est visible, pour ne jamais cacher les boutons.
  const panel = $('#panel').getBoundingClientRect();
  const nav = $('#nav').offsetHeight || 0;
  const lift = panel.top > 100 && !document.body.classList.contains('picking') ? innerHeight - panel.top - nav : 0;
  $('#toast').style.setProperty('--lift', `${Math.max(0, lift)}px`);
  $('#toast').textContent = text;
  $('#toast').classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(hideToast, ms);
}

const hideToast = () => $('#toast').classList.remove('show');

function banner(html, alert = false) {
  const b = $('#banner');
  b.hidden = !html;
  b.classList.toggle('alert', alert);
  if (html && b.dataset.html !== html) b.innerHTML = html;
  b.dataset.html = html ?? '';
}

const api = createClient({
  getKey: () => settings.key,
  onWait: (s) => countdown(s),
  history: {
    load: () => { try { return JSON.parse(localStorage.getItem('trace-appels')) ?? []; } catch { return []; } },
    save: (list) => { try { localStorage.setItem('trace-appels', JSON.stringify(list)); } catch { /* stockage plein */ } },
  },
});

// Ce que la dernière recherche a laissé d'utile si on touche « Autres ».
let last = {};

// Compte à rebours affiché quand la limite de calculs par minute est atteinte.
let countdownTimer;
function countdown(seconds) {
  const until = Date.now() + seconds * 1000;
  clearInterval(countdownTimer);
  const show = () => {
    const left = Math.ceil((until - Date.now()) / 1000);
    if (left <= 0) clearInterval(countdownTimer);
    paintSearch(left > 0 ? `Limite du service gratuit atteinte : je reprends dans ${left} s` : 'Je reprends la recherche');
  };
  show();
  countdownTimer = setInterval(show, 1000);
}

// Les parcs d'un secteur changent rarement et le service met parfois 10 s à répondre : on les garde 60 jours.
const askParks = api.parks;
api.parks = async (p) => {
  const id = p.map((v) => v.toFixed(2)).join();
  const saved = settings.parks ?? {};
  if (saved[id] && Date.now() - saved[id].at < 60 * 86400_000) return saved[id].list;
  const list = await askParks(p);
  const recent = Object.entries(saved).sort((a, b) => b[1].at - a[1].at).slice(0, 7);
  saveSettings({ parks: { ...Object.fromEntries(recent), [id]: { at: Date.now(), list } } });
  return list;
};

const map = createMap($('#map'), {
  onTap: (p) => { if (picking) setPoint(picking, p, 'Point sur la carte'); },
  onDrag: (kind, p) => setPoint(kind, p, 'Point sur la carte'),
  onSelect: (i) => select(i),
});

function saveForm() {
  const { start, startName, gps, ...rest } = form;
  saveSettings({ form: rest });
}

function go(name) {
  view = name;
  hideToast();
  document.body.dataset.view = name;
  const tab = name === 'results' ? (results?.saved ? 'saved' : 'plan') : name;
  $$('#nav button').forEach((b) => (b.dataset.go === tab ? b.setAttribute('aria-current', 'page') : b.removeAttribute('aria-current')));
  if (name !== 'live') banner(null);
  if (name === 'plan') { map.clear(); showPins(); renderPlan(); if (!form.start && settings.key) autoLocate(); }
  if (name === 'results') { renderResults(); drawResults(true); }
  if (name === 'saved') renderSaved();
  if (name === 'settings') renderSettings();
  $(`#view-${name}`).scrollTop = 0;
}

/* ---------- Position ---------- */
const LOOKING = '<span>Je cherche ta position…</span>';
let locating = null; // recherche de position en cours
let hereAt = 0;

// Défaut d'iOS 26 et 27 : une appli installée est parfois refusée sans question (code 1), même autorisée.
// On ne demande donc jamais la position tout seul : on attend que la personne touche un bouton.
function autoLocate() {
  if (isIos && installed) {
    if (view === 'plan' && !picking) banner('<span>Partir de ta position ?</span><button data-act="locate">Me localiser</button>');
    return Promise.resolve(null);
  }
  return locate();
}

function paintStart() {
  const el = $('#view-plan [data-kind=start] strong');
  if (el) el.textContent = form.start ? form.startName : locating ? 'Je cherche ta position…' : 'Choisir le départ';
}

// `asStart` : la position redevient le départ, même si un autre avait été choisi.
function locate({ asStart = false } = {}) {
  if (!navigator.geolocation) { toast('La position n’est pas disponible sur cet appareil.'); return Promise.resolve(null); }
  const manual = !form.gps;
  if (asStart) form.gps = true; // un choix à la main pendant la recherche reprend la main
  locating ??= search().finally(() => {
    locating = null;
    if (view !== 'live' && $('#banner').dataset.html === LOOKING) banner(null);
    paintStart();
  });
  paintStart();
  return locating;

  async function search() {
    if (view !== 'live' && !picking) banner(LOOKING);
    let first = true;
    const onFix = ({ coords }) => {
      here = [coords.longitude, coords.latitude];
      hereAt = Date.now();
      map.me(here, coords.accuracy);
      if (form.gps) { form.start = here; form.startName = 'Ma position'; }
      if (view === 'plan') {
        if (first && !picking) map.show(here);
        showPins();
        paintStart();
      }
      first = false;
    };
    try {
      const { coords } = await findPosition({ onFix });
      if (form.gps) saveSettings({ lastStart: { point: here, name: 'Dernière position connue' } });
      if (coords.accuracy > 150) toast(`Position approximative, à ${Math.round(coords.accuracy)} m près. Réessaie dehors ou déplace le départ.`, 6500);
      else if (asStart && manual && form.gps) toast('Le départ est de nouveau ta position.');
      return here;
    } catch (e) {
      if (asStart && manual && form.start) form.gps = false;
      // Un refus reste collé à la page ouverte : il faut la recharger pour pouvoir redemander.
      if (e.code === 1 && view === 'plan' && !picking) banner('<span>Position refusée</span><button data-act="retry-gps">Réessayer</button>', true);
      let text = e.code === 1
        ? 'L’iPhone refuse de donner ta position à Tracé (code 1). Touche Réessayer, ou choisis ton départ plus bas.'
        : `Position introuvable pour l’instant (code ${e.code}). Réessaie dehors ou choisis ton départ.`;
      const last = settings.lastStart;
      if (!form.start && last) {
        form.start = last.point;
        form.startName = last.name;
        text += ' En attendant, j’ai remis ton dernier départ.';
        if (view === 'plan') { showPins(); map.show(form.start, 14); }
      }
      toast(text, 9000);
      return null;
    }
  }
}

function showPins() {
  map.pin('start', form.start);
  map.pin('end', form.mode === 'arrivee' ? form.end : null);
  map.pin('via', form.via);
}

function setPoint(kind, point, name) {
  form[kind] = point;
  form[`${kind}Name`] = name;
  if (kind === 'start') { form.gps = false; saveSettings({ lastStart: { point, name } }); }
  stopPicking();
  saveForm();
  if (view === 'plan') { showPins(); renderPlan(); }
}

function startPicking(kind) {
  picking = kind;
  hideToast();
  document.body.classList.add('picking');
  const what = { start: 'ton départ', end: 'ton arrivée', via: 'le lieu de passage' }[kind];
  banner(`<span>Touche la carte pour placer ${what}</span><button data-act="cancel-pick">Annuler</button>`);
  if (form[kind] ?? here) map.show(form[kind] ?? here, 14);
}

function stopPicking() {
  if (!picking) return;
  picking = null;
  document.body.classList.remove('picking');
  banner(null);
}

/* ---------- Création ---------- */
const tile = (group, value, current, content) =>
  `<button class="tile" role="radio" aria-checked="${value === current}" data-set="${group}" data-value="${value}">${content}</button>`;

function pointRow(kind, title, ic, empty, clearable) {
  const p = form[kind];
  return `<div class="row"><button class="pick" data-act="search" data-kind="${kind}">${icon(ic)}<span><small>${title}</small><strong>${esc(p ? form[`${kind}Name`] : empty)}</strong></span></button>${
    clearable && p ? `<button class="icon-btn" data-act="clear" data-kind="${kind}" aria-label="Retirer le passage">${icon('close')}</button>` : icon('chevron-right')}</div>`;
}

const toggleRow = (key, title, text) =>
  `<button class="row" role="switch" aria-checked="${form[key]}" data-toggle="${key}"><span><strong>${title}</strong><small>${text}</small></span><i class="switch"></i></button>`;

const estimate = () => `≈ ${duration((form.km / speedOf(form.activity)) * 60)} à ${num(speedOf(form.activity))} km/h`;

function renderPlan() {
  const el = $('#view-plan');
  const top = el.scrollTop;
  el.innerHTML = `
  <h1 class="sr">Quelle distance ?</h1>
  <div class="distance" style="margin-top:12px">
    <button data-act="less" aria-label="Moins">${icon('minus')}</button>
    <label><input id="km" type="text" inputmode="decimal" autocomplete="off" aria-label="Distance en kilomètres" value="${num(form.km)}"><span>km</span></label>
    <button data-act="more" aria-label="Plus">${icon('plus')}</button>
  </div>
  <p class="hint" id="estimate">${estimate()}</p>
  <div class="chips">${ACTIVITIES[form.activity].chips.map((k) => `<button data-km="${k}">${num(k)}</button>`).join('')}</div>

  <div class="block"><h2 id="t-act">Activité</h2><div class="tiles five" role="radiogroup" aria-labelledby="t-act">
    ${Object.entries(ACTIVITIES).map(([k, a]) => tile('activity', k, form.activity, `${icon(ACT_ICON[k])}${a.name}`)).join('')}</div></div>

  <div class="block"><h2 id="t-mode">Parcours</h2><div class="tiles two" role="radiogroup" aria-labelledby="t-mode">
    ${Object.entries(MODES).map(([k, n]) => tile('mode', k, form.mode, `${icon(MODE_ICON[k])}${n}`)).join('')}</div></div>

  <div class="block"><h2>Lieux</h2><div class="rows">
    ${pointRow('start', 'Départ', 'play', 'Choisir le départ')}
    ${form.mode === 'arrivee' ? pointRow('end', 'Arrivée', 'flag-checkered', 'Choisir l’arrivée') : ''}
    ${pointRow('via', 'Passer par (facultatif)', 'map-marker-plus', 'Aucun lieu imposé', true)}</div></div>

  <div class="block"><h2>Préférences</h2><div class="rows">
    ${toggleRow('nature', 'Nature', 'Parcs, sentiers et sols naturels')}
    ${toggleRow('quiet', 'Éviter les grands axes', 'Chaussée des routes principales en dernier recours')}</div>
    <div class="tiles three" role="radiogroup" aria-label="Relief" style="margin-top:8px">
    ${tile('relief', 'any', form.relief, 'Tout relief')}${tile('relief', 'flat', form.relief, 'Plutôt plat')}${tile('relief', 'hilly', form.relief, 'Vallonné')}</div></div>

  <div class="sticky"><button class="main" data-act="find" data-busy="Je cherche…">Trouver mes parcours</button><p class="hint progress" role="status" hidden></p></div>`;
  paintSearch();
  el.scrollTop = top;
}

function setKm(v, rewrite = true) {
  form.km = Math.min(300, Math.max(1, Math.round(v * 10) / 10));
  if (rewrite) $('#km').value = num(form.km);
  $('#estimate').textContent = estimate();
  saveForm();
}

const kmStep = () => (form.km < 10 ? 0.5 : form.km < 30 ? 1 : 5);

let searching = false;
let progressText = '';
// L'état de la recherche s'affiche sur l'écran de création comme sur celui des résultats.
function paintSearch(text = progressText) {
  progressText = text;
  for (const b of $$('[data-act=find]')) {
    b.dataset.idle ??= b.innerHTML;
    b.disabled = searching;
    b.innerHTML = searching ? `${icon('refresh', 'spin')}${b.dataset.busy}` : b.dataset.idle;
  }
  for (const p of $$('.progress')) { p.hidden = !searching; p.textContent = text; }
}

async function find() {
  if (searching) return;
  if (!settings.key) return openWelcome();
  if (!navigator.onLine) return toast('Il faut du réseau pour chercher un parcours. Tes favoris restent disponibles.');
  const readKm = parseFloat(($('#km')?.value ?? '').replace(',', '.'));
  if (view === 'plan' && readKm) setKm(readKm);
  if (form.gps && locating) await locating; // le GPS affine encore
  if (!form.start && !(await locate())) return;
  if (form.mode === 'arrivee' && !form.end) return toast('Choisis d’abord ton arrivée.');

  searching = true;
  hideToast();
  paintSearch('Calcul des premiers parcours');
  try {
    const same = JSON.stringify([form.end, form.via, form.activity, form.mode, form.km, form.nature, form.quiet, form.relief]);
    const { routes, notes, memo } = await planRoutes({ ...form, km: form.km }, api, {
      memo: last.same === same && dist(last.start, form.start) < 50 ? last.memo : {}, // le GPS bouge un peu
      onProgress: (n, step) => paintSearch(step === 'parks' ? 'Je repère les parcs autour du départ' : n ? `${n} parcours sur 3` : 'Calcul des premiers parcours'),
    });
    last = { same, memo, start: form.start };
    const stamp = Date.now();
    routes.forEach((r, i) => { r.id = `${stamp}-${i}`; r.date = stamp; r.startName = form.startName; });
    results = { routes, notes, selected: 0 };
    go('results');
  } catch (e) {
    console.warn('Recherche impossible', e);
    const msg = {
      key: e.message, quota: e.message, offline: e.message, server: e.message, toofar: e.message,
      nopoint: 'Je ne trouve pas de chemin praticable près d’un de tes points. Déplace-le un peu.',
      noroute: 'Je n’ai trouvé aucun parcours ici. Essaie une autre distance ou un autre départ.',
      params: 'Le service a refusé cette demande. Essaie une autre distance ou un autre type de parcours.',
    }[e.kind] ?? 'Une erreur inattendue est arrivée. Réessaie.';
    toast(msg, 7000);
  } finally {
    searching = false;
    clearInterval(countdownTimer);
    paintSearch('');
  }
}

/* ---------- Résultats ---------- */
const TITLE = { boucle: 'Boucle vers', retour: 'Aller-retour vers', surprise: 'Direction', arrivee: 'Arrivée par' };
const LINK = { nord: 'le nord', sud: 'le sud', est: 'l’est', ouest: 'l’ouest' };
function title(r) {
  if (r.name) return r.name;
  if (r.mode === 'surprise') return `Direction ${r.heading}`;
  return `${TITLE[r.mode]} ${LINK[r.heading] ?? `le ${r.heading}`}`;
}
const minutes = (r) => (r.distance / 1000 / speedOf(r.activity)) * 60;

function facts(r) {
  const out = [];
  if (r.mix) {
    const pc = (v) => `${Math.round(v * 100)} %`;
    if (r.mix.nature >= 0.01) out.push(`Sentiers, sols naturels et parcs : ${pc(r.mix.nature)}`);
    out.push(`Voies sans voitures, trottoirs compris : ${pc(r.mix.soft)}`);
    out.push(`Sur la chaussée d’un grand axe : ${r.mix.major < 0.005 ? 'jamais' : pc(r.mix.major)}`);
    if (r.mix.hard >= 0.02) out.push(`Passages difficiles : ${pc(r.mix.hard)}`);
  }
  if (r.parks?.length) out.push(`Au programme : ${r.parks.map(esc).join(', ')}`);
  if (r.mode === 'arrivee' && r.endName) out.push(`Arrivée : ${esc(r.endName)}`);
  if (r.viaName) out.push(`Passe par : ${esc(r.viaName)}`);
  if (r.offTarget) out.push(`Écart avec tes ${num(r.targetKm)} km : ${num(Math.abs(r.distance / 1000 - r.targetKm))} km`);
  return out.length ? `<ul class="facts">${out.map((t) => `<li>${t}</li>`).join('')}</ul>` : '';
}

const figures = (r) => `<div class="figures"><div><b>${kmText(r.distance)}</b>distance</div><div><b>${duration(minutes(r))}</b>durée</div>${
  r.up === null ? '' : `<div><b>${r.up} m</b>montée</div>`}</div>`;

function renderResults() {
  const { routes, notes, selected, saved } = results;
  const first = routes[0];
  $('#view-results').innerHTML = `
  <div class="head"><button class="icon-btn" data-act="back" aria-label="Retour">${icon('chevron-left')}</button>
    <div><h1>${saved ? 'Mon parcours' : routes.length > 1 ? `${routes.length} parcours` : '1 parcours'}</h1><p class="hint">${ACTIVITIES[first.activity].name} · ${MODES[first.mode]}${saved ? '' : ` · ${num(first.targetKm)} km`}</p></div>
    ${saved ? '' : `<button class="plain" data-act="find" data-busy="Autres">${icon('refresh')}Autres</button>`}</div>
  <p class="note progress" role="status" hidden></p>
  ${notes.map((n) => `<p class="note">${esc(n)}</p>`).join('')}
  ${routes.map((r, i) => `<article class="card ${i === selected ? 'on' : ''}">
    <button class="open" data-select="${i}" aria-expanded="${i === selected}"><h3>${esc(title(r))}</h3>${figures(r)}</button>
    ${i === selected ? `<div class="more">${facts(r)}<div class="actions">
      <button class="main" data-act="start">${icon('play')}C’est parti</button>
      <button class="plain" data-act="gpx">${icon('export-variant')}GPX</button>
      <button class="plain" data-act="fav" aria-pressed="${favorites.has(r.id)}" aria-label="${favorites.has(r.id) ? 'Retirer des favoris' : 'Ajouter aux favoris'}">${icon(favorites.has(r.id) ? 'star' : 'star-outline')}</button></div></div>` : ''}
  </article>`).join('')}`;
  paintSearch();
}

function drawResults(fit) {
  map.pin('via', results.routes[0].viaName && !results.saved ? form.via : null, false);
  map.draw(results.routes, results.selected, { fit });
}

function select(i) {
  if (view !== 'results' || i === results.selected) return;
  results.selected = i;
  renderResults();
  drawResults(false);
  $('.card.on')?.scrollIntoView({ block: 'nearest' });
}

async function toggleFavorite(r) {
  try {
    if (favorites.has(r.id)) { await remove('favoris', r.id); favorites.delete(r.id); toast('Retiré de tes favoris'); }
    else { await put('favoris', { ...r, date: Date.now() }); favorites.add(r.id); toast('Ajouté à tes favoris'); navigator.storage?.persist?.(); }
  } catch { toast('Impossible d’enregistrer sur ce téléphone.'); }
  renderResults();
}

async function exportGpx(r) {
  const name = `${title(r)} - ${kmText(r.distance)}`;
  const file = new File([toGpx(r, name)], `trace-${Math.round(r.distance / 1000)}km-${r.mode}.gpx`, { type: 'application/gpx+xml' });
  if (navigator.canShare?.({ files: [file] })) {
    try { await navigator.share({ files: [file], title: name }); return; } catch (e) { if (e.name === 'AbortError') return; }
  }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(file);
  a.download = file.name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 30_000);
  toast('Fichier GPX enregistré dans tes téléchargements');
}

/* ---------- Sortie en cours ---------- */
async function startOuting(route, resume) {
  const id = resume?.id ?? `s${Date.now()}`;
  outing = {
    id, route, startedAt: resume?.startedAt ?? Date.now(), tracker: createTracker(route, resume?.state),
    awake: keepAwake(), follow: true, last: null, savedAt: 0, arrived: false,
  };
  results = { routes: [route], notes: [], selected: 0, saved: results?.saved };
  $('#view-live').innerHTML = `
    <div class="live-main"><div><b id="l-left">${kmText(outing.tracker.total)}</b>restants</div><div><b id="l-done">0,0 km</b>parcourus</div><div><b id="l-time">0 min</b>durée</div></div>
    <div class="bar"><i id="l-bar"></i></div>
    <button class="main" data-act="finish">${icon('stop')}Terminer la sortie</button>`;
  go('live');
  map.pin('via', null);
  map.draw([route], 0);
  banner('<span>Je cherche ta position…</span>');
  outing.clock = setInterval(tick, 10_000);
  tick();
  await persistOuting();
  outing.watch = navigator.geolocation?.watchPosition(onFix, onFixError, { enableHighAccuracy: true, maximumAge: 2000, timeout: 30_000 });
  if (!(await outing?.awake.ready)) toast('Garde l’écran allumé : Réglages > Luminosité et affichage > Verrouillage auto > Jamais.', 7000);
}

function tick() {
  if (outing) $('#l-time').textContent = duration((Date.now() - outing.startedAt) / 60_000);
}

function onFix(pos) {
  if (!outing) return;
  const p = [pos.coords.longitude, pos.coords.latitude];
  const first = !outing.last;
  here = outing.last = p;
  const s = outing.tracker.update(p, pos.coords.accuracy, pos.timestamp);
  map.me(p, pos.coords.accuracy);
  if (first && s.joined) map.show(p, 16); else if (outing.follow && s.joined) map.follow(p);
  map.progress(outing.tracker.travelled());
  $('#l-left').textContent = kmText(s.left);
  $('#l-done').textContent = kmText(s.walked);
  $('#l-bar').style.width = `${Math.min(100, (s.at / outing.tracker.total) * 100)}%`;
  if (s.arrived && !outing.arrived) { outing.arrived = true; toast('Arrivée ! Bien joué.', 6000); }
  if (!s.joined) banner('<span>Rejoins le tracé pour commencer</span>');
  else if (s.off) banner(`<span>Tu es à ${s.off} m du tracé</span>`, true);
  else if (!outing.follow) banner('<span>Carte libre</span><button data-act="follow">Me suivre</button>');
  else banner(null);
  if (Date.now() - outing.savedAt > 15_000) persistOuting();
}

function onFixError(e) {
  if (outing) banner(e.code === 1 ? '<span>Position refusée : autorise-la dans les réglages de l’iPhone</span>' : '<span>Signal GPS perdu, je réessaie…</span>', true);
}

function persistOuting() {
  outing.savedAt = Date.now();
  const { id, route, startedAt, tracker } = outing;
  const { walked } = tracker.state();
  saveSettings({ active: { id, startedAt, state: tracker.state(), at: Date.now() } });
  return put('sorties', { ...route, id, routeId: route.id, date: startedAt, walked: Math.round(walked), minutes: (Date.now() - startedAt) / 60_000 }).catch(() => {});
}

async function finishOuting() {
  await persistOuting();
  navigator.geolocation?.clearWatch(outing.watch);
  clearInterval(outing.clock);
  outing.awake.stop();
  const { walked } = outing.tracker.state();
  const time = duration((Date.now() - outing.startedAt) / 60_000);
  outing = null;
  saveSettings({ active: null });
  savedTab = 'sorties';
  go('saved');
  toast(`Sortie enregistrée : ${kmText(walked)} en ${time}`);
}

map.onUserMove(() => { if (outing) outing.follow = false; });

/* ---------- Mes parcours ---------- */
let savedTab = 'favoris';
let savedList = [];
async function renderSaved() {
  savedList = await all(savedTab).catch(() => []);
  const fav = savedTab === 'favoris';
  $('#view-saved').innerHTML = `<h1>Mes parcours</h1>
  <div class="tiles two" role="radiogroup" aria-label="Liste" style="margin:14px 0">
    ${tile('tab', 'favoris', savedTab, `${icon('star')}Favoris`)}${tile('tab', 'sorties', savedTab, `${icon('history')}Historique`)}</div>
  ${savedList.length ? `<div class="rows">${savedList.map((r) => `<div class="row"><button class="pick" data-open="${esc(r.id)}">${icon(ACT_ICON[r.activity])}<span><strong>${esc(title(r))}</strong><small>${
    fav ? `${kmText(r.distance)} · ${duration(minutes(r))}${r.up === null ? '' : ` · ${r.up} m de montée`}` : `${dateText(r.date)} · ${kmText(r.walked)} sur ${kmText(r.distance)} · ${duration(r.minutes)}`
  }</small></span></button><button class="icon-btn" data-delete="${esc(r.id)}" aria-label="Supprimer">${icon('delete-outline')}</button></div>`).join('')}</div>`
    : `<p class="empty">${fav ? 'Touche l’étoile d’un parcours pour le garder ici, même sans réseau.' : 'Tes sorties apparaîtront ici après un « C’est parti ».'}</p>`}`;
}

/* ---------- Réglages ---------- */
const keyField = (label) => `<label class="field"><span>${label}</span><input id="key" type="password" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="Colle ta clé ici"></label>
  <button class="main" data-act="save-key">${icon('check')}Vérifier et enregistrer</button>`;

function renderSettings() {
  $('#view-settings').innerHTML = `<h1>Réglages</h1>
  <div class="rows" style="margin-top:14px"><button class="row" role="switch" aria-checked="${settings.dark}" data-act="theme"><span><strong>Mode sombre</strong></span><i class="switch"></i></button></div>
  <div class="block"><h2>Mes vitesses moyennes</h2><div class="rows">${Object.entries(ACTIVITIES).map(([k, a]) => `
    <div class="row">${icon(ACT_ICON[k])}<span><strong>${a.name}</strong></span><div class="speed">
    <button class="icon-btn" data-speed="${k}" data-by="-0.5" aria-label="${a.name} : moins vite">${icon('minus')}</button><b>${num(speedOf(k))} km/h</b>
    <button class="icon-btn" data-speed="${k}" data-by="0.5" aria-label="${a.name} : plus vite">${icon('plus')}</button></div></div>`).join('')}</div></div>
  <div class="block"><h2>Clé openrouteservice</h2><div class="stack">
    <p class="hint">${settings.key ? `Une clé est enregistrée sur ce téléphone (elle finit par ${esc(settings.key.slice(-4))}).` : 'Aucune clé enregistrée : la recherche ne marche pas encore.'} <a href="${KEY_URL}" target="_blank" rel="noopener">Gérer mon compte</a></p>
    ${keyField(settings.key ? 'Remplacer la clé' : 'Ma clé')}</div></div>
  <div class="block"><h2>À savoir</h2><p class="hint">Tes parcours, ta clé et tes réglages restent sur ce téléphone. Seuls les points de ton parcours sont envoyés à openrouteservice pour le calcul, et les zones affichées à OpenStreetMap. Vérifie toujours les panneaux et l’état du chemin sur place.</p><p class="hint" id="version"></p></div>`;
  paintVersion();
}

async function paintVersion() {
  const name = (await globalThis.caches?.keys().catch(() => []) ?? []).find((k) => /^trace-[0-9a-f]{10}$/.test(k));
  if (name && $('#version')) $('#version').textContent = `Version ${name.slice(6)}`;
}

async function saveKey(btn) {
  const input = btn.closest('dialog, .view').querySelector('#key');
  const key = input.value.trim();
  if (!key) return toast('Colle d’abord ta clé.');
  const old = settings.key;
  btn.disabled = true;
  settings.key = key;
  try {
    await api.check();
    saveSettings({ key });
    toast('Clé acceptée, tout est prêt');
    if ($('#welcome').open) { $('#welcome').close(); autoLocate(); } else renderSettings();
  } catch (e) {
    settings.key = old;
    toast(e.kind === 'key' ? 'Clé refusée. Copie-la en entier depuis ton compte openrouteservice.' : e.message, 6500);
  } finally { btn.disabled = false; }
}

function openWelcome() {
  const step = (title, body) => `<li><div><h2>${title}</h2>${body}</div></li>`;
  const install = isIos && !installed;
  $('#welcome').innerHTML = `<div tabindex="-1" autofocus style="outline:0"><h1>Tracé</h1><p style="margin-top:8px">Donne une distance, je te trouve 3 parcours.</p><ol class="steps">
    ${install ? step('Installe l’appli', '<p>Touche Partager, puis « Sur l’écran d’accueil ». Désactive « Ouvrir comme web app » : l’icône ouvrira Tracé dans Safari, où ta position marche mieux. Continue ensuite ici. Si tu le laisses activé, colle plutôt ta clé dans l’appli installée.</p>') : ''}
    ${step('Crée ton compte gratuit', `<p>C’est openrouteservice qui calcule les itinéraires. Crée ton compte, puis copie ta clé (« API key »).</p><a class="plain" href="${KEY_URL}" target="_blank" rel="noopener">Ouvrir openrouteservice</a>`)}
    ${step('Colle ta clé', keyField('Elle reste sur ce téléphone'))}
  </ol><button class="plain" data-act="close-welcome">Plus tard</button></div>`;
  if (!$('#welcome').open) $('#welcome').showModal();
}

function applyTheme() {
  document.documentElement.classList.toggle('dark', settings.dark);
  $('meta[name=theme-color]').content = settings.dark ? '#0B0B0C' : '#F3E9D8';
  $('#btn-theme').innerHTML = icon(settings.dark ? 'white-balance-sunny' : 'weather-night');
  $('#btn-theme').setAttribute('aria-label', settings.dark ? 'Mode clair' : 'Mode sombre');
}

function toggleTheme() {
  saveSettings({ dark: !settings.dark });
  applyTheme();
  if (view === 'results') drawResults(false);
  if (view === 'settings') renderSettings();
}

/* ---------- Recherche de lieu ---------- */
let searchTimer;
let searchSeq = 0;
let hits = [];
function openSearch(kind) {
  const what = { start: 'Départ', end: 'Arrivée', via: 'Passer par' }[kind];
  const d = $('#search');
  d.dataset.kind = kind;
  hits = [];
  d.innerHTML = `<div><div class="head"><div><h1>${what}</h1></div><button class="icon-btn" data-act="close-search" aria-label="Fermer">${icon('close')}</button></div>
    <div class="rows"><button class="row" data-act="use-gps">${icon('crosshairs-gps')}<span><strong>Ma position</strong></span></button>
    <button class="row" data-act="use-map">${icon('map-marker')}<span><strong>Choisir sur la carte</strong></span></button></div>
    <div class="searchbox"><input id="q" type="search" enterkeyhint="search" autocomplete="off" autocorrect="off" placeholder="Adresse, ville, parc…" aria-label="Chercher une adresse"></div>
    <div id="hits" aria-live="polite"></div></div>`;
  d.showModal();
}

async function runSearch(text) {
  const seq = ++searchSeq;
  if (text.length < 3) { $('#hits').innerHTML = ''; return; }
  if (!settings.key) { $('#hits').innerHTML = '<p class="empty">La recherche d’adresse demande ta clé openrouteservice (Réglages).</p>'; return; }
  try {
    const found = await api.search(text, form.start ?? here ?? map.center());
    if (seq !== searchSeq) return;
    hits = found;
    $('#hits').innerHTML = hits.length
      ? `<div class="rows">${hits.map((h, i) => `<button class="row" data-hit="${i}">${icon('map-marker')}<span><strong>${esc(h.name)}</strong><small>${esc(h.label)}</small></span></button>`).join('')}</div>`
      : '<p class="empty">Aucun lieu trouvé.</p>';
  } catch (e) { if (seq === searchSeq) $('#hits').innerHTML = `<p class="empty">${esc(e.message || 'Recherche impossible.')}</p>`; }
}

/* ---------- Événements ---------- */
const current = () => results.routes[results.selected];
const actions = {
  less: () => setKm(form.km - (form.km <= 10 ? 0.5 : form.km <= 30 ? 1 : 5)),
  more: () => setKm(form.km + kmStep()),
  find, theme: toggleTheme,
  search: (b) => openSearch(b.dataset.kind),
  clear: (b) => { form[b.dataset.kind] = null; saveForm(); showPins(); renderPlan(); },
  'cancel-pick': stopPicking,
  'close-search': () => $('#search').close(),
  'use-map': () => { const k = $('#search').dataset.kind; $('#search').close(); startPicking(k); },
  'use-gps': async () => {
    const kind = $('#search').dataset.kind;
    $('#search').close();
    if (kind === 'start') await locate({ asStart: true }); else {
      const p = await locate();
      if (p) setPoint(kind, p, 'Ma position');
    }
  },
  back: () => go(results.saved ? 'saved' : 'plan'),
  start: () => startOuting(current()),
  gpx: () => exportGpx(current()),
  fav: () => toggleFavorite(current()),
  finish: finishOuting,
  follow: () => { outing.follow = true; if (outing.last) map.show(outing.last, 16); banner(null); },
  'save-key': saveKey,
  'close-welcome': () => { $('#welcome').close(); autoLocate(); },
  locate: () => locate({ asStart: true }),
  'retry-gps': () => location.reload(),
};

document.addEventListener('click', async (e) => {
  const b = e.target.closest('button');
  if (!b || b.disabled) return;
  const d = b.dataset;
  if (d.act) return actions[d.act]?.(b);
  if (d.go) { stopPicking(); return go(d.go); }
  if (d.km) return setKm(+d.km);
  if (d.select) return select(+d.select);
  if (d.toggle) { form[d.toggle] = !form[d.toggle]; saveForm(); return b.setAttribute('aria-checked', form[d.toggle]); }
  if (d.set === 'tab') { savedTab = d.value; return renderSaved(); }
  if (d.set) { form[d.set] = d.value; saveForm(); showPins(); return renderPlan(); }
  if (d.speed) {
    const v = Math.min(60, Math.max(1, speedOf(d.speed) + +d.by));
    saveSettings({ speeds: { ...settings.speeds, [d.speed]: v } });
    b.closest('.speed').querySelector('b').textContent = `${num(v)} km/h`;
    return;
  }
  if (d.hit) { const h = hits[+d.hit]; $('#search').close(); setPoint($('#search').dataset.kind, h.point, h.name); return map.show(h.point); }
  if (d.open) {
    const r = savedList.find((x) => x.id === d.open);
    results = { routes: [{ ...r, id: r.routeId ?? r.id }], notes: [], selected: 0, saved: true };
    return go('results');
  }
  if (d.delete) {
    if (!d.sure) { d.sure = 1; toast('Touche encore la corbeille pour supprimer'); setTimeout(() => delete d.sure, 4000); return; }
    await remove(savedTab, d.delete);
    favorites.delete(d.delete);
    renderSaved();
  }
});
$('#btn-locate').addEventListener('click', () => (outing ? actions.follow() : locate({ asStart: view === 'plan' })));
$('#btn-theme').addEventListener('click', toggleTheme);
document.addEventListener('input', (e) => {
  if (e.target.id === 'km') { const v = parseFloat(e.target.value.replace(',', '.')); if (v >= 1) setKm(v, false); }
  if (e.target.id === 'q') { clearTimeout(searchTimer); searchTimer = setTimeout(() => runSearch(e.target.value.trim()), 350); }
});
document.addEventListener('focusin', (e) => { if (e.target.id === 'km') setTimeout(() => e.target.select?.(), 0); });
document.addEventListener('focusout', (e) => { if (e.target.id === 'km') setKm(form.km); });
document.addEventListener('keydown', (e) => { if (e.key === 'Enter' && ['km', 'q'].includes(e.target.id)) e.target.blur(); });

/* ---------- Lancement ---------- */
applyTheme();
all('favoris').then((l) => { favorites = new Set(l.map((r) => r.id)); }).catch(() => {});
go('plan');
if (settings.lastStart) map.show(settings.lastStart.point, 14);

async function boot() {
  const a = settings.active;
  if (a && Date.now() - a.at < 12 * 3600_000) {
    const r = (await all('sorties').catch(() => [])).find((x) => x.id === a.id);
    if (r) return startOuting({ ...r, id: r.routeId }, a);
  }
  if (a) saveSettings({ active: null });
  if (!settings.key) return openWelcome();
  if (!here) autoLocate();
}
boot();

// De retour dans l'appli (après un passage dans les réglages, par exemple) : on réessaie.
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible') return;
  if (settings.key && !outing && view === 'plan' && form.gps && Date.now() - hereAt > 5 * 60_000) autoLocate();
  navigator.serviceWorker?.getRegistration().then((r) => r?.update()).catch(() => {});
});

if ('serviceWorker' in navigator) {
  // Nouvelle version trouvée à l'ouverture : elle s'affiche tout de suite, sauf si une action est en cours.
  const known = navigator.serviceWorker.controller;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (known && !outing && !searching && !picking && view === 'plan' && !document.querySelector('dialog[open]') && performance.now() < 20_000) location.reload();
  });
  navigator.serviceWorker.register('sw.js').catch(() => {});
}
