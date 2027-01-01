/**
 * Keeps finished audio chunks in this browser until the whole voiceover is
 * saved online. Each one is filed under a hash of its exact request, so a retry,
 * even after closing the tab, only asks Gemini for what is missing.
 */
const DB_NAME = 'abekyo-chunks';
const STORE = 'chunks';
const KEEP_MS = 7 * 24 * 60 * 60 * 1000;

function open(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 1);
    request.onupgradeneeded = () => request.result.createObjectStore(STORE);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}
async function run<T>(mode: IDBTransactionMode, action: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await open();
  try {
    return await new Promise<T>((resolve, reject) => {
      const transaction = db.transaction(STORE, mode);
      const request = action(transaction.objectStore(STORE));
      transaction.oncomplete = () => resolve(request.result);
      transaction.onerror = transaction.onabort = () => reject(transaction.error);
    });
  } finally {
    db.close();
  }
}

export async function chunkId(index: number, request: unknown): Promise<string> {
  const data = new TextEncoder().encode(index + ':' + JSON.stringify(request));
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', data));
  return [...hash].map(byte => byte.toString(16).padStart(2, '0')).join('');
}
// Storage can be blocked or full. Resuming is a bonus, so never fail because of it.
export async function loadChunk(id: string): Promise<Uint8Array<ArrayBuffer> | null> {
  const found = await run<{ wav: Uint8Array<ArrayBuffer> } | undefined>('readonly', store => store.get(id)).catch(() => undefined);
  return found?.wav ?? null;
}
export async function saveChunk(id: string, wav: Uint8Array): Promise<void> {
  await run('readwrite', store => store.put({ wav, savedAt: Date.now() }, id)).catch(() => {});
}
export async function dropChunks(ids: string[]): Promise<void> {
  for (const id of ids) await run('readwrite', store => store.delete(id)).catch(() => {});
}
export async function dropOldChunks(): Promise<void> {
  const keys = await run('readonly', store => store.getAllKeys()).catch(() => []);
  for (const key of keys) {
    const item = await run<{ savedAt?: number } | undefined>('readonly', store => store.get(key)).catch(() => undefined);
    if (item && (item.savedAt ?? 0) < Date.now() - KEEP_MS) await dropChunks([String(key)]);
  }
}
