/* eslint-disable no-math-random -- cryptographically secure random used below */
//
// Math.random is intentionally banned in this file. Use crypto.getRandomValues
// instead for all cryptographic randomness. See: https://owasp.org/www-project-cryptographic-coding-standards/
/**
 * Encrypted, per-wallet key/value slots in `localStorage`.
 *
 * Values are JSON-serialised and sealed with AES-256-GCM. The key is generated
 * on first use and kept in IndexedDB as a non-extractable `CryptoKey`, so page
 * script can encrypt and decrypt with it but can never read the key material.
 * The ciphertext stays readable to anyone with disk access, but useless
 * without the key that lives in the browser's key store.
 *
 * Every slot is bound to its `namespace:owner` name through the GCM additional
 * authenticated data, so a ciphertext copied into another wallet's slot fails
 * to decrypt instead of being accepted.
 */

import { Buffer } from 'buffer';
import type { MedicalRecord } from '@/types';

const ENVELOPE_VERSION = 1;
const IV_BYTES = 12;
const SALT_BYTES = 32;
const AES_GCM = { name: 'AES-GCM', length: 256 } as const;

/** Supplies the AES-GCM key used for one namespace. */
export interface LocalKeyProvider {
  getKey(namespace: string): Promise<CryptoKey>;
}

interface StoredEnvelope {
  v: number;
  iv: string;
  ct: string;
}

export class EncryptedStoreError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'EncryptedStoreError';
  }
}

/* ── Key providers ───────────────────────────────────────────────── */

const KEY_DB = 'heliora-local-keys';
const KEY_STORE = 'aes-gcm';

function keyStoreRequest<T>(
  mode: IDBTransactionMode,
  run: (store: IDBObjectStore) => IDBRequest<T>,
): Promise<T> {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open(KEY_DB, 1);
    open.onupgradeneeded = () => open.result.createObjectStore(KEY_STORE);
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      const tx = db.transaction(KEY_STORE, mode);
      const request = run(tx.objectStore(KEY_STORE));
      tx.oncomplete = () => {
        db.close();
        resolve(request.result);
      };
      tx.onabort = () => {
        db.close();
        reject(request.error ?? tx.error);
      };
    };
  });
}

/**
 * Default provider: one non-extractable AES-GCM key per namespace, persisted in IndexedDB.
 *
 * Nothing here is cached in page memory beyond a single getKey() call (#251):
 * the key is a non-extractable `CryptoKey` handle resolved fresh from
 * IndexedDB each time, never raw key material, so there is nothing for a
 * session lock to zeroize on this path. `src/lib/sessionSync.ts`'s 15-minute
 * idle timer already drives the auto-lock (`SESSION_TIMEOUT`); re-auth is
 * handled by `useSessionSync`'s `AUTH_LOGOUT` reset. See sessionSync.test.ts.
 */
export const indexedDbKeyProvider: LocalKeyProvider = {
  async getKey(namespace) {
    if (typeof indexedDB === 'undefined') {
      throw new EncryptedStoreError(
        'This browser has no IndexedDB, so data cannot be stored securely.',
      );
    }
    const existing = await keyStoreRequest<CryptoKey | undefined>('readonly', (s) =>
      s.get(namespace),
    );
    if (existing) return existing;
    const key = await crypto.subtle.generateKey(AES_GCM, false, ['encrypt', 'decrypt']);
    try {
      // `add` (not `put`) so a key created concurrently in another tab is never overwritten.
      await keyStoreRequest('readwrite', (s) => s.add(key, namespace));
      return key;
    } catch {
      const winner = await keyStoreRequest<CryptoKey | undefined>('readonly', (s) =>
        s.get(namespace),
      );
      if (!winner) throw new EncryptedStoreError('Could not persist the local encryption key.');
      return winner;
    }
  },
};

/** Keeps keys in memory only. Data written with it cannot be read after a reload; meant for tests. */
export function createMemoryKeyProvider(): LocalKeyProvider {
  const keys = new Map<string, Promise<CryptoKey>>();
  return {
    getKey(namespace) {
      let key = keys.get(namespace);
      if (!key) {
        key = crypto.subtle.generateKey(AES_GCM, false, ['encrypt', 'decrypt']);
        keys.set(namespace, key);
      }
      return key;
    },
  };
}

/* ── Store ───────────────────────────────────────────────────────── */

