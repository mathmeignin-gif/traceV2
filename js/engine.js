// Cherche des parcours à la bonne distance, puis garde les 3 meilleurs et les plus différents.
import {
  dist, bearing, moveTo, pathLength, cutAt, mirror, pruneSpurs, climb, overlap, retrace, direction, sideOf,
} from './geo.js';
import { RouteError } from './ors.js';

export const TOLERANCE = 0.05;
const AIM = 0.04; // on s'arrête d'ajuster dès 4 % d'écart
const WANTED = 3;
const MAX_CALLS = 30;
const ROUND_TRIP_MAX = 100_000;

export const ACTIVITIES = {
  marche: { name: 'Marche', profile: 'foot-walking', speed: 5, chips: [3, 5, 8, 10], foot: true },
  course: { name: 'Course', profile: 'foot-walking', speed: 10, chips: [5, 10, 15, 21.1], foot: true, noSteps: true },
  rando: { name: 'Rando', profile: 'foot-hiking', speed: 4, chips: [8, 12, 16, 20], foot: true },
  route: { name: 'Vélo route', profile: 'cycling-road', speed: 25, chips: [30, 50, 80, 120] },
  vtt: { name: 'VTT / gravel', profile: 'cycling-mountain', speed: 15, chips: [15, 25, 40, 60], noSteps: true },
};

export const MODES = {
  boucle: 'Boucle',
  retour: 'Aller-retour',
  arrivee: 'Arrivée choisie',
  surprise: 'Arrivée proposée',
};

const km = (m) => (m / 1000).toFixed(1).replace('.', ',');
const crowLength = pathLength;

