import React from 'react';
import { act, fireEvent, render, renderHook, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { useDictation } from '@/hooks/useDictation';
import NewRecordForm from '@/components/doctor/NewRecordForm';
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

class MockSpeechRecognition {
  static latest: MockSpeechRecognition | null = null;
  lang = '';
  continuous = false;
  interimResults = false;
  grammars: unknown;
  onresult: ((e: { resultIndex: number; results: ArrayLike<{ isFinal: boolean; 0: { transcript: string } }> }) => void) | null = null;
  onerror: ((e: { error: string }) => void) | null = null;
  onend: (() => void) | null = null;
  start = jest.fn();
  stop = jest.fn();

  constructor() {
    MockSpeechRecognition.latest = this;
  }
}

describe('useDictation hook (#311)', () => {
  beforeEach(() => {
    MockSpeechRecognition.latest = null;
    (window as unknown as Record<string, unknown>).SpeechRecognition = MockSpeechRecognition;
  });

  afterEach(() => {
    delete (window as unknown as Record<string, unknown>).SpeechRecognition;
    jest.clearAllMocks();
  });

  it('auto-restarts SpeechRecognition on silence pauses while listening, and stops when paused/stopped', () => {
    const onText = jest.fn();
    const { result } = renderHook(() => useDictation(onText));

    expect(result.current.supported).toBe(true);
    const rec = MockSpeechRecognition.latest!;
    expect(rec.continuous).toBe(true);
    expect(rec.interimResults).toBe(true);

    act(() => result.current.start());
    expect(result.current.status).toBe('listening');
    expect(rec.start).toHaveBeenCalledTimes(1);

    // Simulate browser ending session after a pause
    act(() => rec.onend?.());
    expect(rec.start).toHaveBeenCalledTimes(2);
    expect(result.current.status).toBe('listening');

    // Pausing stops recognition and prevents auto-restart
    act(() => result.current.pause());
    expect(result.current.status).toBe('paused');
    expect(rec.stop).toHaveBeenCalledTimes(1);

    act(() => rec.onend?.());
    expect(rec.start).toHaveBeenCalledTimes(2);
  });

  it('parses punctuation commands from final results and exposes interim transcripts', () => {
    const onText = jest.fn();
    const { result } = renderHook(() => useDictation(onText));
    const rec = MockSpeechRecognition.latest!;

    act(() => result.current.start());

    act(() => {
      rec.onresult?.({
        resultIndex: 0,
        results: [{ isFinal: false, 0: { transcript: 'patient reports cough' } }],
      });
    });
    expect(result.current.interim).toBe('patient reports cough');

    act(() => {
      rec.onresult?.({
        resultIndex: 0,
        results: [
          {
            isFinal: true,
            0: { transcript: 'patient reports cough period new paragraph plan follow up period' },
          },
        ],
      });
    });

    expect(onText).toHaveBeenCalledWith('Patient reports cough.\n\nPlan follow up.');
    expect(result.current.interim).toBe('');
  });

  it('stops auto-restart and surfaces a permission error on fatal microphone errors', () => {
    const onText = jest.fn();
    const { result } = renderHook(() => useDictation(onText));
    const rec = MockSpeechRecognition.latest!;

    act(() => result.current.start());
    act(() => rec.onerror?.({ error: 'not-allowed' }));

    expect(result.current.status).toBe('idle');
    expect(result.current.error).toMatch(/permission denied/i);

    act(() => rec.onend?.());
    expect(rec.start).toHaveBeenCalledTimes(1);
  });
});

describe('NewRecordForm voice dictation & live waveform indicator (#311)', () => {
  let queryClient: QueryClient;

  beforeEach(() => {
    MockSpeechRecognition.latest = null;
    (window as unknown as Record<string, unknown>).SpeechRecognition = MockSpeechRecognition;
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    useWalletStore.setState({ publicKey: 'GDOCTOR', role: 'DOCTOR' });
  });

  afterEach(() => {
    delete (window as unknown as Record<string, unknown>).SpeechRecognition;
    queryClient.clear();
  });

  it('renders live microphone waveform indicator while listening and appends dictated clinical notes', () => {
    render(
      <QueryClientProvider client={queryClient}>
        <NewRecordForm patientAddress="GPATIENT" onSuccess={jest.fn()} />
      </QueryClientProvider>,
    );

    const dictateBtn = screen.getByRole('button', { name: /dictate/i });
    fireEvent.click(dictateBtn);

    const waveform = screen.getByTestId('dictation-waveform');
    expect(waveform).toBeInTheDocument();
    expect(screen.getAllByTestId('waveform-bar').length).toBeGreaterThanOrEqual(5);

    const rec = MockSpeechRecognition.latest!;
    act(() => {
      rec.onresult?.({
        resultIndex: 0,
        results: [
          {
            isFinal: true,
            0: { transcript: 'lungs clear period new paragraph follow up in two weeks period' },
          },
        ],
      });
    });

    const notesTextarea = screen.getByPlaceholderText(/Additional clinical observations/i) as HTMLTextAreaElement;
    expect(notesTextarea.value).toBe('Lungs clear.\n\nFollow up in two weeks.');

    fireEvent.click(screen.getByRole('button', { name: /stop dictation/i }));
    expect(screen.queryByTestId('dictation-waveform')).not.toBeInTheDocument();
  });
});