export interface EncryptedLocalStore<T> {
  /** Decrypts the owner's value, or returns `null` when nothing is stored. Throws when it was tampered with. */
  load(owner: string): Promise<T | null>;
  save(owner: string, value: T): Promise<void>;
  clear(owner: string): void;
}

export function createEncryptedLocalStore<T>(options: {
  namespace: string;
  keyProvider?: LocalKeyProvider;
  storage?: () => Storage;
}): EncryptedLocalStore<T> {
  const { namespace } = options;
  const keyProvider = options.keyProvider ?? indexedDbKeyProvider;
  const storage = options.storage ?? (() => window.localStorage);
  const slot = (owner: string) => `${namespace}:${owner}`;
  const aad = (owner: string) => new TextEncoder().encode(slot(owner));

  return {
    async load(owner) {
      const raw = storage().getItem(slot(owner));
      if (!raw) return null;

      let envelope: StoredEnvelope;
      try {
        envelope = JSON.parse(raw) as StoredEnvelope;
      } catch {
        throw new EncryptedStoreError('Stored data is corrupted.');
      }
      if (envelope.v !== ENVELOPE_VERSION || !envelope.iv || !envelope.ct) {
        throw new EncryptedStoreError('Stored data has an unsupported format.');
      }

      const key = await keyProvider.getKey(namespace);
      let plaintext: ArrayBuffer;
      try {
        plaintext = await crypto.subtle.decrypt(
          {
            name: 'AES-GCM',
            iv: new Uint8Array(Buffer.from(envelope.iv, 'base64')),
            additionalData: aad(owner),
          },
          key,
          new Uint8Array(Buffer.from(envelope.ct, 'base64')),
        );
      } catch {
        throw new EncryptedStoreError(
          'Stored data could not be decrypted. It was modified or written on another device.',
        );
      }
      return JSON.parse(new TextDecoder().decode(plaintext)) as T;
    },

    async save(owner, value) {
      const key = await keyProvider.getKey(namespace);
      const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
      const ciphertext = await crypto.subtle.encrypt(
        { name: 'AES-GCM', iv, additionalData: aad(owner) },
        key,
        new TextEncoder().encode(JSON.stringify(value)),
      );
      const envelope: StoredEnvelope = {
        v: ENVELOPE_VERSION,
        iv: Buffer.from(iv).toString('base64'),
        ct: Buffer.from(new Uint8Array(ciphertext)).toString('base64'),
      };
      storage().setItem(slot(owner), JSON.stringify(envelope));
    },

    clear(owner) {
      storage().removeItem(slot(owner));
    },
  };
}

/* ── SQLite WASM Store (OPFS-backed) ─────────────────────────────── */
import { open, Dbstmt } from 'sql.js';

export interface SqliteStoreOptions {
  /** Name of the SQLite database file (stored under OPFS). */
  dbName: string;
  /** Schema: table name → column definitions. */
  schema: Record<string, string[]>;
  /** Where to store the database file. Defaults to OPFS persistent. */
  location?: 'caches' | 'persistent' | 'temporary';
}

export class SqliteWasmStore {
  private db: any;
  private dbName: string;
  private schema: Record<string, string[]>;
  private stmtCache: Map<string, Dbstmt> = new Map();

  constructor(options: SqliteStoreOptions) {
    this.dbName = options.dbName;
    this.schema = options.schema;

    const locationMap: Record<string, number> = {
      caches: 0, // SQLITE_LOCATION_CACHES (in-memory)
      persistent: 1, // SQLITE_LOCATION_PERSISTENT
      temporary: 2, // SQLITE_LOCATION_TEMPORARY
    };
    const loc = locationMap[options.location ?? 'persistent'];

    const fileOptions: any = { location: loc, print: () => {} };
    // sql.js will use the browser's indexedDB or file system based on location
    this.db = new open.Database(fileOptions);
    this.initializeSchema();
  }

  private initializeSchema(): void {
    for (const [table, columns] of Object.entries(this.schema)) {
      const colDefs = columns.join(', ');
      const createSql = `CREATE TABLE IF NOT EXISTS ${table} (rowid INTEGER PRIMARY KEY AUTOINCREMENT, ${colDefs})`;
      this.db.exec(createSql);
    }
  }

  /** Execute an INSERT statement with parameterized values. */
  async insert(table: string, columns: string[], values: any[]): Promise<void> {
    const placeholders = values.map(() => '?').join(', ');
    const sql = `INSERT INTO ${table} (${columns.join(', ')}) VALUES (${placeholders})`;
    const stmt = this.db.prepare(sql);
    stmt.bind(values);
    stmt.run();
    stmt.free();
  }

