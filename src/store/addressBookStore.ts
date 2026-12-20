import { Buffer } from 'buffer';
import { StrKey } from '@stellar/stellar-sdk';
import { create } from 'zustand';
import { emptyAddressBook } from '@/lib/addressBook';
import { createEncryptedLocalStore, type EncryptedLocalStore } from '@/lib/encryptedLocalStore';
import type { AddressBook } from '@/types';

/* ── Trusted Emergency Contacts & Break-Glass Alert Preferences (#323) ── */

export const EMERGENCY_CONTACTS_NAMESPACE = 'heliora-emergency-contacts';
export const MAX_EMERGENCY_CONTACTS = 10;
const EMERGENCY_NAME_MAX_LENGTH = 80;
const EMERGENCY_RELATIONSHIP_MAX_LENGTH = 48;
const EMERGENCY_IV_BYTES = 12;

export interface BreakGlassNotificationChannels {
  sms: boolean;
  push: boolean;
}

export interface BreakGlassAlertPolicy {
  /** Automatically send SMS alerts to opted-in emergency contacts on break-glass access. */
  autoSmsOnBreakGlass: boolean;
  /** Automatically send push notifications to opted-in emergency contacts on break-glass access. */
  autoPushOnBreakGlass: boolean;
}

export interface EmergencyContact {
  id: string;
  name: string;
  relationship: string;
  /** Phone number in normalized E.164 / digits format for SMS alerts. */
  phone: string;
  /** Optional Stellar Ed25519 public key (G…) for wallet-linked push verification. */
  stellarAddress?: string;
  /** Per-contact notification channel opt-ins for break-glass events. */
  notifyOnBreakGlass: BreakGlassNotificationChannels;
  /** 1-based priority order (1 = primary contact). */
  priority: number;
  createdAt: string;
  updatedAt: string;
}

export interface EmergencyContactInput {
  name: string;
  relationship: string;
  phone: string;
  stellarAddress?: string | undefined;
  notifyOnBreakGlass?: Partial<BreakGlassNotificationChannels> | undefined;
  priority?: number | undefined;
}

export interface EmergencyContactBook {
  version: 1;
  updatedAt: string;
  breakGlassPolicy: BreakGlassAlertPolicy;
  contacts: EmergencyContact[];
}

export interface EncryptedEmergencyContactsEnvelope {
  version: 1;
  iv: string;
  ciphertext: string;
  updatedAt: string;
}

export interface BreakGlassEventInput {
  requestId: string;
  patientAddress: string;
  initiatedBy: string;
  reason: string;
  timestamp?: string;
}

export interface BreakGlassAlertTarget {
  contactId: string;
  name: string;
  relationship: string;
  phone: string;
  stellarAddress?: string;
  priority: number;
  channels: Array<'sms' | 'push'>;
  message: string;
}

export function emptyEmergencyContactBook(
  now = new Date().toISOString(),
): EmergencyContactBook {
  return {
    version: 1,
    updatedAt: now,
    breakGlassPolicy: {
      autoSmsOnBreakGlass: true,
      autoPushOnBreakGlass: true,
    },
    contacts: [],
  };
}

/** Normalizes a phone string by stripping formatting separators while keeping a leading `+`. */
export function normalizePhoneNumber(phone: string): string {
  const trimmed = phone.trim();
  const hasPlus = trimmed.startsWith('+');
  const digits = trimmed.replace(/\D/g, '');
  return hasPlus ? `+${digits}` : digits;
}

/**
 * Validates emergency contact fields in O(1) time and O(1) space.
 * Returns a user-facing error message, or `null` when valid.
 */
