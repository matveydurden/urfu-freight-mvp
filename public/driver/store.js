// IndexedDB водителя: очередь событий, фото (Blob), кэш рейсов. Работает и на странице, и в service worker.
const DB_NAME = 'rk-driver';
const DB_VERSION = 1;
let dbPromise = null;

function req(r) {
  return new Promise((resolve, reject) => {
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}

export function openDb() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const r = indexedDB.open(DB_NAME, DB_VERSION);
    r.onupgradeneeded = () => {
      const db = r.result;
      if (!db.objectStoreNames.contains('queue')) db.createObjectStore('queue', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('blobs')) db.createObjectStore('blobs');
      if (!db.objectStoreNames.contains('kv')) db.createObjectStore('kv');
    };
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
  return dbPromise;
}

async function tx(stores, mode, fn) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const t = db.transaction(stores, mode);
    let out;
    Promise.resolve(fn(t)).then((v) => { out = v; }, reject);
    t.oncomplete = () => resolve(out);
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error);
  });
}

export const queueStore = {
  all: () => tx(['queue'], 'readonly', (t) => req(t.objectStore('queue').getAll())),
  putMany: (items) => tx(['queue'], 'readwrite', (t) => { const s = t.objectStore('queue'); for (const x of items) s.put(x); }),
  remove: (ids) => tx(['queue', 'blobs'], 'readwrite', (t) => { for (const id of ids) { t.objectStore('queue').delete(id); t.objectStore('blobs').delete(id); } }),
  /** Добавить элемент очереди и (для фото) Blob атомарно; seq — монотонный счётчик устройства. */
  add: (item, blob) => tx(['queue', 'blobs', 'kv'], 'readwrite', async (t) => {
    const kv = t.objectStore('kv');
    const seq = ((await req(kv.get('seq'))) || 0) + 1;
    kv.put(seq, 'seq');
    const full = { ...item, seq };
    t.objectStore('queue').put(full);
    if (blob) t.objectStore('blobs').put(blob, item.id);
    return full;
  }),
};

export const blobStore = {
  get: (id) => tx(['blobs'], 'readonly', (t) => req(t.objectStore('blobs').get(id))),
  delete: (id) => tx(['blobs'], 'readwrite', (t) => t.objectStore('blobs').delete(id)),
};

export const kv = {
  get: (k) => tx(['kv'], 'readonly', (t) => req(t.objectStore('kv').get(k))),
  set: (k, v) => tx(['kv'], 'readwrite', (t) => t.objectStore('kv').put(v, k)),
  del: (k) => tx(['kv'], 'readwrite', (t) => t.objectStore('kv').delete(k)),
};

/** UUID v4: crypto.randomUUID есть только в защищённом контексте (https/localhost) — иначе собираем сами. */
export function uuid() {
  if (globalThis.crypto?.randomUUID) return crypto.randomUUID();
  const b = crypto.getRandomValues(new Uint8Array(16));
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}