  /** Execute a SELECT query and return results as typed objects. */
  async query<T>(sql: string): Promise<T[]> {
    const stmt = this.db.prepare(sql);
    const results: T[] = [];
    if (stmt.step()) {
      const row: any = {};
      for (let i = 0; i < stmt.getColumnCount(); i++) {
        const colName = stmt.columnName(i);
        row[colName] = stmt.columnByName(colName);
      }
      results.push(row as T);
      // Continue reading remaining rows
      while (stmt.step()) {
        const row2: any = {};
        for (let i = 0; i < stmt.getColumnCount(); i++) {
          const colName = stmt.columnName(i);
          row2[colName] = stmt.columnByName(colName);
        }
        results.push(row2 as T);
      }
    }
    stmt.free();
    return results;
  }

  /** Execute an UPDATE statement. */
  async update(table: string, setClause: string, values: any[]): Promise<void> {
    const sql = `UPDATE ${table} SET ${setClause}`;
    const stmt = this.db.prepare(sql);
    stmt.bind(values);
    stmt.run();
    stmt.free();
  }

  /** Execute a DELETE statement. */
  async delete(table: string, whereClause: string, whereValues: any[]): Promise<void> {
    const sql = `DELETE FROM ${table} WHERE ${whereClause}`;
    const stmt = this.db.prepare(sql);
    stmt.bind(whereValues);
    stmt.run();
    stmt.free();
  }

  /** Close the database and free resources. */
  close(): void {
    if (this.db) {
      this.db.close();
    }
  }
}

/* ── Circuit Artifact Cache Store (IndexedDB) ────────────────────── */

export const ARTIFACT_DB = 'heliora-zk-artifacts';
export const ARTIFACT_STORE = 'circuit-artifacts';

export interface StoredCircuitArtifact {
  key: string;           // Cache key: `${circuitName}:${artifactExt}` or circuit hash
  version: string;       // Circuit version or deployment hash
  artifactHash: string;  // SHA-256 hex digest of the binary buffer
  buffer: ArrayBuffer;   // Binary wasm or zkey data
  cachedAt: number;      // Epoch ms timestamp
}

export interface ArtifactStorageProvider {
  get(
    key: string,
    expectedVersion?: string,
  ): Promise<{ buffer: ArrayBuffer; artifactHash: string; version: string } | null>;
  set(key: string, buffer: ArrayBuffer, version: string, artifactHash: string): Promise<void>;
  invalidate(key?: string): Promise<void>;
  clear(): Promise<void>;
}

function artifactStoreRequest<T>(
  mode: IDBTransactionMode,
  run: (store: IDBObjectStore) => IDBRequest<T>,
): Promise<T> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      return reject(new Error('IndexedDB is not supported in this environment.'));
    }
    const open = indexedDB.open(ARTIFACT_DB, 1);
    open.onupgradeneeded = () => {
      const db = open.result;
      if (!db.objectStoreNames.contains(ARTIFACT_STORE)) {
        db.createObjectStore(ARTIFACT_STORE, { keyPath: 'key' });
      }
    };
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      const tx = db.transaction(ARTIFACT_STORE, mode);
      const request = run(tx.objectStore(ARTIFACT_STORE));
      tx.oncomplete = () => {
        db.close();
        resolve(request.result);
      };
      tx.onabort = () => {
        db.close();
        reject(request.error ?? tx.error);
      };
    };
  });
}

/**
 * Production IndexedDB provider for caching compiled circuit artifacts (.wasm and .zkey).
 */