export function validateEmergencyContactInput(input: EmergencyContactInput): string | null {
  const name = input.name.trim();
  if (!name) return 'Enter the emergency contact name.';
  if (name.length > EMERGENCY_NAME_MAX_LENGTH) {
    return `Name must be at most ${EMERGENCY_NAME_MAX_LENGTH} characters.`;
  }

  const relationship = input.relationship.trim();
  if (!relationship) return 'Specify the relationship (e.g. Spouse, Parent, Caregiver).';
  if (relationship.length > EMERGENCY_RELATIONSHIP_MAX_LENGTH) {
    return `Relationship must be at most ${EMERGENCY_RELATIONSHIP_MAX_LENGTH} characters.`;
  }

  const normalizedPhone = normalizePhoneNumber(input.phone);
  const digitCount = normalizedPhone.replace(/^\+/, '').length;
  if (digitCount < 7 || digitCount > 15) {
    return 'Enter a valid phone number (7 to 15 digits, optional + country code).';
  }

  const stellarAddress = input.stellarAddress?.trim();
  if (stellarAddress && !StrKey.isValidEd25519PublicKey(stellarAddress)) {
    return 'Enter a valid Stellar public key (G…) or leave it blank.';
  }

  return null;
}

function normalizePriorities(
  contacts: EmergencyContact[],
  prioritizeId?: string,
): EmergencyContact[] {
  return [...contacts]
    .sort((a, b) => {
      if (a.priority !== b.priority) return a.priority - b.priority;
      if (prioritizeId) {
        if (a.id === prioritizeId) return -1;
        if (b.id === prioritizeId) return 1;
      }
      return a.createdAt.localeCompare(b.createdAt);
    })
    .map((contact, idx) => ({ ...contact, priority: idx + 1 }));
}

/**
 * Derives a non-extractable AES-256-GCM patient key from a wallet SEP-53
 * signature using HKDF-SHA256, bound to the patient's Stellar address.
 *
 * Time: O(1). Space: O(1).
 */
export async function derivePatientEmergencyKey(
  walletSignatureBase64: string,
  patientAddress: string,
): Promise<CryptoKey> {
  const keyMaterial = await crypto.subtle.importKey(
    'raw',
    new Uint8Array(Buffer.from(walletSignatureBase64, 'base64')),
    'HKDF',
    false,
    ['deriveKey'],
  );
  return crypto.subtle.deriveKey(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: new TextEncoder().encode(EMERGENCY_CONTACTS_NAMESPACE),
      info: new TextEncoder().encode(patientAddress),
    },
    keyMaterial,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

/**
 * Encrypts the emergency contact book with the patient's AES-256-GCM key,
 * binding the ciphertext to `patientAddress` via GCM Additional Authenticated Data.
 *
 * Time: O(m) in serialized byte length m. Space: O(m).
 */
export async function encryptEmergencyContactsWithPatientKey(
  book: EmergencyContactBook,
  patientKey: CryptoKey,
  patientAddress: string,
): Promise<EncryptedEmergencyContactsEnvelope> {
  const iv = crypto.getRandomValues(new Uint8Array(EMERGENCY_IV_BYTES));
  const aad = new TextEncoder().encode(`${EMERGENCY_CONTACTS_NAMESPACE}:${patientAddress}`);
  const plaintext = new TextEncoder().encode(JSON.stringify(book));
  const ciphertext = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: aad },
    patientKey,
    plaintext,
  );
  return {
    version: 1,
    iv: Buffer.from(iv).toString('base64'),
    ciphertext: Buffer.from(new Uint8Array(ciphertext)).toString('base64'),
    updatedAt: book.updatedAt,
  };
}

/**
 * Decrypts an emergency contact envelope sealed with the patient's AES-256-GCM key.
 * Rejects tampered payloads or envelopes decrypted under a different patient address.
 *
 * Time: O(m) in ciphertext byte length m. Space: O(m).
 */
