import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import {
  handleBiometricWorkerRequest,
  parseFitbitCsv,
  parseWearableJson,
  streamParseAppleHealth,
  type WorkerParseRequest,
  type WorkerParseResponse,
} from '@/lib/biometricParser.worker';
import { WearablesImportModal } from '@/components/records/WearablesImportModal';

const sampleFitbitDailyCsv = `Date,Resting Heart Rate,Peak Heart Rate,Steps,Minutes Asleep
2026-04-01,58,152,"8,420",450
2026-04-02,60,168,"10,150",420
2026-04-03,56,144,"7,200",480`;

const sampleFitbitIntradayCsv = `Time,Value
04/10/2026 06:00:00,54
04/10/2026 07:00:00,56
04/10/2026 09:00:00,72
04/10/2026 12:00:00,148
04/10/2026 17:30:00,174
04/10/2026 21:00:00,64`;

const sampleAppleHealthXml = `<?xml version="1.0" encoding="UTF-8"?>
<HealthData locale="en_US">
  <Record type="HKQuantityTypeIdentifierRestingHeartRate" unit="count/min" startDate="2026-04-12 07:00:00 -0400" endDate="2026-04-12 07:00:00 -0400" value="57"/>
  <Record type="HKQuantityTypeIdentifierHeartRate" unit="count/min" startDate="2026-04-12 08:00:00 -0400" endDate="2026-04-12 08:00:00 -0400" value="72"/>
  <Record type="HKQuantityTypeIdentifierHeartRate" unit="count/min" startDate="2026-04-12 18:00:00 -0400" endDate="2026-04-12 18:00:00 -0400" value="166"/>
  <Record type="HKQuantityTypeIdentifierStepCount" unit="count" startDate="2026-04-12 12:00:00 -0400" endDate="2026-04-12 13:00:00 -0400" value="6400"/>
</HealthData>`;

const sampleWearableJson = JSON.stringify([
  { timestamp: '2026-04-15T06:30:00Z', heartRate: 55, steps: 200 },
  { timestamp: '2026-04-15T12:00:00Z', heartRate: 92, steps: 4500 },
  { timestamp: '2026-04-15T17:15:00Z', heartRate: 162, steps: 3300 },
  { timestamp: '2026-04-15T23:00:00Z', heartRate: 60, sleepMinutes: 465 },
]);

describe('Biometric Extraction Parser & Wearables Import (#289)', () => {
  it('parses Fitbit daily CSV streams and aggregates resting & peak HR trends', () => {
    const result = parseFitbitCsv(sampleFitbitDailyCsv);

    expect(result.dailyTrends).toHaveLength(3);
    expect(result.dailyTrends[0]).toMatchObject({
      date: '2026-04-01',
      source: 'Fitbit',
      restingHeartRateBpm: 58,
      peakHeartRateBpm: 152,
      totalSteps: 8420,
      sleepHours: 7.5,
    });
    expect(result.summary.overallRestingAvgBpm).toBe(58);
    expect(result.summary.overallPeakMaxBpm).toBe(168);
    expect(result.summary.byCategory.resting_heart_rate).toBe(3);
    expect(result.summary.byCategory.peak_heart_rate).toBe(3);
  });

  it('derives daily resting (10th percentile) and peak (max) HR from continuous Fitbit intraday CSV', () => {
    const result = parseFitbitCsv(sampleFitbitIntradayCsv);

    expect(result.dailyTrends).toHaveLength(1);
    const day = result.dailyTrends[0]!;
    expect(day.date).toBe('2026-04-10');
    expect(day.restingHeartRateBpm).toBe(54);
    expect(day.peakHeartRateBpm).toBe(174);
    expect(day.minHeartRateBpm).toBe(54);
  });

  it('stream-parses Apple Health XML in small chunks and aggregates resting + peak HR', async () => {
    const blob = new Blob([sampleAppleHealthXml], { type: 'text/xml' });
    const result = await streamParseAppleHealth(blob, undefined, undefined, 96);

    expect(result.dailyTrends).toHaveLength(1);
    expect(result.dailyTrends[0]).toMatchObject({
      date: '2026-04-12',
      source: 'Apple Health',
      restingHeartRateBpm: 57,
      peakHeartRateBpm: 166,
      totalSteps: 6400,
    });
  });

  it('parses continuous wearable JSON streams into daily resting & peak trends', () => {
    const result = parseWearableJson(sampleWearableJson);

    expect(result.dailyTrends).toHaveLength(1);
    expect(result.dailyTrends[0]).toMatchObject({
      date: '2026-04-15',
      restingHeartRateBpm: 55,
      peakHeartRateBpm: 162,
      totalSteps: 8000,
      sleepHours: 7.75,
    });
  });

  it('offloads parsing via Web Worker protocol and renders daily trends in WearablesImportModal', async () => {
    const onClose = jest.fn();
    const onImportComplete = jest.fn();
    const postMessageSpy = jest.fn();
    const terminateSpy = jest.fn();

    const createMockWorker = () => {
      const mockWorker: Partial<Worker> = {
        onmessage: null,
        onerror: null,
        terminate: terminateSpy,
        postMessage(req: WorkerParseRequest) {
          postMessageSpy(req);
          void handleBiometricWorkerRequest(req, (progressMsg) => {
            mockWorker.onmessage?.({ data: progressMsg } as MessageEvent<WorkerParseResponse>);
          }).then((res) => {
            mockWorker.onmessage?.({ data: res } as MessageEvent<WorkerParseResponse>);
          });
        },
      };
      return mockWorker as Worker;
    };

    render(
      <WearablesImportModal
        onClose={onClose}
        onImportComplete={onImportComplete}
        createWorker={createMockWorker}
      />,
    );

    const file = new File([sampleFitbitDailyCsv], 'fitbit_export.csv', { type: 'text/csv' });
    const fileInput = screen.getByLabelText(/Wearable Export File/i);
    fireEvent.change(fileInput, { target: { files: [file] } });

    fireEvent.click(screen.getByRole('button', { name: /Parse Biometrics/i }));

    await waitFor(() => {
      expect(screen.getByText('2026-04-01')).toBeInTheDocument();
      expect(screen.getByText('168 bpm')).toBeInTheDocument();
    });

    expect(postMessageSpy).toHaveBeenCalledTimes(1);
    expect(terminateSpy).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: /Import .* Observations/i }));
    expect(onImportComplete).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
