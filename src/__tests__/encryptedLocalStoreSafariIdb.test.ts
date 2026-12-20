import {
  createEncryptedLocalStore,
  EncryptedStoreError,
  indexedDbArtifactProvider,
  indexedDbKeyProvider,
  indexedDbKeyStoreEraser,
  isTransactionInactiveError,
  runPreparedIdbTransaction,
  runSyncIdbTransaction,
} from '@/lib/encryptedLocalStore';

/**
 * Safari / WebKit-faithful mock IndexedDB implementation.
 *
 * Enforces W3C IndexedDB 3.0 / WebKit strict microtask auto-commit:
 * - Opening a transaction schedules a microtask that marks the transaction
 *   inactive as soon as the synchronous turn ends with no pending IDB requests
 *   (simulating what happens when `await crypto.subtle.*` runs inside a tx).
 * - Placing a request against an inactive transaction throws
 *   `DOMException('Transaction is no longer active', 'TransactionInactiveError')`.
 * - Tracks `activeTransactions` and `openConnections` so tests can assert that
 *   zero IDB transactions are open during async Web Crypto work and zero DB
 *   connections leak.
 */
function createWebKitStrictIndexedDB() {
  const databases = new Map<string, Map<string, { keyPath?: string; entries: Map<IDBValidKey, unknown> }>>();
  let activeTransactions = 0;
  let openConnections = 0;
  let totalTransactionsOpened = 0;

  function makeTransactionInactiveError() {
    const err = new Error('A request was placed against a transaction which is currently not active, or which is finished.');
    err.name = 'TransactionInactiveError';
    return err;
  }

  function makeConstraintError() {
    const err = new Error('Key already exists in the object store.');
    err.name = 'ConstraintError';
    return err;
  }

  const factory = {
    open(name: string, version?: number): IDBOpenDBRequest {
      const openReq: Record<string, unknown> = {
        result: null,
        error: null,
        transaction: null,
        onupgradeneeded: null,
        onsuccess: null,
        onerror: null,
        onblocked: null,
      };

      queueMicrotask(() => {
        const existed = databases.has(name);
        let dbStores = databases.get(name);
        let upgradeAborted = false;

        if (!dbStores) {
          dbStores = new Map();
          databases.set(name, dbStores);
        }

        const db = {
          name,
          version: version ?? 1,
          closed: false,
          objectStoreNames: {
            contains: (storeName: string) => dbStores!.has(storeName),
          },
          createObjectStore: (storeName: string, opts?: IDBObjectStoreParameters) => {
            if (!dbStores!.has(storeName)) {
              dbStores!.set(storeName, {
                ...(typeof opts?.keyPath === 'string' ? { keyPath: opts.keyPath } : {}),
                entries: new Map(),
              });
            }
          },
          close: () => {
            if (!db.closed) {
              db.closed = true;
              openConnections--;
            }
          },
          transaction: (storeName: string, mode: IDBTransactionMode) => {
            const storeMeta = dbStores!.get(storeName);
            if (!storeMeta) {
              throw new Error(`Object store "${storeName}" not found`);
            }
            totalTransactionsOpened++;
            activeTransactions++;
            let state: 'active' | 'committing' | 'finished' | 'aborted' = 'active';
            let pendingRequests = 0;
            let finished = false;

            const tx: Record<string, unknown> = {
              mode,
              error: null,
              oncomplete: null,
              onabort: null,
              onerror: null,
              abort: () => {
                if (finished) return;
                finished = true;
                state = 'aborted';
                activeTransactions--;
                queueMicrotask(() => {
                  (tx.onabort as (() => void) | null)?.();
                });
              },
              objectStore: () => ({
                get: (key: IDBValidKey) => enqueue(() => storeMeta.entries.get(key)),
                count: (key: IDBValidKey) => enqueue(() => (storeMeta.entries.has(key) ? 1 : 0)),
                put: (value: unknown, key?: IDBValidKey) =>
                  enqueue(() => {
                    const resolvedKey =
                      key !== undefined
                        ? key
                        : storeMeta.keyPath
                          ? ((value as Record<string, IDBValidKey>)[storeMeta.keyPath] as IDBValidKey)
                          : undefined;
                    if (resolvedKey === undefined) throw new Error('Missing key');
                    storeMeta.entries.set(resolvedKey, value);
                    return resolvedKey;
                  }),
                add: (value: unknown, key?: IDBValidKey) =>
                  enqueue(() => {
                    const resolvedKey =
                      key !== undefined
                        ? key
                        : storeMeta.keyPath
                          ? ((value as Record<string, IDBValidKey>)[storeMeta.keyPath] as IDBValidKey)
                          : undefined;
                    if (resolvedKey === undefined) throw new Error('Missing key');
                    if (storeMeta.entries.has(resolvedKey)) {
                      throw makeConstraintError();
                    }
                    storeMeta.entries.set(resolvedKey, value);
                    return resolvedKey;
                  }),
                delete: (key: IDBValidKey) =>
                  enqueue(() => {
                    storeMeta.entries.delete(key);
                    return undefined;
                  }),
                clear: () =>
                  enqueue(() => {
                    storeMeta.entries.clear();
                    return undefined;
                  }),
              }),
            };

            function maybeAutoCommit() {
              if (finished || state === 'aborted') return;
              if (pendingRequests === 0) {
                finished = true;
                state = 'finished';
                activeTransactions--;
                (tx.oncomplete as (() => void) | null)?.();
              }
            }

            // Safari/WebKit strict rule: once the current synchronous turn yields
            // without any queued IDB request, auto-commit immediately!
            queueMicrotask(() => {
              if (state === 'active' && pendingRequests === 0) {
                maybeAutoCommit();
              }
            });

            function enqueue<R>(exec: () => R): IDBRequest<R> {
              if (state !== 'active') {
                throw makeTransactionInactiveError();
              }
              pendingRequests++;
              const req: Record<string, unknown> = {
                result: undefined,
                error: null,
                onsuccess: null,
                onerror: null,
              };

              queueMicrotask(() => {
                if (finished || state === 'aborted') return;
                try {
                  // Transaction is temporarily active again during the IDB onsuccess callback
                  // so synchronous chained requests (e.g. count -> delete) succeed.
                  state = 'active';
                  req.result = exec();
                  pendingRequests--;
                  (req.onsuccess as (() => void) | null)?.();
                  if (pendingRequests === 0) {
                    maybeAutoCommit();
                  }
                } catch (err) {
                  pendingRequests--;
                  req.error = err;
                  tx.error = err;
                  finished = true;
                  state = 'aborted';
                  activeTransactions--;
                  (req.onerror as (() => void) | null)?.();
                  (tx.onerror as (() => void) | null)?.();
                  (tx.onabort as (() => void) | null)?.();
                }
              });

              return req as unknown as IDBRequest<R>;
            }

            return tx as unknown as IDBTransaction;
          },
        };

        openReq.result = db;
        openConnections++;

        if (!existed) {
          openReq.transaction = {
            abort: () => {
              upgradeAborted = true;
              databases.delete(name);
            },
          };
          (openReq.onupgradeneeded as (() => void) | null)?.();
        }

        if (upgradeAborted) {
          db.close();
          openReq.error = new Error('Upgrade aborted');
          (openReq.onerror as (() => void) | null)?.();
          return;
        }

        (openReq.onsuccess as (() => void) | null)?.();
      });

      return openReq as unknown as IDBOpenDBRequest;
    },
  };

  return {
    factory: factory as unknown as IDBFactory,
    get activeTransactions() {
      return activeTransactions;
    },
    get openConnections() {
      return openConnections;
    },
    get totalTransactionsOpened() {
      return totalTransactionsOpened;
    },
  };
}

