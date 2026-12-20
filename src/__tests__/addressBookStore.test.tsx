import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { Keypair } from '@stellar/stellar-sdk';
import EmergencyContactSettings from '@/components/contacts/EmergencyContactSettings';
import { createEncryptedLocalStore, createMemoryKeyProvider } from '@/lib/encryptedLocalStore';
import { sep53Digest } from '@/lib/stellar';
import {
  buildBreakGlassAlertTargets,
  decryptEmergencyContactsWithPatientKey,
  derivePatientEmergencyKey,
  EMERGENCY_CONTACTS_NAMESPACE,
  emptyEmergencyContactBook,
  encryptEmergencyContactsWithPatientKey,
  MAX_EMERGENCY_CONTACTS,
  normalizePhoneNumber,
  useAddressBookStore,
  validateEmergencyContactInput,
  type EmergencyContactBook,
} from '@/store/addressBookStore';
import { useWalletStore } from '@/store/useWalletStore';
import type { AddressBook } from '@/types';

const PATIENT = Keypair.random();
const OTHER_PATIENT = Keypair.random();
const TRUSTED_WALLET = Keypair.random().publicKey();

let emergencyStorage: ReturnType<typeof createEncryptedLocalStore<EmergencyContactBook>>;
let bookStorage: ReturnType<typeof createEncryptedLocalStore<AddressBook>>;

beforeEach(() => {
  window.localStorage.clear();
  const keyProvider = createMemoryKeyProvider();
  bookStorage = createEncryptedLocalStore<AddressBook>({
    namespace: 'heliora-address-book',
    keyProvider,
  });
  emergencyStorage = createEncryptedLocalStore<EmergencyContactBook>({
    namespace: EMERGENCY_CONTACTS_NAMESPACE,
    keyProvider,
  });
  useAddressBookStore.setState({ storage: bookStorage, emergencyStorage });
  useAddressBookStore.getState().reset();
  useWalletStore.setState({ publicKey: PATIENT.publicKey(), role: 'PATIENT' });
});

describe('emergency contact validation and normalization', () => {
  it('normalizes phone numbers while preserving leading E.164 plus sign', () => {
    expect(normalizePhoneNumber('+1 (555) 010-2020')).toBe('+15550102020');
    expect(normalizePhoneNumber('0803-123-4567')).toBe('08031234567');
  });

  it('validates required fields, phone length, and optional Stellar public keys', () => {
    expect(
      validateEmergencyContactInput({
        name: 'Ada Okafor',
        relationship: 'Spouse',
        phone: '+1 555 010 2020',
        stellarAddress: TRUSTED_WALLET,
      }),
    ).toBeNull();

    expect(
      validateEmergencyContactInput({ name: ' ', relationship: 'Spouse', phone: '+15550102020' }),
    ).toMatch(/name/i);
    expect(
      validateEmergencyContactInput({ name: 'Ada', relationship: '', phone: '+15550102020' }),
    ).toMatch(/relationship/i);
    expect(
      validateEmergencyContactInput({ name: 'Ada', relationship: 'Spouse', phone: '12345' }),
    ).toMatch(/phone/i);
    expect(
      validateEmergencyContactInput({
        name: 'Ada',
        relationship: 'Spouse',
        phone: '+15550102020',
        stellarAddress: 'GNOTAVALIDKEY',
      }),
    ).toMatch(/Stellar public key/i);
  });
});

