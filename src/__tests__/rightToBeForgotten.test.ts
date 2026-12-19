import {
  PATIENT_MASTER_KEY_LOCATIONS,
  createEncryptedLocalStore,
  createMemoryKeyProvider,
  createRecordBundleCache,
  createRecordBundleState,
  createRecordVersionStore,
  destroyPatientMasterKeys,
  purgeOwnerLocalSlots,
  type KeyStoreEraser,
} from '@/lib/encryptedLocalStore';
import { executeRightToBeForgotten } from '@/services/api.service';
import type { MedicalRecord } from '@/types';

const PATIENT = 'GPATIENTAAAA';
const OTHER = 'GOTHERBBBB';

function memoryStorage(): Storage & { writes: Array<[string, string]> } {
  const map = new Map<string, string>();
  const writes: Array<[string, string]> = [];
  return {
    writes,
    get length() {
      return map.size;
    },
    clear: () => map.clear(),
    getItem: (k) => (map.has(k) ? map.get(k)! : null),
    key: (i) => Array.from(map.keys())[i] ?? null,
    removeItem: (k) => void map.delete(k),
    setItem: (k, v) => {
      writes.push([k, String(v)]);
      map.set(k, String(v));
    },
  };
}

/** Fake key store: `db/store` → set of owner ids holding a key. */
function fakeEraser(initial: Record<string, string[]>): KeyStoreEraser & { stores: Map<string, Set<string>> } {
  const stores = new Map(Object.entries(initial).map(([k, v]) => [k, new Set(v)]));
  return {
    stores,
    async deleteEntry(db, store, key) {
      return stores.get(`${db}/${store}`)?.delete(key) ?? false;
    },
  };
}

const record = (id: string): MedicalRecord => ({
  id,
  date: '2026-01-01',
  doctorName: 'Dr. Ada',
  diagnosis: 'Asthma',
  patientAddress: PATIENT,
});

async function seed(storage: Storage) {
  const keyProvider = createMemoryKeyProvider();
  const wallet = createEncryptedLocalStore<{ v: number }>({ namespace: 'heliora-wallet', keyProvider, storage: () => storage });
  await wallet.save(PATIENT, { v: 1 });
  await wallet.save(OTHER, { v: 2 });
  const versions = createRecordVersionStore({ keyProvider, storage: () => storage });
  await versions.initializeRecord(PATIENT, record('r1'));
  await versions.initializeRecord(OTHER, { ...record('r9'), patientAddress: OTHER });
  const bundle = createRecordBundleCache({ keyProvider, storage: () => storage });
  await bundle.save(PATIENT, await createRecordBundleState([record('r1')], 't'));
  storage.setItem('unrelated-setting', 'keep');
  storage.setItem(`heliora-wallet:${PATIENT}x`, 'similar prefix, different owner');
}

describe('purgeOwnerLocalSlots (#367)', () => {
  it('removes every slot of the owner across namespaces and leaves other wallets alone', async () => {
    const storage = memoryStorage();
    await seed(storage);

    const removed = purgeOwnerLocalSlots(PATIENT, { storage: () => storage });
    expect(removed.sort()).toEqual(
      [`heliora-record-bundle:${PATIENT}`, `heliora-record-versions:${PATIENT}:r1`, `heliora-wallet:${PATIENT}`].sort(),
    );
    for (const name of removed) expect(storage.getItem(name)).toBeNull();
    expect(storage.getItem(`heliora-wallet:${OTHER}`)).not.toBeNull();
    expect(storage.getItem(`heliora-record-versions:${OTHER}:r9`)).not.toBeNull();
    expect(storage.getItem(`heliora-wallet:${PATIENT}x`)).not.toBeNull();
    expect(storage.getItem('unrelated-setting')).toBe('keep');
  });

  it('overwrites each slot before removing it', async () => {
    const storage = memoryStorage();
    await seed(storage);
    storage.writes.length = 0;
    purgeOwnerLocalSlots(PATIENT, { storage: () => storage });
    expect(storage.writes.every(([, value]) => value === '')).toBe(true);
    expect(storage.writes).toHaveLength(3);
  });

  it('can be limited to some namespaces and requires an owner', async () => {
    const storage = memoryStorage();
    await seed(storage);
    expect(purgeOwnerLocalSlots(PATIENT, { storage: () => storage, namespaces: ['heliora-wallet'] })).toEqual([
      `heliora-wallet:${PATIENT}`,
    ]);
    expect(() => purgeOwnerLocalSlots('', { storage: () => storage })).toThrow();
  });
});

describe('destroyPatientMasterKeys (#367)', () => {
  it('deletes the owner master key pair from every key store and only theirs', async () => {
    const eraser = fakeEraser({
      'heliora-envelope-keys/ecdh-p256': [PATIENT, OTHER],
      'heliora-envelope-keys/recipient-keys': [PATIENT],
    });
    const result = await destroyPatientMasterKeys(PATIENT, { eraser });
    expect(result.destroyed).toEqual(PATIENT_MASTER_KEY_LOCATIONS.map(({ db, store }) => `${db}/${store}`));
    expect(eraser.stores.get('heliora-envelope-keys/ecdh-p256')).toEqual(new Set([OTHER]));
    expect(eraser.stores.get('heliora-envelope-keys/recipient-keys')!.size).toBe(0);
  });

  it('zeroes raw key material held in memory', async () => {
    const recoveryKey = crypto.getRandomValues(new Uint8Array(32));
    const dataKey = crypto.getRandomValues(new Uint8Array(32)).buffer;
    const result = await destroyPatientMasterKeys(PATIENT, {
      eraser: fakeEraser({}),
      inMemoryKeyMaterial: [recoveryKey, dataKey, null],
    });
    expect(result.zeroizedBuffers).toBe(2);
    expect(recoveryKey.every((b) => b === 0)).toBe(true);
    expect(new Uint8Array(dataKey).every((b) => b === 0)).toBe(true);
  });

  it('makes data sealed with a destroyed key unrecoverable', async () => {
    // A stored CryptoKey handle is the only way to decrypt; once deleted, the ciphertext is noise.
    const keys = new Map<string, CryptoKey>();
    keys.set(PATIENT, await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']));
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, keys.get(PATIENT)!, new TextEncoder().encode('PHI'));

    await destroyPatientMasterKeys(PATIENT, {
      locations: [{ db: 'test', store: 'aes' }],
      eraser: { deleteEntry: async (_db, _store, key) => keys.delete(key) },
    });
    expect(keys.has(PATIENT)).toBe(false);

    const guessed = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['decrypt']);
    await expect(crypto.subtle.decrypt({ name: 'AES-GCM', iv }, guessed, ciphertext)).rejects.toThrow();
  });
});

