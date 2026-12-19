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
import { applyJsonPatch, type JsonPatchOperation } from './jsonPatch';
import { zeroMemory } from './zeroMemory';

const ENVELOPE_VERSION = 1;
const IV_BYTES = 12;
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

/* ── Record Bundle Delta Synchronization (#349) ──────────────────── */

/**
 * Patch document for a patient's record bundle. Records are keyed by id, so a
 * delta addresses `/records/<id>/notes` and stays valid regardless of list order.
 */
export interface RecordBundleDocument {
  records: Record<string, MedicalRecord>;
}

export interface RecordBundleState extends RecordBundleDocument {
  /** Server timestamp the state is current to; sent as `since` on the next delta query. */
  syncedAt: string | null;
  /** Hex Merkle root of `records` (see {@link computeRecordBundleMerkleRoot}). */
  merkleRoot: string;
}

/** Response of `GET /records/delta`. */
export interface RecordBundleDelta {
  /** The `since` timestamp the delta was computed from (`null` = from an empty bundle). */
  since: string | null;
  /** Server timestamp this delta brings the bundle up to. */
  until: string;
  /** Optional root the server expects the client to have before patching. */
  baseMerkleRoot?: string;
  /** RFC 6902 operations against a {@link RecordBundleDocument}. */
  patch: JsonPatchOperation[];
  /** Merkle root of the bundle after the patch, computed by the server. */
  merkleRoot: string;
}

export type RecordBundleIntegrityReason = 'base-root-mismatch' | 'patch-failed' | 'root-mismatch';

export class RecordBundleIntegrityError extends EncryptedStoreError {
  constructor(
    message: string,
    readonly reason: RecordBundleIntegrityReason,
    readonly expectedRoot?: string,
    readonly actualRoot?: string,
  ) {
    super(message);
    this.name = 'RecordBundleIntegrityError';
  }
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((v) => canonicalJson(v === undefined ? null : v)).join(',')}]`;
  const entries = Object.keys(value as Record<string, unknown>)
    .filter((key) => (value as Record<string, unknown>)[key] !== undefined)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonicalJson((value as Record<string, unknown>)[key])}`);
  return `{${entries.join(',')}}`;
}

async function sha256Bytes(...parts: Uint8Array[]): Promise<Uint8Array> {
  const total = parts.reduce((n, p) => n + p.length, 0);
  const joined = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    joined.set(part, offset);
    offset += part.length;
  }
  return new Uint8Array(await crypto.subtle.digest('SHA-256', joined));
}

const toHexString = (bytes: Uint8Array) =>
  Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');

/**
 * Merkle root of a record bundle, shared with the backend:
 * - leaves are the records sorted by `id`, each `SHA-256(0x00 ‖ canonicalJSON(record))`
 *   (keys sorted, `undefined` fields omitted);
 * - internal nodes are `SHA-256(0x01 ‖ left ‖ right)`; an odd node is promoted
 *   unchanged, as in `merkleAudit.ts` (RFC 6962 domain separation);
 * - the empty bundle's root is `SHA-256("")`.
 *
 * Time: O(n log n) for the sort plus O(n) hashes.
 */
export async function computeRecordBundleMerkleRoot(
  records: Record<string, MedicalRecord> | MedicalRecord[],
): Promise<string> {
  const list = Array.isArray(records) ? records : Object.values(records);
  if (list.length === 0) return toHexString(await sha256Bytes(new Uint8Array(0)));

  const encoder = new TextEncoder();
  const sorted = [...list].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  let layer = await Promise.all(
    sorted.map((record) => sha256Bytes(new Uint8Array([0x00]), encoder.encode(canonicalJson(record)))),
  );
  while (layer.length > 1) {
    const next: Uint8Array[] = [];
    for (let i = 0; i < layer.length; i += 2) {
      const right = layer[i + 1];
      next.push(right ? await sha256Bytes(new Uint8Array([0x01]), layer[i]!, right) : layer[i]!);
    }
    layer = next;
  }
  return toHexString(layer[0]!);
}

/** Builds a bundle state from a full record list (used for the first sync and for recovery). */
export async function createRecordBundleState(
  records: MedicalRecord[],
  syncedAt: string | null,
): Promise<RecordBundleState> {
  const byId: Record<string, MedicalRecord> = {};
  for (const record of records) byId[record.id] = record;
  return { records: byId, syncedAt, merkleRoot: await computeRecordBundleMerkleRoot(byId) };
}

