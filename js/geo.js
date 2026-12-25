// Outils géométriques. Un point = [lon, lat, altitude?].
const R = 6371008.8;
const rad = (d) => (d * Math.PI) / 180;
const deg = (r) => (r * 180) / Math.PI;

export function dist(a, b) {
  const dLat = rad(b[1] - a[1]);
  const dLon = rad(b[0] - a[0]);
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(rad(a[1])) * Math.cos(rad(b[1])) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
}

export function bearing(a, b) {
  const y = Math.sin(rad(b[0] - a[0])) * Math.cos(rad(b[1]));
  const x =
    Math.cos(rad(a[1])) * Math.sin(rad(b[1])) -
    Math.sin(rad(a[1])) * Math.cos(rad(b[1])) * Math.cos(rad(b[0] - a[0]));
  return (deg(Math.atan2(y, x)) + 360) % 360;
}

export function moveTo(p, brg, meters) {
  const d = meters / R;
  const lat1 = rad(p[1]);
  const lon1 = rad(p[0]);
  const lat2 = Math.asin(
    Math.sin(lat1) * Math.cos(d) + Math.cos(lat1) * Math.sin(d) * Math.cos(rad(brg)),
  );
  const lon2 =
    lon1 +
    Math.atan2(
      Math.sin(rad(brg)) * Math.sin(d) * Math.cos(lat1),
      Math.cos(d) - Math.sin(lat1) * Math.sin(lat2),
    );
  return [deg(lon2), deg(lat2)];
}

export function pathLength(coords) {
  let sum = 0;
  for (let i = 1; i < coords.length; i++) sum += dist(coords[i - 1], coords[i]);
  return sum;
}

export function cumulative(coords) {
  const out = [0];
  for (let i = 1; i < coords.length; i++) out.push(out[i - 1] + dist(coords[i - 1], coords[i]));
  return out;
}

const lerp = (a, b, t) => a.map((v, i) => v + ((b[i] ?? v) - v) * t);
export const samePoint = (a, b) => Math.abs(a[0] - b[0]) < 2e-6 && Math.abs(a[1] - b[1]) < 2e-6;

// Un « tracé » = { coords, seg: { nom: [valeur par segment] } }.

// Retire les culs-de-sac : le chemin va jusqu'à un point puis revient sur ses pas.
// Les points d'indice protégé (lieu demandé) sont conservés.
export function pruneSpurs(track, protectedIdx = []) {
  const keep = new Set(protectedIdx);
  const names = Object.keys(track.seg);
  const pts = [];
  const locked = [];
  const seg = Object.fromEntries(names.map((n) => [n, []]));
  track.coords.forEach((p, i) => {
    const top = pts.length - 1;
    if (top >= 0 && samePoint(pts[top], p)) {
      locked[top] = locked[top] || keep.has(i);
      return;
    }
    if (top >= 1 && samePoint(pts[top - 1], p) && !locked[top]) {
      pts.pop();
      locked.pop();
      names.forEach((n) => seg[n].pop());
      locked[top - 1] = locked[top - 1] || keep.has(i);
      return;
    }
    if (top >= 0) names.forEach((n) => seg[n].push(track.seg[n][i - 1] ?? 0));
    pts.push(p);
    locked.push(keep.has(i));
  });
  return { coords: pts, seg };
}

// Coupe le tracé à une distance précise.
export function cutAt(track, meters) {
  const cum = cumulative(track.coords);
  if (cum[cum.length - 1] <= meters) return track;
  let i = 1;
  while (cum[i] < meters) i++;
  const t = (meters - cum[i - 1]) / (cum[i] - cum[i - 1] || 1);
  const seg = {};
  for (const n of Object.keys(track.seg)) seg[n] = track.seg[n].slice(0, i);
  return {
    coords: [...track.coords.slice(0, i), lerp(track.coords[i - 1], track.coords[i], t)],
    seg,
  };
}

// Ajoute le retour par le même chemin.
export function mirror(track) {
  const seg = {};
  for (const n of Object.keys(track.seg)) seg[n] = [...track.seg[n], ...[...track.seg[n]].reverse()];
  return { coords: [...track.coords, ...[...track.coords].reverse().slice(1)], seg };
}

// Points régulièrement espacés le long du tracé.
export function sample(coords, step) {
  const cum = cumulative(coords);
  const total = cum[cum.length - 1];
  const n = Math.max(1, Math.round(total / step));
  const out = [];
  let j = 1;
  for (let k = 0; k <= n; k++) {
    const d = (total * k) / n;
    while (j < cum.length - 1 && cum[j] < d) j++;
    const t = (d - cum[j - 1]) / (cum[j] - cum[j - 1] || 1);
    out.push(lerp(coords[j - 1], coords[j], Math.min(1, Math.max(0, t))));
  }
  return out;
}

