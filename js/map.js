import * as L from '../vendor/leaflet/leaflet.js';
import { cumulative, sample, bearing } from './geo.js';

const ll = (p) => [p[1], p[0]];
const icon = (name) => `<svg aria-hidden="true"><use href="icons/sprite.svg#${name}"/></svg>`;
const still = matchMedia('(prefers-reduced-motion: reduce)').matches;

export function createMap(el, { onTap, onDrag, onSelect }) {
  const map = L.map(el, { zoomControl: false, attributionControl: false }).setView([46.7, 2.4], 5);
  L.control.attribution({ prefix: false, position: 'bottomleft' })
    .addAttribution('© <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap</a> · itinéraires <a href="https://openrouteservice.org" target="_blank" rel="noopener">openrouteservice</a>')
    .addTo(map);
  L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 19, crossOrigin: true, keepBuffer: 3 }).addTo(map);
  map.on('click', (e) => onTap([e.latlng.lng, e.latlng.lat]));
  // Quand l'écran change de disposition, un cadrage récent est refait à la bonne taille.
  let framed = null;
  new ResizeObserver(() => {
    map.invalidateSize({ pan: false });
    if (framed && Date.now() - framed.at < 1000) frame(framed.coords);
  }).observe(el);

  const pins = {};
  const lines = L.layerGroup().addTo(map);
  const deco = L.layerGroup().addTo(map);
  let shown = null;
  let me = null;
  let halo = null;
  let done = null;

  const PIN = { start: 'play', end: 'flag-checkered', via: 'map-marker' };
  const LABEL = { start: 'Départ', end: 'Arrivée', via: 'Passage' };

  function pin(kind, point, draggable = true) {
    if (!point) { pins[kind]?.remove(); delete pins[kind]; return; }
    pins[kind]?.remove();
    pins[kind] = L.marker(ll(point), {
      draggable, autoPan: true, keyboard: false, title: LABEL[kind], zIndexOffset: 500,
      icon: L.divIcon({ className: `pin ${kind}`, html: `<b>${icon(PIN[kind])}</b>`, iconSize: [44, 44] }),
    }).addTo(map);
    pins[kind].on('dragend', () => {
      const p = pins[kind].getLatLng();
      onDrag(kind, [p.lng, p.lat]);
    });
  }

  // Flèches de sens et bornes kilométriques, recalculées selon le zoom.
  function decorate() {
    deco.clearLayers();
    if (!shown) return;
    const { route } = shown;
    const coords = route.mode === 'retour' ? shown.outward : route.coords;
    const cum = cumulative(coords);
    const total = cum[cum.length - 1];
    const metersPerPx = (40075016.7 * Math.cos((coords[0][1] * Math.PI) / 180)) / (256 * 2 ** map.getZoom());
    const pts = sample(coords, Math.max(20, metersPerPx * 8));
    const step = total / (pts.length - 1);
    const every = Math.max(1, Math.round((metersPerPx * 95) / step));
    for (let i = Math.round(every / 2); i < pts.length - 1; i += every) {
      const dir = bearing(pts[Math.max(0, i - 1)], pts[i + 1]);
      L.marker(ll(pts[i]), {
        interactive: false, keyboard: false,
        icon: L.divIcon({ className: 'arrow', iconSize: [16, 16], html: `<div style="transform:rotate(${dir.toFixed(0)}deg)">${icon('navigation')}</div>` }),
      }).addTo(deco);
    }
    const jump = [1, 2, 5, 10, 20, 50].find((k) => (k * 1000) / metersPerPx > 80) ?? 100;
    let j = 1;
    for (let k = jump; k * 1000 < total - 200; k += jump) {
      while (cum[j] < k * 1000) j++;
      const t = (k * 1000 - cum[j - 1]) / (cum[j] - cum[j - 1] || 1);
      const p = coords[j - 1].map((v, x) => v + (coords[j][x] - v) * t);
      L.marker(ll(p), { interactive: false, keyboard: false, zIndexOffset: 200,
        icon: L.divIcon({ className: 'kmdot', iconSize: [24, 24], html: String(k) }) }).addTo(deco);
    }
  }
  map.on('zoomend', decorate);

  function draw(routes, selected, { fit = true } = {}) {
    lines.clearLayers();
    done = null;
    shown = null;
    const css = getComputedStyle(document.documentElement);
    const ink = css.getPropertyValue('--ink').trim();
    const cream = css.getPropertyValue('--cream').trim();
    routes.forEach((route, i) => {
      if (i === selected) return;
      const pts = route.coords.map(ll);
      L.polyline(pts, { color: ink, weight: 4, opacity: 0.6, dashArray: '2 8', interactive: false }).addTo(lines);
      L.polyline(pts, { color: ink, weight: 26, opacity: 0 }).on('click', (e) => { L.DomEvent.stop(e); onSelect(i); }).addTo(lines);
    });
    const main = routes[selected];
    if (main) {
      const pts = main.coords.map(ll);
      L.polyline(pts, { color: cream, weight: 11, opacity: 0.95, interactive: false }).addTo(lines);
      L.polyline(pts, { color: '#C21521', weight: 6.5, interactive: false }).addTo(lines);
      shown = { route: main, outward: main.coords.slice(0, Math.ceil(main.coords.length / 2)) };
      pin('start', main.coords[0], false);
      pin('end', main.mode === 'arrivee' || main.mode === 'surprise' ? main.coords[main.coords.length - 1] : null, false);
      if (fit) fitTo(routes.flatMap((r) => r.coords));
    }
    decorate();
  }

  // Un zoom animé en cours écraserait le nouveau cadrage en se terminant : on attend sa fin.
  function settled(fn) {
    if (map._animatingZoom) map.once('zoomend', () => setTimeout(fn, 0));
    else fn();
  }

  function frame(coords) {
    map.stop();
    map.fitBounds(L.latLngBounds(coords.map(ll)), { padding: [30, 30], maxZoom: 16, animate: false });
  }

  function fitTo(coords) {
    framed = { coords, at: Date.now() };
    map.invalidateSize({ pan: false });
    settled(() => frame(coords));
  }

  return {
    pin, draw, fitTo,
    clear() { lines.clearLayers(); deco.clearLayers(); shown = null; done = null; },
    center: () => { const c = map.getCenter(); return [c.lng, c.lat]; },
    zoom: () => map.getZoom(),
    show(point, zoom = 15) { framed = null; settled(() => map.setView(ll(point), zoom, { animate: false })); },
    follow(point) { map.panTo(ll(point), { animate: !still }); },
    onUserMove(fn) { map.on('dragstart', fn); },
    me(point, accuracy) {
      if (!point) { me?.remove(); halo?.remove(); me = halo = null; return; }
      if (!me) {
        halo = L.circle(ll(point), { radius: accuracy, weight: 1, color: '#1769E0', fillOpacity: 0.12, interactive: false }).addTo(map);
        me = L.marker(ll(point), { interactive: false, keyboard: false, zIndexOffset: 1000, icon: L.divIcon({ className: 'me', iconSize: [20, 20] }) }).addTo(map);
      }
      me.setLatLng(ll(point));
      halo.setLatLng(ll(point)).setRadius(accuracy);
    },
    // Grise la portion déjà parcourue.
    progress(coords) {
      if (!done) done = L.polyline([], { color: '#6F6A62', weight: 6.5, interactive: false }).addTo(lines);
      done.setLatLngs(coords.map(ll));
    },
  };
}
