import { render } from '@testing-library/react';
import DoctorMetrics from '@/components/doctor/DoctorMetrics';
import { EventType, type ContractEvent } from '@/lib/contractEventListener';

const completionEvent: ContractEvent = {
  id: 'event-1',
  type: EventType.ConsultationCompleted,
  contractId: 'CHELIORA',
  ledgerSequence: 123,
  transactionHash: 'abc123',
  timestamp: 1765933200000,
  data: {},
  processedAt: 1765933200000,
};

describe('DoctorMetrics', () => {
  it('renders metric cards, consultation bars and verified on-chain events', () => {
    const { container } = render(
      <DoctorMetrics
        metrics={{
          patientsSeen: 124,
          averageCallDurationMinutes: 28,
          earningsXlm: 8420,
          rating: 4.8,
          consultationsCompleted: [3, 5, 4, 7, 6, 8, 5],
        }}
        completionEvents={[completionEvent]}
      />,
    );

    expect(container).toHaveTextContent('124');
    expect(container).toHaveTextContent('28 min');
    expect(container).toHaveTextContent('8420 XLM');
    expect(container).toHaveTextContent('4.8 / 5');
    expect(container).toHaveTextContent('1 verified on-chain');
    expect(container).toMatchSnapshot();
  });
});