describe('executeRightToBeForgotten (#367)', () => {
  const fixedNow = () => new Date('2026-12-01T00:00:00.000Z');

  it('unpins records, destroys key escrow, purges local data and master keys', async () => {
    const storage = memoryStorage();
    await seed(storage);
    const unpinRecord = jest.fn(async () => undefined);
    const destroyKeyEscrow = jest.fn(async () => undefined);
    const purgeOfflineSnapshots = jest.fn(async () => 4);
    const eraser = fakeEraser({ 'heliora-envelope-keys/ecdh-p256': [PATIENT] });
    const recoveryKey = new Uint8Array([1, 2, 3, 4]);

    const receipt = await executeRightToBeForgotten(PATIENT, {
      listRecords: async () => [record('r1'), record('r2'), record('r1')],
      unpinRecord,
      destroyKeyEscrow,
      storage: () => storage,
      purgeOfflineSnapshots,
      keyEraser: eraser,
      inMemoryKeyMaterial: [recoveryKey],
      now: fixedNow,
    });

    expect(unpinRecord.mock.calls).toEqual([['r1'], ['r2']]);
    expect(destroyKeyEscrow.mock.calls).toEqual([['r1'], ['r2']]);
    expect(purgeOfflineSnapshots).toHaveBeenCalledWith(PATIENT);
    expect(receipt).toMatchObject({
      patientAddress: PATIENT,
      recordIds: ['r1', 'r2'],
      unpinnedRecordIds: ['r1', 'r2'],
      keyEscrowDestroyedRecordIds: ['r1', 'r2'],
      offlineSnapshotsRemoved: 4,
      masterKeysDestroyed: ['heliora-envelope-keys/ecdh-p256'],
      zeroizedBuffers: 1,
      failures: [],
      complete: true,
      startedAt: '2026-12-01T00:00:00.000Z',
    });
    expect(receipt.localSlotsRemoved).toHaveLength(3);
    expect(recoveryKey.every((b) => b === 0)).toBe(true);
    expect(storage.getItem(`heliora-wallet:${OTHER}`)).not.toBeNull();
  });

  it('treats 404 as already erased', async () => {
    const notFound = { status: 404, message: 'Not found', code: 'ERR_BAD_REQUEST', data: null };
    const receipt = await executeRightToBeForgotten(PATIENT, {
      listRecords: async () => [record('r1')],
      unpinRecord: async () => Promise.reject(notFound),
      destroyKeyEscrow: async () => Promise.reject(notFound),
      storage: () => memoryStorage(),
      purgeOfflineSnapshots: async () => 0,
      keyEraser: fakeEraser({}),
    });
    expect(receipt.complete).toBe(true);
    expect(receipt.unpinnedRecordIds).toEqual(['r1']);
  });

  it('still erases everything local when the network is down, and reports what is left', async () => {
    const storage = memoryStorage();
    await seed(storage);
    const eraser = fakeEraser({ 'heliora-envelope-keys/ecdh-p256': [PATIENT] });
    const receipt = await executeRightToBeForgotten(PATIENT, {
      listRecords: async () => [record('r1')],
      unpinRecord: async () => Promise.reject({ status: 503, message: 'Pinning service unavailable' }),
      destroyKeyEscrow: async () => Promise.reject(new Error('Network Error')),
      storage: () => storage,
      purgeOfflineSnapshots: async () => 1,
      keyEraser: eraser,
    });

    expect(receipt.complete).toBe(false);
    expect(receipt.failures).toEqual([
      { step: 'unpin', recordId: 'r1', message: 'Pinning service unavailable' },
      { step: 'destroy-key-escrow', recordId: 'r1', message: 'Network Error' },
    ]);
    expect(receipt.localSlotsRemoved).toHaveLength(3);
    expect(receipt.masterKeysDestroyed).toEqual(['heliora-envelope-keys/ecdh-p256']);
    expect(eraser.stores.get('heliora-envelope-keys/ecdh-p256')!.size).toBe(0);
  });

  it('records a failed record listing and continues with local erasure', async () => {
    const receipt = await executeRightToBeForgotten(PATIENT, {
      listRecords: async () => Promise.reject(new Error('offline')),
      storage: () => memoryStorage(),
      purgeOfflineSnapshots: async () => 0,
      keyEraser: fakeEraser({}),
    });
    expect(receipt.failures).toEqual([{ step: 'list-records', message: 'offline' }]);
    expect(receipt.complete).toBe(false);
  });

  it('requires a patient address', async () => {
    await expect(executeRightToBeForgotten('')).rejects.toThrow();
  });
});
