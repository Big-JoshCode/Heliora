import { Memo } from '@stellar/stellar-sdk';
import {
  createIdempotencyMemo,
  deriveAppointmentIdempotencyKey,
  findTransactionByIdempotencyMemo,
  type HorizonTransactionLike,
  type IdempotencyHorizonServer,
} from '@/lib/stellar';
import {
  AppointmentSubmissionGuard,
  DuplicateAppointmentSubmissionError,
  isDuplicateSubmissionError,
  submitAppointmentIdempotently,
} from '@/services/appointmentMutations';
import { createAppointment, IDEMPOTENCY_KEY_HEADER } from '@/services/api.service';
import type { Appointment } from '@/types';

// eslint-disable-next-line no-var
var mockApi: Record<'get' | 'post' | 'put' | 'patch' | 'delete', jest.Mock>;

jest.mock('axios', () => {
  mockApi = { get: jest.fn(), post: jest.fn(), put: jest.fn(), patch: jest.fn(), delete: jest.fn() };
  return {
    __esModule: true,
    default: {
      create: jest.fn(() => ({
        ...mockApi,
        interceptors: { request: { use: jest.fn() }, response: { use: jest.fn() } },
      })),
      post: jest.fn(),
    },
  };
});

jest.mock('axios-retry', () => {
  const mockAxiosRetry = jest.fn();
  (mockAxiosRetry as any).exponentialDelay = jest.fn();
  (mockAxiosRetry as any).isNetworkOrIdempotentRequestError = jest.fn();
  return { __esModule: true, default: mockAxiosRetry };
});

const PATIENT = 'GBRPYHIL2CI3FNQ4BXLFMNDLFJUNPU2HY3ZMFSHONUCEOASW7QC7OX2H';
const identity = { patientKey: PATIENT, slotId: 'slot-42', date: '2026-07-01T09:30:00.000Z' };

const appointment = (id = 'appt-1'): Appointment => ({
  id,
  doctorId: 'doc-1',
  doctorName: 'Dr. Ada',
  patientAddress: PATIENT,
  datetime: identity.date,
  type: 'in-person',
  status: 'confirmed',
  fee: 10,
});

const payload = {
  doctorId: 'doc-1',
  doctorName: 'Dr. Ada',
  patientAddress: PATIENT,
  datetime: identity.date,
  type: 'in-person' as const,
  fee: 10,
};

const memoBase64 = (keyHex: string) => Buffer.from(keyHex, 'hex').toString('base64');

function horizonWith(records: HorizonTransactionLike[]) {
  const forAccount = jest.fn(() => ({
    order: jest.fn(() => ({ limit: jest.fn(() => ({ call: jest.fn(async () => ({ records })) })) })),
  }));
  const server: IdempotencyHorizonServer = { transactions: () => ({ forAccount }) };
  return { server, forAccount };
}

beforeEach(() => {
  jest.clearAllMocks();
});

describe('deriveAppointmentIdempotencyKey (#351)', () => {
  it('is a deterministic 32-byte hex digest of patient, slot and date', () => {
    const key = deriveAppointmentIdempotencyKey(identity);
    expect(key).toMatch(/^[0-9a-f]{64}$/);
    expect(deriveAppointmentIdempotencyKey({ ...identity })).toBe(key);
  });

  it('reduces the datetime to its UTC date, so retries later the same day match', () => {
    expect(deriveAppointmentIdempotencyKey({ ...identity, date: '2026-07-01' })).toBe(
      deriveAppointmentIdempotencyKey(identity),
    );
  });

  it('differs for another patient, slot or date', () => {
    const key = deriveAppointmentIdempotencyKey(identity);
    expect(deriveAppointmentIdempotencyKey({ ...identity, patientKey: 'GOTHER' })).not.toBe(key);
    expect(deriveAppointmentIdempotencyKey({ ...identity, slotId: 'slot-43' })).not.toBe(key);
    expect(deriveAppointmentIdempotencyKey({ ...identity, date: '2026-07-02' })).not.toBe(key);
  });

  it('length-prefixes fields so shifted boundaries cannot collide', () => {
    expect(deriveAppointmentIdempotencyKey({ patientKey: 'GA', slotId: 'Bslot', date: '2026-07-01' })).not.toBe(
      deriveAppointmentIdempotencyKey({ patientKey: 'GAB', slotId: 'slot', date: '2026-07-01' }),
    );
  });

  it('rejects missing fields and invalid dates', () => {
    expect(() => deriveAppointmentIdempotencyKey({ ...identity, patientKey: ' ' })).toThrow();
    expect(() => deriveAppointmentIdempotencyKey({ ...identity, slotId: '' })).toThrow();
    expect(() => deriveAppointmentIdempotencyKey({ ...identity, date: 'not a date' })).toThrow();
  });
});

