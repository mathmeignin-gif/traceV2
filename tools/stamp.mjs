// Met à jour la version du cache dans sw.js d'après le contenu des fichiers.
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
const root = new URL('../', import.meta.url);
export function expected() {
  const sw = readFileSync(new URL('sw.js', root), 'utf8');
  const files = [...sw.match(/FILES = \[([\s\S]*?)\]/)[1].matchAll(/'([^']+)'/g)].map((m) => (m[1] === './' ? 'index.html' : m[1]));
  const h = createHash('sha256').update(sw.replace(/VERSION = '[^']*'/, ''));
  for (const f of files) h.update(readFileSync(new URL(f, root)));
  return { sw, version: h.digest('hex').slice(0, 10), current: sw.match(/VERSION = '([^']*)'/)[1] };
}
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { sw, version } = expected();
  writeFileSync(new URL('sw.js', root), sw.replace(/VERSION = '[^']*'/, `VERSION = '${version}'`));
  console.log('Version', version);
}