export async function decryptEmergencyContactsWithPatientKey(
  envelope: EncryptedEmergencyContactsEnvelope,
  patientKey: CryptoKey,
  patientAddress: string,
): Promise<EmergencyContactBook> {
  if (envelope.version !== 1) {
    throw new Error('Unsupported encrypted emergency contacts version.');
  }
  const aad = new TextEncoder().encode(`${EMERGENCY_CONTACTS_NAMESPACE}:${patientAddress}`);
  let plaintext: ArrayBuffer;
  try {
    plaintext = await crypto.subtle.decrypt(
      {
        name: 'AES-GCM',
        iv: new Uint8Array(Buffer.from(envelope.iv, 'base64')),
        additionalData: aad,
      },
      patientKey,
      new Uint8Array(Buffer.from(envelope.ciphertext, 'base64')),
    );
  } catch {
    throw new Error(
      'Emergency contacts could not be decrypted with this patient key or were tampered with.',
    );
  }
  const parsed = JSON.parse(new TextDecoder().decode(plaintext)) as EmergencyContactBook;
  if (parsed.version !== 1 || !Array.isArray(parsed.contacts) || !parsed.breakGlassPolicy) {
    throw new Error('Decrypted emergency contacts payload is malformed.');
  }
  return parsed;
}

/**
 * Computes the prioritized list of automatic SMS/push alert targets for a
 * break-glass emergency access event, honoring both global policy and per-contact
 * notification preferences.
 *
 * Time: O(n log n) for n contacts (bounded by MAX_EMERGENCY_CONTACTS = 10 -> O(1)).
 * Space: O(k) for k <= n eligible recipients.
 */
export function buildBreakGlassAlertTargets(
  emergencyBook: EmergencyContactBook,
  event: BreakGlassEventInput,
): BreakGlassAlertTarget[] {
  const { autoSmsOnBreakGlass, autoPushOnBreakGlass } = emergencyBook.breakGlassPolicy;
  if (!autoSmsOnBreakGlass && !autoPushOnBreakGlass) return [];

  const timestamp = event.timestamp ?? new Date().toISOString();
  const ordered = [...emergencyBook.contacts].sort((a, b) => a.priority - b.priority);
  const targets: BreakGlassAlertTarget[] = [];

  for (const contact of ordered) {
    const channels: Array<'sms' | 'push'> = [];
    if (autoSmsOnBreakGlass && contact.notifyOnBreakGlass.sms && contact.phone) {
      channels.push('sms');
    }
    if (autoPushOnBreakGlass && contact.notifyOnBreakGlass.push) {
      channels.push('push');
    }
    if (channels.length === 0) continue;

    targets.push({
      contactId: contact.id,
      name: contact.name,
      relationship: contact.relationship,
      phone: contact.phone,
      ...(contact.stellarAddress ? { stellarAddress: contact.stellarAddress } : {}),
      priority: contact.priority,
      channels,
      message: `Heliora Break-Glass Alert (${timestamp}): Emergency record access (${event.reason}) was initiated for patient ${event.patientAddress.slice(0, 6)}…${event.patientAddress.slice(-4)} (Ref: ${event.requestId}).`,
    });
  }

  return targets;
}

interface AddressBookState {
  /** Wallet whose address book is loaded. */
  owner: string | null;
  book: AddressBook;
  loaded: boolean;
  error: string | null;
  /** Pending load of the owner's book; writes wait for it. */
  hydration: Promise<void> | null;
  /** Encrypted local persistence; replaced in tests. */
  storage: EncryptedLocalStore<AddressBook>;
  /** Trusted emergency contacts and break-glass notification settings (#323). */
  emergencyBook: EmergencyContactBook;
  emergencyLoaded: boolean;
  emergencyError: string | null;
  emergencyHydration: Promise<void> | null;
  /** Encrypted local persistence for emergency contacts, bound to the patient key. */
  emergencyStorage: EncryptedLocalStore<EmergencyContactBook>;
  hydrate: (owner: string) => Promise<void>;
  /**
   * Applies `change` to the current book once it is loaded, then persists the
   * result encrypted. Waiting for the load means a write can never replace
   * contacts that were still being decrypted.
   */
  commit: (change: (book: AddressBook) => AddressBook) => Promise<AddressBook>;
  /** Applies `change` to the emergency contact book once loaded, then persists encrypted. */
  commitEmergency: (
    change: (book: EmergencyContactBook) => EmergencyContactBook,
  ) => Promise<EmergencyContactBook>;
  addEmergencyContact: (
    input: EmergencyContactInput,
    now?: string,
  ) => Promise<EmergencyContact>;
  updateEmergencyContact: (
    id: string,
    input: EmergencyContactInput,
    now?: string,
  ) => Promise<EmergencyContactBook>;
  removeEmergencyContact: (id: string, now?: string) => Promise<EmergencyContactBook>;
  setBreakGlassAlertPolicy: (
    policy: Partial<BreakGlassAlertPolicy>,
    now?: string,
  ) => Promise<EmergencyContactBook>;
  getBreakGlassAlertTargets: (event: BreakGlassEventInput) => BreakGlassAlertTarget[];
  /** Drops a stored book that cannot be decrypted, so a new one can be started. */
  discardStored: () => void;
  /** Drops stored emergency contacts that cannot be decrypted, so a clean book can start. */
  discardEmergencyStored: () => void;
  reset: () => void;
}