describe('idempotency memo and on-chain lookup (#351)', () => {
  it('puts the key in a hash memo', () => {
    const key = deriveAppointmentIdempotencyKey(identity);
    const memo = createIdempotencyMemo(key);
    expect(memo.type).toBe(Memo.hash(key).type);
    expect(Buffer.from(memo.value as Buffer).toString('hex')).toBe(key);
    expect(() => createIdempotencyMemo('xyz')).toThrow();
  });

  it('finds an earlier successful payment carrying the key', async () => {
    const key = deriveAppointmentIdempotencyKey(identity);
    const { server, forAccount } = horizonWith([
      { hash: 'other', memo_type: 'text', memo: 'hello' },
      { hash: 'failed', successful: false, memo_type: 'hash', memo: memoBase64(key) },
      { hash: 'paid', successful: true, memo_type: 'hash', memo: memoBase64(key) },
    ]);
    await expect(findTransactionByIdempotencyMemo(server, PATIENT, key)).resolves.toBe('paid');
    expect(forAccount).toHaveBeenCalledWith(PATIENT);
  });

  it('returns null when no payment carries the key', async () => {
    const key = deriveAppointmentIdempotencyKey(identity);
    const { server } = horizonWith([{ hash: 'x', memo_type: 'hash', memo: memoBase64('ab'.repeat(32)) }]);
    await expect(findTransactionByIdempotencyMemo(server, PATIENT, key)).resolves.toBeNull();
  });
});

describe('createAppointment Idempotency-Key header (#351)', () => {
  it('attaches the key as a header', async () => {
    mockApi.post.mockResolvedValueOnce({ data: appointment() });
    await createAppointment(payload, { idempotencyKey: 'k'.repeat(64) });
    expect(mockApi.post).toHaveBeenCalledWith('/appointments', payload, {
      headers: { [IDEMPOTENCY_KEY_HEADER]: 'k'.repeat(64) },
    });
  });

  it('keeps the original call shape without a key', async () => {
    mockApi.post.mockResolvedValueOnce({ data: appointment() });
    await createAppointment(payload);
    expect(mockApi.post).toHaveBeenCalledWith('/appointments', payload);
  });
});

describe('AppointmentSubmissionGuard (#351)', () => {
  it('rejects a second submission while the first is in flight', async () => {
    const guard = new AppointmentSubmissionGuard();
    let release!: (a: Appointment) => void;
    const first = guard.run('key', () => new Promise<Appointment>((r) => (release = r)));
    await expect(guard.run('key', async () => appointment('dup'))).rejects.toBeInstanceOf(
      DuplicateAppointmentSubmissionError,
    );
    release(appointment());
    await expect(first).resolves.toMatchObject({ id: 'appt-1' });
  });

  it('rejects resubmitting a booked key and returns the original appointment', async () => {
    const guard = new AppointmentSubmissionGuard();
    await guard.run('key', async () => appointment());
    const submit = jest.fn(async () => appointment('second'));
    const error = await guard.run('key', submit).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(DuplicateAppointmentSubmissionError);
    expect((error as DuplicateAppointmentSubmissionError).existing?.id).toBe('appt-1');
    expect(submit).not.toHaveBeenCalled();
  });

  it('releases the key after a failure so the user can retry', async () => {
    const guard = new AppointmentSubmissionGuard();
    await expect(guard.run('key', async () => Promise.reject(new Error('network down')))).rejects.toThrow(
      'network down',
    );
    expect(guard.isInFlight('key')).toBe(false);
    await expect(guard.run('key', async () => appointment())).resolves.toMatchObject({ id: 'appt-1' });
  });
});