describe('addressBookStore emergency contacts & encrypted persistence (#323)', () => {
  it('stores emergency contacts encrypted at rest with the patient key and reloads them', async () => {
    const owner = PATIENT.publicKey();
    await useAddressBookStore.getState().hydrate(owner);

    const added = await useAddressBookStore.getState().addEmergencyContact({
      name: 'Ada Okafor',
      relationship: 'Spouse',
      phone: '+1 (555) 010-2020',
      stellarAddress: TRUSTED_WALLET,
      notifyOnBreakGlass: { sms: true, push: true },
    });

    expect(added.priority).toBe(1);
    expect(added.phone).toBe('+15550102020');

    // Verify ciphertext at rest does not expose PII
    const raw = window.localStorage.getItem(`${EMERGENCY_CONTACTS_NAMESPACE}:${owner}`)!;
    expect(raw).toBeTruthy();
    expect(raw).not.toContain('Ada Okafor');
    expect(raw).not.toContain('5550102020');

    // Re-hydrate from encrypted storage
    useAddressBookStore.getState().reset();
    await useAddressBookStore.getState().hydrate(owner);
    expect(useAddressBookStore.getState().emergencyBook.contacts).toHaveLength(1);
    expect(useAddressBookStore.getState().emergencyBook.contacts[0]).toMatchObject({
      name: 'Ada Okafor',
      relationship: 'Spouse',
      phone: '+15550102020',
    });
  });

  it('prevents duplicate phone numbers, enforces max cap, and re-normalizes priorities on removal', async () => {
    const owner = PATIENT.publicKey();
    await useAddressBookStore.getState().hydrate(owner);

    const c1 = await useAddressBookStore.getState().addEmergencyContact({
      name: 'Contact 1',
      relationship: 'Spouse',
      phone: '+15550000001',
    });

    await expect(
      useAddressBookStore.getState().addEmergencyContact({
        name: 'Duplicate',
        relationship: 'Sibling',
        phone: '+1 555-000-0001',
      }),
    ).rejects.toThrow(/already saved/);

    const c2 = await useAddressBookStore.getState().addEmergencyContact({
      name: 'Contact 2',
      relationship: 'Parent',
      phone: '+15550000002',
    });
    expect(c2.priority).toBe(2);

    await useAddressBookStore.getState().removeEmergencyContact(c1.id);
    const remaining = useAddressBookStore.getState().emergencyBook.contacts;
    expect(remaining).toHaveLength(1);
    expect(remaining[0]!.priority).toBe(1);

    // Fill to MAX_EMERGENCY_CONTACTS and verify cap
    for (let i = 3; i <= MAX_EMERGENCY_CONTACTS + 1; i++) {
      await useAddressBookStore.getState().addEmergencyContact({
        name: `Contact ${i}`,
        relationship: 'Friend',
        phone: `+155500000${String(i).padStart(2, '0')}`,
      });
    }
    await expect(
      useAddressBookStore.getState().addEmergencyContact({
        name: 'Overflow',
        relationship: 'Friend',
        phone: '+15559999999',
      }),
    ).rejects.toThrow(/at most 10/);
  });

  it('configures automatic SMS/push break-glass alert policy and computes prioritized dispatch targets', async () => {
    const owner = PATIENT.publicKey();
    await useAddressBookStore.getState().hydrate(owner);

    await useAddressBookStore.getState().addEmergencyContact({
      name: 'Secondary Contact',
      relationship: 'Sibling',
      phone: '+15550001112',
      notifyOnBreakGlass: { sms: false, push: true },
      priority: 2,
    });
    await useAddressBookStore.getState().addEmergencyContact({
      name: 'Primary Contact',
      relationship: 'Spouse',
      phone: '+15550001111',
      notifyOnBreakGlass: { sms: true, push: true },
      priority: 1,
    });

    const event = {
      requestId: 'bg_req_42',
      patientAddress: owner,
      initiatedBy: TRUSTED_WALLET,
      reason: 'life_threatening',
      timestamp: '2026-12-19T20:00:00.000Z',
    };

    const bothEnabled = useAddressBookStore.getState().getBreakGlassAlertTargets(event);
    expect(bothEnabled.map((t) => ({ name: t.name, channels: t.channels }))).toEqual([
      { name: 'Primary Contact', channels: ['sms', 'push'] },
      { name: 'Secondary Contact', channels: ['push'] },
    ]);

    // Disable global SMS alerts -> only push targets remain
    await useAddressBookStore.getState().setBreakGlassAlertPolicy({ autoSmsOnBreakGlass: false });
    const pushOnly = useAddressBookStore.getState().getBreakGlassAlertTargets(event);
    expect(pushOnly.map((t) => ({ name: t.name, channels: t.channels }))).toEqual([
      { name: 'Primary Contact', channels: ['push'] },
      { name: 'Secondary Contact', channels: ['push'] },
    ]);

    // Disable both global channels -> zero alerts dispatched
    await useAddressBookStore.getState().setBreakGlassAlertPolicy({ autoPushOnBreakGlass: false });
    expect(buildBreakGlassAlertTargets(useAddressBookStore.getState().emergencyBook, event)).toEqual(
      [],
    );
  });

  it('encrypts and decrypts emergency contacts with the patient wallet-derived AES-256-GCM key', async () => {
    const owner = PATIENT.publicKey();
    const sig = PATIENT.sign(sep53Digest(`emergency-key:${owner}`)).toString('base64');
    const patientKey = await derivePatientEmergencyKey(sig, owner);

    const book: EmergencyContactBook = {
      ...emptyEmergencyContactBook('2026-12-19T12:00:00.000Z'),
      contacts: [
        {
          id: 'ec-1',
          name: 'Dr. Mercy Bello',
          relationship: 'Caregiver',
          phone: '+2348012345678',
          notifyOnBreakGlass: { sms: true, push: false },
          priority: 1,
          createdAt: '2026-12-19T12:00:00.000Z',
          updatedAt: '2026-12-19T12:00:00.000Z',
        },
      ],
    };

    const envelope = await encryptEmergencyContactsWithPatientKey(book, patientKey, owner);
    expect(envelope.ciphertext).not.toContain('Mercy Bello');
    expect(envelope.ciphertext).not.toContain('2348012345678');

    const decrypted = await decryptEmergencyContactsWithPatientKey(envelope, patientKey, owner);
    expect(decrypted).toEqual(book);

    // Wrong patient address (AAD mismatch) or different patient key fails decryption
    await expect(
      decryptEmergencyContactsWithPatientKey(envelope, patientKey, OTHER_PATIENT.publicKey()),
    ).rejects.toThrow(/could not be decrypted/);

    const otherSig = OTHER_PATIENT.sign(
      sep53Digest(`emergency-key:${OTHER_PATIENT.publicKey()}`),
    ).toString('base64');
    const otherKey = await derivePatientEmergencyKey(otherSig, OTHER_PATIENT.publicKey());
    await expect(
      decryptEmergencyContactsWithPatientKey(envelope, otherKey, owner),
    ).rejects.toThrow(/could not be decrypted/);
  });
});