export async function planRoutes(req, api, { onProgress = () => {}, rng = Math.random } = {}) {
  const act = ACTIVITIES[req.activity];
  const target = req.km * 1000;
  let calls = 0;
  let useWeightings = true;

  const baseBody = () => {
    const options = { avoid_features: ['ferries', ...(act.noSteps ? ['steps'] : [])] };
    const w = {};
    if (act.foot) {
      if (req.nature) w.green = 1;
      if (req.quiet) w.quiet = 1;
    } else if (req.relief !== 'any') {
      w.steepness_difficulty = req.relief === 'flat' ? 0 : 3;
    }
    if (useWeightings && Object.keys(w).length) options.profile_params = { weightings: w };
    return {
      preference: 'recommended',
      elevation: true,
      instructions: false,
      extra_info: ['waytype', 'traildifficulty', ...(act.foot ? ['green'] : [])],
      options,
    };
  };

  // Un appel au service. Si les préférences fines sont refusées, on réessaie sans elles.
  async function ask(extra) {
    const body = baseBody();
    const { options, ...rest } = extra;
    Object.assign(body, rest);
    Object.assign(body.options, options);
    calls++;
    try {
      return await api.directions(act.profile, body);
    } catch (e) {
      if (e.kind === 'params' && useWeightings && body.options.profile_params) {
        useWeightings = false;
        return ask(extra);
      }
      throw e;
    }
  }

  // Trajet passant par des points. Si l'un d'eux tombe loin de tout chemin, on le décale.
  async function through(points, viaIdx) {
    let pts = points;
    for (let attempt = 0; ; attempt++) {
      try {
        const { track, wayPoints } = await ask({ coordinates: pts });
        return pruneSpurs(track, viaIdx === undefined ? [] : [wayPoints[viaIdx]]);
      } catch (e) {
        if (e.kind !== 'nopoint' && e.kind !== 'noroute') throw e;
        const fixed = (i) => i === 0 || i === viaIdx || samePlace(points[i], req.end) || samePlace(points[i], req.start);
        if (attempt >= 2 || points.every((_, i) => fixed(i))) throw e;
        const shift = 0.06 * crowLength(points) * (attempt + 1);
        pts = points.map((p, i) => (fixed(i) ? p : moveTo(p, rng() * 360, Math.min(3000, shift))));
      }
    }
  }

  const ratios = [];

  // Ajuste une taille (à vol d'oiseau) jusqu'à obtenir la distance voulue.
  async function fit(build, first, { max = 5, goal = target, cap = Infinity, min = 0 } = {}) {
    // Le rapport route / vol d'oiseau appris sur les essais précédents évite des appels.
    let c = Math.min(ratios.length ? Math.max(min, goal / median(ratios)) : first, cap);
    let lo = 0;
    let hi = Infinity;
    let best = null;
    for (let i = 0; i < max && calls < MAX_CALLS; i++) {
      const track = await build(c);
      const d = pathLength(track.coords);
      const err = Math.abs(d - goal) / goal;
      if (!best || err < best.err) best = { track, err, d, c };
      if (err <= AIM) break;
      if (d < goal) lo = Math.max(lo, c); else hi = Math.min(hi, c);
      let next = d > 0 ? c * Math.min(2.5, Math.max(0.35, goal / d)) : c * 1.5;
      if (next <= lo * 1.01 || next >= hi * 0.99) next = hi < Infinity ? (lo + hi) / 2 : lo * 1.3;
      next = Math.min(next, cap);
      if (Math.abs(next - c) / c < 0.004) break;
      c = next;
    }
    if (best?.err <= TOLERANCE) ratios.push(best.d / best.c);
    return best;
  }

  const start = req.start;

  // Chaque stratégie rend une fonction (numéro d'essai) -> tracé ajusté.
  const spin = rng() * 360;
  // Décalages tirés au sort : relancer la recherche donne d'autres parcours.
  const shift = Math.floor(rng() * 6);
  const jitter = Array.from({ length: 16 }, () => rng() - 0.5);
  const heading = (i) => (spin + [0, 180, 90, 270, 45, 225, 135, 315][i % 8]) % 360;

  const strategies = {
    boucle: (i) => {
      if (req.via) return loopVia(i);
      if (target > ROUND_TRIP_MAX * 0.95 || strategies.noRoundTrip) return polygonLoop(i);
      const seed = 1 + Math.floor(rng() * 100_000);
      return fit(async (length) => {
        const { track } = await ask({
          coordinates: [start],
          options: { round_trip: { length: Math.round(length), points: act.foot ? 4 : 3, seed } },
        });
        return pruneSpurs(track);
      }, target * 0.85, { cap: ROUND_TRIP_MAX }).catch((e) => {
        if (!['params', 'nopoint', 'noroute', 'server'].includes(e.kind)) throw e;
        if (e.kind === 'params') strategies.noRoundTrip = true;
        return polygonLoop(i);
      });
    },

    retour: async (i) => {
      const half = await oneWay(i, target / 2);
      return half && finish(mirror(half));
    },

    surprise: async (i) => {
      const track = await oneWay(i, target);
      return track && finish(track);
    },

    arrivee: (i) => detour(i),
  };

  function finish(track) {
    const d = pathLength(track.coords);
    return { track, d, err: Math.abs(d - target) / target };
  }

  // Points répartis sur un cercle de rayon r qui passe par le départ.
  function circle(r, dir, turn, n) {
    const center = moveTo(start, dir, r);
    const pts = [start];
    for (let k = 1; k < n; k++) pts.push(moveTo(center, dir + 180 + (turn * 360 * k) / n, r));
    return [...pts, start];
  }

  // Boucle par étapes, sans l'outil automatique du service.
  function polygonLoop(i) {
    const n = target > 60_000 ? 5 : 4;
    return fit(
      (c) => through(circle(c / (2 * n * Math.sin(Math.PI / n)), heading(i), i % 2 ? -1 : 1, n)),
      target / 1.3,
    );
  }

  // Grande boucle passant par un lieu : un cercle où le lieu est inséré au meilleur endroit.
  function wideLoopVia(i, base, axis) {
    const dir = axis + [70, -70, 0, 120, -120, 35, -35, 180][(i + shift) % 8] + 30 * jitter[i % 16];
    const shape = (r) => {
      const pts = circle(r, dir, i % 2 ? -1 : 1, 4)
        .filter((p, k, all) => k === 0 || k === all.length - 1 || dist(p, req.via) > 0.5 * r);
      let at = 1;
      let least = Infinity;
      for (let k = 1; k < pts.length; k++) {
        const extra = dist(pts[k - 1], req.via) + dist(req.via, pts[k]) - dist(pts[k - 1], pts[k]);
        if (extra < least) { least = extra; at = k; }
      }
      return { pts: [...pts.slice(0, at), req.via, ...pts.slice(at)], at };
    };
    return fit((c) => {
      const { pts, at } = shape(solve((r) => crowLength(shape(r).pts), c));
      return through(pts, at);
    }, target / 1.3, { min: base * 1.02 });
  }

  // Boucle passant par un lieu : le lieu d'un côté, deux points d'écart de part et d'autre.
  async function loopVia(i) {
    const base = 2 * dist(start, req.via);
    const axis = bearing(start, req.via);
    if (target / 1.3 > base * 1.5) return wideLoopVia(i, base, axis);
    const shape = [[1, 1, 0.5], [1, 0.3, 0.5], [0.3, 1, 0.5], [1, 1, 0.8], [1, 1, 0.25], [0.6, 1, 0.7]][(i + shift) % 6];
    const along = shape[2] + 0.2 * jitter[i % 16];
    const build = (c) => {
      const mid = moveTo(start, axis, (base / 2) * along);
      const pts = (h) => [start, moveTo(mid, axis + 90, h * shape[0]), req.via, moveTo(mid, axis - 90, h * shape[1]), start];
      return through(pts(solve((h) => crowLength(pts(h)), c)), 2);
    };
    const best = await fit(build, Math.max(base * 1.02, target / 1.35), { min: base * 1.02 });
    if (best && best.d > target * (1 + TOLERANCE)) {
      const direct = finish(await through([start, req.via, start], 1));
      if (direct.err < best.err) return direct;
    }
    return best;
  }

  // Aller simple dans une direction, coupé exactement à la bonne distance.
  async function oneWay(i, length) {
    if (req.via) {
      const axis = bearing(start, req.via) + [0, 50, -50, 100, -100, 25, -25, 75][i % 8] + 30 * jitter[i % 16];
      const reach = dist(start, req.via);
      let far = Math.max(500, length / 1.1 - reach);
      for (let k = 0; k < 3; k++, far *= 1.5) {
        const pts = [start, req.via, moveTo(req.via, axis, far)];
        const { track, wayPoints } = await ask({ coordinates: pts });
        const toVia = pathLength(track.coords.slice(0, wayPoints[1] + 1));
        if (toVia > length * (1 + TOLERANCE / 2)) {
          throw new RouteError('toofar', `Ce passage est trop loin : il faut déjà ${km(toVia)} km pour l'atteindre.`);
        }
        const clean = pruneSpurs(track, [wayPoints[1]]);
        if (pathLength(clean.coords) >= length * 0.99) return cutAt(clean, Math.max(length, toVia));
      }
      return null;
    }
    let far = length / 1.1;
    for (let k = 0; k < 3; k++, far *= 1.4) {
      const track = await through([start, moveTo(start, heading(i), far)]);
      if (pathLength(track.coords) >= length * 0.99) return cutAt(track, length);
    }
    return null;
  }

  // Du départ à l'arrivée choisie, avec un détour réglé pour atteindre la distance.
  let direct = null;
  async function detour(i) {
    const end = req.end;
    const mid = req.via ? [req.via] : [];
    const viaIdx = req.via ? 1 : undefined;
    direct ??= through([start, ...mid, end], viaIdx).then(finish);
    const straight = await direct;
    if (i === 0 && straight.d >= target * (1 - AIM)) return straight;
    if (straight.d >= target * (1 - AIM)) return null;

    // Le détour se place sur le tronçon le plus long.
    const [a, b, before] = !req.via ? [start, end, []]
      : dist(start, req.via) > dist(req.via, end) ? [start, req.via, []] : [req.via, end, [start]];
    const after = req.via && !before.length ? [end] : [];
    const axis = dist(a, b) > 30 ? bearing(a, b) : heading(i);
    const side = i % 2 ? -90 : 90;
    const wide = target > straight.d * 1.35;
    const t = [0.5, 0.5, 0.25, 0.75, 0.75, 0.25][(i + shift) % 6] + 0.2 * jitter[i % 16];
    const lean = [0.35, 0.35, 0.8, 0.8, 0.1, 0.1][(i + shift) % 6] + 0.15 * jitter[(i + 7) % 16];
    const span = dist(a, b);
    const pts = (h) => {
      const inner = wide
        ? [moveTo(moveTo(a, axis + side, h), axis + 180, h * lean), moveTo(moveTo(b, axis + side, h), axis, h * (0.9 - lean))]
        : [moveTo(moveTo(a, axis, span * t), axis + side, h)];
      return [...before, a, ...inner, b, ...after];
    };
    const idx = req.via ? (before.length ? 1 : 1 + (wide ? 2 : 1)) : undefined;
    const crow0 = crowLength(pts(0));
    const ratio = Math.min(1.7, Math.max(1.1, straight.d / Math.max(crow0, 1)));
    return fit((c) => through(pts(solve((h) => crowLength(pts(h)), c)), idx), Math.max(crow0 * 1.05, target / ratio), { min: crow0 * 1.02 });
  }

  // --- Recherche ---
  const found = [];
  const errors = [];
  const pool = req.relief === 'any' ? WANTED + 1 : WANTED + 3; // plus de choix si le relief compte
  let next = 0;

  const fresh = (r) => {
    const mix = analyse(r.track);
    const turns = req.mode === 'boucle' || req.mode === 'arrivee' ? retrace(r.track.coords) : 0;
    const { up, down } = climb(r.track.coords);
    return { ...r, mix, retrace: turns, up, down, cost: score(r, mix, turns, up, req, act) };
  };

  async function worker() {
    while (next < 14 && calls < MAX_CALLS) {
      const { good } = choose(found, pool);
      if (good >= pool || (good >= WANTED && next >= pool + 2)) return;
      const i = next++;
      try {
        const r = await strategies[req.mode](i);
        if (r && r.track.coords.length > 1) found.push(fresh(r));
      } catch (e) {
        if (!(e instanceof RouteError) || ['key', 'quota', 'offline'].includes(e.kind)) throw e;
        errors.push(e);
      }
      onProgress(choose(found, WANTED).list.length);
    }
  }
  const settled = await Promise.allSettled([worker(), worker(), worker()]);
  const { list } = choose(found, WANTED);
  if (!list.length) {
    const fail = settled.find((s) => s.status === 'rejected');
    if (fail) throw fail.reason;
    throw errors.find((e) => e.kind === 'toofar') ?? errors[0] ??
      new RouteError('noroute', 'Aucun parcours trouvé ici.');
  }

  const notes = [];
  if (req.mode === 'arrivee' && list[0].d > target * (1 + TOLERANCE))
    notes.push(`Ton arrivée est déjà à ${km(list[0].d)} km : impossible de faire plus court.`);
  else if (list.some((r) => r.err > TOLERANCE))
    notes.push('Certains parcours dépassent les 5 % d’écart : le réseau de chemins ne permet pas mieux ici.');
  if (list.length < WANTED && !(req.mode === 'arrivee' && list[0].d > target * (1 + TOLERANCE)))
    notes.push('Peu de chemins autour de ce départ, je n’ai pas trouvé 3 parcours assez différents.');

  return {
    calls,
    notes,
    routes: list.map((r) => ({
      mode: req.mode,
      activity: req.activity,
      targetKm: req.km,
      coords: r.track.coords.map((p) => [+p[0].toFixed(6), +p[1].toFixed(6), ...(p.length > 2 ? [Math.round(p[2] * 10) / 10] : [])]),
      distance: Math.round(r.d),
      offTarget: r.err > TOLERANCE,
      up: r.up,
      down: r.down,
      mix: r.mix,
      heading: req.mode === 'arrivee' ? sideOf(r.track.coords) : direction(r.track.coords),
      viaName: req.via ? req.viaName : undefined,
      endName: req.mode === 'arrivee' ? req.endName : undefined,
    })),
  };
}