export const indexedDbArtifactProvider: ArtifactStorageProvider = {
  async get(key, expectedVersion) {
    if (typeof indexedDB === 'undefined') return null;
    try {
      const record = await artifactStoreRequest<StoredCircuitArtifact | undefined>(
        'readonly',
        (s) => s.get(key),
      );
      if (!record) return null;
      // Invalidation on version change
      if (expectedVersion && record.version !== expectedVersion) {
        await this.invalidate(key);
        return null;
      }
      return {
        buffer: record.buffer,
        artifactHash: record.artifactHash,
        version: record.version,
      };
    } catch {
      return null;
    }
  },

  async set(key, buffer, version, artifactHash) {
    if (typeof indexedDB === 'undefined') return;
    try {
      const record: StoredCircuitArtifact = {
        key,
        version,
        artifactHash,
        buffer,
        cachedAt: Date.now(),
      };
      await artifactStoreRequest('readwrite', (s) => s.put(record));
    } catch {
      // Non-critical if storage fails (e.g. quota exceeded)
    }
  },

  async invalidate(key) {
    if (typeof indexedDB === 'undefined') return;
    try {
      if (key) {
        await artifactStoreRequest('readwrite', (s) => s.delete(key));
      } else {
        await this.clear();
      }
    } catch {
      // Ignore deletion errors
    }
  },

  async clear() {
    if (typeof indexedDB === 'undefined') return;
    try {
      await artifactStoreRequest('readwrite', (s) => s.clear());
    } catch {
      // Ignore clear errors
    }
  },
};

/**
 * In-memory provider for testing or environments where IndexedDB is unavailable.
 */
export function createMemoryArtifactProvider(): ArtifactStorageProvider {
  const store = new Map<string, StoredCircuitArtifact>();
  return {
    async get(key, expectedVersion) {
      const record = store.get(key);
      if (!record) return null;
      if (expectedVersion && record.version !== expectedVersion) {
        store.delete(key);
        return null;
      }
      return {
        buffer: record.buffer,
        artifactHash: record.artifactHash,
        version: record.version,
      };
    },
    async set(key, buffer, version, artifactHash) {
      store.set(key, { key, buffer, version, artifactHash, cachedAt: Date.now() });
    },
    async invalidate(key) {
      if (key) store.delete(key);
      else store.clear();
    },
    async clear() {
      store.clear();
    },
  };
}



/* ── Local data purge / factory reset (#368) ─────────────────────── */

const KNOWN_INDEXED_DB_NAMES = [KEY_DB, ARTIFACT_DB, 'heliora-offline-records'];

export async function purgeLocalData(): Promise<void> {
  if (typeof window === 'undefined') return;

  // Best-effort: unregister service workers so offline caches stop being served.
  if ('serviceWorker' in navigator) {
    try {
      const registrations = await navigator.serviceWorker.getRegistrations();
      await Promise.all(registrations.map((r) => r.unregister()));
    } catch {
      // ignore
    }
  }

  // Best-effort: clear Cache Storage entries.
  if ('caches' in window) {
    try {
      const names = await caches.keys();
      await Promise.all(names.map((name) => caches.delete(name)));
    } catch {
      // ignore
    }
  }

  // Clear web storage (includes auth/wallet persisted state and encrypted record slots).
  try {
    window.localStorage.clear();
  } catch {
    // ignore
  }
  try {
    window.sessionStorage.clear();
  } catch {
    // ignore
  }

  // Delete IndexedDB databases (keys, artifacts, offline records, and any others).
  const dbNames = new Set<string>(KNOWN_INDEXED_DB_NAMES);
  if (typeof indexedDB !== 'undefined' && typeof (indexedDB as IDBFactory & { databases?: () => Promise<Array<{ name?: string }>> }).databases === 'function') {
    try {
      const dbs = await (indexedDB as IDBFactory & { databases: () => Promise<Array<{ name?: string }>> }).databases();
      for (const db of dbs) {
        if (db.name) dbNames.add(db.name);
      }
    } catch {
      // indexedDB.databases() not supported; fall back to known names.
    }
  }

  if (typeof indexedDB === 'undefined') return;

  await Promise.all(
    Array.from(dbNames).map(
      (name) =>
        new Promise<void>((resolve) => {
          try {
            const req = indexedDB.deleteDatabase(name);
            req.onsuccess = () => resolve();
            req.onerror = () => resolve();
            req.onblocked = () => resolve();
          } catch {
            resolve();
          }
        }),
    ),
  );
}

/* ── Record Versioning & Amendment History Store (#290) ──────────── */

export type AmendableRecordField = 'notes' | 'diagnosis' | 'prescription' | 'addendum';

export interface RecordVersionSnapshot {
  diagnosis: string;
  prescription?: string;
  notes?: string;
}

export interface RecordVersionEntry {
  /** Strictly monotonic version number starting at 1 (1, 2, 3, ...). */
  version: number;
  /** Content-addressed identifier for this version payload. */
  cid: string;
  /** Pointer to the immediate parent version's CID (`null` for genesis v1). */
  parentCid: string | null;
  recordId: string;
  amendedField?: AmendableRecordField;
  /** Mandatory clinical rationale explaining why the amendment was made. */
  rationale: string;
  author: string;
  authorAddress: string;
  timestamp: string;
  snapshot: RecordVersionSnapshot;
  previousValue?: string;
  amendedValue?: string;
}

