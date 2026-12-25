const esc = (s) => String(s).replace(/[<>&"']/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' })[c]);

const TYPES = { marche: 'walking', course: 'running', rando: 'hiking', route: 'cycling', vtt: 'mountain_biking' };

export function toGpx(route, name) {
  const pts = route.coords
    .map(([lon, lat, ele]) => `<trkpt lat="${lat}" lon="${lon}">${ele === undefined ? '' : `<ele>${ele}</ele>`}</trkpt>`)
    .join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>
<gpx version="1.1" creator="Tracé" xmlns="http://www.topografix.com/GPX/1/1">
<metadata><name>${esc(name)}</name><copyright author="OpenStreetMap contributors"><license>https://www.openstreetmap.org/copyright</license></copyright></metadata>
<trk><name>${esc(name)}</name><type>${TYPES[route.activity] ?? 'other'}</type><trkseg>
${pts}
</trkseg></trk>
</gpx>
`;
}
