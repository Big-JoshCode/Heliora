import { applyJsonPatch, JsonPatchError, parseJsonPointer, type JsonPatchOperation } from '@/lib/jsonPatch';
import {
  RecordBundleIntegrityError,
  applyRecordBundleDelta,
  computeRecordBundleMerkleRoot,
  createMemoryKeyProvider,
  createRecordBundleCache,
  createRecordBundleState,
  type RecordBundleDelta,
} from '@/lib/encryptedLocalStore';
import { syncRecordBundle } from '@/services/api.service';
import type { MedicalRecord } from '@/types';

const record = (id: string, extra: Partial<MedicalRecord> = {}): MedicalRecord => ({
  id,
  date: '2026-01-01',
  doctorName: 'Dr. Ada',
  diagnosis: `diagnosis ${id}`,
  patientAddress: 'GPATIENT',
  ...extra,
});

function memoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear: () => map.clear(),
    getItem: (k) => (map.has(k) ? map.get(k)! : null),
    key: (i) => Array.from(map.keys())[i] ?? null,
    removeItem: (k) => void map.delete(k),
    setItem: (k, v) => void map.set(k, String(v)),
  };
}

describe('RFC 6902 JSON Patch (#349)', () => {
  const doc = { a: { b: 'c' }, list: [1, 2, 3], 'x/y': 1, 'm~n': 2 };

  it('applies add, remove, replace, move, copy and test', () => {
    const patch: JsonPatchOperation[] = [
      { op: 'add', path: '/a/d', value: 'e' },
      { op: 'add', path: '/list/-', value: 4 },
      { op: 'add', path: '/list/0', value: 0 },
      { op: 'remove', path: '/list/1' },
      { op: 'replace', path: '/a/b', value: 'z' },
      { op: 'move', from: '/a/d', path: '/moved' },
      { op: 'copy', from: '/moved', path: '/copied' },
      { op: 'test', path: '/copied', value: 'e' },
    ];
    expect(applyJsonPatch(doc, patch)).toEqual({
      a: { b: 'z' },
      list: [0, 2, 3, 4],
      'x/y': 1,
      'm~n': 2,
      moved: 'e',
      copied: 'e',
    });
  });

  it('decodes ~0 and ~1 escapes (RFC 6901)', () => {
    expect(parseJsonPointer('/x~1y/m~0n')).toEqual(['x/y', 'm~n']);
    expect(applyJsonPatch(doc, [{ op: 'replace', path: '/x~1y', value: 9 }])['x/y']).toBe(9);
    expect(() => parseJsonPointer('/bad~2')).toThrow();
    expect(() => parseJsonPointer('no-slash')).toThrow();
  });

  it('never mutates the input, even when a later operation fails', () => {
    const input = { a: 1, nested: { b: 2 } };
    const snapshot = JSON.parse(JSON.stringify(input));
    expect(() =>
      applyJsonPatch(input, [
        { op: 'replace', path: '/a', value: 100 },
        { op: 'remove', path: '/missing' },
      ]),
    ).toThrow(JsonPatchError);
    expect(input).toEqual(snapshot);
  });

  it('reports the failing operation index and rejects failed tests', () => {
    try {
      applyJsonPatch(doc, [
        { op: 'test', path: '/a/b', value: 'c' },
        { op: 'test', path: '/a/b', value: 'nope' },
      ]);
      throw new Error('expected failure');
    } catch (err) {
      expect(err).toBeInstanceOf(JsonPatchError);
      expect((err as JsonPatchError).operationIndex).toBe(1);
    }
  });

  it('rejects out-of-bounds indexes, leading zeros and moving into a child', () => {
    expect(() => applyJsonPatch(doc, [{ op: 'add', path: '/list/9', value: 1 }])).toThrow(JsonPatchError);
    expect(() => applyJsonPatch(doc, [{ op: 'replace', path: '/list/01', value: 1 }])).toThrow(JsonPatchError);
    expect(() => applyJsonPatch(doc, [{ op: 'move', from: '/a', path: '/a/b/c' }])).toThrow(JsonPatchError);
    expect(() => applyJsonPatch(doc, [{ op: 'replace', path: '/nope', value: 1 }])).toThrow(JsonPatchError);
  });

  it('refuses prototype-polluting paths', () => {
    expect(() =>
      applyJsonPatch({}, [{ op: 'add', path: '/__proto__/polluted', value: true }]),
    ).toThrow(JsonPatchError);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it('can replace the whole document', () => {
    expect(applyJsonPatch(doc, [{ op: 'replace', path: '', value: { fresh: true } }])).toEqual({ fresh: true });
  });
});

describe('record bundle Merkle root (#349)', () => {
  it('does not depend on record order or key order', async () => {
    const a = record('a', { notes: 'n' });
    const b = record('b');
    const reordered = { notes: 'n', patientAddress: 'GPATIENT', id: 'a', diagnosis: 'diagnosis a', doctorName: 'Dr. Ada', date: '2026-01-01' };
    expect(await computeRecordBundleMerkleRoot([a, b])).toBe(
      await computeRecordBundleMerkleRoot([b, reordered as MedicalRecord]),
    );
  });

  it('changes when any field changes and has a fixed empty root', async () => {
    const base = await computeRecordBundleMerkleRoot([record('a'), record('b'), record('c')]);
    const changed = await computeRecordBundleMerkleRoot([record('a'), record('b', { notes: 'x' }), record('c')]);
    expect(changed).not.toBe(base);
    expect(await computeRecordBundleMerkleRoot([])).toBe(
      'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
    );
  });
});

describe('applyRecordBundleDelta (#349)', () => {
  it('applies a sinceTimestamp delta and verifies the Merkle root', async () => {
    const state = await createRecordBundleState([record('r1'), record('r2')], '2026-01-01T00:00:00Z');
    const expected = await computeRecordBundleMerkleRoot([
      record('r1', { notes: 'follow-up in 2 weeks' }),
      record('r3'),
    ]);
    const delta: RecordBundleDelta = {
      since: state.syncedAt,
      until: '2026-02-01T00:00:00Z',
      baseMerkleRoot: state.merkleRoot,
      patch: [
        { op: 'add', path: '/records/r1/notes', value: 'follow-up in 2 weeks' },
        { op: 'remove', path: '/records/r2' },
        { op: 'add', path: '/records/r3', value: record('r3') as never },
      ],
      merkleRoot: expected,
    };

    const next = await applyRecordBundleDelta(state, delta);
    expect(next.merkleRoot).toBe(expected);
    expect(next.syncedAt).toBe('2026-02-01T00:00:00Z');
    expect(Object.keys(next.records).sort()).toEqual(['r1', 'r3']);
    expect(next.records.r1!.notes).toBe('follow-up in 2 weeks');
    // The input state is untouched.
    expect(state.records.r2).toBeDefined();
    expect(state.records.r1!.notes).toBeUndefined();
  });

  it('rejects a patch whose result does not match the server root', async () => {
    const state = await createRecordBundleState([record('r1')], null);
    await expect(
      applyRecordBundleDelta(state, {
        since: null,
        until: 'later',
        patch: [{ op: 'replace', path: '/records/r1/diagnosis', value: 'tampered' }],
        merkleRoot: state.merkleRoot,
      }),
    ).rejects.toMatchObject({ name: 'RecordBundleIntegrityError', reason: 'root-mismatch' });
  });

  it('rejects a delta computed from a different base', async () => {
    const state = await createRecordBundleState([record('r1')], null);
    await expect(
      applyRecordBundleDelta(state, {
        since: null,
        until: 'later',
        baseMerkleRoot: 'f'.repeat(64),
        patch: [],
        merkleRoot: state.merkleRoot,
      }),
    ).rejects.toMatchObject({ reason: 'base-root-mismatch' });
  });

  it('rejects operations that do not apply to the local copy', async () => {
    const state = await createRecordBundleState([record('r1')], null);
    await expect(
      applyRecordBundleDelta(state, {
        since: null,
        until: 'later',
        patch: [{ op: 'remove', path: '/records/ghost' }],
        merkleRoot: state.merkleRoot,
      }),
    ).rejects.toMatchObject({ reason: 'patch-failed' });
  });
});

describe('encrypted record bundle cache (#349)', () => {
  it('persists only verified deltas', async () => {
    const storage = memoryStorage();
    const cache = createRecordBundleCache({ keyProvider: createMemoryKeyProvider(), storage: () => storage });
    const root1 = await computeRecordBundleMerkleRoot([record('r1')]);

    const first = await cache.applyDelta('GPATIENT', {
      since: null,
      until: 't1',
      patch: [{ op: 'add', path: '/records/r1', value: record('r1') as never }],
      merkleRoot: root1,
    });
    expect(first.merkleRoot).toBe(root1);
    expect(storage.getItem('heliora-record-bundle:GPATIENT')).not.toContain('diagnosis r1');

    await expect(
      cache.applyDelta('GPATIENT', {
        since: 't1',
        until: 't2',
        patch: [{ op: 'remove', path: '/records/r1' }],
        merkleRoot: root1, // wrong: removing r1 changes the root
      }),
    ).rejects.toBeInstanceOf(RecordBundleIntegrityError);

    const reloaded = await cache.load('GPATIENT');
    expect(reloaded?.syncedAt).toBe('t1');
    expect(reloaded?.records.r1).toBeDefined();
  });
});

describe('syncRecordBundle (#349)', () => {
  const setup = () => {
    const storage = memoryStorage();
    return createRecordBundleCache({ keyProvider: createMemoryKeyProvider(), storage: () => storage });
  };

  it('sends the cached syncedAt as sinceTimestamp and applies the delta', async () => {
    const cache = setup();
    await cache.save('GPATIENT', await createRecordBundleState([record('r1')], '2026-03-01T00:00:00Z'));
    const merkleRoot = await computeRecordBundleMerkleRoot([record('r1', { prescription: 'rx' })]);
    const fetchDelta = jest.fn().mockResolvedValue({
      since: '2026-03-01T00:00:00Z',
      until: '2026-03-02T00:00:00Z',
      patch: [{ op: 'add', path: '/records/r1/prescription', value: 'rx' }],
      merkleRoot,
    });
    const fetchAll = jest.fn();

    const result = await syncRecordBundle('GPATIENT', { cache, fetchDelta, fetchAll });
    expect(fetchDelta).toHaveBeenCalledWith('GPATIENT', '2026-03-01T00:00:00Z');
    expect(fetchAll).not.toHaveBeenCalled();
    expect(result.mode).toBe('delta');
    expect((await cache.load('GPATIENT'))?.records.r1!.prescription).toBe('rx');
  });

  it('asks for everything (since = null) on first sync', async () => {
    const cache = setup();
    const merkleRoot = await computeRecordBundleMerkleRoot([]);
    const fetchDelta = jest.fn().mockResolvedValue({ since: null, until: 't', patch: [], merkleRoot });
    await syncRecordBundle('GPATIENT', { cache, fetchDelta, fetchAll: jest.fn() });
    expect(fetchDelta).toHaveBeenCalledWith('GPATIENT', null);
  });

  it('falls back to a verified full download when the local copy has drifted', async () => {
    const cache = setup();
    await cache.save('GPATIENT', await createRecordBundleState([record('stale')], 't0'));
    const serverRecords = [record('r1'), record('r2')];
    const merkleRoot = await computeRecordBundleMerkleRoot(serverRecords);
    const fetchDelta = jest.fn().mockResolvedValue({
      since: 't0',
      until: 't1',
      patch: [{ op: 'remove', path: '/records/not-here' }],
      merkleRoot,
    });

    const result = await syncRecordBundle('GPATIENT', {
      cache,
      fetchDelta,
      fetchAll: jest.fn().mockResolvedValue(serverRecords),
    });
    expect(result).toMatchObject({ mode: 'full', fallbackReason: 'patch-failed' });
    expect(Object.keys((await cache.load('GPATIENT'))!.records).sort()).toEqual(['r1', 'r2']);
  });

  it('refuses a full download that does not match the root either', async () => {
    const cache = setup();
    const fetchDelta = jest.fn().mockResolvedValue({
      since: null,
      until: 't1',
      patch: [],
      merkleRoot: 'a'.repeat(64),
    });
    await expect(
      syncRecordBundle('GPATIENT', { cache, fetchDelta, fetchAll: jest.fn().mockResolvedValue([record('x')]) }),
    ).rejects.toMatchObject({ reason: 'root-mismatch' });
    expect(await cache.load('GPATIENT')).toBeNull();
  });
});
