'use client';

import type { SorobanGasFeeEstimate } from '@/lib/sorobanRpc';

export interface TransactionFeeConfirmationModalProps {
  open: boolean;
  title?: string | undefined;
  operationLabel: string;
  estimate: SorobanGasFeeEstimate;
  isSubmitting?: boolean | undefined;
  onConfirm: () => void;
  onCancel: () => void;
}

/**
 * Displays the Soroban gas fee estimate (minResourceFee + 15% safety buffer,
 * resource footprint, and XLM/USD breakdown) prior to wallet signing.
 */
export default function TransactionFeeConfirmationModal({
  open,
  title = 'Confirm Soroban Transaction',
  operationLabel,
  estimate,
  isSubmitting = false,
  onConfirm,
  onCancel,
}: TransactionFeeConfirmationModalProps) {
  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="tx-fee-modal-title"
      data-testid="tx-fee-confirmation-modal"
    >
      <div className="w-full max-w-md rounded-xl border border-border bg-surface-card p-5 shadow-xl space-y-4">
        <div>
          <h3 id="tx-fee-modal-title" className="text-base font-semibold text-text-1">
            {title}
          </h3>
          <p className="text-xs text-text-3 mt-0.5">{operationLabel}</p>
        </div>

        <div className="rounded-lg border border-border bg-surface-inset p-3 text-xs space-y-2">
          <div className="flex items-center justify-between">
            <span className="text-text-2">Base inclusion fee</span>
            <span className="font-mono text-text-1">
              {estimate.baseInclusionFeeStroops.toLocaleString()} stroops
            </span>
          </div>
          <div className="flex items-center justify-between">
            <span className="text-text-2">Simulated min resource fee</span>
            <span className="font-mono text-text-1">
              {estimate.minResourceFeeStroops.toLocaleString()} stroops
            </span>
          </div>
          <div className="flex items-center justify-between">
            <span className="text-text-2">
              Safety buffer (+{estimate.safetyBufferPercent}%)
            </span>
            <span className="font-mono text-text-1" data-testid="tx-fee-safety-buffer">
              +{estimate.safetyBufferStroops.toLocaleString()} stroops
            </span>
          </div>
          <div className="border-t border-border pt-2 flex items-center justify-between font-semibold">
            <span className="text-text-1">Estimated Total</span>
            <div className="text-right font-mono">
              <div className="text-text-1" data-testid="tx-fee-total-xlm">
                {estimate.formattedXlm}
              </div>
              <div className="text-2xs text-text-3" data-testid="tx-fee-total-usd">
                ≈ {estimate.formattedUsd} USD
              </div>
            </div>
          </div>
        </div>

        <div className="grid grid-cols-3 gap-2 text-center text-2xs">
          <div className="rounded border border-border p-2">
            <div className="text-text-3">Read Keys</div>
            <div className="font-mono font-semibold text-text-1">
              {estimate.footprint.readOnlyCount}
            </div>
          </div>
          <div className="rounded border border-border p-2">
            <div className="text-text-3">Write Keys</div>
            <div className="font-mono font-semibold text-text-1">
              {estimate.footprint.readWriteCount}
            </div>
          </div>
          <div className="rounded border border-border p-2">
            <div className="text-text-3">CPU Insns</div>
            <div className="font-mono font-semibold text-text-1">
              {estimate.footprint.cpuInstructions.toLocaleString()}
            </div>
          </div>
        </div>

        <div className="flex items-center justify-end gap-2 pt-1">
          <button
            type="button"
            onClick={onCancel}
            disabled={isSubmitting}
            className="rounded-md border border-border px-3 py-2 text-xs font-medium text-text-2 hover:bg-surface-inset disabled:opacity-50"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={onConfirm}
            disabled={isSubmitting}
            className="rounded-md bg-green px-4 py-2 text-xs font-semibold text-[#030D09] hover:bg-green-600 disabled:opacity-50"
          >
            {isSubmitting ? 'Signing…' : 'Confirm & Sign'}
          </button>
        </div>
      </div>
    </div>
  );
}
