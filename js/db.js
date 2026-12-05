// IndexedDB storage: everything lives on the device.
const DB_NAME = 'vibra';
const VERSION = 1;
let dbp;

function open() {
  if (dbp) return dbp;
  dbp = new Promise((res, rej) => {
    const r = indexedDB.open(DB_NAME, VERSION);
    r.onupgradeneeded = () => {
      const d = r.result;
      d.createObjectStore('tracks', { keyPath: 'id' });     // metadata + cover blob
      d.createObjectStore('audio', { keyPath: 'id' });      // { id, blob }
      d.createObjectStore('playlists', { keyPath: 'id' });
      const p = d.createObjectStore('plays', { keyPath: 'id', autoIncrement: true });
      p.createIndex('at', 'at');
    };
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
  return dbp;
}

async function tx(stores, mode, fn) {
  const d = await open();
  return new Promise((res, rej) => {
    const t = d.transaction(stores, mode);
    let out;
    const r = fn(t);
    if (r && 'onsuccess' in r) r.onsuccess = () => { out = r.result; };
    t.oncomplete = () => res(out);
    t.onerror = () => rej(t.error);
    t.onabort = () => rej(t.error || new Error('aborted'));
  });
}

export const db = {
  all: s => tx(s, 'readonly', t => t.objectStore(s).getAll()),
  get: (s, k) => tx(s, 'readonly', t => t.objectStore(s).get(k)),
  put: (s, v) => tx(s, 'readwrite', t => t.objectStore(s).put(v)),
  del: (s, k) => tx(s, 'readwrite', t => t.objectStore(s).delete(k)),
  clear: s => tx(s, 'readwrite', t => t.objectStore(s).clear()),
  addTrack: (track, blob) => tx(['tracks', 'audio'], 'readwrite', t => {
    t.objectStore('tracks').put(track);
    t.objectStore('audio').put({ id: track.id, blob });
  }),
  delTrack: id => tx(['tracks', 'audio'], 'readwrite', t => {
    t.objectStore('tracks').delete(id);
    t.objectStore('audio').delete(id);
  }),
  async blob(id) { const r = await db.get('audio', id); return r && r.blob; },
  playsSince: since => tx('plays', 'readonly', t => t.objectStore('plays').index('at').getAll(IDBKeyRange.lowerBound(since))),
};
