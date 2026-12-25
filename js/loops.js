// Boucles assemblées sur le téléphone à partir de tronçons réels.
// Un appel donne les distances entre des points autour du départ, deux ou trois autres
// donnent le tracé d'une centaine de tronçons. Toutes les boucles se composent ensuite sans rien redemander.
import { dist, bearing, moveTo, cumulative, samePoint } from './geo.js';

// Couronnes de points : distance au départ (en part de la distance voulue) et nombre de points.
const RINGS = [[0.13, 5], [0.2, 7], [0.27, 6]];
const MAX_PARKS = 8;
const MAX_SPOTS = 20;
const MAX_SNAP = 300; // au-delà, le point est en mer, dans un lac ou loin de tout chemin
const MAX_STEPS = 50; // étapes acceptées par le service dans un seul appel

// Points de passage possibles. Le premier est le départ ; `must` marque un passage obligé.
export function spots(start, target, parks, { spin = 0, via } = {}) {
  const list = [{ point: start }];
  if (via) list.push({ point: via, must: true });
  const apart = 0.05 * target;
  const clear = (p) => list.slice(1).every((o) => dist(o.point, p) > apart);
  for (const k of parks) {
    if (list.length > MAX_PARKS) break;
    const d = dist(k.point, start);
    if (d > 0.07 * target && d < 0.32 * target && clear(k.point)) list.push({ point: k.point });
  }
  RINGS.forEach(([share, n], r) => {
    for (let i = 0; i < n; i++) {
      const point = moveTo(start, spin + r * 25 + (360 * i) / n, share * target);
      if (clear(point)) list.push({ point });
    }
  });
  return list.map((s) => ({ ...s, point: s.point.map((v) => +v.toFixed(5)) }));
}

// Boucles départ > a > b > c > départ plausibles, toutes dans le même sens, et tronçons à demander.
// À pied un tronçon sert dans les deux sens ; à vélo non (sens uniques).
export function plan(list, { distances, snaps }, target, { foot, calls }) {
  const usable = list.map((_, i) => i).filter((i) => i > 0 && snaps[i] !== null && snaps[i] <= MAX_SNAP).slice(0, MAX_SPOTS);
  const must = list.findIndex((s) => s.must);
  const [lon, lat] = list[0].point;
  const kx = 111195 * Math.cos((lat * Math.PI) / 180);
  const xy = list.map((s) => [(s.point[0] - lon) * kx, (s.point[1] - lat) * 111195]);
  const brg = list.map((s, i) => (i ? bearing(list[0].point, s.point) : 0));
  const fits = (i, j) => distances[i][j] !== null && distances[i][j] > 0.06 * target && distances[i][j] < 0.45 * target;
  const onward = (i, j) => { const t = (brg[j] - brg[i] + 360) % 360; return t > 0 && t < 180 && fits(i, j); };

  const loops = [];
  for (const a of usable) {
    if (!fits(0, a)) continue;
    for (const b of usable) {
      if (b === a || !onward(a, b)) continue;
      for (const c of usable) {
        if (c === a || c === b || !onward(b, c) || !fits(c, 0)) continue;
        if (must > 0 && a !== must && b !== must && c !== must) continue;
        const raw = distances[0][a] + distances[a][b] + distances[b][c] + distances[c][0];
        if (raw < 0.95 * target || raw > 1.5 * target) continue;
        const ring = [xy[0], xy[a], xy[b], xy[c]];
        let area = 0;
        let crow = 0;
        ring.forEach((p, k) => {
          const q = ring[(k + 1) % 4];
          area += (p[0] * q[1] - q[0] * p[1]) / 2;
          crow += Math.hypot(p[0] - q[0], p[1] - q[1]);
        });
        // 0,79 pour un carré, 0 pour un aller-retour
        if ((4 * Math.PI * Math.abs(area)) / (crow * crow) >= 0.35) loops.push([a, b, c]);
      }
    }
  }

  const use = new Map();
  const name = (i, j) => (foot && i > j ? `${j}>${i}` : `${i}>${j}`);
  for (const [a, b, c] of loops)
    for (const k of [name(0, a), name(a, b), name(b, c), name(c, 0)]) use.set(k, (use.get(k) ?? 0) + 1);
  const legs = [...use].sort((x, y) => y[1] - x[1]).slice(0, calls * (MAX_STEPS - 1)).map(([k]) => k.split('>').map(Number));
  return { loops, walks: walks(legs, foot, calls) };
}