/**
 * In-memory copy of the signed-in wallet's address book. It is deliberately
 * not persisted by zustand: the only copy at rest is the encrypted one.
 */
export const useAddressBookStore = create<AddressBookState>()((set, get) => ({
  owner: null,
  book: emptyAddressBook(),
  loaded: false,
  error: null,
  hydration: null,
  storage: createEncryptedLocalStore<AddressBook>({ namespace: 'heliora-address-book' }),

  emergencyBook: emptyEmergencyContactBook(),
  emergencyLoaded: false,
  emergencyError: null,
  emergencyHydration: null,
  emergencyStorage: createEncryptedLocalStore<EmergencyContactBook>({
    namespace: EMERGENCY_CONTACTS_NAMESPACE,
  }),

  hydrate: (owner) => {
    set({
      owner,
      book: emptyAddressBook(),
      loaded: false,
      error: null,
      emergencyBook: emptyEmergencyContactBook(),
      emergencyLoaded: false,
      emergencyError: null,
    });
    const hydration = (async () => {
      try {
        const stored = await get().storage.load(owner);
        if (get().owner === owner) set({ book: stored ?? emptyAddressBook(), loaded: true });
      } catch (err) {
        if (get().owner !== owner) return;
        set({
          loaded: true,
          error: err instanceof Error ? err.message : 'Your address book could not be loaded.',
        });
      }
    })();
    const emergencyHydration = (async () => {
      try {
        const stored = await get().emergencyStorage.load(owner);
        if (get().owner === owner) {
          set({
            emergencyBook: stored ?? emptyEmergencyContactBook(),
            emergencyLoaded: true,
          });
        }
      } catch (err) {
        if (get().owner !== owner) return;
        set({
          emergencyLoaded: true,
          emergencyError:
            err instanceof Error
              ? err.message
              : 'Your emergency contacts could not be decrypted.',
        });
      }
    })();
    set({ hydration, emergencyHydration });
    return Promise.all([hydration, emergencyHydration]).then(() => undefined);
  },

  commit: async (change) => {
    const owner = get().owner;
    if (!owner) throw new Error('Connect your wallet to manage trusted contacts.');
    await get().hydration;
    if (get().owner !== owner) throw new Error('The connected wallet changed. Try again.');
    if (get().error) {
      throw new Error('Your saved address book could not be read, so changes are disabled.');
    }
    const next = change(get().book);
    set({ book: next });
    await get().storage.save(owner, next);
    return next;
  },

  commitEmergency: async (change) => {
    const owner = get().owner;
    if (!owner) throw new Error('Connect your wallet to manage emergency contacts.');
    await get().emergencyHydration;
    if (get().owner !== owner) throw new Error('The connected wallet changed. Try again.');
    if (get().emergencyError) {
      throw new Error('Your saved emergency contacts could not be read, so changes are disabled.');
    }
    const next = change(get().emergencyBook);
    set({ emergencyBook: next });
    await get().emergencyStorage.save(owner, next);
    return next;
  },

  addEmergencyContact: async (input, now = new Date().toISOString()) => {
    const validationError = validateEmergencyContactInput(input);
    if (validationError) throw new Error(validationError);

    const normalizedPhone = normalizePhoneNumber(input.phone);
    const stellarAddress = input.stellarAddress?.trim();
    let created: EmergencyContact | undefined;

    await get().commitEmergency((book) => {
      if (book.contacts.length >= MAX_EMERGENCY_CONTACTS) {
        throw new Error(`You can store at most ${MAX_EMERGENCY_CONTACTS} emergency contacts.`);
      }
      const duplicate = book.contacts.find((c) => c.phone === normalizedPhone);
      if (duplicate) {
        throw new Error(`This phone number is already saved for “${duplicate.name}”.`);
      }

      const contact: EmergencyContact = {
        id: crypto.randomUUID(),
        name: input.name.trim(),
        relationship: input.relationship.trim(),
        phone: normalizedPhone,
        ...(stellarAddress ? { stellarAddress } : {}),
        notifyOnBreakGlass: {
          sms: input.notifyOnBreakGlass?.sms ?? true,
          push: input.notifyOnBreakGlass?.push ?? true,
        },
        priority: input.priority ?? book.contacts.length + 1,
        createdAt: now,
        updatedAt: now,
      };
      const contacts = normalizePriorities([...book.contacts, contact], contact.id);
      created = contacts.find((c) => c.id === contact.id) ?? contact;
      return { ...book, updatedAt: now, contacts };
    });

    return created!;
  },

  updateEmergencyContact: async (id, input, now = new Date().toISOString()) => {
    const validationError = validateEmergencyContactInput(input);
    if (validationError) throw new Error(validationError);

    const normalizedPhone = normalizePhoneNumber(input.phone);
    const stellarAddress = input.stellarAddress?.trim();

    return get().commitEmergency((book) => {
      const existing = book.contacts.find((c) => c.id === id);
      if (!existing) throw new Error('That emergency contact no longer exists.');
      const duplicate = book.contacts.find((c) => c.id !== id && c.phone === normalizedPhone);
      if (duplicate) {
        throw new Error(`This phone number is already saved for “${duplicate.name}”.`);
      }

      const updated: EmergencyContact = {
        id: existing.id,
        name: input.name.trim(),
        relationship: input.relationship.trim(),
        phone: normalizedPhone,
        ...(stellarAddress ? { stellarAddress } : {}),
        notifyOnBreakGlass: {
          sms: input.notifyOnBreakGlass?.sms ?? existing.notifyOnBreakGlass.sms,
          push: input.notifyOnBreakGlass?.push ?? existing.notifyOnBreakGlass.push,
        },
        priority: input.priority ?? existing.priority,
        createdAt: existing.createdAt,
        updatedAt: now,
      };
      const contacts = normalizePriorities(
        book.contacts.map((c) => (c.id === id ? updated : c)),
        id,
      );
      return { ...book, updatedAt: now, contacts };
    });
  },

  removeEmergencyContact: (id, now = new Date().toISOString()) =>
    get().commitEmergency((book) => ({
      ...book,
      updatedAt: now,
      contacts: normalizePriorities(book.contacts.filter((c) => c.id !== id)),
    })),

  setBreakGlassAlertPolicy: (policy, now = new Date().toISOString()) =>
    get().commitEmergency((book) => ({
      ...book,
      updatedAt: now,
      breakGlassPolicy: {
        ...book.breakGlassPolicy,
        ...policy,
      },
    })),

  getBreakGlassAlertTargets: (event) => buildBreakGlassAlertTargets(get().emergencyBook, event),

  discardStored: () => {
    const { owner, storage } = get();
    if (owner) storage.clear(owner);
    set({ book: emptyAddressBook(), loaded: true, error: null });
  },

  discardEmergencyStored: () => {
    const { owner, emergencyStorage } = get();
    if (owner) emergencyStorage.clear(owner);
    set({
      emergencyBook: emptyEmergencyContactBook(),
      emergencyLoaded: true,
      emergencyError: null,
    });
  },

  reset: () =>
    set({
      owner: null,
      book: emptyAddressBook(),
      loaded: false,
      error: null,
      hydration: null,
      emergencyBook: emptyEmergencyContactBook(),
      emergencyLoaded: false,
      emergencyError: null,
      emergencyHydration: null,
    }),
}));
