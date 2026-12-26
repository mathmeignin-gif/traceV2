// Suivi d'une sortie : avancement sur le tracé, écart, distance réellement faite.
import { cumulative, dist, project } from './geo.js';

const OFF = 50; // mètres

export function createTracker(route, saved = {}) {
  const cum = cumulative(route.coords);
  const total = cum[cum.length - 1];
  const s = { at: saved.at ?? 0, walked: saved.walked ?? 0, last: null, prev: null, offCount: 0, joined: saved.joined ?? false };

  return {
    total,
    state: () => ({ at: s.at, walked: s.walked, joined: s.joined }),
    update(point, accuracy = 10, time = Date.now()) {
      const slack = Math.min(accuracy, 60);
      if (accuracy <= 40) {
        if (!s.last) { s.last = point; s.time = time; }
        const step = dist(s.last, point);
        if (step > Math.max(6, accuracy * 0.6)) {
          // Un saut de plus de 300 m à une vitesse impossible est une erreur du GPS.
          if (step < 300 || step / Math.max(1, (time - s.time) / 1000) < 35) s.walked += step;
          s.last = point;
          s.time = time;
        }
      }
      // On cherche d'abord près de la position précédente : une boucle ou un aller-retour repasse aux mêmes endroits.
      const expected = s.at + (s.prev ? dist(s.prev, point) : 0);
      s.prev = point;
      let hit = project(route.coords, cum, point, Math.max(0, s.at - 150), s.joined ? s.at + 600 : Math.min(800, total * 0.4), expected);
      if (hit.off > OFF + slack) {
        const wide = project(route.coords, cum, point);
        if (wide.off <= OFF) hit = wide;
      }
      const on = hit.off <= OFF + slack;
      if (on) { s.at = hit.at; s.joined = true; s.offCount = 0; } else s.offCount++;
      return {
        at: s.at,
        left: Math.max(0, total - s.at),
        walked: s.walked,
        joined: s.joined,
        off: s.offCount >= 3 ? Math.round(hit.off) : 0,
        arrived: s.joined && total - s.at < 30 && s.walked > total * 0.6,
      };
    },
    // Portion déjà parcourue, pour l'affichage.
    travelled() {
      const i = cum.findIndex((d) => d > s.at);
      return i < 0 ? route.coords : route.coords.slice(0, i);
    },
  };
}

// Garde l'écran allumé tant que la sortie est en cours.
export function keepAwake() {
  let lock = null;
  let stopped = false;
  const ask = async () => {
    if (stopped || document.visibilityState !== 'visible') return false;
    try { lock = await navigator.wakeLock.request('screen'); return true; } catch { return false; }
  };
  document.addEventListener('visibilitychange', ask);
  return {
    ready: ask(),
    stop() { stopped = true; document.removeEventListener('visibilitychange', ask); lock?.release().catch(() => {}); },
  };
}

// Trouve la position. Une réponse approchée arrive vite (antennes, Wi-Fi), le GPS l'affine ensuite.
// Un échec passager ne suffit pas à abandonner : en intérieur, le premier point peut prendre 20 s.
export function findPosition({ geo = navigator.geolocation, onFix = () => {}, patience = 25_000, settle = 7_000 } = {}) {
  return new Promise((ok, no) => {
    let best = null;
    let code = 3;
    let watch;
    let soon;
    let over = false;
    const end = () => {
      if (over) return;
      over = true;
      clearTimeout(limit);
      clearTimeout(soon);
      if (watch !== undefined) geo.clearWatch(watch);
      if (best) ok(best); else no({ code });
    };
    const limit = setTimeout(end, patience);
    const fix = (pos) => {
      if (over || (best && pos.coords.accuracy > best.coords.accuracy)) return;
      best = pos;
      onFix(pos);
      if (pos.coords.accuracy <= 50) end();
      else soon ??= setTimeout(end, settle);
    };
    const fail = (e) => {
      code = e.code;
      if (e.code === 1) end(); // refus : inutile d'insister
    };
    // Une seule demande à la fois : iOS peut refuser net une appli installée qui en envoie plusieurs.
    const refine = () => {
      if (over || watch !== undefined) return;
      watch = geo.watchPosition(fix, fail, { enableHighAccuracy: true, maximumAge: 10_000, timeout: patience });
      if (over) geo.clearWatch(watch);
    };
    geo.getCurrentPosition((p) => { fix(p); refine(); }, (e) => { fail(e); refine(); },
      { enableHighAccuracy: false, maximumAge: 60_000, timeout: 10_000 });
  });
}
