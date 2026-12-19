import React from 'react';
import { render, screen, fireEvent, act, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import DoctorSearch from '@/components/appointments/DoctorSearch';
import {
  fetchDoctors,
  serializeDoctorSearchParams,
  type DoctorSearchFilters,
} from '@/services/api.service';

jest.mock('@/services/api.service', () => {
  const actual = jest.requireActual('@/services/api.service');
  return {
    ...actual,
    fetchDoctors: jest.fn(),
  };
});

jest.mock('@/components/doctor/DoctorCard', () => ({
  __esModule: true,
  default: ({ doctor, onSelect }: { doctor: { id: string; name: string; specialty: string }; onSelect: (d: unknown) => void }) => (
    <button type="button" onClick={() => onSelect(doctor)}>
      {doctor.name} ({doctor.specialty})
    </button>
  ),
}));

const mockFetchDoctors = fetchDoctors as jest.MockedFunction<typeof fetchDoctors>;

describe('serializeDoctorSearchParams query serialization (#318)', () => {
  it('returns empty object when filters are omitted or all empty', () => {
    expect(serializeDoctorSearchParams()).toEqual({});
    expect(serializeDoctorSearchParams('')).toEqual({});
    expect(serializeDoctorSearchParams('All')).toEqual({});
    expect(serializeDoctorSearchParams({})).toEqual({});
    expect(serializeDoctorSearchParams({ specialty: '  ', languages: [] })).toEqual({});
  });

  it('supports legacy specialty string input', () => {
    expect(serializeDoctorSearchParams('Cardiology')).toEqual({ specialty: 'Cardiology' });
    expect(serializeDoctorSearchParams('  Pediatrics  ')).toEqual({ specialty: 'Pediatrics' });
  });

  it('serializes specialty, deduplicated sorted languages, and XLM/USD fee bounds', () => {
    const filters: DoctorSearchFilters = {
      specialty: 'Neurology',
      languages: ['Spanish', 'English', 'Spanish', '  Arabic '],
      maxFee: 120,
      currency: 'USD',
    };

    expect(serializeDoctorSearchParams(filters)).toEqual({
      specialty: 'Neurology',
      languages: 'Arabic,English,Spanish',
      maxFee: 120,
      currency: 'USD',
    });
  });

  it('defaults currency to XLM when maxFee is provided without currency and ignores negative/NaN fees', () => {
    expect(serializeDoctorSearchParams({ maxFee: 75 })).toEqual({
      maxFee: 75,
      currency: 'XLM',
    });
    expect(serializeDoctorSearchParams({ maxFee: 0, currency: 'XLM' })).toEqual({
      maxFee: 0,
      currency: 'XLM',
    });
    expect(serializeDoctorSearchParams({ maxFee: -10, currency: 'USD' })).toEqual({});
    expect(serializeDoctorSearchParams({ maxFee: Number.NaN })).toEqual({});
  });
});

describe('DoctorSearch component multi-criteria filters (#318)', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    jest.clearAllMocks();
    mockFetchDoctors.mockResolvedValue([
      { id: 'doc-1', name: 'Dr. Ada Lovelace', specialty: 'Cardiology', address: 'GDOC1' },
    ]);
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  const renderSearch = () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: 0 } },
    });
    return {
      queryClient,
      ...render(
        <QueryClientProvider client={queryClient}>
          <DoctorSearch onSelect={jest.fn()} />
        </QueryClientProvider>,
      ),
    };
  };

  it('debounces specialty, language checkboxes, and XLM/USD fee slider into a single query', async () => {
    const { queryClient } = renderSearch();

    // Initial unfiltered load
    await waitFor(() => expect(mockFetchDoctors).toHaveBeenCalledTimes(1));
    expect(mockFetchDoctors).toHaveBeenLastCalledWith({}, expect.any(AbortSignal));

    // Apply multiple filters in rapid succession
    fireEvent.change(screen.getByLabelText('Specialty'), { target: { value: 'Cardiology' } });
    fireEvent.click(screen.getByLabelText('Spanish'));
    fireEvent.click(screen.getByLabelText('English'));
    fireEvent.click(screen.getByRole('button', { name: 'USD' }));
    fireEvent.change(screen.getByLabelText('Maximum fee in USD'), { target: { value: '150' } });

    // Before debounce expires, no second query should fire
    act(() => {
      jest.advanceTimersByTime(200);
    });
    expect(mockFetchDoctors).toHaveBeenCalledTimes(1);

    // After 300ms debounce, exactly one combined query fires
    act(() => {
      jest.advanceTimersByTime(150);
    });

    await waitFor(() => expect(mockFetchDoctors).toHaveBeenCalledTimes(2));
    expect(mockFetchDoctors).toHaveBeenLastCalledWith(
      {
        specialty: 'Cardiology',
        languages: ['Spanish', 'English'],
        maxFee: 150,
        currency: 'USD',
      },
      expect.any(AbortSignal),
    );
    queryClient.clear();
  });

  it('clears all filters with the reset button and restores default unfiltered state', async () => {
    const { queryClient } = renderSearch();

    await waitFor(() => expect(mockFetchDoctors).toHaveBeenCalledTimes(1));

    const resetBtn = screen.getByRole('button', { name: /Clear filters/i });
    expect(resetBtn).toBeDisabled();

    fireEvent.change(screen.getByLabelText('Specialty'), { target: { value: 'Pediatrics' } });
    fireEvent.click(screen.getByLabelText('French'));
    fireEvent.change(screen.getByLabelText('Maximum fee in XLM'), { target: { value: '80' } });

    expect(resetBtn).toBeEnabled();

    act(() => {
      jest.advanceTimersByTime(350);
    });
    await waitFor(() => expect(mockFetchDoctors).toHaveBeenCalledTimes(2));

    fireEvent.click(resetBtn);

    expect((screen.getByLabelText('Specialty') as HTMLSelectElement).value).toBe('');
    expect(screen.getByLabelText('French')).not.toBeChecked();
    expect(screen.getByText('Any')).toBeInTheDocument();
    expect(resetBtn).toBeDisabled();
    queryClient.clear();
  });
});
