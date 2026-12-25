import test from 'node:test';
import assert from 'node:assert/strict';
import { planRoutes, ACTIVITIES, choose } from '../js/engine.js';
import { createClient, RouteError } from '../js/ors.js';
import { pathLength, dist, pruneSpurs, cutAt, mirror, project, cumulative, overlap, climb } from '../js/geo.js';
import { toGpx } from '../js/gpx.js';
import { mockFetch } from './mock-ors.mjs';

const start = [2.3488, 48.8534];
const seeded = (s) => () => { s = (s * 16807) % 2147483647; return s / 2147483647; };
const client = (fetchFn = mockFetch) => createClient({ getKey: () => 'k', fetchFn, wait: async () => {}, now: (() => { let t = 0; return () => (t += 5000); })() });
const base = { start, activity: 'course', mode: 'boucle', km: 10, nature: true, quiet: true, relief: 'any' };
const plan = (req, s = 42, fetchFn) => planRoutes({ ...base, ...req }, client(fetchFn), { rng: seeded(s) });

const cases = [];
for (const mode of ['boucle', 'retour', 'surprise']) {
  cases.push([mode, 'marche', 5], [mode, 'course', 10], [mode, 'course', 21.1], [mode, 'rando', 16], [mode, 'vtt', 30], [mode, 'route', 80]);
}
cases.push(['boucle', 'route', 130]);

for (const [mode, activity, km] of cases) {
  test(`${mode} ${activity} ${km} km : 3 parcours différents à 5 % près`, async () => {
    const { routes, calls } = await plan({ mode, activity, km });
    assert.equal(routes.length, 3);
    assert.ok(calls <= 27, `${calls} appels`);
    for (const r of routes) {
      assert.ok(Math.abs(pathLength(r.coords) - km * 1000) <= km * 1000 * 0.052, `${r.distance} m`);
      assert.ok(dist(r.coords[0], start) < 1500);
      if (mode !== 'surprise') assert.ok(dist(r.coords[0], r.coords.at(-1)) < 5, 'revient au départ');
    }
    for (let a = 0; a < 3; a++) for (let b = 0; b < a; b++) assert.ok(overlap(routes[a].coords, routes[b].coords) < 0.75);
  });
}

const nearest = (r, p) => project(r.coords, cumulative(r.coords), p).off;

test('arrivée choisie : va bien à l’arrivée avec la distance demandée', async () => {
  const end = [2.38, 48.87];
  for (const km of [5, 8, 15]) {
    const { routes } = await plan({ mode: 'arrivee', km, end });
    assert.equal(routes.length, 3, `${km} km`);
    for (const r of routes) {
      assert.ok(Math.abs(r.distance - km * 1000) <= km * 52, `${km} km -> ${r.distance}`);
      assert.ok(dist(r.coords.at(-1), end) < 200);
    }
  }
});

test('arrivée trop loin : le plus court est donné avec une explication', async () => {
  const { routes, notes } = await plan({ mode: 'arrivee', km: 3, end: [2.45, 48.9] });
  assert.equal(routes.length, 1);
  assert.match(notes[0], /impossible de faire plus court/);
});

for (const mode of ['boucle', 'retour', 'surprise', 'arrivee']) {
  test(`passage obligé respecté : ${mode}`, async () => {
    const via = [2.362, 48.861];
    const { routes } = await plan({ mode, km: 10, via, end: [2.38, 48.87] });
    assert.ok(routes.length >= 2, `${routes.length} parcours`);
    for (const r of routes) {
      assert.ok(nearest(r, via) < 160, `${nearest(r, via)} m du lieu`);
      assert.ok(Math.abs(r.distance - 10000) <= 520, `${r.distance} m`);
    }
  });
}