// Enchaîne les tronçons en quelques longs trajets, le service acceptant beaucoup d'étapes par appel.
function walks(legs, foot, calls) {
  const left = new Map();
  const add = (i, j) => { if (!left.has(i)) left.set(i, new Set()); left.get(i).add(j); };
  for (const [i, j] of legs) { add(i, j); if (foot) add(j, i); }
  const degree = (i) => left.get(i)?.size ?? 0;
  const busiest = (ids) => [...ids].reduce((m, i) => (m === undefined || degree(i) > degree(m) ? i : m), undefined);
  const take = (i, j) => { left.get(i)?.delete(j); if (foot) left.get(j)?.delete(i); };
  const out = [];
  while (out.length < calls && [...left.values()].some((s) => s.size)) {
    const walk = [busiest(left.keys())];
    while (walk.length < MAX_STEPS) {
      const at = walk.at(-1);
      const to = degree(at) ? busiest(left.get(at)) : busiest([...left.keys()].filter((i) => i !== at));
      if (to === undefined || (!degree(at) && !degree(to))) break;
      take(at, to);
      walk.push(to);
    }
    out.push(walk);
  }
  return out;
}

// Range les tronçons d'un trajet. `describe` calcule ce qu'il faut savoir de chacun.
export function store(legs, walk, { track, wayPoints }, foot, describe) {
  const put = (i, j, coords, seg) => {
    const k = `${i}>${j}`;
    if (!legs.has(k) && coords.length > 1) legs.set(k, { coords, seg, cum: cumulative(coords), ...describe({ coords, seg }) });
  };
  for (let n = 1; n < walk.length; n++) {
    const [a, b] = [wayPoints[n - 1], wayPoints[n]];
    const coords = track.coords.slice(a, b + 1);
    const seg = Object.fromEntries(Object.entries(track.seg).map(([k, v]) => [k, v.slice(a, b)]));
    put(walk[n - 1], walk[n], coords, seg);
    if (foot) put(walk[n], walk[n - 1], [...coords].reverse(), Object.fromEntries(Object.entries(seg).map(([k, v]) => [k, [...v].reverse()])));
  }
}

// Longueur finale de chaque boucle dont on a les quatre tronçons, culs-de-sac déduits.
export function measure({ list, loops, legs }) {
  const memo = new Map();
  // Mètres parcourus dans un sens puis aussitôt dans l'autre entre deux tronçons.
  const spur = (k1, k2) => {
    const k = `${k1}|${k2}`;
    if (!memo.has(k)) {
      const [p, q] = [legs.get(k1).coords, legs.get(k2)];
      let n = 0;
      while (n + 1 < p.length && n + 1 < q.coords.length && samePoint(p[p.length - 2 - n], q.coords[n + 1])) n++;
      memo.set(k, q.cum[n]);
    }
    return memo.get(k);
  };
  const out = [];
  for (const ids of loops) {
    const [a, b, c] = ids;
    const keys = [`0>${a}`, `${a}>${b}`, `${b}>${c}`, `${c}>0`];
    if (!keys.every((k) => legs.has(k))) continue;
    const parts = keys.map((k) => legs.get(k));
    const raw = parts.reduce((s, l) => s + l.cum.at(-1), 0);
    const cut = 2 * ids.reduce((s, id, n) => s + (list[id].must ? 0 : spur(keys[n], keys[n + 1])), 0);
    out.push({ ids, keys, d: raw - cut, raw, cut, stem: spur(keys[3], keys[0]) });
  }
  return out;
}

// Met bout à bout les tronçons d'une boucle.
export function join({ list, legs }, { ids, keys }) {
  const coords = [];
  const seg = {};
  let via;
  keys.forEach((k, n) => {
    const l = legs.get(k);
    coords.push(...(n ? l.coords.slice(1) : l.coords));
    for (const [name, v] of Object.entries(l.seg)) (seg[name] ??= []).push(...v);
    if (n < 3 && list[ids[n]].must) via = coords.length - 1;
  });
  return { track: { coords, seg }, via };
}