/**
 * Applies a delta to `state` and verifies the result before returning it.
 * Pure: `state` is not modified, and nothing is returned unless the patched
 * bundle hashes to exactly `delta.merkleRoot`.
 */
export async function applyRecordBundleDelta(
  state: RecordBundleState,
  delta: RecordBundleDelta,
): Promise<RecordBundleState> {
  if (delta.baseMerkleRoot && delta.baseMerkleRoot !== state.merkleRoot) {
    throw new RecordBundleIntegrityError(
      'The local record bundle is not the version this delta was computed from.',
      'base-root-mismatch',
      delta.baseMerkleRoot,
      state.merkleRoot,
    );
  }

  let patched: RecordBundleDocument;
  try {
    patched = applyJsonPatch<RecordBundleDocument>({ records: state.records }, delta.patch);
  } catch (err) {
    throw new RecordBundleIntegrityError(
      `The record delta could not be applied: ${err instanceof Error ? err.message : String(err)}`,
      'patch-failed',
    );
  }
  if (!patched || typeof patched.records !== 'object' || patched.records === null || Array.isArray(patched.records)) {
    throw new RecordBundleIntegrityError('The record delta produced an invalid bundle.', 'patch-failed');
  }

  const merkleRoot = await computeRecordBundleMerkleRoot(patched.records);
  if (merkleRoot !== delta.merkleRoot) {
    throw new RecordBundleIntegrityError(
      'The patched record bundle does not match the server Merkle root.',
      'root-mismatch',
      delta.merkleRoot,
      merkleRoot,
    );
  }
  return { records: patched.records, syncedAt: delta.until, merkleRoot };
}

export interface RecordBundleCache {
  load(owner: string): Promise<RecordBundleState | null>;
  save(owner: string, state: RecordBundleState): Promise<void>;
  clear(owner: string): void;
  /** Loads the bundle (or an empty one), applies and verifies `delta`, then persists it. */
  applyDelta(owner: string, delta: RecordBundleDelta): Promise<RecordBundleState>;
}

export const RECORD_BUNDLE_NAMESPACE = 'heliora-record-bundle';

/** Encrypted, per-wallet cache of the patient's record bundle with verified delta application. */
export function createRecordBundleCache(options?: {
  namespace?: string;
  keyProvider?: LocalKeyProvider;
  storage?: () => Storage;
}): RecordBundleCache {
  const store = createEncryptedLocalStore<RecordBundleState>({
    namespace: options?.namespace ?? RECORD_BUNDLE_NAMESPACE,
    ...(options?.keyProvider !== undefined ? { keyProvider: options.keyProvider } : {}),
    ...(options?.storage !== undefined ? { storage: options.storage } : {}),
  });

  return {
    load: (owner) => store.load(owner),
    save: (owner, state) => store.save(owner, state),
    clear: (owner) => store.clear(owner),
    async applyDelta(owner, delta) {
      const current = (await store.load(owner)) ?? (await createRecordBundleState([], null));
      const next = await applyRecordBundleDelta(current, delta);
      await store.save(owner, next);
      return next;
    },
  };
}

/* ── GDPR "Right to be Forgotten" local purge (#367) ─────────────── */

/**
 * Removes every encrypted slot that belongs to `owner` from `storage`.
 *
 * Slots are named `<namespace>:<owner>` or `<namespace>:<owner>:<suffix>` (for
 * example the record version store's `heliora-record-versions:<owner>:<recordId>`),
 * so a slot belongs to the owner when its second `:`-separated segment is exactly
 * the owner. Other wallets' slots are left alone. Pass `namespaces` to limit the sweep.
 *
 * @returns the slot names that were removed.
 */