test('nature : les boucles sont attirées par les parcs, pas par les places', async () => {
  const parcs = [[2.3700, 48.8650, 'Parc A'], [2.3300, 48.8400, 'Parc B'], [2.3750, 48.8400, 'Bois C'], [2.3250, 48.8650, 'Place D']]
    .map(([x, y, name]) => ({ point: [x, y], name, large: true, view: false }));
  const api = { ...client(), parks: async () => parcs };
  const go = (nature) => planRoutes({ ...base, nature }, api, { rng: seeded(5) });
  const names = (await go(true)).routes.flatMap((r) => r.parks);
  assert.ok(names.length >= 1, names.join());
  assert.ok(!names.includes('Place D'));
  assert.deepEqual((await go(false)).routes.flatMap((r) => r.parks), []);
  const closed = async (url, init) => {
    const c = JSON.parse(init.body).coordinates;
    if (!c) return mockFetch(url, init);
    const i = c.findIndex((p) => p[0] === 2.37 && p[1] === 48.865);
    return i < 0 ? mockFetch(url, init) : { ok: false, status: 404, text: async () => JSON.stringify({ error: { code: 2009, message: `Unable to find a route between points ${i} (${c[i - 1].join(' ')}) and ${i + 1} (${c[i].join(' ')})` } }) };
  };
  const shut = await planRoutes({ ...base, nature: true }, { ...client(closed), parks: async () => parcs }, { rng: seeded(5) });
  assert.equal(shut.routes.length, 3, 'un parc fermé est contourné');
  const down = { ...client(), parks: async () => { throw new RouteError('server', 'panne'); } };
  assert.equal((await planRoutes(base, down, { rng: seeded(5) })).routes.length, 3, 'les parcs en panne ne bloquent rien');
});

test('passage trop loin : message clair', async () => {
  await assert.rejects(plan({ mode: 'retour', km: 5, via: [2.45, 48.9] }), /trop loin/);
});

test('si le service refuse les préférences fines, la recherche aboutit quand même', async () => {
  const picky = async (url, init) => JSON.parse(init.body).options?.profile_params
    ? { ok: false, status: 400, text: async () => '{"error":{"code":2003,"message":"weightings"}}' }
    : mockFetch(url, init);
  assert.equal((await plan({ activity: 'vtt', km: 25, relief: 'flat' }, 42, picky)).routes.length, 3);
});

test('si les boucles automatiques sont refusées, elles sont construites par étapes', async () => {
  const noRt = async (url, init) => JSON.parse(init.body).options?.round_trip
    ? { ok: false, status: 400, text: async () => '{"error":{"code":2018,"message":"round_trip"}}' }
    : mockFetch(url, init);
  assert.equal((await plan({}, 42, noRt)).routes.length, 3);
});

test('clé refusée, quota et panne réseau donnent la bonne erreur', async () => {
  const reply = (status, text = '') => async () => ({ ok: false, status, text: async () => text });
  await assert.rejects(plan({}, 1, reply(401)), (e) => e instanceof RouteError && e.kind === 'key');
  await assert.rejects(plan({}, 1, reply(403, '{"error":"Quota exceeded"}')), (e) => e.kind === 'quota');
  await assert.rejects(plan({}, 1, reply(429)), (e) => e.kind === 'quota');
  await assert.rejects(plan({}, 1, async () => { throw new TypeError('x'); }), (e) => e.kind === 'offline');
});

test('le limiteur ne dépasse jamais 38 appels par minute', async () => {
  let t = 0;
  const log = [];
  const api = createClient({ getKey: () => 'k', now: () => t, wait: async (ms) => { t += ms; },
    fetchFn: async () => { log.push(t); return { ok: true, json: async () => ({ features: [{ geometry: { coordinates: [[0, 0], [0, 1]] }, properties: {} }] }) }; } });
  for (let i = 0; i < 100; i++) await api.directions('foot-walking', {});
  for (const a of log) assert.ok(log.filter((b) => b >= a && b < a + 60000).length <= 38);
});

// Horloge simulée : chaque calcul prend 0,4 s, les attentes sont comptées sans être vécues.
function clocked(opts = {}) {
  let t = 1e6;
  const timers = [];
  const turn = () => new Promise((r) => setImmediate(r));
  let running = false;
  async function run() {
    if (running) return;
    running = true;
    for (;;) {
      for (let k = 0; k < 3; k++) await turn();
      if (!timers.length) break;
      timers.sort((a, b) => a.at - b.at);
      const { at, ok } = timers.shift();
      t = Math.max(t, at);
      ok();
    }
    running = false;
  }
  const wait = (ms) => new Promise((ok) => { timers.push({ at: t + ms, ok }); run(); });
  const waits = [];
  const api = createClient({ getKey: () => 'k', now: () => t, wait, onWait: (s) => waits.push(s),
    fetchFn: async (...a) => { await wait(400); return (opts.fetchFn ?? mockFetch)(...a); }, history: opts.history });
  return { api, waits, time: () => t };
}

test('recherches enchaînées : pas d’attente si 3 bons parcours sont déjà prêts', async () => {
  let slow = 0;
  for (let s = 1; s <= 12; s++) {
    const { api, time } = clocked();
    for (let n = 0; n < 2; n++) {
      const from = time();
      const { routes } = await planRoutes({ ...base, nature: false }, api, { rng: seeded(s * 100 + n) });
      assert.equal(routes.length, 3);
      assert.ok(routes.every((r) => !r.offTarget));
      if (time() - from > 15_000) slow++;
    }
  }
  assert.ok(slow <= 1, `${slow} recherches ralenties sur 24`);
});