describe('submitAppointmentIdempotently (#351)', () => {
  it('pays with the key as memo and books with the key as header', async () => {
    const create = jest.fn(async () => appointment());
    const pay = jest.fn(async () => 'tx-hash');
    const findExisting = jest.fn(async () => null);

    const result = await submitAppointmentIdempotently(
      { identity, payload, payment: { findExisting, pay } },
      { guard: new AppointmentSubmissionGuard(), create },
    );

    const key = deriveAppointmentIdempotencyKey(identity);
    expect(result).toEqual({ appointment: appointment(), idempotencyKey: key, txHash: 'tx-hash' });
    expect(findExisting).toHaveBeenCalledWith(key);
    const memo = (pay.mock.calls[0] as unknown as [Memo])[0];
    expect(Buffer.from(memo.value as Buffer).toString('hex')).toBe(key);
    expect(create).toHaveBeenCalledWith({ ...payload, txHash: 'tx-hash' }, { idempotencyKey: key });
  });

  it('retrying after the network dropped post-payment reuses the payment and the key', async () => {
    const guard = new AppointmentSubmissionGuard();
    const key = deriveAppointmentIdempotencyKey(identity);
    const paidOnChain = new Set<string>();
    const pay = jest.fn(async () => {
      paidOnChain.add(key);
      return 'tx-hash';
    });
    const findExisting = jest.fn(async (k: string) => (paidOnChain.has(k) ? 'tx-hash' : null));
    const create = jest
      .fn()
      .mockRejectedValueOnce({ message: 'Network Error', status: 500, code: 'ERR_NETWORK', data: null })
      .mockResolvedValueOnce(appointment());

    await expect(
      submitAppointmentIdempotently({ identity, payload, payment: { findExisting, pay } }, { guard, create }),
    ).rejects.toMatchObject({ code: 'ERR_NETWORK' });

    const retry = await submitAppointmentIdempotently(
      { identity, payload, payment: { findExisting, pay } },
      { guard, create },
    );
    expect(pay).toHaveBeenCalledTimes(1); // never charged twice
    expect(retry.txHash).toBe('tx-hash');
    expect(create).toHaveBeenNthCalledWith(1, { ...payload, txHash: 'tx-hash' }, { idempotencyKey: key });
    expect(create).toHaveBeenNthCalledWith(2, { ...payload, txHash: 'tx-hash' }, { idempotencyKey: key });
  });

  it('turns the backend 409 for a repeated key into a duplicate error with the original booking', async () => {
    const create = jest.fn().mockRejectedValue({
      message: 'Duplicate submission',
      status: 409,
      code: 'DUPLICATE_SUBMISSION',
      data: { appointment: appointment('original') },
    });
    const error = await submitAppointmentIdempotently(
      { identity, payload },
      { guard: new AppointmentSubmissionGuard(), create },
    ).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(DuplicateAppointmentSubmissionError);
    expect((error as DuplicateAppointmentSubmissionError).existing?.id).toBe('original');
  });

  it('rejects a double submit without sending a second request', async () => {
    const guard = new AppointmentSubmissionGuard();
    let resolveCreate!: (a: Appointment) => void;
    const create = jest.fn(() => new Promise<Appointment>((r) => (resolveCreate = r)));
    const first = submitAppointmentIdempotently({ identity, payload }, { guard, create });
    await expect(submitAppointmentIdempotently({ identity, payload }, { guard, create })).rejects.toBeInstanceOf(
      DuplicateAppointmentSubmissionError,
    );
    resolveCreate(appointment());
    await first;
    expect(create).toHaveBeenCalledTimes(1);
  });

  it('does not treat a slot-taken conflict as a duplicate', () => {
    expect(isDuplicateSubmissionError({ status: 409, code: 'SLOT_TAKEN' })).toBe(false);
    expect(isDuplicateSubmissionError({ status: 409, code: 'IDEMPOTENCY_CONFLICT' })).toBe(true);
  });
});
