import {
  getClinicalSyncPolicy,
  listClinicalResolutionAudit,
  resolveClinicalConflict,
  setClinicalSyncPolicy,
  type ClinicalSyncPolicy,
} from '@/lib/clinicalOutbox';
import type { NewRecordPayload } from '@/types';

const server: NewRecordPayload = {
  patientAddress: 'GPATIENT',
  diagnosis: 'Server diagnosis',
  notes: 'Server clinical note',
};
const client: NewRecordPayload = {
  patientAddress: 'GPATIENT',
  diagnosis: 'Client diagnosis',
  notes: 'Client clinical note',
};

describe('clinical sync conflict policies', () => {
  beforeEach(() => localStorage.clear());

  it('defaults to manual merge and persists policy per clinician', async () => {
    await expect(getClinicalSyncPolicy('GDOCTOR')).resolves.toBe('manual_merge');
    await setClinicalSyncPolicy('GDOCTOR', 'client_wins');
    await expect(getClinicalSyncPolicy('GDOCTOR')).resolves.toBe('client_wins');
    await expect(getClinicalSyncPolicy('GANOTHER')).resolves.toBe('manual_merge');
  });

  it('uses the saved policy when resolving an encounter conflict', async () => {
    await setClinicalSyncPolicy('GDOCTOR', 'server_wins');
    const resolution = await resolveClinicalConflict('GDOCTOR', server, client);
    expect(resolution).toMatchObject({
      payload: server,
      policy: 'server_wins',
      discardedClinicalNotes: true,
    });
    await expect(listClinicalResolutionAudit('GDOCTOR')).resolves.toHaveLength(1);
  });

  it.each([
    ['server_wins', server, true],
    ['client_wins', client, true],
    ['manual_merge', null, false],
  ] as [ClinicalSyncPolicy, NewRecordPayload | null, boolean][])(
    'resolves using %s and records whether notes were discarded',
    async (policy, expectedPayload, notesDiscarded) => {
      const resolution = await resolveClinicalConflict('GDOCTOR', server, client, policy);
      expect(resolution.payload).toEqual(expectedPayload);
      expect(resolution.discardedClinicalNotes).toBe(notesDiscarded);

      const audit = await listClinicalResolutionAudit('GDOCTOR');
      if (policy === 'manual_merge') {
        expect(audit).toHaveLength(0);
      } else {
        expect(audit).toHaveLength(1);
        expect(audit[0]).toMatchObject({
          policy,
          discardedClinicalNotes: true,
        });
        expect(JSON.stringify(audit[0])).not.toContain('clinical note');
      }
    },
  );

  it('does not warn when the incoming clinical notes match the selected copy', async () => {
    await resolveClinicalConflict(
      'GDOCTOR',
      server,
      { ...client, notes: server.notes },
      'server_wins',
    );
    const audit = await listClinicalResolutionAudit('GDOCTOR');
    expect(audit[0]?.discardedClinicalNotes).toBe(false);
  });

  it('rejects invalid saved policies instead of silently choosing a default', async () => {
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode('GDOCTOR'));
    const ownerHash = Array.from(new Uint8Array(digest), (byte) =>
      byte.toString(16).padStart(2, '0'),
    ).join('');
    localStorage.setItem(`heliora-clinical-sync:${ownerHash}:policy`, 'unknown');
    await expect(getClinicalSyncPolicy('GDOCTOR')).rejects.toThrow('Saved clinical sync policy is invalid');
  });
});