test('« Autres » propose des parcours nouveaux presque sans appel', async () => {
  const first = await planRoutes(base, client(), { rng: seeded(3) });
  const second = await planRoutes(base, client(), { rng: seeded(4), memo: first.memo });
  assert.equal(second.routes.length, 3);
  for (const r of second.routes) for (const o of first.routes) assert.ok(overlap(r.coords, o.coords) < 0.7, 'déjà montré');
  assert.ok(first.calls <= 6 && second.calls <= 3, `${first.calls} puis ${second.calls} appels`);
});

test('une recherche terminée libère les demandes en attente', async () => {
  const { api, time } = clocked();
  for (let i = 0; i < 38; i++) await api.directions('foot-walking', { coordinates: [start, [2.36, 48.86]], options: {} });
  assert.equal(api.room(), 0);
  const stop = new AbortController();
  const before = time();
  const waiting = api.directions('foot-walking', { coordinates: [start, [2.36, 48.86]], options: {} }, stop.signal);
  stop.abort();
  await assert.rejects(waiting, (e) => e.kind === 'stopped');
  assert.ok(time() - before < 1000);
});

test('les calculs déjà faits sont comptés après un redémarrage de l’appli', async () => {
  let saved = [];
  const history = { load: () => saved, save: (l) => { saved = [...l]; } };
  const first = clocked({ history });
  for (let i = 0; i < 30; i++) await first.api.directions('foot-walking', { coordinates: [start, [2.36, 48.86]], options: {} });
  assert.equal(clocked({ history: { load: () => saved.map(() => 1e6 - 1000), save() {} } }).api.room(), 8);
});

test('géométrie : culs-de-sac, coupe, retour, projection, dénivelé', () => {
  const line = (n) => Array.from({ length: n }, (_, i) => [i / 1000, 0, i]);
  const spur = { coords: [[0, 0], [0.001, 0], [0.001, 0.001], [0.001, 0.002], [0.001, 0.001], [0.001, 0], [0.002, 0]], seg: { way: [1, 2, 2, 2, 2, 3] } };
  assert.deepEqual(pruneSpurs(spur), { coords: [[0, 0], [0.001, 0], [0.002, 0]], seg: { way: [1, 3] } });
  assert.equal(pruneSpurs(spur, [3]).coords.length, 7, 'le lieu demandé est conservé');
  const cut = cutAt({ coords: line(20), seg: { way: Array(19).fill(4) } }, 1000);
  assert.ok(Math.abs(pathLength(cut.coords) - 1000) < 0.01);
  assert.equal(cut.seg.way.length, cut.coords.length - 1);
  const back = mirror(cut);
  assert.ok(Math.abs(pathLength(back.coords) - 2000) < 0.02);
  assert.equal(back.seg.way.length, back.coords.length - 1);
  const p = project(line(20), cumulative(line(20)), [0.0055, 0.0001]);
  assert.ok(Math.abs(p.at - 611.6) < 1 && Math.abs(p.off - 11.05) < 0.2);
  const hill = [...line(101), ...line(101).reverse().map(([x, , z]) => [0.2 - x, 0, z]).slice(1)];
  const c = climb(hill);
  assert.ok(Math.abs(c.up - 100) <= 3 && Math.abs(c.down - 100) <= 3, JSON.stringify(c));
});

test('GPX valide et nom protégé', () => {
  const xml = toGpx({ activity: 'course', coords: [[2, 48, 100], [2.1, 48.1, 101]] }, 'Boucle <test> & co');
  assert.match(xml, /<trkpt lat="48" lon="2"><ele>100<\/ele>/);
  assert.match(xml, /Boucle &lt;test&gt; &amp; co/);
});

test('toutes les activités ont un profil du service', () => {
  for (const a of Object.values(ACTIVITIES)) assert.match(a.profile, /^(foot-(walking|hiking)|cycling-(road|mountain))$/);
  assert.deepEqual(choose([], 3).list, []);
  const fake = (err, y) => ({ err, cost: 0, track: { coords: [[2, y], [2.1, y]] } });
  assert.equal(choose([fake(0.01, 48), fake(0.4, 48.1), fake(0.08, 48.2)], 3).list.length, 2, 'un parcours très éloigné de la cible est écarté');
  assert.equal(choose([fake(0.4, 48)], 3).list.length, 1, 'sauf si c’est le seul');
});