export interface AppendAmendmentInput {
  amendedField: AmendableRecordField;
  newValue: string;
  rationale: string;
  author?: string;
  authorAddress?: string;
  timestamp?: string;
}

export interface VersionChainVerification {
  valid: boolean;
  errors: string[];
}

export interface RecordVersionStore {
  getHistory(owner: string, recordId: string): Promise<RecordVersionEntry[]>;
  initializeRecord(
    owner: string,
    record: MedicalRecord,
    authorAddress?: string,
  ): Promise<RecordVersionEntry>;
  appendAmendment(
    owner: string,
    record: MedicalRecord,
    input: AppendAmendmentInput,
  ): Promise<RecordVersionEntry>;
  clearHistory(owner: string, recordId: string): void;
}

/**
 * Computes a deterministic CIDv1-style content identifier from canonical version data.
 */
export async function computeVersionCid(payload: {
  recordId: string;
  version: number;
  parentCid: string | null;
  rationale: string;
  snapshot: RecordVersionSnapshot;
  timestamp: string;
}): Promise<string> {
  const canonical = JSON.stringify({
    recordId: payload.recordId,
    version: payload.version,
    parentCid: payload.parentCid,
    rationale: payload.rationale,
    snapshot: {
      diagnosis: payload.snapshot.diagnosis,
      prescription: payload.snapshot.prescription ?? '',
      notes: payload.snapshot.notes ?? '',
    },
    timestamp: payload.timestamp,
  });
  const encoded = new TextEncoder().encode(canonical);
  const digest = await crypto.subtle.digest('SHA-256', encoded);
  const hex = Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
  return `bafk${hex.slice(0, 52)}`;
}

/**
 * Creates a SQLite WASM-backed store with OPFS persistence.
 * 
 * The store uses sql.js for SQLite compilation and OPFS (Origin Private File System)
 * for persistent storage of the database file. This allows indexed SQL queries
 * for multi-column filtering while keeping data scoped to the browser origin.
 * 
 * @param options.dbName - Name of the SQLite database file
 * @param options.schema - Table name → column definitions for schema creation
 * @param options.location - Storage location: 'caches' (in-memory), 'persistent' (default), 'temporary'
 * @returns A configured SqliteWasmStore instance
 * 
 * Example:
 * ```ts
 * const store = createSqliteStore({
 *   dbName: 'heliora-records',
 *   schema: {
 *     records: ['id TEXT', 'doctor_name TEXT', 'diagnosis TEXT', 'timestamp TEXT'],
 *   },
 *   location: 'persistent',
 * });
 * ```
 */
export function createSqliteStore(options: SqliteStoreOptions): SqliteWasmStore {
  return new SqliteWasmStore(options);
}

/* ── Verify monotonic version numbers, genesis parent pointer, CID linkage, and non-empty rationales. */
export function verifyVersionChain(history: RecordVersionEntry[]): VersionChainVerification {
  const errors: string[] = [];

  for (let i = 0; i < history.length; i++) {
    const entry = history[i]!;
    const expectedVersion = i + 1;
    if (entry.version !== expectedVersion) {
      errors.push(
        `Non-monotonic version at index ${i}: expected v${expectedVersion}, got v${entry.version}.`,
      );
    }

    if (i === 0) {
      if (entry.parentCid !== null) {
        errors.push(`Genesis version v1 must have parentCid === null (got ${entry.parentCid}).`);
      }
    } else {
      const prev = history[i - 1]!;
      if (entry.parentCid !== prev.cid) {
        errors.push(
          `Broken parent CID pointer at v${entry.version}: expected ${prev.cid}, got ${String(entry.parentCid)}.`,
        );
      }
      if (!entry.rationale || entry.rationale.trim().length === 0) {
        errors.push(`Amendment v${entry.version} is missing a required amendment rationale.`);
      }
    }
  }

  return { valid: errors.length === 0, errors };
}

function buildSnapshotFromRecord(record: MedicalRecord): RecordVersionSnapshot {
  return {
    diagnosis: record.diagnosis,
    ...(record.prescription !== undefined ? { prescription: record.prescription } : {}),
    ...(record.notes !== undefined ? { notes: record.notes } : {}),
  };
}

