import React from 'react';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { Keypair } from '@stellar/stellar-sdk';
import HospitalStaffTable, {
  classifyStaffIdentifier,
  getLicenseExpiryStatus,
  parseBatchInviteInput,
} from '@/components/hospital/HospitalStaffTable';
import {
  bulkInviteStaff,
  revokeStaffAffiliation,
  type HospitalStaffMember,
} from '@/services/api.service';

jest.mock('@/services/api.service', () => ({
  bulkInviteStaff: jest.fn(),
  revokeStaffAffiliation: jest.fn(),
}));

const mockBulkInviteStaff = bulkInviteStaff as jest.MockedFunction<typeof bulkInviteStaff>;
const mockRevokeStaffAffiliation = revokeStaffAffiliation as jest.MockedFunction<
  typeof revokeStaffAffiliation
>;

const VALID_STELLAR_KEY_1 = Keypair.random().publicKey();
const VALID_STELLAR_KEY_2 = Keypair.random().publicKey();
const HOSPITAL_ADDRESS = Keypair.random().publicKey();

describe('HospitalStaffTable helpers & validation (#327)', () => {
  it('classifies valid emails and valid SEP-23 Stellar Ed25519 public keys, rejecting bad checksums', () => {
    expect(classifyStaffIdentifier('Dr.Jane@Hospital.org')).toEqual({
      identifierType: 'email',
      normalized: 'dr.jane@hospital.org',
    });

    expect(classifyStaffIdentifier(VALID_STELLAR_KEY_1)).toEqual({
      identifierType: 'stellar_key',
      normalized: VALID_STELLAR_KEY_1,
    });

    // Mutate last character to break CRC16-XMODEM checksum
    const badChecksumKey =
      VALID_STELLAR_KEY_1.slice(0, -1) + (VALID_STELLAR_KEY_1.endsWith('A') ? 'B' : 'A');
    expect(classifyStaffIdentifier(badChecksumKey)).toBeNull();
    expect(classifyStaffIdentifier('not-an-email')).toBeNull();

    // Secret seed (S...) must be rejected with an explicit security warning
    const secretSeed = Keypair.random().secret();
    expect(classifyStaffIdentifier(secretSeed)).toBeNull();
    const secretBatch = parseBatchInviteInput(secretSeed, 'DOCTOR', 'Cardiology');
    expect(secretBatch.valid).toHaveLength(0);
    expect(secretBatch.invalid[0]!.reason).toMatch(/Secret seed/i);
  });

  it('parses and deduplicates mixed email and Stellar key batch input', () => {
    const raw = `
      alice@clinic.org,
      ${VALID_STELLAR_KEY_1};
      ALICE@clinic.org
      bad-entry
    `;
    const result = parseBatchInviteInput(raw, 'NURSE', 'Pediatrics');

    expect(result.valid).toEqual([
      {
        identifier: 'alice@clinic.org',
        identifierType: 'email',
        role: 'NURSE',
        department: 'Pediatrics',
      },
      {
        identifier: VALID_STELLAR_KEY_1,
        identifierType: 'stellar_key',
        role: 'NURSE',
        department: 'Pediatrics',
      },
    ]);
    expect(result.invalid).toHaveLength(1);
    expect(result.invalid[0]!.identifier).toBe('bad-entry');
  });

  it('classifies license expiry into valid, expiring_soon, expired, and unknown', () => {
    const ref = new Date('2026-06-01T00:00:00.000Z');
    expect(getLicenseExpiryStatus('2026-05-01T00:00:00.000Z', ref).status).toBe('expired');
    expect(getLicenseExpiryStatus('2026-06-15T00:00:00.000Z', ref).status).toBe('expiring_soon');
    expect(getLicenseExpiryStatus('2027-01-01T00:00:00.000Z', ref).status).toBe('valid');
    expect(getLicenseExpiryStatus(undefined, ref).status).toBe('unknown');
  });
});

