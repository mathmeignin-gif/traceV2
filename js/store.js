// Réglages dans localStorage, parcours dans IndexedDB. Rien ne quitte le téléphone.
const DEFAULTS = { key: '', dark: false, speeds: {}, form: {} };

export const settings = {
  ...DEFAULTS,
  ...(() => { try { return JSON.parse(localStorage.getItem('trace') ?? '{}'); } catch { return {}; } })(),
};

export function saveSettings(patch) {
  Object.assign(settings, patch);
  try { localStorage.setItem('trace', JSON.stringify(settings)); } catch { /* stockage plein ou bloqué */ }
}

let dbp;
function db() {
  dbp ??= new Promise((ok, ko) => {
    const r = indexedDB.open('trace', 1);
    r.onupgradeneeded = () => {
      r.result.createObjectStore('favoris', { keyPath: 'id' });
      r.result.createObjectStore('sorties', { keyPath: 'id' });
    };
    r.onsuccess = () => ok(r.result);
    r.onerror = () => ko(r.error);
  });
  return dbp;
}

async function run(store, mode, fn) {
  const d = await db();
  return new Promise((ok, ko) => {
    const tx = d.transaction(store, mode);
    const req = fn(tx.objectStore(store));
    tx.oncomplete = () => ok(req?.result);
    tx.onerror = tx.onabort = () => ko(tx.error);
  });
}

export const put = (store, value) => run(store, 'readwrite', (s) => s.put(value));
export const remove = (store, id) => run(store, 'readwrite', (s) => s.delete(id));
export const all = async (store) => (await run(store, 'readonly', (s) => s.getAll())).sort((a, b) => b.date - a.date);