/**
 * Creates an encrypted, per-wallet store for monotonic record versions and amendment history.
 */
export function createRecordVersionStore(options?: {
  namespace?: string;
  keyProvider?: LocalKeyProvider;
  storage?: () => Storage;
}): RecordVersionStore {
  const encryptedStore = createEncryptedLocalStore<RecordVersionEntry[]>({
    namespace: options?.namespace ?? 'heliora-record-versions',
    ...(options?.keyProvider !== undefined ? { keyProvider: options.keyProvider } : {}),
    ...(options?.storage !== undefined ? { storage: options.storage } : {}),
  });

  const slotKey = (owner: string, recordId: string) => `${owner}:${recordId}`;

  return {
    async getHistory(owner, recordId) {
      const loaded = await encryptedStore.load(slotKey(owner, recordId));
      return loaded ?? [];
    },

    async initializeRecord(owner, record, authorAddress) {
      const existing = await this.getHistory(owner, record.id);
      if (existing.length > 0) {
        return existing[0]!;
      }

      const timestamp = record.date ? new Date(record.date).toISOString() : new Date().toISOString();
      const snapshot = buildSnapshotFromRecord(record);
      const rationale = 'Initial clinical record version';
      const cid = await computeVersionCid({
        recordId: record.id,
        version: 1,
        parentCid: null,
        rationale,
        snapshot,
        timestamp,
      });

      const genesis: RecordVersionEntry = {
        version: 1,
        cid,
        parentCid: null,
        recordId: record.id,
        rationale,
        author: record.doctorName || 'Attending Physician',
        authorAddress: authorAddress || record.patientAddress,
        timestamp,
        snapshot,
      };

      await encryptedStore.save(slotKey(owner, record.id), [genesis]);
      return genesis;
    },

    async appendAmendment(owner, record, input) {
      const trimmedRationale = input.rationale.trim();
      if (!trimmedRationale) {
        throw new EncryptedStoreError('Amendment rationale is required.');
      }
      const trimmedNewValue = input.newValue.trim();
      if (!trimmedNewValue) {
        throw new EncryptedStoreError('Amended content is required.');
      }

      let history = await this.getHistory(owner, record.id);
      if (history.length === 0) {
        const genesis = await this.initializeRecord(owner, record, input.authorAddress);
        history = [genesis];
      }

      const previous = history[history.length - 1]!;
      const nextVersion = previous.version + 1;
      const prevSnap = previous.snapshot;

      let previousValue = '';
      const nextSnapshot: RecordVersionSnapshot = { ...prevSnap };

      if (input.amendedField === 'diagnosis') {
        previousValue = prevSnap.diagnosis;
        nextSnapshot.diagnosis = trimmedNewValue;
      } else if (input.amendedField === 'prescription') {
        previousValue = prevSnap.prescription ?? '';
        nextSnapshot.prescription = trimmedNewValue;
      } else if (input.amendedField === 'notes') {
        previousValue = prevSnap.notes ?? '';
        nextSnapshot.notes = trimmedNewValue;
      } else {
        // addendum appends to existing notes while preserving prior text
        previousValue = prevSnap.notes ?? '';
        nextSnapshot.notes = previousValue
          ? `${previousValue}\n[Addendum] ${trimmedNewValue}`
          : `[Addendum] ${trimmedNewValue}`;
      }

      const timestamp = input.timestamp ?? new Date().toISOString();
      const cid = await computeVersionCid({
        recordId: record.id,
        version: nextVersion,
        parentCid: previous.cid,
        rationale: trimmedRationale,
        snapshot: nextSnapshot,
        timestamp,
      });

      const nextEntry: RecordVersionEntry = {
        version: nextVersion,
        cid,
        parentCid: previous.cid,
        recordId: record.id,
        amendedField: input.amendedField,
        rationale: trimmedRationale,
        author: input.author || record.doctorName || 'Attending Physician',
        authorAddress: input.authorAddress || record.patientAddress,
        timestamp,
        snapshot: nextSnapshot,
        previousValue,
        amendedValue:
          input.amendedField === 'addendum' ? (nextSnapshot.notes ?? trimmedNewValue) : trimmedNewValue,
      };

      const updated = [...history, nextEntry];
      await encryptedStore.save(slotKey(owner, record.id), updated);
      return nextEntry;
    },

    clearHistory(owner, recordId) {
      encryptedStore.clear(slotKey(owner, recordId));
    },
  };
}
