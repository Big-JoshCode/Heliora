import React from 'react';
import { render, screen, fireEvent } from '@testing-library/react';
import * as Sentry from '@sentry/nextjs';
import {
  DEFAULT_BASE_INCLUSION_FEE_STROOPS,
  SOROBAN_FEE_SAFETY_BUFFER_RATE,
  STROOPS_PER_XLM,
  estimateSorobanGasFee,
  parseSimulationResourceFootprint,
} from '@/lib/sorobanRpc';
import { recordTransactionSubmissionTelemetry } from '@/lib/sentry';
import TransactionFeeConfirmationModal from '@/components/wallet/TransactionFeeConfirmationModal';

jest.mock('@sentry/nextjs', () => ({
  startSpan: jest.fn((_opts, cb) => cb({ setAttribute: jest.fn() })),
  addBreadcrumb: jest.fn(),
  captureMessage: jest.fn(),
  captureException: jest.fn(),
}));

describe('Issue #205: Transaction submission telemetry and Soroban gas fee estimator', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  describe('estimateSorobanGasFee & parseSimulationResourceFootprint', () => {
    it('parses minResourceFee, applies 15% safety buffer, and computes XLM/USD breakdown', () => {
      const estimate = estimateSorobanGasFee(
        {
          minResourceFee: '100000',
          cost: { cpuInsns: '250000', memBytes: '4096' },
          footprint: {
            readOnly: ['key1', 'key2'],
            readWrite: ['key3'],
            readBytes: 1024,
            writeBytes: 512,
          },
        },
        { xlmUsdRate: 0.2 },
      );

      expect(SOROBAN_FEE_SAFETY_BUFFER_RATE).toBe(0.15);
      expect(estimate.minResourceFeeStroops).toBe(100_000);
      expect(estimate.safetyBufferStroops).toBe(15_000);
      expect(estimate.bufferedResourceFeeStroops).toBe(115_000);
      expect(estimate.baseInclusionFeeStroops).toBe(DEFAULT_BASE_INCLUSION_FEE_STROOPS);
      expect(estimate.totalFeeStroops).toBe(115_100);
      expect(estimate.safetyBufferPercent).toBe(15);
      expect(estimate.totalFeeXlm).toBeCloseTo(115_100 / STROOPS_PER_XLM, 10);
      expect(estimate.totalFeeUsd).toBeCloseTo((115_100 / STROOPS_PER_XLM) * 0.2, 10);
      expect(estimate.formattedXlm).toBe('0.0115100 XLM');
      expect(estimate.formattedUsd).toBe('$0.0023');
      expect(estimate.footprint).toEqual({
        readOnlyCount: 2,
        readWriteCount: 1,
        cpuInstructions: 250_000,
        readBytes: 1024,
        writeBytes: 512,
        memoryBytes: 4096,
      });
    });

    it('rounds the 15% safety buffer up to whole stroops', () => {
      // 15% of 101 stroops = 15.15 -> ceil = 16
      const estimate = estimateSorobanGasFee({ minResourceFee: '101' });
      expect(estimate.safetyBufferStroops).toBe(16);
      expect(estimate.bufferedResourceFeeStroops).toBe(117);
      expect(estimate.totalFeeStroops).toBe(217);
    });

    it('extracts resource footprint from SorobanTransactionData-like objects', () => {
      const mockTxData = {
        resources: () => ({
          footprint: () => ({
            readOnly: () => ['ro1', 'ro2', 'ro3'],
            readWrite: () => ['rw1', 'rw2'],
          }),
          instructions: () => 900_000,
          diskReadBytes: () => 2048,
          writeBytes: () => 1024,
        }),
      };

      const fp = parseSimulationResourceFootprint({ transactionData: mockTxData as never });
      expect(fp.readOnlyCount).toBe(3);
      expect(fp.readWriteCount).toBe(2);
      expect(fp.cpuInstructions).toBe(900_000);
      expect(fp.readBytes).toBe(2048);
      expect(fp.writeBytes).toBe(1024);
    });

    it('throws on negative minResourceFee', () => {
      expect(() => estimateSorobanGasFee({ minResourceFee: '-50' })).toThrow(
        /Invalid minResourceFee/i,
      );
    });
  });

  describe('recordTransactionSubmissionTelemetry', () => {
    it('records Sentry span and breadcrumb for confirmed submissions', () => {
      recordTransactionSubmissionTelemetry({
        operation: 'book_appointment',
        network: 'testnet',
        status: 'confirmed',
        txHash: 'abc123',
        minResourceFeeStroops: 100_000,
        bufferedResourceFeeStroops: 115_000,
        totalFeeStroops: 115_100,
        totalFeeXlm: 0.01151,
        totalFeeUsd: 0.0023,
        safetyBufferPercent: 15,
        cpuInstructions: 250_000,
        readOnlyEntries: 2,
        readWriteEntries: 1,
        durationMs: 420,
      });

      expect(Sentry.startSpan).toHaveBeenCalledTimes(1);
      expect(Sentry.addBreadcrumb).toHaveBeenCalledTimes(1);
      expect(Sentry.captureMessage).not.toHaveBeenCalled();
    });

    it('captures a warning message when transaction submission fails', () => {
      recordTransactionSubmissionTelemetry({
        operation: 'book_appointment',
        network: 'testnet',
        status: 'failed',
        minResourceFeeStroops: 100_000,
        bufferedResourceFeeStroops: 115_000,
        totalFeeStroops: 115_100,
        totalFeeXlm: 0.01151,
        safetyBufferPercent: 15,
        errorCode: 'tx_insufficient_fee',
      });

      expect(Sentry.captureMessage).toHaveBeenCalledWith(
        expect.stringContaining('tx_insufficient_fee'),
        'warning',
      );
    });
  });

  describe('TransactionFeeConfirmationModal', () => {
    it('displays XLM/USD breakdown and 15% safety buffer and handles actions', () => {
      const estimate = estimateSorobanGasFee(
        {
          minResourceFee: '200000',
          cost: { cpuInsns: '500000', memBytes: '8192' },
          footprint: { readOnly: ['k1'], readWrite: ['k2', 'k3'] },
        },
        { xlmUsdRate: 0.15 },
      );

      const onConfirm = jest.fn();
      const onCancel = jest.fn();

      render(
        <TransactionFeeConfirmationModal
          open={true}
          operationLabel="Issue Prescription Claim Token"
          estimate={estimate}
          onConfirm={onConfirm}
          onCancel={onCancel}
        />,
      );

      expect(screen.getByTestId('tx-fee-safety-buffer')).toHaveTextContent('+30,000 stroops');
      expect(screen.getByTestId('tx-fee-total-xlm')).toHaveTextContent(estimate.formattedXlm);
      expect(screen.getByTestId('tx-fee-total-usd')).toHaveTextContent(estimate.formattedUsd);

      fireEvent.click(screen.getByRole('button', { name: /confirm & sign/i }));
      expect(onConfirm).toHaveBeenCalledTimes(1);

      fireEvent.click(screen.getByRole('button', { name: /cancel/i }));
      expect(onCancel).toHaveBeenCalledTimes(1);
    });
  });
});