describe('EmergencyContactSettings component', () => {
  it('adds an emergency contact and toggles automatic SMS/push break-glass alerts', async () => {
    render(<EmergencyContactSettings />);

    fireEvent.change(screen.getByLabelText('Full name'), { target: { value: 'Chidi Nwosu' } });
    fireEvent.change(screen.getByLabelText('Relationship'), { target: { value: 'Brother' } });
    fireEvent.change(screen.getByLabelText('Phone number (SMS)'), {
      target: { value: '+1 555 234 5678' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Add emergency contact' }));

    expect(await screen.findByRole('status')).toHaveTextContent(
      'Saved Chidi Nwosu encrypted with your patient key.',
    );
    expect(screen.getByText('Chidi Nwosu')).toBeInTheDocument();

    const smsSwitch = screen.getByRole('switch', {
      name: 'Automatic SMS alert on break-glass event',
    });
    expect(smsSwitch).toHaveAttribute('aria-checked', 'true');
    fireEvent.click(smsSwitch);
    expect(await screen.findByRole('status')).toHaveTextContent(
      'Automatic SMS alerts disabled for break-glass events.',
    );
    expect(smsSwitch).toHaveAttribute('aria-checked', 'false');

    const pushSwitch = screen.getByRole('switch', {
      name: 'Automatic push alert on break-glass event',
    });
    expect(pushSwitch).toHaveAttribute('aria-checked', 'true');
    fireEvent.click(pushSwitch);
    expect(await screen.findByRole('status')).toHaveTextContent(
      'Automatic push alerts disabled for break-glass events.',
    );
    await waitFor(() => expect(pushSwitch).toHaveAttribute('aria-checked', 'false'));
  });
});
