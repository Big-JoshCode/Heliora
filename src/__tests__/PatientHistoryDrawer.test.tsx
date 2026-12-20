import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import PatientHistoryDrawer from '@/components/doctor/PatientHistoryDrawer';

jest.mock('@/services/api.service', () => ({
  fetchRecords: jest.fn().mockResolvedValue([{ id: 'lab-1', date: '2026-01-01', doctorName: 'Dr A', diagnosis: 'CBC', classification: 'lab', notes: 'Normal', prescription: 'Medication 10mg', patientAddress: 'GP' }]),
  fetchAppointments: jest.fn().mockResolvedValue([]),
  fetchEncounterNote: jest.fn(),
}));

it('exposes a labelled dialog, copies prescriptions, and closes with Escape', async () => {
  const close = jest.fn();
  Object.assign(navigator, { clipboard: { writeText: jest.fn().mockResolvedValue(undefined) } });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<QueryClientProvider client={client}><PatientHistoryDrawer patientAddress="GP" onClose={close} /></QueryClientProvider>);
  expect(screen.getByRole('dialog', { name: 'Clinical history' })).toBeInTheDocument();
  expect(await screen.findByText('CBC')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: /copy prescription/i }));
  expect(navigator.clipboard.writeText).toHaveBeenCalledWith('Medication 10mg');
  fireEvent.keyDown(window, { key: 'Escape' });
  expect(close).toHaveBeenCalled();
});
