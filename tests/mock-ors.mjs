// Faux service d'itinéraires : un réseau de rues irrégulier et infini, avec le même format de réponse.
import { dist, moveTo, pathLength } from '../js/geo.js';

const hash = (...n) => {
  let h = 2166136261;
  for (const v of n) { h ^= v + 0x9e3779b9; h = Math.imul(h, 16777619); h ^= h >>> 13; }
  return ((h >>> 0) % 100000) / 100000;
};

const O = [2.3488, 48.8534];
const KY = 111195;
const KX = KY * Math.cos((O[1] * Math.PI) / 180);

function network(size) {
  const node = (i, j) => [
    +(O[0] + ((i + (hash(i, j, 1) - 0.5) * 0.6) * size) / KX).toFixed(6),
    +(O[1] + ((j + (hash(i, j, 2) - 0.5) * 0.6) * size) / KY).toFixed(6),
    +(60 + 25 * Math.sin(i / 9) + 25 * Math.cos(j / 7)).toFixed(1),
  ];
  const way = (i, j, di) => {
    if ((di ? j : i) % 12 === 0) return 1;
    if ((di ? j : i) % 5 === 0) return 2;
    return hash(i, j, di, 3) > 0.5 ? 4 : 3;
  };
  const open = (i, j, di) => hash(i, j, di, 4) > 0.18;
  const next = (i, j) => [[i + 1, j, open(i, j, 1), way(i, j, 1)], [i - 1, j, open(i - 1, j, 1), way(i - 1, j, 1)],
    [i, j + 1, open(i, j, 0), way(i, j, 0)], [i, j - 1, open(i, j - 1, 0), way(i, j - 1, 0)]].filter((e) => e[2]);
  const snap = (p) => {
    const ci = Math.round(((p[0] - O[0]) * KX) / size);
    const cj = Math.round(((p[1] - O[1]) * KY) / size);
    let best = null;
    for (let i = ci - 2; i <= ci + 2; i++) for (let j = cj - 2; j <= cj + 2; j++) {
      const d = dist(node(i, j), p);
      if (next(i, j).length > 1 && (!best || d < best.d)) best = { d, i, j };
    }
    return best;
  };
  function path(a, b) {
    const key = (i, j) => `${i},${j}`;
    const goal = node(b.i, b.j);
    const open_ = [{ i: a.i, j: a.j, g: 0, f: 0, from: null, w: 0 }];
    const best = new Map([[key(a.i, a.j), 0]]);
    const done = new Set();
    while (open_.length) {
      let m = 0;
      for (let k = 1; k < open_.length; k++) if (open_[k].f < open_[m].f) m = k;
      const cur = open_.splice(m, 1)[0];
      if (cur.i === b.i && cur.j === b.j) {
        const out = [];
        for (let n = cur; n; n = n.from) out.unshift({ p: node(n.i, n.j), w: n.w });
        return out;
      }
      if (done.has(key(cur.i, cur.j))) continue;
      done.add(key(cur.i, cur.j));
      if (done.size > 30000) return null;
      for (const [i, j, , w] of next(cur.i, cur.j)) {
        const g = cur.g + dist(node(cur.i, cur.j), node(i, j));
        if (g < (best.get(key(i, j)) ?? Infinity)) {
          best.set(key(i, j), g);
          open_.push({ i, j, g, f: g + dist(node(i, j), goal) * 1.05, from: cur, w });
        }
      }
    }
    return null;
  }
  return { snap, path };
}

export function mockDirections(profile, body) {
  const fail = (status, code, message) => ({ status, json: { error: { code, message } } });
  let pts = body.coordinates;
  const rt = body.options?.round_trip;
  if (rt) {
    if (rt.length > 100000) return fail(400, 2004, 'Too long');
    const dir = hash(rt.seed, 7) * 360;
    const r = rt.length / 5.2;
    const center = moveTo(pts[0], dir, r);
    pts = [pts[0], ...Array.from({ length: rt.points - 1 }, (_, k) => moveTo(center, dir + 180 + (360 * (k + 1)) / rt.points, r)), pts[0]];
  }
  const longest = Math.max(...pts.slice(1).map((p, i) => dist(p, pts[i]))); // réseau plus grossier pour les longues étapes
  const net = network(longest < 9000 ? 120 : longest < 18000 ? 350 : 900);
  const snaps = pts.map(net.snap);
  const bad = snaps.findIndex((s) => !s);
  if (bad >= 0) return fail(404, 2010, `Could not find routable point within a radius of 350.0 meters of specified coordinate ${bad}`);
  const coords = [];
  const values = [];
  const way_points = [0];
  for (let k = 1; k < snaps.length; k++) {
    const leg = net.path(snaps[k - 1], snaps[k]);
    if (!leg) return fail(404, 2009, 'Route could not be found');
    leg.forEach((n, x) => {
      if (x === 0 && coords.length) return;
      if (x > 0) values.push([coords.length - 1, coords.length, n.w]);
      coords.push(n.p);
    });
    way_points.push(coords.length - 1);
  }
  return {
    status: 200,
    json: {
      type: 'FeatureCollection',
      features: [{
        geometry: { type: 'LineString', coordinates: coords },
        properties: { summary: { distance: pathLength(coords) }, way_points, extras: { waytypes: { values } } },
      }],
    },
  };
}

// Table de distances approchée : l'écart avec le vrai tracé oblige le moteur à se corriger.
export function mockTable({ locations }) {
  const distances = locations.map((a, i) => locations.map((b, j) => (i === j ? 0 : dist(a, b) * (1.2 + 0.08 * hash(i, j, 9)))));
  return { distances, destinations: locations.map((location) => ({ location, snapped_distance: 20 })) };
}

// À utiliser à la place de fetch dans les tests.
export const mockFetch = async (url, init) => {
  if (url.includes('/openpoiservice/')) return { ok: true, status: 200, json: async () => ({ features: [] }) };
  if (url.includes('/v2/matrix/')) return { ok: true, status: 200, json: async () => mockTable(JSON.parse(init.body)) };
  const profile = url.match(/directions\/([^/]+)\//)?.[1];
  const { status, json } = mockDirections(profile, JSON.parse(init.body));
  return { ok: status === 200, status, json: async () => json, text: async () => JSON.stringify(json) };
};
