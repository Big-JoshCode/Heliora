import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import NewRecordForm from '@/components/doctor/NewRecordForm';
import { createRecord } from '@/services/api.service';
import { useWalletStore } from '@/store/useWalletStore';

jest.mock('@/services/api.service', () => ({
  createRecord: jest.fn(),
  fetchRecords: jest.fn().mockResolvedValue([]),
}));

jest.mock('@/lib/clinicalOutbox', () => ({
  enqueueClinicalRecord: jest.fn(),
  listClinicalOutbox: jest.fn().mockResolvedValue([]),
  removeClinicalOutboxItem: jest.fn(),
  setClinicalOutboxStatus: jest.fn(),
}));

describe('NewRecordForm severe patient allergy warning & override validation (#314)', () => {
  let queryClient: QueryClient;

  beforeEach(() => {
    jest.clearAllMocks();
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    useWalletStore.setState({ publicKey: 'GDOCTOR', role: 'DOCTOR' });
    (createRecord as jest.Mock).mockResolvedValue({ id: 'rec-1' });
  });

  afterEach(() => {
    queryClient.clear();
  });

  const renderForm = (allergies: string[] = ['Penicillin']) =>
    render(
      <QueryClientProvider client={queryClient}>
        <NewRecordForm
          patientAddress="GPATIENT"
          patientAllergies={allergies}
          onSuccess={jest.fn()}
        />
      </QueryClientProvider>,
    );

  it('displays a persistent red banner for severe allergy matches and blocks submission without Override Reason', async () => {
    renderForm(['Penicillin']);

    fireEvent.change(screen.getByPlaceholderText(/Acute Bacterial Sinusitis/i), {
      target: { value: 'Acute Pharyngitis' },
    });
    fireEvent.change(screen.getByPlaceholderText(/e\.g\. Amoxicillin 500mg TID/i), {
      target: { value: 'Amoxicillin 500mg PO TID' },
    });

    const banner = await screen.findByTestId('allergy-warning-banner');
    expect(banner).toBeInTheDocument();
    expect(banner).toHaveAttribute('role', 'alert');
    expect(banner.className).toMatch(/bg-red-50/);
    expect(banner).toHaveTextContent(/SEVERE PATIENT ALLERGY WARNING/i);
    // Persistent banner must not have a dismiss/close button
    expect(screen.queryByRole('button', { name: /dismiss|close warning/i })).not.toBeInTheDocument();

    const submitButton = screen.getByRole('button', { name: /submit with clinical override/i });
    expect(submitButton).toBeDisabled();

    // Entering an override reason that is too short keeps submission blocked with validation message
    const overrideInput = screen.getByLabelText(/override reason/i);
    fireEvent.change(overrideInput, { target: { value: 'too short' } });
    expect(screen.getByText(/must be at least 10 characters/i)).toBeInTheDocument();
    expect(submitButton).toBeDisabled();

    // Checking risk acknowledgement alone without valid override reason still keeps submit disabled
    const riskCheckbox = screen.getByRole('checkbox');
    fireEvent.click(riskCheckbox);
    expect(submitButton).toBeDisabled();

    // Providing a valid clinical override reason enables submission and submits overrideRationale
    fireEvent.change(overrideInput, {
      target: { value: 'Negative penicillin skin test confirmed by allergist; patient monitored.' },
    });
    expect(submitButton).not.toBeDisabled();

    fireEvent.click(submitButton);

    await waitFor(() => {
      expect(createRecord).toHaveBeenCalledWith(
        expect.objectContaining({
          prescription: 'Amoxicillin 500mg PO TID',
          overrideRationale:
            'Negative penicillin skin test confirmed by allergist; patient monitored.',
        }),
      );
    });
  });

  it('flags direct patient allergies outside predefined drug classes', async () => {
    renderForm(['Vancomycin']);

    fireEvent.change(screen.getByPlaceholderText(/e\.g\. Amoxicillin 500mg TID/i), {
      target: { value: 'Vancomycin 1000mg IV q12h' },
    });

    const banner = await screen.findByTestId('allergy-warning-banner');
    expect(banner).toHaveTextContent(/Direct Patient Allergy Contraindication/i);
  });

  it('blocks immediate form submission before the 200ms check debounce finishes', async () => {
    renderForm(['Penicillin']);

    fireEvent.change(screen.getByPlaceholderText(/Acute Bacterial Sinusitis/i), {
      target: { value: 'Acute Pharyngitis' },
    });
    fireEvent.change(screen.getByPlaceholderText(/e\.g\. Amoxicillin 500mg TID/i), {
      target: { value: 'Amoxicillin 500mg PO TID' },
    });

    // Submit immediately before the 200ms debounce timer fires
    fireEvent.click(screen.getByRole('button', { name: /^submit record$/i }));

    const banner = await screen.findByTestId('allergy-warning-banner');
    expect(banner).toBeInTheDocument();
    expect(createRecord).not.toHaveBeenCalled();
  });

  it('does not show an allergy warning banner for non-conflicting prescriptions', async () => {
    renderForm(['Penicillin']);

    fireEvent.change(screen.getByPlaceholderText(/e\.g\. Amoxicillin 500mg TID/i), {
      target: { value: 'Metformin 500mg once a day' },
    });

    await waitFor(() => {
      expect(screen.queryByTestId('allergy-warning-banner')).not.toBeInTheDocument();
    });
    expect(screen.getByRole('button', { name: /^submit record$/i })).not.toBeDisabled();
  });
});
