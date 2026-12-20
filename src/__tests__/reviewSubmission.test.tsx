import { act, fireEvent, render, screen } from '@testing-library/react';
import { ToastProvider } from '@/components/ui/Toast';
import PostVisitSurvey from '@/components/appointments/PostVisitSurvey';
import {
  flushReviewOutbox,
  submitReviewWithOutbox,
} from '@/services/appointmentMutations';
import {
  enqueueReviewReceipt,
  listQueuedReviewReceipts,
  removeQueuedReviewReceipt,
} from '@/lib/reviewOutbox';
import { submitAnonymousReview } from '@/services/api.service';
import type { Appointment } from '@/types';

jest.mock('@/services/api.service', () => ({
  cancelAppointmentWithPenalty: jest.fn(),
  rescheduleAppointment: jest.fn(),
  shareRecord: jest.fn(),
  submitAnonymousReview: jest.fn(),
}));

jest.mock('@/lib/reviewOutbox', () => ({
  enqueueReviewReceipt: jest.fn(),
  listQueuedReviewReceipts: jest.fn(),
  removeQueuedReviewReceipt: jest.fn(),
}));

jest.mock('@/lib/blindSignature', () => ({
  blindMessage: jest.fn().mockResolvedValue({
    blindedMessage: new Uint8Array([1]),
    blindingFactor: 'factor',
  }),
  buildReceipt: jest.fn().mockReturnValue({ receipt: true }),
  serializeReceipt: jest.fn().mockReturnValue('signed-receipt'),
  unblindSignature: jest.fn().mockReturnValue(new Uint8Array([2])),
  verifySignature: jest.fn().mockResolvedValue(true),
  generateSignerKeyPair: jest.fn().mockResolvedValue({
    publicKey: new Uint8Array([3]),
    signingKey: {},
  }),
  signBlinded: jest.fn().mockResolvedValue(new Uint8Array([4])),
}));

const mockSubmit = submitAnonymousReview as jest.MockedFunction<typeof submitAnonymousReview>;
const mockEnqueue = enqueueReviewReceipt as jest.MockedFunction<typeof enqueueReviewReceipt>;
const mockList = listQueuedReviewReceipts as jest.MockedFunction<
  typeof listQueuedReviewReceipts
>;
const mockRemove = removeQueuedReviewReceipt as jest.MockedFunction<
  typeof removeQueuedReviewReceipt
>;

const appointment: Appointment = {
  id: 'appt-1',
  doctorId: 'doctor-1',
  doctorName: 'Dr. Example',
  patientAddress: 'GPATIENT',
  datetime: '2026-12-01T10:00:00.000Z',
  type: 'telemedicine',
  status: 'completed',
  fee: 10,
};

describe('anonymous review outbox and UI', () => {
  beforeEach(() => jest.clearAllMocks());

  it('queues a review receipt while offline without contacting the server', async () => {
    await expect(submitReviewWithOutbox('signed-receipt', false)).resolves.toBe('queued');
    expect(mockEnqueue).toHaveBeenCalledWith('signed-receipt');
    expect(mockSubmit).not.toHaveBeenCalled();
  });

  it('submits online and queues only network failures', async () => {
    mockSubmit.mockRejectedValueOnce({ status: 0, code: 'ERR_NETWORK', message: 'offline' });
    await expect(submitReviewWithOutbox('signed-receipt', true)).resolves.toBe('queued');
    expect(mockEnqueue).toHaveBeenCalledWith('signed-receipt');

    mockSubmit.mockRejectedValueOnce({ status: 400, code: 'INVALID_REVIEW' });
    await expect(submitReviewWithOutbox('bad-receipt', true)).rejects.toMatchObject({
      status: 400,
    });
    expect(mockEnqueue).toHaveBeenCalledTimes(1);
  });

  it('flushes queued receipts in order and removes each only after success', async () => {
    mockList.mockResolvedValue([
      { id: 'one', receipt: 'receipt-one' },
      { id: 'two', receipt: 'receipt-two' },
    ]);
    mockSubmit.mockResolvedValue(undefined);

    await expect(flushReviewOutbox()).resolves.toBe(2);
    expect(mockSubmit.mock.calls).toEqual([['receipt-one'], ['receipt-two']]);
    expect(mockRemove.mock.calls).toEqual([['one'], ['two']]);
  });

  it('leaves a receipt queued if a submission fails', async () => {
    mockList.mockResolvedValue([{ id: 'one', receipt: 'receipt-one' }]);
    mockSubmit.mockRejectedValue(new Error('Rejected'));
    await expect(flushReviewOutbox()).rejects.toThrow('Rejected');
    expect(mockRemove).not.toHaveBeenCalled();
  });

  it('confirms optimistically and rolls back after a permanent submission failure', async () => {
    let rejectSubmission!: (error: Error) => void;
    mockSubmit.mockReturnValue(
      new Promise((_, reject) => {
        rejectSubmission = reject;
      }),
    );
    Object.defineProperty(navigator, 'onLine', { configurable: true, value: true });
    const exportKey = jest
      .spyOn(crypto.subtle, 'exportKey')
      .mockResolvedValue({} as JsonWebKey);

    render(
      <ToastProvider>
        <PostVisitSurvey appointment={appointment} onClose={jest.fn()} />
      </ToastProvider>,
    );
    fireEvent.click(screen.getByRole('button', { name: /submit anonymous survey/i }));

    expect(
      await screen.findByText(/Review submitted\. Confirming with the server/),
    ).toBeInTheDocument();

    await act(async () => rejectSubmission(new Error('Review was rejected.')));

    expect(await screen.findByRole('alert')).toHaveTextContent('Review was rejected.');
    expect(
      screen.queryByText(/Review submitted\. Confirming with the server/),
    ).not.toBeInTheDocument();
    exportKey.mockRestore();
  });
});
