// Assemble les icônes utilisées en un seul fichier. Usage : node tools/sprite.mjs <dossier svg de @mdi/svg>
import { readFileSync, writeFileSync } from 'node:fs';
const names = 'walk run hiking bike bike-fast crosshairs-gps magnify close plus minus map-marker flag-checkered star star-outline play stop cog chevron-left chevron-right refresh delete-outline weather-night white-balance-sunny history swap-horizontal sync dice-multiple map-marker-plus export-variant alert-circle-outline map-marker-path navigation check'.split(' ');
const dir = process.argv[2];
const symbols = names.map((n) => {
  const d = readFileSync(`${dir}/${n}.svg`, 'utf8').match(/ d="([^"]+)"/)[1];
  return `<symbol id="${n}" viewBox="0 0 24 24"><path d="${d}"/></symbol>`;
});
writeFileSync('icons/sprite.svg', `<svg xmlns="http://www.w3.org/2000/svg">\n<!-- Icônes : Pictogrammers (Material Design Icons), licence Apache 2.0 -->\n${symbols.join('\n')}\n</svg>\n`);