describe('Safari/WebKit IndexedDB async crypto transaction safety (#357)', () => {
  let webkitIdb: ReturnType<typeof createWebKitStrictIndexedDB>;
  const originalIndexedDb = globalThis.indexedDB;

  beforeEach(() => {
    window.localStorage.clear();
    webkitIdb = createWebKitStrictIndexedDB();
    Object.defineProperty(globalThis, 'indexedDB', {
      value: webkitIdb.factory,
      configurable: true,
      writable: true,
    });
  });

  afterEach(() => {
    Object.defineProperty(globalThis, 'indexedDB', {
      value: originalIndexedDb,
      configurable: true,
      writable: true,
    });
  });

  it('detects W3C / WebKit TransactionInactiveError instances', () => {
    const err = new Error('inactive');
    err.name = 'TransactionInactiveError';
    expect(isTransactionInactiveError(err)).toBe(true);
    expect(isTransactionInactiveError(new Error('other'))).toBe(false);
    expect(isTransactionInactiveError(null)).toBe(false);
  });

  it('proves raw async Web Crypto inside an open transaction fails with TransactionInactiveError on WebKit', async () => {
    // Establish DB first
    await runSyncIdbTransaction(
      { dbName: 'webkit-repro', storeName: 'items', idbFactory: webkitIdb.factory },
      'readwrite',
      (store) => store.put('seed', 'k0'),
    );

    // Anti-pattern: open tx, then await Web Crypto before calling store.put()
    await expect(
      new Promise((resolve, reject) => {
        const open = webkitIdb.factory.open('webkit-repro', 1);
        open.onsuccess = async () => {
          const db = open.result;
          try {
            const tx = db.transaction('items', 'readwrite');
            const store = tx.objectStore('items');
            const key = await crypto.subtle.generateKey(
              { name: 'AES-GCM', length: 256 },
              false,
              ['encrypt', 'decrypt'],
            );
            store.put(key, 'k1'); // Must throw TransactionInactiveError in WebKit!
            resolve(true);
          } catch (err) {
            db.close();
            reject(err);
          }
        };
      }),
    ).rejects.toSatisfy((err: unknown) => isTransactionInactiveError(err));

    expect(webkitIdb.openConnections).toBe(0);
  });

  it('rejects immediately and closes DB if an async callback is passed to runSyncIdbTransaction', async () => {
    await expect(
      runSyncIdbTransaction(
        { dbName: 'sync-guard-db', storeName: 'keys', idbFactory: webkitIdb.factory },
        'readwrite',
        (async (store: IDBObjectStore) => {
          await Promise.resolve();
          return store.put('val', 'k');
        }) as unknown as (store: IDBObjectStore) => IDBRequest<unknown>,
      ),
    ).rejects.toThrow(EncryptedStoreError);

    expect(webkitIdb.activeTransactions).toBe(0);
    expect(webkitIdb.openConnections).toBe(0);
  });

  it('awaits all Web Crypto promises BEFORE opening IndexedDB transaction in runPreparedIdbTransaction', async () => {
    let activeTxDuringCrypto = -1;

    const savedKey = await runPreparedIdbTransaction(
      async () => {
        activeTxDuringCrypto = webkitIdb.activeTransactions;
        const key = await crypto.subtle.generateKey(
          { name: 'AES-GCM', length: 256 },
          false,
          ['encrypt', 'decrypt'],
        );
        const iv = crypto.getRandomValues(new Uint8Array(12));
        const ct = await crypto.subtle.encrypt(
          { name: 'AES-GCM', iv },
          key,
          new TextEncoder().encode('patient-payload'),
        );
        return { iv, ct: new Uint8Array(ct) };
      },
      { dbName: 'prepared-db', storeName: 'envelopes', idbFactory: webkitIdb.factory },
      'readwrite',
      (prepared, store) => store.put(prepared, 'slot-1'),
    );

    expect(savedKey).toBe('slot-1');
    expect(activeTxDuringCrypto).toBe(0);
    expect(webkitIdb.activeTransactions).toBe(0);
    expect(webkitIdb.openConnections).toBe(0);

    const loaded = await runSyncIdbTransaction<{ iv: Uint8Array; ct: Uint8Array } | undefined>(
      { dbName: 'prepared-db', storeName: 'envelopes', idbFactory: webkitIdb.factory },
      'readonly',
      (store) => store.get('slot-1'),
    );
    expect(loaded?.iv).toHaveLength(12);
    expect(loaded?.ct.byteLength).toBeGreaterThan(0);
  });

  it('persists and retrieves AES-256-GCM keys via indexedDbKeyProvider under WebKit strict mode without TransactionInactiveError', async () => {
    const key1 = await indexedDbKeyProvider.getKey('heliora-test-ns');
    expect(key1.type).toBe('secret');
    expect(key1.extractable).toBe(false);
    // 1 readonly lookup + 1 readwrite add (crypto.subtle.generateKey ran strictly outside both)
    expect(webkitIdb.totalTransactionsOpened).toBe(2);
    expect(webkitIdb.openConnections).toBe(0);

    const key2 = await indexedDbKeyProvider.getKey('heliora-test-ns');
    expect(key2).toBe(key1);
    expect(webkitIdb.openConnections).toBe(0);
  });

  it('resolves concurrent multi-tab getKey calls cleanly without overwriting the winning key', async () => {
    const [kA, kB] = await Promise.all([
      indexedDbKeyProvider.getKey('concurrent-ns'),
      indexedDbKeyProvider.getKey('concurrent-ns'),
    ]);
    expect(kA).toBe(kB);
    expect(webkitIdb.openConnections).toBe(0);
  });

  it('encrypts and decrypts records via createEncryptedLocalStore + indexedDbKeyProvider on WebKit', async () => {
    const store = createEncryptedLocalStore<{ diagnosis: string; count: number }>({
      namespace: 'heliora-safari-e2e',
      keyProvider: indexedDbKeyProvider,
    });

    await store.save('GPATIENT123', { diagnosis: 'Hypertension', count: 2 });
    const restored = await store.load('GPATIENT123');
    expect(restored).toEqual({ diagnosis: 'Hypertension', count: 2 });
    expect(webkitIdb.activeTransactions).toBe(0);
    expect(webkitIdb.openConnections).toBe(0);
  });

  it('handles artifact caching and master key erasure synchronously without leaking connections', async () => {
    const buf = new Uint8Array([1, 2, 3, 4]).buffer;
    await indexedDbArtifactProvider.set('age:wasm', buf, 'v1', 'abc123');
    const hit = await indexedDbArtifactProvider.get('age:wasm', 'v1');
    expect(hit?.artifactHash).toBe('abc123');

    await indexedDbKeyProvider.getKey('erase-ns');
    const deleted = await indexedDbKeyStoreEraser.deleteEntry(
      'heliora-local-keys',
      'aes-gcm',
      'erase-ns',
    );
    expect(deleted).toBe(true);

    const deletedAgain = await indexedDbKeyStoreEraser.deleteEntry(
      'heliora-local-keys',
      'aes-gcm',
      'erase-ns',
    );
    expect(deletedAgain).toBe(false);
    expect(webkitIdb.openConnections).toBe(0);
  });
});

expect.extend({
  toSatisfy(received: unknown, predicate: (v: unknown) => boolean) {
    const pass = predicate(received);
    return {
      pass,
      message: () => `expected ${String(received)} to satisfy predicate`,
    };
  },
});

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace jest {
    interface Matchers<R> {
      toSatisfy(predicate: (v: unknown) => boolean): R;
    }
  }
}