const median = (list) => [...list].sort((a, b) => a - b)[list.length >> 1];
const samePlace = (a, b) => !!a && !!b && a[0] === b[0] && a[1] === b[1];

// Trouve h tel que f(h) = valeur (f croissante).
function solve(f, value) {
  if (f(0) >= value) return 0;
  let hi = 200;
  while (f(hi) < value && hi < 1e6) hi *= 2;
  let lo = 0;
  for (let i = 0; i < 40; i++) {
    const m = (lo + hi) / 2;
    if (f(m) < value) lo = m; else hi = m;
  }
  return (lo + hi) / 2;
}

// Répartition des types de voies, en part de la distance.
export function analyse({ coords, seg }) {
  if (!seg.way) return null;
  const sum = { major: 0, road: 0, soft: 0, steps: 0, green: 0, hard: 0 };
  let total = 0;
  for (let i = 1; i < coords.length; i++) {
    const d = dist(coords[i - 1], coords[i]);
    const w = seg.way[i - 1];
    total += d;
    if (w === 1) sum.major += d;
    else if (w === 2) sum.road += d;
    else if (w >= 4 && w <= 7) sum.soft += d;
    else if (w === 8) sum.steps += d;
    if (seg.green) sum.green += (d * seg.green[i - 1]) / 10;
    if (seg.hard && seg.hard[i - 1] >= 3) sum.hard += d;
  }
  for (const k of Object.keys(sum)) sum[k] = +(sum[k] / (total || 1)).toFixed(3);
  return sum;
}

