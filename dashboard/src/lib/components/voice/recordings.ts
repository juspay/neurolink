/**
 * Recordings kept for playback and retry, in IndexedDB (Vaani keeps them under Application
 * Support/audio). Keyed by the signed-in user, capped at 50 MB per user: the oldest recordings go
 * first. Every call fails soft — a private window or blocked storage simply keeps nothing, and the
 * caller says so instead of breaking.
 */

const DB_NAME = "nl-voice";
const STORE = "recordings";
const VERSION = 1;
export const RECORDINGS_CAP_BYTES = 50 * 1024 * 1024;

type Row = { key: string; user: string; id: string; at: number; size: number; blob: Blob };

let opening: Promise<IDBDatabase | null> | null = null;

function open(): Promise<IDBDatabase | null> {
  if (opening) return opening;
  opening = new Promise((resolve) => {
    try {
      if (typeof indexedDB === "undefined") {
        resolve(null);
        return;
      }
      const request = indexedDB.open(DB_NAME, VERSION);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(STORE)) {
          const store = db.createObjectStore(STORE, { keyPath: "key" });
          store.createIndex("user", "user");
        }
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => resolve(null);
      request.onblocked = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
  return opening;
}

function done<T>(request: IDBRequest<T>): Promise<T | null> {
  return new Promise((resolve) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => resolve(null);
  });
}

async function rowsOf(user: string): Promise<Row[]> {
  const db = await open();
  if (!db) return [];
  try {
    const tx = db.transaction(STORE, "readonly");
    const rows = await done(tx.objectStore(STORE).index("user").getAll(user));
    return (rows as Row[] | null) ?? [];
  } catch {
    return [];
  }
}

/** Keeps `blob` as `id`; returns false when it could not be stored (no IndexedDB, quota, too big). */
export async function saveRecording(user: string, id: string, blob: Blob): Promise<boolean> {
  if (blob.size > RECORDINGS_CAP_BYTES) return false;
  const db = await open();
  if (!db) return false;
  try {
    const rows = (await rowsOf(user)).sort((a, b) => a.at - b.at);
    let total = rows.reduce((n, r) => n + r.size, 0) + blob.size;
    const drop: string[] = [];
    for (const r of rows) {
      if (total <= RECORDINGS_CAP_BYTES) break;
      drop.push(r.key);
      total -= r.size;
    }
    const tx = db.transaction(STORE, "readwrite");
    const store = tx.objectStore(STORE);
    for (const key of drop) store.delete(key);
    const row: Row = { key: `${user}:${id}`, user, id, at: Date.now(), size: blob.size, blob };
    store.put(row);
    return await new Promise<boolean>((resolve) => {
      tx.oncomplete = () => resolve(true);
      tx.onerror = () => resolve(false);
      tx.onabort = () => resolve(false);
    });
  } catch {
    return false;
  }
}

export async function loadRecording(user: string, id: string): Promise<Blob | null> {
  const db = await open();
  if (!db) return null;
  try {
    const tx = db.transaction(STORE, "readonly");
    const row = (await done(tx.objectStore(STORE).get(`${user}:${id}`))) as Row | null | undefined;
    return row?.blob ?? null;
  } catch {
    return null;
  }
}

/** Which of `ids` still have a recording (older ones may have been dropped by the cap). */
export async function keptRecordings(user: string): Promise<Set<string>> {
  return new Set((await rowsOf(user)).map((r) => r.id));
}

export async function recordingsSize(user: string): Promise<number> {
  return (await rowsOf(user)).reduce((n, r) => n + r.size, 0);
}

export async function deleteRecordings(user: string, ids?: readonly string[]): Promise<void> {
  const db = await open();
  if (!db) return;
  try {
    const keys = ids ? ids.map((id) => `${user}:${id}`) : (await rowsOf(user)).map((r) => r.key);
    const tx = db.transaction(STORE, "readwrite");
    for (const key of keys) tx.objectStore(STORE).delete(key);
  } catch {
    /* nothing kept, nothing to delete */
  }
}
