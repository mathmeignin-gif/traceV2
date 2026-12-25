// Cherche des parcours à la bonne distance, puis garde les 3 meilleurs et les plus différents.
import {
  dist, bearing, moveTo, pathLength, cutAt, mirror, pruneSpurs, climb, overlap, retrace, direction, sideOf, sample,
} from './geo.js';
import { RouteError } from './ors.js';
import { spots, plan, store, measure, join } from './loops.js';

const NET_MAX_KM = 40; // au-delà, les tronçons seraient trop lourds à télécharger

const NATURAL_GROUND = new Set([2, 8, 10, 11, 12, 15, 17]); // terre, gravier, sable, herbe…
const PARK_REACH = 200; // mètres autour du centre d'un parc
const PARK_MAX_KM = 35;
const PARK_WAIT = 14_000;

export const TOLERANCE = 0.05;
const ACCEPTABLE = 0.12; // au-delà, un parcours n'est montré que s'il n'y a rien de mieux
const AIM = 0.047; // en dessous, inutile d'ajuster encore
const WANTED = 3;
const MAX_CALLS = 24;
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

// `memo` : ce qu'une recherche identique a laissé (tronçons déjà téléchargés, parcours en réserve ou déjà montrés).
export async function planRoutes(req, api, { onProgress = () => {}, rng = Math.random, memo = {} } = {}) {
  const act = ACTIVITIES[req.activity];
  const target = req.km * 1000;
  let calls = 0;
  let useWeightings = true;

  // Le service limite les calculs par minute. Quand il faudrait attendre et qu'on a déjà
  // de quoi proposer 3 bons parcours, on s'arrête là.
  const found = [...(memo.spare ?? [])];
  const shown = memo.shown ?? [];
  const stop = new AbortController();
  const done = () => stop.signal.aborted || (api.room?.() === 0 && choose(found, WANTED).good >= WANTED);

  const baseBody = () => {
    const options = { avoid_features: ['ferries', ...(act.noSteps ? ['steps'] : [])] };
    // Les réglages « vert » et « calme » du service n'ont pas de données en France : on s'appuie sur les parcs.
    if (useWeightings && !act.foot && req.relief !== 'any')
      options.profile_params = { weightings: { steepness_difficulty: req.relief === 'flat' ? 0 : 3 } };
    return {
      preference: 'recommended',
      elevation: true,
      instructions: false,
      extra_info: ['waytype', 'surface', 'traildifficulty'],
      options,
    };
  };

  // Un appel au service. Si les préférences fines sont refusées, on réessaie sans elles.
  async function ask(extra) {
    const body = baseBody();
    const { options, ...rest } = extra;
    Object.assign(body, rest);
    Object.assign(body.options, options);
    if (done()) throw new RouteError('stopped', 'Recherche terminée.');
    calls++;
    try {
      return await api.directions(act.profile, body, stop.signal);
    } catch (e) {
      if (e.kind === 'params' && useWeightings && body.options.profile_params) {
        useWeightings = false;
        return ask(extra);
      }
      throw e;
    }
  }

  // Trajet passant par des points. Si l'un d'eux tombe loin de tout chemin (mer, lac, montagne),
  // on le rapproche du départ, où l'on sait qu'il y a des chemins.
  async function through(points, viaIdx, retries = 3) {
    let pts = points;
    for (let attempt = 0; ; attempt++) {
      try {
        const { track, wayPoints } = await ask({ coordinates: pts });
        return pruneSpurs(track, viaIdx === undefined ? [] : [wayPoints[viaIdx]]);
      } catch (e) {
        if (e.kind !== 'nopoint' && e.kind !== 'noroute') throw e;
        const fixed = (i) => i === 0 || i === viaIdx || samePlace(points[i], req.end) || samePlace(points[i], req.start);
        forget(e.message);
        const named = Number(e.message.match(/specified coordinate (\d+)/)?.[1] ?? -1);
        const guilty = (i) => !fixed(i) && (named < 0 || fixed(named) || i === named);
        if (attempt >= retries || !points.some((_, i) => guilty(i))) throw e;
        pts = pts.map((p, i) => (guilty(i) ? moveTo(p, bearing(p, points[0]), 0.35 * dist(p, points[0])) : p));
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

  // Parcs autour du départ, du plus intéressant au moins intéressant.
  let parks = [];
  if (req.nature && api.parks && req.km <= PARK_MAX_KM && req.activity !== 'route') {
    onProgress(0, 'parks');
    // Un bonus, jamais un blocage : si ce service est lent ou en panne, on cherche sans lui.
    let timer;
    const late = new Promise((ok) => { timer = setTimeout(ok, PARK_WAIT, []); });
    parks = rankParks(await Promise.race([api.parks(start).catch(() => []), late]));
    clearTimeout(timer);
  }

  // Oublie un parc sans accès (fermé, privé) signalé par le service : « … (lon lat) ».
  function forget(message) {
    for (const [, lon, lat] of message.matchAll(/(-?\d+\.\d+)[ ,]+(-?\d+\.\d+)/g))
      parks = parks.filter((k) => Math.abs(k.point[0] - lon) > 1e-5 || Math.abs(k.point[1] - lat) > 1e-5);
  }

  // Remplace un point de passage par un parc proche, s'il y en a un.
  function attract(pts, reach) {
    const used = new Set();
    return pts.map((p, i) => {
      if (i === 0 || i === pts.length - 1) return p;
      let best = null;
      for (const k of parks) {
        const d = dist(k.point, p);
        if (d > reach || used.has(k) || dist(k.point, start) < reach * 0.5) continue;
        const value = k.value - (3 * d) / reach;
        if (!best || value > best.value) best = { k, value };
      }
      if (!best) return p;
      used.add(best.k);
      return best.k.point;
    });
  }

  // Télécharge une centaine de tronçons réels autour du départ, en 3 ou 4 appels.
  async function download() {
    const list = spots(start, target, parks, { spin: rng() * 360, via: req.via });
    const table = await api.table(act.profile, list.map((s) => s.point), stop.signal);
    const { loops, walks } = plan(list, table, target, { foot: act.foot, calls: req.km <= 15 ? 3 : 2 });
    const legs = new Map();
    const describe = (track) => {
      const d = pathLength(track.coords);
      const mix = analyse(track, parks);
      return { mix: mix && Object.fromEntries(Object.entries(mix).map(([k, v]) => [k, v * d])), up: climb(track.coords).up };
    };
    await Promise.all(walks.map(async (walk) => {
      let path = walk;
      for (let attempt = 0; attempt < 4 && path.length > 2; attempt++) {
        try {
          return store(legs, path, await ask({ coordinates: path.map((i) => list[i].point) }), act.foot, describe);
        } catch (e) {
          if (e.kind !== 'nopoint' && e.kind !== 'noroute') throw e;
          // Le service nomme les points fautifs (parc fermé, chemin privé) : on fait sans eux.
          const named = [...e.message.matchAll(/(-?\d+\.\d+)[ ,]+(-?\d+\.\d+)/g)].map((m) => [+m[1], +m[2]]);
          const n = Number(e.message.match(/specified coordinate (\d+)/)?.[1] ?? -1);
          const bad = new Set([path[n], ...list.map((_, i) => i).filter((i) => named.some((p) => dist(p, list[i].point) < 2))]);
          bad.delete(0);
          const rest = path.filter((i) => !bad.has(i)).filter((i, k, all) => i !== all[k - 1]);
          if (rest.length === path.length) return null;
          path = rest;
        }
      }
      return null;
    }));
    return { list, loops, legs };
  }

  // Assemble les meilleures boucles à partir des tronçons, sans aucun appel.
  function assemble(net) {
    const ranked = [];
    for (const l of measure(net)) {
      const err = Math.abs(l.d - target) / target;
      if (err > TOLERANCE * 0.95) continue;
      const parts = l.keys.map((k) => net.legs.get(k));
      const share = (k) => parts.reduce((s, p) => s + p.mix[k], 0) / l.raw;
      const mix = parts.every((p) => p.mix) ? Object.fromEntries(Object.keys(parts[0].mix).map((k) => [k, share(k)])) : null;
      const up = parts.some((p) => p.up === null) ? null : parts.reduce((s, p) => s + p.up, 0) * (l.d / l.raw);
      ranked.push({ l, cost: score({ d: l.d, err }, mix, (2 * l.stem) / l.d, up, req, act) + 0.5 * (l.cut / l.raw) + 0.35 * rng() });
    }
    ranked.sort((a, b) => a.cost - b.cost);
    const out = [];
    // Les meilleures en tout, plus les meilleures de chaque côté : les 3 parcours doivent être différents.
    const sides = new Map();
    const kept = ranked.filter(({ l }, i) => {
      const side = Math.round(bearing(start, net.list[l.ids[1]].point) / 45) % 8;
      sides.set(side, (sides.get(side) ?? 0) + 1);
      return i < 12 || sides.get(side) <= 5;
    });
    for (const { l } of kept) {
      const { track, via } = join(net, l);
      const r = finish(pruneSpurs(track, via === undefined ? [] : [via]));
      if (r.err <= TOLERANCE && shown.every((o) => overlap(r.track.coords, o) < 0.65)) out.push(fresh(r));
    }
    return out;
  }

  // Chaque stratégie rend une fonction (numéro d'essai) -> tracé ajusté.
  const spin = rng() * 360;
  // Décalages tirés au sort : relancer la recherche donne d'autres parcours.
  const shift = Math.floor(rng() * 6);
  const jitter = Array.from({ length: 16 }, () => rng() - 0.5);
  const heading = (i) => (spin + [0, 180, 90, 270, 45, 225, 135, 315][i % 8] + (i >= 8 ? 22.5 : 0)) % 360;

  const strategies = {
    boucle: (i) => {
      if (req.via) return loopVia(i);
      if (target > ROUND_TRIP_MAX * 0.95 || strategies.noRoundTrip) return polygonLoop(i);
      if (parks.length && i % 3 !== 2) return polygonLoop(i);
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
    return fit((c) => {
      const r = c / (2 * n * Math.sin(Math.PI / n));
      return through(attract(circle(r, heading(i), i % 2 ? -1 : 1, n), r * 0.6));
    }, target / 1.3);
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
      const goal = moveTo(start, heading(i), far);
      const step = parks.length ? attract([start, moveTo(start, heading(i), far * 0.45), goal], far * 0.3)[1] : null;
      const track = await through(step ? [start, step, goal] : [start, goal], undefined, 0);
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
  const errors = [];
  // Plus de choix si le relief ou la nature comptent, moins s'il reste peu de calculs pour cette minute.
  const pool = (api.room?.() ?? MAX_CALLS) < MAX_CALLS ? WANTED
    : req.relief === 'any' && !parks.length ? WANTED + 1 : WANTED + 2;
  let next = 0;

  const fresh = (r) => {
    const mix = analyse(r.track, parks);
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
        if (done()) return stop.abort();
      } catch (e) {
        if (e.kind === 'stopped') return;
        if (!(e instanceof RouteError) || ['key', 'quota', 'offline'].includes(e.kind)) throw e;
        errors.push(e);
      }
      onProgress(choose(found, WANTED).list.length);
    }
  }
  let net = memo.net;
  if (req.mode === 'boucle' && api.table && req.km <= NET_MAX_KM && (!req.via || dist(start, req.via) < 0.24 * target)) {
    // D'abord les tronçons déjà là, puis de nouveaux si les boucles possibles sont épuisées.
    for (let i = 0; i < 2 && choose(found, WANTED).good < WANTED; i++) {
      try {
        if (i || !net) net = await download();
      } catch (e) {
        if (!(e instanceof RouteError) || ['key', 'quota', 'offline'].includes(e.kind)) throw e;
        break; // service de distances en panne : les autres méthodes prennent le relais
      }
      found.push(...assemble(net));
      onProgress(choose(found, WANTED).list.length);
    }
  }
  const settled = choose(found, WANTED).good >= WANTED ? []
    : await Promise.allSettled([worker(), worker(), worker()]);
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
    notes.push('Peu de chemins autour de ce départ : je n’ai pas trouvé 3 parcours différents à la bonne distance.');

  const spare = found.filter((r) => !list.includes(r) && r.err <= TOLERANCE &&
    list.every((o) => overlap(r.track.coords, o.track.coords) < 0.75));

  return {
    calls,
    notes,
    memo: { spare: net ? [] : spare, net, shown: [...shown, ...list.map((r) => r.track.coords)] },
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
      parks: parksOn(r.track.coords, parks),
      viaName: req.via ? req.viaName : undefined,
      endName: req.mode === 'arrivee' ? req.endName : undefined,
    })),
  };
}

