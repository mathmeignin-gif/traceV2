// Parcours complet dans un iPhone simulé, avec un faux service. Usage : node tests/e2e.mjs [dossier captures]
import { createRequire } from 'node:module';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFileSync, mkdirSync } from 'node:fs';
import { mockDirections, mockTable } from './mock-ors.mjs';
import { sample, moveTo } from '../js/geo.js';
const { chromium, devices: { 'iPhone 13': { defaultBrowserType, ...iphone } } } = createRequire(import.meta.url)('playwright');

const shots = process.argv[2];
if (shots) mkdirSync(shots, { recursive: true });
const PORT = +(process.env.E2E_PORT ?? 8123);
const URL_ = `http://localhost:${PORT}/`;
const server = spawn(process.execPath, [new URL('../tools/serve.mjs', import.meta.url).pathname], { env: { ...process.env, PORT }, stdio: ['ignore', 'pipe', 'inherit'] });
await new Promise((r) => server.stdout.once('data', r));

const START = { longitude: 2.3488, latitude: 48.8534, accuracy: 8 };
const TILE = '<svg xmlns="http://www.w3.org/2000/svg" width="256" height="256"><rect width="256" height="256" fill="#eef0ea"/><path d="M0 70H256M0 190H256M80 0V256M200 0V256" stroke="#fff" stroke-width="9"/><path d="M95 85h90v90H95z" fill="#cfe3c0"/><path d="M0 235Q128 205 256 240" stroke="#a9cbe0" stroke-width="12" fill="none"/></svg>';
const sent = [];
let busy = false;
// Des parcs simulés tout autour du départ.
const PARKS = [900, 1500, 2100].flatMap((r) => Array.from({ length: 12 }, (_, i) => moveTo([START.longitude, START.latitude], i * 30, r).map((v) => +v.toFixed(5))));

// Part de pixels rouges sur la carte : vérifie que le tracé est vraiment visible.
async function redOnMap(page) {
  const png = (await page.locator('#map').screenshot()).toString('base64');
  return page.evaluate(async (b64) => {
    const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
    const img = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
    const c = new OffscreenCanvas(img.width, img.height).getContext('2d');
    c.drawImage(img, 0, 0);
    const d = c.getImageData(0, 0, img.width, img.height).data;
    let n = 0;
    for (let i = 0; i < d.length; i += 4) if (Math.abs(d[i] - 194) < 12 && Math.abs(d[i + 1] - 21) < 12 && Math.abs(d[i + 2] - 33) < 12) n++;
    return n / (d.length / 4);
  }, png);
}

async function open(browser, opts = {}) {
  const ctx = await browser.newContext({ ...iphone, viewport: { width: 390, height: 797 }, locale: 'fr-FR', permissions: ['geolocation'], geolocation: START, serviceWorkers: 'block', acceptDownloads: true, ...opts });
  await ctx.route('https://tile.openstreetmap.org/**', (r) => r.fulfill({ contentType: 'image/svg+xml', headers: { 'access-control-allow-origin': '*' }, body: TILE }));
  await ctx.route('https://api.heigit.org/**', async (r) => {
    const q = r.request();
    const cors = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*' };
    if (q.method() === 'OPTIONS') return r.fulfill({ status: 204, headers: cors });
    if (q.headers().authorization !== 'bonne-cle') return r.fulfill({ status: 403, headers: cors, json: { error: 'Access to this API has been disallowed' } });
    const u = new URL(q.url());
    if (u.pathname === '/pelias/v1/autocomplete')
      return r.fulfill({ headers: cors, json: { features: [{ geometry: { coordinates: [2.3628, 48.8648] }, properties: { name: 'Place <b>République</b>', label: 'Place de la République, Paris, France' } }] } });
    if (u.pathname === '/openpoiservice/v0/pois')
      return r.fulfill({ headers: cors, json: { features: PARKS.map((c, i) => ({ geometry: { coordinates: c }, properties: { osm_type: 2, category_ids: { 280: {} }, osm_tags: { name: `Parc <i>${i}</i>` } } })) } });
    if (busy) return r.fulfill({ status: 429, headers: cors, json: { error: 'Rate Limit Exceeded' } });
    if (u.pathname.startsWith('/openrouteservice/v2/matrix/')) return r.fulfill({ headers: cors, json: mockTable(q.postDataJSON()) });
    const profile = u.pathname.match(/^\/openrouteservice\/v2\/directions\/([^/]+)\/geojson$/)?.[1];
    assert.ok(profile, u.pathname);
    const body = q.postDataJSON();
    sent.push({ profile, body });
    const { status, json } = mockDirections(profile, body);
    return r.fulfill({ status, headers: cors, json });
  });
  const page = await ctx.newPage();
  const problems = [];
  page.on('pageerror', (e) => problems.push(String(e)));
  page.on('console', (m) => { if (m.type() === 'error' && !/status of 403/.test(m.text())) problems.push(m.text()); });
  return { ctx, page, problems };
}