describe('HospitalStaffTable component (#327)', () => {
  const referenceDate = new Date('2026-06-01T00:00:00.000Z');
  const initialStaff: HospitalStaffMember[] = [
    {
      id: 'st-1',
      name: 'Dr. Grace Hopper',
      role: 'DOCTOR',
      specialty: 'Cardiology',
      department: 'Cardiology',
      address: VALID_STELLAR_KEY_1,
      email: 'grace@heliora.org',
      status: 'active',
      joinDate: '2025-01-10',
      licenseExpiry: '2027-08-01T00:00:00.000Z',
    },
    {
      id: 'st-2',
      name: 'Nurse Clara Barton',
      role: 'NURSE',
      department: 'Emergency',
      address: VALID_STELLAR_KEY_2,
      status: 'active',
      joinDate: '2025-03-14',
      licenseExpiry: '2026-06-12T00:00:00.000Z',
    },
    {
      id: 'st-3',
      name: 'Alex Admin',
      role: 'ADMIN',
      department: 'Operations',
      address: '',
      email: 'alex@heliora.org',
      status: 'inactive',
      joinDate: '2024-11-01',
      licenseExpiry: '2026-04-01T00:00:00.000Z',
    },
  ];

  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('renders role badges, license expiry indicators, and filters by search, role, and expiry', () => {
    render(
      <HospitalStaffTable
        hospitalAddress={HOSPITAL_ADDRESS}
        staff={initialStaff}
        referenceDate={referenceDate}
      />,
    );

    expect(screen.getByText('Dr. Grace Hopper')).toBeInTheDocument();
    expect(screen.getByText('Nurse Clara Barton')).toBeInTheDocument();
    expect(screen.getByText(/Expires in 11d/i)).toBeInTheDocument();
    expect(screen.getByText(/Expired \(/i)).toBeInTheDocument();

    // Role filter
    fireEvent.change(screen.getByLabelText('Filter by role'), { target: { value: 'NURSE' } });
    expect(screen.getByText('Nurse Clara Barton')).toBeInTheDocument();
    expect(screen.queryByText('Dr. Grace Hopper')).not.toBeInTheDocument();

    // Reset role and filter by expired license
    fireEvent.change(screen.getByLabelText('Filter by role'), { target: { value: 'ALL' } });
    fireEvent.change(screen.getByLabelText('Filter by status or license'), {
      target: { value: 'expired' },
    });
    expect(screen.getByText('Alex Admin')).toBeInTheDocument();
    expect(screen.queryByText('Dr. Grace Hopper')).not.toBeInTheDocument();

    // Search filter
    fireEvent.change(screen.getByLabelText('Filter by status or license'), {
      target: { value: 'ALL' },
    });
    fireEvent.change(screen.getByLabelText('Search staff'), { target: { value: 'cardiology' } });
    expect(screen.getByText('Dr. Grace Hopper')).toBeInTheDocument();
    expect(screen.queryByText('Nurse Clara Barton')).not.toBeInTheDocument();
  });

  it('submits batch invites by email and Stellar key', async () => {
    const inviteKey = Keypair.random().publicKey();
    mockBulkInviteStaff.mockResolvedValue({ invited: 2, failed: 0 });

    render(
      <HospitalStaffTable
        hospitalAddress={HOSPITAL_ADDRESS}
        staff={initialStaff}
        referenceDate={referenceDate}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /Batch Invite Staff/i }));
    fireEvent.change(screen.getByLabelText('Role to Provision'), { target: { value: 'DOCTOR' } });
    fireEvent.change(screen.getByLabelText('Department'), { target: { value: 'Neurology' } });
    fireEvent.change(screen.getByLabelText(/Emails or Stellar Public Keys/i), {
      target: { value: `newdoc@hospital.org\n${inviteKey}` },
    });

    fireEvent.click(screen.getByRole('button', { name: /Send 2 Invites/i }));

    await waitFor(() =>
      expect(mockBulkInviteStaff).toHaveBeenCalledWith(HOSPITAL_ADDRESS, [
        {
          identifier: 'newdoc@hospital.org',
          identifierType: 'email',
          role: 'DOCTOR',
          department: 'Neurology',
        },
        {
          identifier: inviteKey,
          identifierType: 'stellar_key',
          role: 'DOCTOR',
          department: 'Neurology',
        },
      ]),
    );

    expect(await screen.findByText(/Provisioned 2 staff invitations/i)).toBeInTheDocument();
  });

  it('revokes hospital affiliation in one click and removes the staff row', async () => {
    mockRevokeStaffAffiliation.mockResolvedValue({
      staffId: 'st-2',
      revoked: true,
      revokedAt: '2026-06-01T12:00:00.000Z',
    });

    render(
      <HospitalStaffTable
        hospitalAddress={HOSPITAL_ADDRESS}
        staff={initialStaff}
        referenceDate={referenceDate}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /Revoke affiliation for Nurse Clara Barton/i }));

    await waitFor(() =>
      expect(mockRevokeStaffAffiliation).toHaveBeenCalledWith(HOSPITAL_ADDRESS, 'st-2'),
    );

    await waitFor(() => {
      expect(screen.queryByText('Nurse Clara Barton')).not.toBeInTheDocument();
    });
    expect(screen.getByText(/Revoked hospital affiliation for Nurse Clara Barton/i)).toBeInTheDocument();
  });
});