// Un grand parc nommé vaut mieux qu'un square ; une place arborée ne compte presque pas.
export function rankParks(list) {
  return list
    .map((k) => {
      let value = k.view ? 0.5 : 1;
      if (k.large) value += 1;
      if (/^(parc|bois|for[êe]t|domaine|plaine|[îi]le|berges|coul[ée]e|promenade|jardin des plantes)/i.test(k.name)) value += 2;
      if (/^(square|place|placette|parvis|esplanade|jardinet)/i.test(k.name)) value -= 1.5;
      if (!k.name) value -= 0.5;
      return { ...k, value };
    })
    .filter((k) => k.value >= 0.5)
    .sort((a, b) => b.value - a.value);
}

function parksOn(coords, parks) {
  const pts = sample(coords, 50);
  const names = parks
    .filter((k) => k.name && k.value >= 1.5 && pts.some((p) => dist(p, k.point) < PARK_REACH))
    .map((k) => k.name);
  return [...new Set(names)].slice(0, 3);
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
export function analyse({ coords, seg }, parks = []) {
  if (!seg.way) return null;
  const sum = { major: 0, road: 0, soft: 0, steps: 0, nature: 0, hard: 0 };
  let total = 0;
  for (let i = 1; i < coords.length; i++) {
    const d = dist(coords[i - 1], coords[i]);
    const w = seg.way[i - 1];
    total += d;
    if (w === 1) sum.major += d;
    else if (w === 2) sum.road += d;
    else if (w >= 4 && w <= 7) sum.soft += d;
    else if (w === 8) sum.steps += d;
    // Nature : sentier, sol naturel, ou allée au cœur d'un parc.
    if (w === 4 || w === 5 || NATURAL_GROUND.has(seg.ground?.[i - 1]) ||
      (w >= 6 && parks.some((k) => k.value >= 1 && dist(k.point, coords[i]) < PARK_REACH))) sum.nature += d;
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
    if (req.nature) cost -= req.activity === 'route' ? 0.3 * mix.soft : 0.4 * mix.soft + 2.5 * mix.nature;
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
  for (const [limit, strict] of [[0.3, true], [0.5, true], [0.75, true], [0.5, false], [0.75, false]]) {
    for (const r of ranked) {
      if (list.length >= wanted) break;
      if (strict && r.err > TOLERANCE) continue;
      if (r.err > ACCEPTABLE && list.length) continue;
      if (!list.includes(r) && list.every((o) => overlap(r.track.coords, o.track.coords) < limit)) list.push(r);
    }
  }
  return { list, good: list.filter((r) => r.err <= TOLERANCE).length };
}
