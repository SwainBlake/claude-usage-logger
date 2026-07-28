// Small IndexedDB wrapper, shared by the service worker and the popup.

const DB_NAME = "claude-usage";
const DB_VERSION = 1;
const STORE_SAMPLES = "samples";
const STORE_META = "meta";

let dbPromise = null;

function openDb() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_SAMPLES)) {
        db.createObjectStore(STORE_SAMPLES, { keyPath: "ts" });
      }
      if (!db.objectStoreNames.contains(STORE_META)) {
        db.createObjectStore(STORE_META);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbPromise;
}

function tx(store, mode, fn) {
  return openDb().then(
    (db) =>
      new Promise((resolve, reject) => {
        const t = db.transaction(store, mode);
        const req = fn(t.objectStore(store));
        t.onerror = () => reject(t.error);
        t.oncomplete = () => resolve(req?.result);
      })
  );
}

export function addSample(sample) {
  return tx(STORE_SAMPLES, "readwrite", (s) => s.put(sample));
}

/** All samples from `sinceTs` onwards (inclusive), ascending by time. */
export function getSamples(sinceTs = 0) {
  return tx(STORE_SAMPLES, "readonly", (s) =>
    s.getAll(IDBKeyRange.lowerBound(sinceTs))
  );
}

/** Most recent sample, or null. */
export function getLastSample() {
  return openDb().then(
    (db) =>
      new Promise((resolve, reject) => {
        const t = db.transaction(STORE_SAMPLES, "readonly");
        const req = t.objectStore(STORE_SAMPLES).openCursor(null, "prev");
        req.onsuccess = () => resolve(req.result ? req.result.value : null);
        req.onerror = () => reject(req.error);
      })
  );
}

export function countSamples() {
  return tx(STORE_SAMPLES, "readonly", (s) => s.count());
}

export function clearSamples() {
  return tx(STORE_SAMPLES, "readwrite", (s) => s.clear());
}

export function clearMeta() {
  return tx(STORE_META, "readwrite", (s) => s.clear());
}

export function getMeta(key) {
  return tx(STORE_META, "readonly", (s) => s.get(key));
}

export function setMeta(key, value) {
  return tx(STORE_META, "readwrite", (s) => s.put(value, key));
}