export function purgeOwnerLocalSlots(
  owner: string,
  options?: { storage?: () => Storage; namespaces?: readonly string[] },
): string[] {
  if (!owner) throw new EncryptedStoreError('An owner is required to purge local records.');
  const storage = (options?.storage ?? (() => window.localStorage))();
  // Namespaces never contain ":", so the owner is always the second segment.
  const matches = (name: string) => {
    const [namespace, slotOwner] = name.split(':');
    if (!namespace || slotOwner !== owner) return false;
    return options?.namespaces ? options.namespaces.includes(namespace) : true;
  };

  const doomed: string[] = [];
  for (let i = 0; i < storage.length; i++) {
    const name = storage.key(i);
    if (name && matches(name)) doomed.push(name);
  }
  for (const name of doomed) {
    // Overwrite before removing so the old ciphertext is not left in a reused page.
    storage.setItem(name, '');
    storage.removeItem(name);
  }
  return doomed;
}

/** Deletes one entry from an IndexedDB object store. Injected in tests. */
export interface KeyStoreEraser {
  /** Resolves `true` when an entry existed and was deleted. */
  deleteEntry(dbName: string, storeName: string, key: string): Promise<boolean>;
}

export const indexedDbKeyStoreEraser: KeyStoreEraser = {
  deleteEntry(dbName, storeName, key) {
    return new Promise((resolve, reject) => {
      if (typeof indexedDB === 'undefined') return resolve(false);
      // No version: never create or upgrade a database just to erase from it.
      const open = indexedDB.open(dbName);
      let missing = false;
      open.onupgradeneeded = () => {
        // The database did not exist: abort so opening it does not create it.
        missing = true;
        open.transaction?.abort();
      };
      open.onerror = () => (missing ? resolve(false) : reject(open.error));
      open.onsuccess = () => {
        const db = open.result;
        if (!db.objectStoreNames.contains(storeName)) {
          db.close();
          return resolve(false);
        }
        const tx = db.transaction(storeName, 'readwrite');
        const store = tx.objectStore(storeName);
        const existing = store.count(key);
        existing.onsuccess = () => {
          if (existing.result > 0) store.delete(key);
        };
        tx.oncomplete = () => {
          db.close();
          resolve(existing.result > 0);
        };
        tx.onabort = () => {
          db.close();
          reject(tx.error);
        };
      };
    });
  },
};

/**
 * Where a patient's master decryption keys live on this device. The ECDH P-256
 * key pair is the patient's master key: every record data key is wrapped to it,
 * so once it is gone the on-chain/IPFS ciphertexts can no longer be decrypted.
 */
export const PATIENT_MASTER_KEY_LOCATIONS: ReadonlyArray<{ db: string; store: string }> = [
  { db: 'heliora-envelope-keys', store: 'ecdh-p256' }, // src/lib/crypto.ts
  { db: 'heliora-envelope-keys', store: 'recipient-keys' }, // src/lib/envelopeKeys.ts
];

export interface MasterKeyDestructionResult {
  /** `db/store` locations an entry for the owner was deleted from. */
  destroyed: string[];
  /** Number of in-memory key buffers that were overwritten. */
  zeroizedBuffers: number;
}

/**
 * Cryptographic erasure of a patient's master decryption keys.
 *
 * Stored keys are non-extractable `CryptoKey` handles, so their bytes cannot be
 * read or overwritten from script; deleting the handle from the key store is the
 * strongest erasure the platform allows. Any raw key material the caller still
 * holds (recovery keys, unwrapped data keys) is overwritten in place with
 * random bytes and then zeros.
 */
export async function destroyPatientMasterKeys(
  owner: string,
  options?: {
    eraser?: KeyStoreEraser;
    locations?: ReadonlyArray<{ db: string; store: string }>;
    inMemoryKeyMaterial?: ReadonlyArray<ArrayBuffer | ArrayBufferView | null | undefined>;
  },
): Promise<MasterKeyDestructionResult> {
  if (!owner) throw new EncryptedStoreError('An owner is required to destroy master keys.');
  const eraser = options?.eraser ?? indexedDbKeyStoreEraser;
  const destroyed: string[] = [];
  for (const { db, store } of options?.locations ?? PATIENT_MASTER_KEY_LOCATIONS) {
    if (await eraser.deleteEntry(db, store, owner)) destroyed.push(`${db}/${store}`);
  }

  let zeroizedBuffers = 0;
  for (const buffer of options?.inMemoryKeyMaterial ?? []) {
    if (!buffer) continue;
    zeroMemory(buffer);
    zeroizedBuffers++;
  }
  return { destroyed, zeroizedBuffers };
}