// Plus la note est basse, meilleur est le parcours.
function score(r, mix, turns, up, req, act) {
  let cost = 12 * Math.max(0, r.err - TOLERANCE) + 1.5 * turns;
  if (mix) {
    if (req.quiet) cost += 5 * mix.major + (act.foot ? 1.2 : 0.3) * mix.road;
    if (req.nature) cost -= (req.activity === 'route' ? 0.3 : 1) * mix.soft + 0.8 * mix.green;
    if (req.activity === 'course') cost += 3 * mix.steps + 2 * mix.hard;
    if (req.activity === 'marche') cost += mix.hard;
  }
  if (up !== null && req.relief !== 'any') {
    const perKm = up / (r.d / 1000);
    cost += (req.relief === 'flat' ? 1 : -1) * Math.min(3, perKm / 10);
  }
  return cost;
}

// Meilleurs d'abord, en écartant ceux qui se ressemblent trop.
export function choose(found, wanted) {
  const list = [];
  const ranked = [...found].sort((a, b) => (a.err > TOLERANCE) - (b.err > TOLERANCE) || a.cost - b.cost);
  for (const [limit, strict] of [[0.5, true], [0.75, true], [0.5, false], [0.75, false]]) {
    for (const r of ranked) {
      if (list.length >= wanted) break;
      if (strict && r.err > TOLERANCE) continue;
      if (!list.includes(r) && list.every((o) => overlap(r.track.coords, o.track.coords) < limit)) list.push(r);
    }
  }
  return { list, good: list.filter((r) => r.err <= TOLERANCE).length };
}
