import { Buffer } from 'buffer';
import { indexedDbKeyProvider } from '@/lib/encryptedLocalStore';

interface StoredReview {
  id: string;
  createdAt: number;
  iv: string;
  ciphertext: string;
}

const DB_NAME = 'heliora-anonymous-review-outbox';
const STORE_NAME = 'reviews';
const KEY_NAMESPACE = 'heliora-anonymous-review-outbox';

function openDatabase(): Promise<IDBDatabase> {
  if (typeof indexedDB === 'undefined') {
    return Promise.reject(new Error('IndexedDB is unavailable.'));
  }
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 1);
    request.onupgradeneeded = () => request.result.createObjectStore(STORE_NAME, { keyPath: 'id' });
    request.onerror = () => reject(request.error);
    request.onsuccess = () => resolve(request.result);
  });
}

function runTransaction<T>(
  mode: IDBTransactionMode,
  action: (store: IDBObjectStore) => IDBRequest<T>,
): Promise<T> {
  return openDatabase().then(
    (db) =>
      new Promise<T>((resolve, reject) => {
        const tx = db.transaction(STORE_NAME, mode);
        const request = action(tx.objectStore(STORE_NAME));
        tx.oncomplete = () => {
          db.close();
          resolve(request.result);
        };
        tx.onabort = () => {
          db.close();
          reject(request.error ?? tx.error);
        };
        tx.onerror = () => {
          db.close();
          reject(tx.error);
        };
      }),
  );
}

function additionalData(id: string): ArrayBuffer {
  return new TextEncoder().encode(`${KEY_NAMESPACE}:${id}`).buffer as ArrayBuffer;
}

async function encryptReceipt(id: string, receipt: string) {
  const key = await indexedDbKeyProvider.getKey(KEY_NAMESPACE);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv: iv.buffer as ArrayBuffer, additionalData: additionalData(id) },
    key,
    new TextEncoder().encode(receipt),
  );
  return {
    iv: Buffer.from(iv).toString('base64'),
    ciphertext: Buffer.from(new Uint8Array(ciphertext)).toString('base64'),
  };
}

async function decryptReceipt(item: StoredReview): Promise<string> {
  const key = await indexedDbKeyProvider.getKey(KEY_NAMESPACE);
  const plaintext = await crypto.subtle.decrypt(
    {
      name: 'AES-GCM',
      iv: Uint8Array.from(Buffer.from(item.iv, 'base64')).buffer as ArrayBuffer,
      additionalData: additionalData(item.id),
    },
    key,
    new Uint8Array(Buffer.from(item.ciphertext, 'base64')),
  );
  return new TextDecoder().decode(plaintext);
}

export async function enqueueReviewReceipt(receipt: string): Promise<void> {
  const id = crypto.randomUUID();
  const encrypted = await encryptReceipt(id, receipt);
  await runTransaction('readwrite', (store) =>
    store.add({ id, createdAt: Date.now(), ...encrypted } satisfies StoredReview),
  );
}

export async function listQueuedReviewReceipts(): Promise<{ id: string; receipt: string }[]> {
  const items = (await runTransaction('readonly', (store) => store.getAll())) as StoredReview[];
  return Promise.all(
    items.sort((a, b) => a.createdAt - b.createdAt).map(async (item) => ({
      id: item.id,
      receipt: await decryptReceipt(item),
    })),
  );
}

export async function removeQueuedReviewReceipt(id: string): Promise<void> {
  await runTransaction('readwrite', (store) => store.delete(id));
}