// Montée et descente : altitudes lissées, puis petites oscillations ignorées.
export function climb(coords) {
  if (coords.length < 2 || coords[0].length < 3) return { up: null, down: null };
  const pts = sample(coords, 25).map((p) => p[2]);
  const smooth = pts.map((_, i) => {
    const w = pts.slice(Math.max(0, i - 2), i + 3);
    return w.reduce((a, b) => a + b, 0) / w.length;
  });
  let ref = smooth[0];
  let up = 0;
  let down = 0;
  for (const e of [...smooth, pts[pts.length - 1]]) {
    if (e - ref >= 2) { up += e - ref; ref = e; }
    else if (ref - e >= 2) { down += ref - e; ref = e; }
  }
  return { up: Math.round(up), down: Math.round(down) };
}

const cellOf = (p, size) => {
  const y = (p[1] * 111320) / size;
  const x = (p[0] * 111320 * Math.cos(rad(Math.round(p[1])))) / size;
  return [Math.floor(x), Math.floor(y)];
};

function grid(points, size) {
  const g = new Map();
  points.forEach((p, i) => {
    const [x, y] = cellOf(p, size);
    const k = `${x}:${y}`;
    if (!g.has(k)) g.set(k, []);
    g.get(k).push(i);
  });
  return g;
}

function near(g, p, size, test) {
  const [x, y] = cellOf(p, size);
  for (let dx = -1; dx <= 1; dx++)
    for (let dy = -1; dy <= 1; dy++)
      if ((g.get(`${x + dx}:${y + dy}`) ?? []).some(test)) return true;
  return false;
}

// Part du tracé A qui passe au même endroit que B (0 à 1).
export function overlap(a, b) {
  const pa = sample(a, 50);
  const pb = sample(b, 25);
  const g = grid(pb, 30);
  return pa.filter((p) => near(g, p, 30, (i) => dist(pb[i], p) < 25)).length / pa.length;
}

// Part du tracé parcourue deux fois (0 à 1).
export function retrace(coords) {
  const step = 25;
  const pts = sample(coords, step);
  const g = grid(pts, 20);
  const hit = pts.filter((p, i) =>
    near(g, p, 20, (j) => Math.abs(i - j) * step > 200 && dist(pts[j], p) < 15),
  );
  return hit.length / pts.length;
}

// Position la plus proche sur le tracé, limitée à la portion [from, to] en mètres.
// `expected` départage deux passages au même endroit (aller-retour, boucle) selon l'avancement attendu.
export function project(coords, cum, p, from = 0, to = Infinity, expected = null) {
  const kx = 111320 * Math.cos(rad(p[1]));
  const ky = 110574;
  let best = { off: Infinity, at: 0, point: coords[0], rank: Infinity };
  for (let i = 1; i < coords.length; i++) {
    if (cum[i] < from || cum[i - 1] > to) continue;
    const ax = (coords[i - 1][0] - p[0]) * kx;
    const ay = (coords[i - 1][1] - p[1]) * ky;
    const bx = (coords[i][0] - p[0]) * kx;
    const by = (coords[i][1] - p[1]) * ky;
    const len2 = (bx - ax) ** 2 + (by - ay) ** 2;
    const t = len2 ? Math.min(1, Math.max(0, -(ax * (bx - ax) + ay * (by - ay)) / len2)) : 0;
    const off = Math.hypot(ax + t * (bx - ax), ay + t * (by - ay));
    const at = cum[i - 1] + t * (cum[i] - cum[i - 1]);
    const rank = off + (expected === null ? 0 : 0.15 * Math.abs(at - expected));
    if (rank < best.rank - 0.01) {
      best = {
        off,
        at,
        rank,
        point: lerp(coords[i - 1], coords[i], t),
      };
    }
  }
  return best;
}

const ROSE = ['nord', 'nord-est', 'est', 'sud-est', 'sud', 'sud-ouest', 'ouest', 'nord-ouest'];

// Côté par lequel passe un trajet entre deux lieux.
export function sideOf(coords) {
  const mean = (list) => [0, 1].map((k) => list.reduce((s, p) => s + p[k], 0) / list.length);
  return ROSE[Math.round(bearing(mean([coords[0], coords[coords.length - 1]]), mean(sample(coords, 100))) / 45) % 8];
}

// Direction générale : cap vers le point le plus éloigné du départ.
export function direction(coords) {
  let far = coords[0];
  let max = 0;
  for (const c of coords) {
    const d = dist(coords[0], c);
    if (d > max) { max = d; far = c; }
  }
  return ROSE[Math.round(bearing(coords[0], far) / 45) % 8];
}
