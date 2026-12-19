import React from 'react';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import SoapTemplateSelector, {
  DEFAULT_SOAP_TEMPLATES,
  extractTemplatePlaceholders,
  interpolateSoapTemplate,
  type SoapTemplate,
} from '@/components/doctor/SoapTemplateSelector';
import NewRecordForm from '@/components/doctor/NewRecordForm';
import { createEncryptedLocalStore, createMemoryKeyProvider } from '@/lib/encryptedLocalStore';
import { useWalletStore } from '@/store/useWalletStore';
import { fetchRecords } from '@/services/api.service';

jest.mock('@/services/api.service', () => ({
  createRecord: jest.fn(),
  fetchRecords: jest.fn(),
}));

jest.mock('@/lib/clinicalOutbox', () => ({
  enqueueClinicalRecord: jest.fn(),
  listClinicalOutbox: jest.fn().mockResolvedValue([]),
  removeClinicalOutboxItem: jest.fn(),
  setClinicalOutboxStatus: jest.fn(),
}));

function createInMemoryStorage(): Storage {
  const backing = new Map<string, string>();
  return {
    get length() {
      return backing.size;
    },
    clear: () => backing.clear(),
    getItem: (k: string) => backing.get(k) ?? null,
    key: (i: number) => Array.from(backing.keys())[i] ?? null,
    removeItem: (k: string) => {
      backing.delete(k);
    },
    setItem: (k: string, v: string) => {
      backing.set(k, v);
    },
  };
}

describe('SOAP template interpolation & placeholder extraction (#317)', () => {
  const sampleTemplate: SoapTemplate = {
    id: 'tpl-1',
    name: 'Pediatric Check',
    category: 'Pediatrics',
    sections: {
      subjective: '{{patient_age}}-year-old patient {{patient_name}} presents for {{diagnosis}}.',
      objective: 'Vitals stable for age {{patient_age}}.',
      assessment: 'Primary impression: {{diagnosis}}.',
      plan: 'Follow up on {{follow_up_window}}.',
    },
  };

  it('extracts unique placeholders in encounter order', () => {
    expect(extractTemplatePlaceholders(sampleTemplate)).toEqual([
      'patient_age',
      'patient_name',
      'diagnosis',
      'follow_up_window',
    ]);
  });

  it('interpolates provided placeholder variables and preserves unresolved tokens', () => {
    const rendered = interpolateSoapTemplate(sampleTemplate, {
      patient_age: 42,
      patient_name: 'Jane Doe',
      diagnosis: 'Essential Hypertension',
    });

    expect(rendered).toContain('## Subjective\n42-year-old patient Jane Doe presents for Essential Hypertension.');
    expect(rendered).toContain('## Objective\nVitals stable for age 42.');
    expect(rendered).toContain('## Assessment\nPrimary impression: Essential Hypertension.');
    expect(rendered).toContain('## Plan\nFollow up on {{follow_up_window}}.');
  });
});

