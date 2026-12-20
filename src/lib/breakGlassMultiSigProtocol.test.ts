import { Keypair } from '@stellar/stellar-sdk';
import type { EncryptedLocalStore } from '@/lib/encryptedLocalStore';
import {
  recordEmergencyDisclosure,
  type SignedEmergencyDisclosure,
} from './breakGlassMultiSigProtocol';

describe('recordEmergencyDisclosure', () => {
  it('requires a clinical justification', async () => {
    const store = {
      load: jest.fn().mockResolvedValue(null),
      save: jest.fn(),
      clear: jest.fn(),
    } satisfies EncryptedLocalStore<SignedEmergencyDisclosure[]>;

    await expect(
      recordEmergencyDisclosure(
        {
          requestId: 'request-1',
          patientAddress: 'patient-1',
          justification: '   ',
          physicianKeypair: Keypair.random(),
        },
        store,
      ),
    ).rejects.toThrow('Emergency disclosure justification is required.');
    expect(store.save).not.toHaveBeenCalled();
  });

  it('signs the disclosure and appends it to the patient security log', async () => {
    const physician = Keypair.random();
    const previous: SignedEmergencyDisclosure[] = [];
    const store = {
      load: jest.fn().mockResolvedValue(previous),
      save: jest.fn().mockResolvedValue(undefined),
      clear: jest.fn(),
    } satisfies EncryptedLocalStore<SignedEmergencyDisclosure[]>;

    const entry = await recordEmergencyDisclosure(
      {
        requestId: 'request-1',
        patientAddress: 'patient-1',
        justification: 'Immediate access required for life-threatening condition.',
        physicianKeypair: physician,
      },
      store,
    );

    expect(entry.payload.physicianAddress).toBe(physician.publicKey());
    expect(entry.payload.justification).toBe(
      'Immediate access required for life-threatening condition.',
    );
    expect(entry.message).toBe(JSON.stringify(entry.payload));
    expect(
      Keypair.fromPublicKey(physician.publicKey()).verify(
        Buffer.from(entry.message, 'utf8'),
        Buffer.from(entry.signature, 'hex'),
      ),
    ).toBe(true);
    expect(store.save).toHaveBeenCalledWith('patient-1', [entry]);
  });
});
