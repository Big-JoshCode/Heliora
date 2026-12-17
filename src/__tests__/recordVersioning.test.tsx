import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { MedicalRecord } from '@/types';
import {
  createMemoryKeyProvider,
  createRecordVersionStore,
  verifyVersionChain,
} from '@/lib/encryptedLocalStore';
import RecordDetailDrawer from '@/components/records/RecordDetailDrawer';

jest.mock('@/components/records/RecordIpfsStatus', () => ({
  __esModule: true,
  default: () => <div data-testid="mock-ipfs-status" />,
}));

jest.mock('@/components/records/DicomViewer', () => ({
  __esModule: true,
  default: () => <div data-testid="mock-dicom-viewer" />,
}));

function createInMemoryStorage(): Storage {
  const store = new Map<string, string>();
  return {
    get length() {
      return store.size;
    },
    clear() {
      store.clear();
    },
    getItem(key: string) {
      return store.get(key) ?? null;
    },
    key(index: number) {
      return Array.from(store.keys())[index] ?? null;
    },
    removeItem(key: string) {
      store.delete(key);
    },
    setItem(key: string, value: string) {
      store.set(key, value);
    },
  };
}

const baseRecord: MedicalRecord = {
  id: 'rec-ver-101',
  date: '2026-04-01',
  doctorName: 'Dr. Priya Nair',
  diagnosis: 'Mild Asthma',
  prescription: 'Albuterol 90mcg PRN',
  notes: 'Patient reports occasional wheezing after exercise.',
  patientAddress: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF',
};

describe('Record Versioning & Amendment History (#290)', () => {
  it('assigns monotonic version numbers with linked parent CID pointers', async () => {
    const storage = createInMemoryStorage();
    const versionStore = createRecordVersionStore({
      namespace: 'test-versions',
      keyProvider: createMemoryKeyProvider(),
      storage: () => storage,
    });
    const owner = baseRecord.patientAddress;

    const v1 = await versionStore.initializeRecord(owner, baseRecord, owner);
    expect(v1.version).toBe(1);
    expect(v1.parentCid).toBeNull();
    expect(v1.cid).toMatch(/^bafk[0-9a-f]+$/);

    const v2 = await versionStore.appendAmendment(owner, baseRecord, {
      amendedField: 'notes',
      newValue: 'Patient reports occasional wheezing after exercise; spirometry FEV1 88%.',
      rationale: 'Added pulmonary function test spirometry values.',
    });
    expect(v2.version).toBe(2);
    expect(v2.parentCid).toBe(v1.cid);

    const v3 = await versionStore.appendAmendment(owner, baseRecord, {
      amendedField: 'prescription',
      newValue: 'Albuterol 90mcg PRN + Fluticasone 110mcg BID',
      rationale: 'Escalated to low-dose inhaled corticosteroid after follow-up.',
    });
    expect(v3.version).toBe(3);
    expect(v3.parentCid).toBe(v2.cid);

    const history = await versionStore.getHistory(owner, baseRecord.id);
    expect(history).toHaveLength(3);
    expect(verifyVersionChain(history)).toEqual({ valid: true, errors: [] });
  });

  it('rejects amendments with empty or whitespace-only rationale', async () => {
    const storage = createInMemoryStorage();
    const versionStore = createRecordVersionStore({
      namespace: 'test-versions-rationale',
      keyProvider: createMemoryKeyProvider(),
      storage: () => storage,
    });

    await expect(
      versionStore.appendAmendment(baseRecord.patientAddress, baseRecord, {
        amendedField: 'diagnosis',
        newValue: 'Moderate Persistent Asthma',
        rationale: '   ',
      }),
    ).rejects.toThrow(/rationale is required/i);
  });

  it('detects broken parent CID pointers and non-monotonic versions in verifyVersionChain', async () => {
    const storage = createInMemoryStorage();
    const versionStore = createRecordVersionStore({
      namespace: 'test-versions-tamper',
      keyProvider: createMemoryKeyProvider(),
      storage: () => storage,
    });

    const v1 = await versionStore.initializeRecord(baseRecord.patientAddress, baseRecord);
    const v2 = await versionStore.appendAmendment(baseRecord.patientAddress, baseRecord, {
      amendedField: 'notes',
      newValue: 'Updated notes after lab review.',
      rationale: 'Lab results received.',
    });

    const tampered = [v1, { ...v2, version: 5, parentCid: 'bafk0000000000000000000' }];
    const check = verifyVersionChain(tampered);
    expect(check.valid).toBe(false);
    expect(check.errors.length).toBeGreaterThanOrEqual(2);
  });

  it('enforces amendment rationale and renders side-by-side diff in RecordDetailDrawer', async () => {
    const storage = createInMemoryStorage();
    const versionStore = createRecordVersionStore({
      namespace: 'test-drawer-versions',
      keyProvider: createMemoryKeyProvider(),
      storage: () => storage,
    });

    render(
      <RecordDetailDrawer
        record={baseRecord}
        onClose={jest.fn()}
        versionStore={versionStore}
      />,
    );

    // Wait for v1 initialization
    await waitFor(() => {
      expect(screen.getByText('v1')).toBeInTheDocument();
    });

    // Open amendment form
    fireEvent.click(screen.getByRole('button', { name: /Issue Clinical Amendment/i }));

    // Attempt to submit without rationale -> shows validation alert
    fireEvent.change(screen.getByLabelText(/Amended Value/i), {
      target: { value: 'Patient reports resolved wheezing after controller therapy.' },
    });
    fireEvent.click(screen.getByRole('button', { name: /Commit Amended Version/i }));

    expect(await screen.findByRole('alert')).toHaveTextContent(/rationale is required/i);

    // Fill rationale and submit
    fireEvent.change(screen.getByLabelText(/Amendment Rationale/i), {
      target: { value: 'Follow-up pulmonary assessment showed complete symptom control.' },
    });
    fireEvent.click(screen.getByRole('button', { name: /Commit Amended Version/i }));

    // Should switch to Version History tab, show v2, and render side-by-side diff
    await waitFor(() => {
      expect(screen.getByText('Version 2')).toBeInTheDocument();
      expect(screen.getByTestId('side-by-side-diff-v2')).toBeInTheDocument();
    });

    const diffEl = screen.getByTestId('side-by-side-diff-v2');
    expect(diffEl).toHaveTextContent('Past Value (v1)');
    expect(diffEl).toHaveTextContent('Amended Value (v2)');
    expect(diffEl).toHaveTextContent('occasional');
    expect(diffEl).toHaveTextContent('resolved');
  });
});