describe('SoapTemplateSelector component (#317)', () => {
  it('inserts pre-filled SOAP text with {{patient_age}} variable from dropdown selection', () => {
    const storage = createInMemoryStorage();
    const encryptedStore = createEncryptedLocalStore<SoapTemplate[]>({
      namespace: 'heliora-soap-templates-test',
      keyProvider: createMemoryKeyProvider(),
      storage: () => storage,
    });
    const onInsert = jest.fn();

    render(
      <SoapTemplateSelector
        onInsert={onInsert}
        ownerKey="GDOCTOR_TEST_1"
        store={encryptedStore}
        variables={{ patient_age: 34, diagnosis: 'Hypertension' }}
      />,
    );

    const select = screen.getByLabelText('SOAP note templates');
    fireEvent.change(select, { target: { value: DEFAULT_SOAP_TEMPLATES[0]!.id } });

    expect(onInsert).toHaveBeenCalledTimes(1);
    const [insertedText] = onInsert.mock.calls[0] as [string, SoapTemplate];
    expect(insertedText).toContain('34-year-old patient');
    expect(insertedText).toContain('Hypertension');
    expect(insertedText).toContain('## Subjective');
    expect(insertedText).toContain('## Plan');
  });

  it('prompts for missing {{patient_age}} placeholder and substitutes user input on insert', () => {
    const storage = createInMemoryStorage();
    const encryptedStore = createEncryptedLocalStore<SoapTemplate[]>({
      namespace: 'heliora-soap-templates-test-2',
      keyProvider: createMemoryKeyProvider(),
      storage: () => storage,
    });
    const onInsert = jest.fn();

    render(
      <SoapTemplateSelector
        onInsert={onInsert}
        ownerKey="GDOCTOR_TEST_2"
        store={encryptedStore}
        variables={{ diagnosis: 'Migraine' }}
      />,
    );

    fireEvent.change(screen.getByLabelText('SOAP note templates'), {
      target: { value: DEFAULT_SOAP_TEMPLATES[0]!.id },
    });

    // Not auto-inserted because patient_age is missing
    expect(onInsert).not.toHaveBeenCalled();

    fireEvent.change(screen.getByLabelText('Placeholder patient_age'), {
      target: { value: '58' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Insert SOAP' }));

    expect(onInsert).toHaveBeenCalledTimes(1);
    expect(onInsert.mock.calls[0]![0]).toContain('58-year-old patient');
  });

  it('persists custom personal templates encrypted in local storage and reloads them', async () => {
    const storage = createInMemoryStorage();
    const keyProvider = createMemoryKeyProvider();
    const owner = 'GDOCTOR_ENC_OWNER';
    const encryptedStore = createEncryptedLocalStore<SoapTemplate[]>({
      namespace: 'heliora-soap-templates-enc',
      keyProvider,
      storage: () => storage,
    });

    const onInsert = jest.fn();
    const { unmount } = render(
      <SoapTemplateSelector
        onInsert={onInsert}
        ownerKey={owner}
        store={encryptedStore}
        variables={{ patient_age: 29 }}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /New Template/i }));
    fireEvent.change(screen.getByLabelText('Template name'), {
      target: { value: 'Asthma Review' },
    });
    fireEvent.change(screen.getByLabelText('Subjective section'), {
      target: { value: 'Age {{patient_age}} wheezing overnight.' },
    });
    fireEvent.change(screen.getByLabelText('Objective section'), {
      target: { value: 'PEF 450 L/min.' },
    });
    fireEvent.change(screen.getByLabelText('Assessment section'), {
      target: { value: 'Mild persistent asthma.' },
    });
    fireEvent.change(screen.getByLabelText('Plan section'), {
      target: { value: 'Continue ICS daily.' },
    });

    fireEvent.click(screen.getByRole('button', { name: 'Save Template' }));

    await waitFor(() => {
      expect(screen.getByRole('option', { name: /Asthma Review/i })).toBeInTheDocument();
    });

    // Verify ciphertext in underlying storage (plaintext must NOT appear raw)
    const rawStored = storage.getItem(`heliora-soap-templates-enc:${owner}`);
    expect(rawStored).not.toBeNull();
    expect(rawStored).not.toContain('Asthma Review');
    expect(rawStored).not.toContain('wheezing overnight');

    // Remount under a different clinician wallet — previous wallet's templates must NOT leak
    unmount();
    const { rerender } = render(
      <SoapTemplateSelector
        onInsert={onInsert}
        ownerKey={owner}
        store={encryptedStore}
        variables={{ patient_age: 29 }}
      />,
    );

    const reloadedOption = await screen.findByRole('option', { name: /Asthma Review/i });
    fireEvent.change(screen.getByLabelText('SOAP note templates'), {
      target: { value: (reloadedOption as HTMLOptionElement).value },
    });

    expect(onInsert).toHaveBeenCalledWith(
      expect.stringContaining('Age 29 wheezing overnight.'),
      expect.objectContaining({ name: 'Asthma Review', isCustom: true }),
    );

    rerender(
      <SoapTemplateSelector
        onInsert={onInsert}
        ownerKey="GDOCTOR_DIFFERENT_WALLET"
        store={encryptedStore}
        variables={{ patient_age: 29 }}
      />,
    );
    await waitFor(() => {
      expect(screen.queryByRole('option', { name: /Asthma Review/i })).not.toBeInTheDocument();
    });
  });

  it('wires SOAP template quick-insert into NewRecordForm clinical notes', async () => {
    (fetchRecords as jest.Mock).mockResolvedValue([]);
    useWalletStore.setState({ publicKey: 'GDOCTOR_FORM', role: 'DOCTOR' });
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    render(
      <QueryClientProvider client={queryClient}>
        <NewRecordForm patientAddress="GPATIENT1" patientAge={47} onSuccess={jest.fn()} />
      </QueryClientProvider>,
    );

    await waitFor(() => expect(fetchRecords).toHaveBeenCalledWith('GPATIENT1'));

    fireEvent.change(screen.getByPlaceholderText('e.g. Acute Bacterial Sinusitis, Hypertension'), {
      target: { value: 'Hypertension' },
    });

    fireEvent.change(screen.getByLabelText('SOAP note templates'), {
      target: { value: DEFAULT_SOAP_TEMPLATES[2]!.id },
    });

    const notesTextarea = screen.getByPlaceholderText(
      /Additional clinical observations/i,
    ) as HTMLTextAreaElement;
    expect(notesTextarea.value).toContain('47-year-old patient');
    expect(notesTextarea.value).toContain('Essential hypertension (Hypertension)');
    queryClient.clear();
  });
});
