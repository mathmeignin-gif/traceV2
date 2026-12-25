// Client openrouteservice (HeiGIT). La clé reste sur le téléphone de l'utilisateur.
const BASE = 'https://api.heigit.org';
const PER_MINUTE = 38; // le service en autorise 40

export class RouteError extends Error {
  constructor(kind, message, code) {
    super(message);
    this.kind = kind; // 'stopped' | 'key' | 'quota' | 'offline' | 'nopoint' | 'noroute' | 'params' | 'server'
    this.code = code;
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function createClient({ getKey, fetchFn = (...a) => fetch(...a), onWait = () => {}, now = Date.now, wait = sleep, history }) {
  // Les heures d'appel survivent à une fermeture de l'appli : le service, lui, continue de compter.
  let calls = (history?.load() ?? []).filter((t) => t <= now());
  let pausedUntil = 0; // pause commune à toutes les demandes quand le service dit stop

  const recent = () => calls.filter((t) => now() - t < 60_000);

  // Attente interrompue dès que la recherche n'en a plus besoin.
  function pause(ms, signal) {
    onWait(Math.ceil(ms / 1000));
    if (!signal) return wait(ms);
    return new Promise((ok, no) => {
      const halt = () => no(new RouteError('stopped', 'Recherche terminée.'));
      signal.addEventListener('abort', halt, { once: true });
      wait(ms).then(() => { signal.removeEventListener('abort', halt); ok(); }, no);
    });
  }

  // Fenêtre glissante d'une minute, pour ne jamais dépasser la limite du service.
  async function slot(signal) {
    for (;;) {
      if (signal?.aborted) throw new RouteError('stopped', 'Recherche terminée.');
      calls = recent();
      const blocked = pausedUntil - now();
      if (blocked > 0) await pause(blocked, signal);
      else if (calls.length >= PER_MINUTE) await pause(60_000 - (now() - calls[0]) + 200, signal);
      else break;
    }
    calls.push(now());
    history?.save(calls);
  }

  async function call(path, { params, body, limited, signal } = {}, attempt = 0) {
    const key = getKey();
    if (!key) throw new RouteError('key', "Aucune clé d'accès enregistrée.");
    if (limited) await slot(signal);
    const url = new URL(BASE + path);
    for (const [k, v] of Object.entries(params ?? {})) url.searchParams.set(k, v);
    let res;
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), 40_000);
    try {
      res = await fetchFn(url.toString(), {
        method: body ? 'POST' : 'GET',
        headers: { Authorization: key, ...(body ? { 'Content-Type': 'application/json' } : {}) },
        body: body ? JSON.stringify(body) : undefined,
        signal: abort.signal,
      });
    } catch {
      throw new RouteError('offline', 'Le service de calcul ne répond pas. Vérifie ta connexion.');
    } finally {
      clearTimeout(timer);
    }
    if (res.ok) return res.json();

    const text = await res.text().catch(() => '');
    let info = {};
    try { info = JSON.parse(text); } catch { /* réponse non JSON */ }
    const code = info?.error?.code;
    const detail = info?.error?.message ?? (typeof info?.error === 'string' ? info.error : '') ?? '';
    if ((res.status === 429 && attempt < 4) || (res.status === 503 && attempt < 2)) {
      if (res.status === 429 && limited) pausedUntil = Math.max(pausedUntil, now() + 15_000);
      else await pause(res.status === 429 ? 15_000 : 3_000, signal);
      return call(path, { params, body, limited, signal }, attempt + 1);
    }
    if (res.status === 429) throw new RouteError('quota', 'Trop de demandes en une minute. Réessaie dans un instant.');
    if (res.status === 401) throw new RouteError('key', "Ta clé d'accès est refusée. Vérifie-la dans les réglages.");
    if (res.status === 403)
      throw new RouteError(/quota/i.test(text) ? 'quota' : 'key', "Accès refusé : clé incorrecte ou limite du jour atteinte.");
    if (code === 2010) throw new RouteError('nopoint', detail, code);
    if (code === 2009 || code === 2016) throw new RouteError('noroute', detail, code);
    if (res.status === 400 || res.status === 404) throw new RouteError('params', detail || text.slice(0, 200), code);
    throw new RouteError('server', 'Le service de calcul a un problème. Réessaie dans quelques minutes.', code);
  }

  return {
    // Nombre de calculs possibles tout de suite, sans attendre.
    room: () => (pausedUntil > now() ? 0 : Math.max(0, PER_MINUTE - recent().length)),
    async directions(profile, body, signal) {
      const data = await call(`/openrouteservice/v2/directions/${profile}/geojson`, { body, limited: true, signal });
      return toTrack(data.features[0]);
    },
    // Distances réelles (en mètres) entre tous les points, en un seul appel. Quota à part : 500 par jour.
    async table(profile, points, signal) {
      const data = await call(`/openrouteservice/v2/matrix/${profile}`, {
        body: { locations: points, metrics: ['distance'], units: 'm' }, signal,
      });
      return { distances: data.distances, snaps: data.destinations.map((d) => d?.snapped_distance ?? null) };
    },
    async search(text, focus) {
      const params = { text, size: 6, lang: 'fr' };
      if (focus) { params['focus.point.lon'] = focus[0].toFixed(4); params['focus.point.lat'] = focus[1].toFixed(4); }
      const data = await call('/pelias/v1/autocomplete', { params });
      return (data.features ?? []).map((f) => ({
        point: f.geometry.coordinates.slice(0, 2),
        name: f.properties.name,
        label: f.properties.label ?? f.properties.name,
      }));
    },
    // Parcs, réserves et points de vue autour d'un lieu (carré d'environ 4,5 km, maximum du service).
    async parks([lon, lat]) {
      const c = Math.cos((lat * Math.PI) / 180);
      const dy = (3450 * c) / 111320;
      const dx = dy / c;
      const box = [[lon - dx, lat - dy], [lon + dx, lat + dy]];
      const [[w, s], [e, n]] = box;
      const data = await call('/openpoiservice/v0/pois', {
        body: {
          request: 'pois', limit: 400, filters: { category_ids: [279, 280, 627] },
          geometry: { bbox: box, geojson: { type: 'Polygon', coordinates: [[[w, s], [e, s], [e, n], [w, n], [w, s]]] } },
        },
      });
      return (data.features ?? []).map((f) => ({
        point: f.geometry.coordinates.slice(0, 2).map((v) => +v.toFixed(5)),
        name: f.properties.osm_tags?.name ?? '',
        large: f.properties.osm_type === 2,
        view: '627' in (f.properties.category_ids ?? {}),
      }));
    },
    // Vérifie la clé avec un mini-trajet.
    check: () => call('/openrouteservice/v2/directions/foot-walking/geojson', {
      body: { coordinates: [[2.3488, 48.8534], [2.3522, 48.8566]], instructions: false }, limited: true,
    }).then(() => true),
  };
}

// Transforme la réponse en tracé, avec une valeur par segment pour chaque information.
export function toTrack(feature) {
  const coords = feature.geometry.coordinates;
  const extras = feature.properties.extras ?? {};
  const seg = {};
  const read = (name, ...keys) => {
    const src = keys.map((k) => extras[k]).find(Boolean);
    if (!src) return;
    const arr = new Array(coords.length - 1).fill(0);
    for (const [a, b, v] of src.values) arr.fill(v, a, Math.min(b, arr.length));
    seg[name] = arr;
  };
  read('way', 'waytype', 'waytypes');
  read('ground', 'surface');
  read('hard', 'traildifficulty');
  return { track: { coords, seg }, wayPoints: feature.properties.way_points ?? [] };
}