const browser = await chromium.launch();
let step = '';
let current;
const say = (s) => { step = s; console.log('·', s); };
try {
  const { ctx, page, problems } = (current = await open(browser));
  const shot = async (n) => { if (shots) { await page.waitForTimeout(450); await page.screenshot({ path: `${shots}/${n}.png` }); } };
  const noOverflow = async (n) => assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth && [...document.querySelectorAll('.view, dialog[open]')].every((v) => v.scrollWidth <= v.clientWidth + 1)), `débordement : ${n}`);

  say('accueil et clé');
  await page.goto(URL_);
  await page.getByText('Installe l’appli').waitFor();
  await shot('01-accueil');
  await noOverflow('accueil');
  await page.fill('#key', 'mauvaise');
  await page.getByRole('button', { name: 'Vérifier et enregistrer' }).click();
  await page.getByText(/Clé refusée/).waitFor();
  await page.fill('#key', 'bonne-cle');
  await page.getByRole('button', { name: 'Vérifier et enregistrer' }).click();
  await page.waitForFunction(() => !document.querySelector('#welcome').open);

  say('départ par défaut = ma position');
  await page.locator('.row', { hasText: 'Départ' }).getByText('Ma position').waitFor();
  await shot('02-creer');
  await noOverflow('créer');

  say('distance et activité');
  await page.fill('#km', '12,5');
  await page.locator('#km').blur();
  assert.equal(await page.inputValue('#km'), '12,5');
  await page.getByText('≈ 1 h 15 à 10 km/h').waitFor();
  await page.getByRole('button', { name: '10', exact: true }).click();
  await page.locator('#view-plan').evaluate((v) => v.scrollTo(0, 9999));
  await shot('03-options');

  say('recherche d’adresse pour le passage');
  await page.locator('.pick', { hasText: 'Passer par' }).click();
  await page.fill('#q', 'république');
  await page.locator('[data-hit]').click();
  await page.locator('.pick strong', { hasText: 'Place <b>République</b>' }).waitFor();
  await page.getByRole('button', { name: 'Retirer le passage' }).click();

  say('départ choisi sur la carte');
  await page.locator('.pick', { hasText: 'Départ' }).click();
  await page.getByText('Choisir sur la carte').click();
  await shot('04-choix-carte');
  await page.locator('#map').click({ position: { x: 200, y: 430 } });
  await page.locator('.pick', { hasText: 'Départ' }).getByText('Point sur la carte').waitFor();

  say('trouver 3 boucles');
  await page.getByRole('button', { name: 'Trouver mes parcours' }).click();
  await page.getByRole('heading', { name: '3 parcours' }).waitFor({ timeout: 30000 });
  assert.equal(await page.locator('.card').count(), 3);
  for (const t of await page.locator('.card .figures div:first-child b').allTextContents()) {
    const km = parseFloat(t.replace(',', '.'));
    assert.ok(km >= 9.5 && km <= 10.5, t);
  }
  await page.waitForTimeout(500);
  assert.ok((await redOnMap(page)) > 0.006, 'tracé invisible');
  assert.ok(await page.evaluate(() => {
    const m = document.querySelector('#map').getBoundingClientRect();
    return [...document.querySelectorAll('.leaflet-overlay-pane path')].every((p) => {
      const b = p.getBoundingClientRect();
      return b.left >= m.left && b.right <= m.right && b.top >= m.top && b.bottom <= m.bottom;
    });
  }), 'les 3 parcours ne tiennent pas dans la carte');
  const last = sent.at(-1);
  assert.equal(last.profile, 'foot-walking');
  assert.ok(sent.some((s) => s.body.coordinates.some((c) => PARKS.some((k) => k[0] === c[0] && k[1] === c[1]))), 'un parc sert de passage');
  assert.ok(last.body.options.avoid_features.includes('steps'));
  await page.waitForTimeout(500);
  await shot('05-resultats');
  await noOverflow('résultats');
  await page.locator('[data-select="1"]').click();
  assert.equal(await page.locator('.card.on').count(), 1);

  say('autres parcours, sans nouvel appel');
  const before = await page.locator('.card').allTextContents();
  const calls = sent.length;
  await page.getByRole('button', { name: 'Autres' }).click();
  await page.waitForFunction((old) => document.querySelector('.card').textContent !== old, before[0], { timeout: 8000 });
  assert.equal(await page.locator('.card').count(), 3);
  assert.equal(sent.length, calls, 'les tronçons déjà là suffisent');

  say('favori et GPX');
  await page.getByRole('button', { name: 'Ajouter aux favoris' }).click();
  await page.getByRole('button', { name: 'Retirer des favoris' }).waitFor();
  const [dl] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: 'GPX' }).click()]);
  assert.match(dl.suggestedFilename(), /^trace-10km-boucle\.gpx$/);
  const gpx = readFileSync(await dl.path(), 'utf8');
  const pts = [...gpx.matchAll(/lat="([\d.-]+)" lon="([\d.-]+)"/g)].map((m) => [+m[2], +m[1]]);
  assert.ok(pts.length > 50);

  say('sortie en direct');
  await page.getByRole('button', { name: 'C’est parti' }).click();
  for (const p of sample(pts, 40).slice(0, 26)) {
    await ctx.setGeolocation({ longitude: p[0], latitude: p[1], accuracy: 6 });
    await page.waitForTimeout(25);
  }
  await page.waitForFunction(() => parseFloat(document.querySelector('#l-done').textContent.replace(',', '.')) >= 0.8);
  await shot('06-sortie');

  say('reprise après fermeture');
  await page.waitForTimeout(200);
  await page.reload();
  await page.getByText('Terminer la sortie').waitFor();

  say('alerte hors tracé');
  for (let i = 0; i < 5; i++) { await ctx.setGeolocation({ longitude: 2.30 + i / 2000, latitude: 48.80, accuracy: 6 }); await page.waitForTimeout(80); }
  await page.locator('.banner', { hasText: /du tracé|Rejoins/ }).waitFor();
  await page.getByRole('button', { name: 'Terminer la sortie' }).click();
  await page.getByText(/Sortie enregistrée/).waitFor();
  await page.locator('[data-open]').waitFor();
  await shot('07-historique');

  say('favori rouvert');
  await page.getByRole('radio', { name: 'Favoris' }).click();
  await page.locator('[data-open]').first().click();
  await page.getByRole('heading', { name: 'Mon parcours' }).waitFor();

  say('réglages et mode sombre');
  await page.getByRole('button', { name: 'Réglages' }).click();
  await page.getByRole('button', { name: 'Course : plus vite' }).click();
  await page.getByText('10,5 km/h').waitFor();
  await page.getByRole('switch', { name: 'Mode sombre' }).click();
  await shot('08-reglages-sombre');
  await noOverflow('réglages');
  await page.getByRole('button', { name: 'Créer' }).click();
  await shot('09-creer-sombre');

  say('arrivée choisie à vélo');
  await page.getByRole('radio', { name: 'Vélo route' }).click();
  await page.getByRole('radio', { name: 'Arrivée choisie' }).click();
  await page.getByRole('button', { name: 'Trouver mes parcours' }).click();
  await page.getByText('Choisis d’abord ton arrivée.').waitFor();
  await page.locator('.pick', { hasText: 'Arrivée' }).click();
  await page.fill('#q', 'république');
  await page.locator('[data-hit]').click();
  await page.getByRole('button', { name: '30', exact: true }).click();
  await page.getByRole('button', { name: 'Trouver mes parcours' }).click();
  await page.locator('.card').first().waitFor({ timeout: 30000 });
  assert.equal(sent.at(-1).profile, 'cycling-road');
  await page.waitForTimeout(500);
  assert.ok((await redOnMap(page)) > 0.004, 'tracé invisible en sombre');
  await shot('10-resultats-sombre');
  assert.deepEqual(problems, []);

  say('attente visible quand la limite du service est atteinte');
  busy = true; // le service répond « trop de demandes » tant que busy est vrai
  const waiting = page.locator('#view-results .progress', { hasText: /je reprends dans \d+ s/ });
  for (let i = 0; i < 4 && !(await waiting.isVisible()); i++) {
    await page.getByRole('button', { name: 'Autres' }).click();
    await page.waitForTimeout(1200);
  }
  assert.ok(await waiting.isVisible(), 'l’attente est annoncée');
  assert.ok(await page.getByRole('button', { name: 'Autres' }).isDisabled());
  await shot('10b-attente');
  await noOverflow('attente');
  busy = false;
  await page.locator('#view-results .progress').waitFor({ state: 'hidden', timeout: 40000 });
  assert.ok(await page.getByRole('button', { name: 'Autres' }).isEnabled());
  assert.ok(problems.length && problems.every((m) => m.includes('429')), problems.join()); // refus simulés
  await ctx.close();

  // Fausse puce GPS : `slow` = pas de point précis, `denied` = refus, sinon position exacte.
  const chip = (mode) => {
    const pos = (accuracy) => ({ coords: { longitude: 2.3488, latitude: 48.8534, accuracy }, timestamp: Date.now() });
    window.gpsMode = mode;
    const answer = (ok, no, high) => setTimeout(() => {
      if (window.gpsMode === 'denied') no({ code: 1 });
      else if (window.gpsMode === 'slow') { if (high) no({ code: 2 }); else ok(pos(900)); } else ok(pos(8));
    }, 300);
    Object.defineProperty(navigator, 'geolocation', { value: {
      getCurrentPosition: (ok, no, o) => answer(ok, no, o?.enableHighAccuracy),
      watchPosition: (ok, no, o) => { answer(ok, no, o?.enableHighAccuracy); return 1; }, clearWatch() {} } });
  };
  // Réglages laissés par l'ancienne version : un départ choisi à la main, gardé pour toujours.
  const oldSettings = () => { if (!localStorage.getItem('trace')) localStorage.setItem('trace', JSON.stringify({ key: 'bonne-cle', form: { gps: false, start: [2.29, 48.86], startName: 'Point sur la carte', km: 10 } })); };
  const phone = async (mode) => {
    const o = (current = await open(browser, { permissions: [] }));
    await o.page.addInitScript(oldSettings);
    await o.page.addInitScript(chip, mode);
    await o.page.goto(URL_);
    return { ...o, startRow: o.page.locator('.pick', { hasText: 'Départ' }) };
  };

  say('position : un ancien départ choisi à la main ne la remplace plus');
  const a = await phone('ok');
  await a.startRow.getByText('Ma position').waitFor({ timeout: 4000 });
  await a.startRow.click();
  await a.page.getByText('Choisir sur la carte').click();
  await a.page.locator('#map').click({ position: { x: 200, y: 430 } });
  await a.startRow.getByText('Point sur la carte').waitFor();
  await a.page.locator('#btn-locate').click();
  await a.startRow.getByText('Ma position').waitFor({ timeout: 4000 });
  assert.deepEqual(a.problems, []);
  await a.ctx.close();

  say('position : GPS lent en intérieur');
  const b = await phone('slow');
  await b.page.locator('#banner', { hasText: 'Je cherche ta position' }).waitFor();
  await b.startRow.getByText('Ma position').waitFor({ timeout: 4000 });
  await b.page.getByText(/Position approximative, à 900 m près/).waitFor({ timeout: 12000 });
  await b.page.locator('#banner').waitFor({ state: 'hidden' });
  await b.ctx.close();

  say('position refusée, puis autorisée dans les réglages');
  const c = await phone('denied');
  await c.page.getByText(/refuse de donner ta position.*code 1/).waitFor();
  await c.startRow.getByText('Point sur la carte').waitFor();
  if (shots) { await c.page.waitForTimeout(400); await c.page.screenshot({ path: `${shots}/13-position-refusee.png` }); }
  await c.page.evaluate(() => { window.gpsMode = 'ok'; document.dispatchEvent(new Event('visibilitychange')); });
  await c.startRow.getByText('Ma position').waitFor({ timeout: 4000 });
  assert.deepEqual(c.problems, []);
  await c.ctx.close();

  say('position : appli installée, demandée seulement au toucher');
  const d = (current = await open(browser, { permissions: [] }));
  await d.page.addInitScript(oldSettings);
  await d.page.addInitScript(chip, 'ok');
  await d.page.addInitScript(() => {
    Object.defineProperty(navigator, 'standalone', { value: true });
    window.asked = 0;
    const ask = navigator.geolocation.getCurrentPosition;
    navigator.geolocation.getCurrentPosition = (...x) => { window.asked++; ask(...x); };
  });
  await d.page.goto(URL_);
  const me = d.page.getByRole('button', { name: 'Me localiser' });
  await me.waitFor();
  await d.page.waitForTimeout(500);
  assert.equal(await d.page.evaluate(() => window.asked), 0);
  if (shots) await d.page.screenshot({ path: `${shots}/14-me-localiser.png` });
  await me.click();
  await d.page.locator('.pick', { hasText: 'Départ' }).getByText('Ma position').waitFor({ timeout: 4000 });
  assert.equal(await d.page.evaluate(() => window.asked), 1);
  await d.page.reload();
  await me.waitFor(); // toujours au toucher, jamais tout seul
  await d.page.evaluate(() => { window.gpsMode = 'denied'; });
  await me.click();
  await d.page.getByText(/refuse de donner ta position.*Réessayer/).waitFor();
  if (shots) { await d.page.waitForTimeout(400); await d.page.screenshot({ path: `${shots}/15-reessayer.png` }); }
  await d.page.getByRole('button', { name: 'Réessayer' }).click();
  await me.click();
  await d.page.locator('.pick', { hasText: 'Départ' }).getByText('Ma position').waitFor({ timeout: 4000 });
  assert.deepEqual(d.problems, []);
  await d.ctx.close();

  say('petit écran et écran large');
  for (const [name, viewport] of [['11-iphone-se', { width: 320, height: 568 }], ['12-paysage', { width: 844, height: 390 }]]) {
    const o = (current = await open(browser, { viewport }));
    await o.page.addInitScript(() => localStorage.setItem('trace', JSON.stringify({ key: 'bonne-cle' })));
    await o.page.goto(URL_);
    await o.page.locator('.pick', { hasText: 'Ma position' }).waitFor();
    if (shots) { await o.page.waitForTimeout(400); await o.page.screenshot({ path: `${shots}/${name}.png` }); }
    assert.ok(await o.page.evaluate(() => document.querySelector('#view-plan').scrollWidth <= document.querySelector('#view-plan').clientWidth + 1), name);
    await o.ctx.close();
  }

  say('ouverture sans réseau');
  const off = (current = await open(browser, { serviceWorkers: 'allow' }));
  await off.page.goto(URL_);
  await off.page.evaluate(() => navigator.serviceWorker.ready);
  await off.page.waitForFunction(() => navigator.serviceWorker.controller);
  server.kill();
  await off.ctx.setOffline(true);
  await off.page.reload();
  await off.page.getByRole('button', { name: 'Plus tard' }).click();
  await off.page.getByRole('heading', { name: 'Activité' }).waitFor();
  assert.ok(await off.page.evaluate(() => document.fonts.load('20px Anton').then((f) => f.length > 0)));
  await off.ctx.close();
  console.log('Tout est bon.');
} catch (e) {
  console.error(`ÉCHEC à l’étape « ${step} »`, e, current?.problems);
  if (shots) await current?.page.screenshot({ path: `${shots}/echec.png` }).catch(() => {});
  process.exitCode = 1;
} finally {
  await browser.close();
  server.kill();
}
