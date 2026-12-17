'use client';

import { useEffect, useState } from 'react';
import { Clock, ShieldCheck, ShieldOff, AlertTriangle } from 'lucide-react';
import {
  computeExpirationCountdown,
  type PrescriptionClaimStatus,
} from '@/lib/timeBoundAccess';

export interface PrescriptionClaimCountdownProps {
  tokenId: string;
  pharmacyAddress: string;
  expiresAt: number; // Unix timestamp in seconds
  status?: PrescriptionClaimStatus | undefined;
  /** Optional initial reference timestamp in seconds (useful for deterministic rendering/testing). */
  initialNowSeconds?: number | undefined;
  onExpire?: (() => void) | undefined;
}

export default function PrescriptionClaimCountdown({
  tokenId,
  pharmacyAddress,
  expiresAt,
  status = 'active',
  initialNowSeconds,
  onExpire,
}: PrescriptionClaimCountdownProps) {
  const [nowSeconds, setNowSeconds] = useState<number>(
    () => initialNowSeconds ?? Math.floor(Date.now() / 1000),
  );

  useEffect(() => {
    if (status === 'redeemed' || status === 'revoked') return;

    const interval = setInterval(() => {
      setNowSeconds((prev) => {
        const next = prev + 1;
        if (next > expiresAt && prev <= expiresAt) {
          onExpire?.();
        }
        return next;
      });
    }, 1000);

    return () => clearInterval(interval);
  }, [expiresAt, onExpire, status]);

  const countdown = computeExpirationCountdown(expiresAt, nowSeconds);
  const effectiveStatus: PrescriptionClaimStatus =
    status === 'redeemed' || status === 'revoked'
      ? status
      : countdown.isExpired
        ? 'expired'
        : 'active';

  const shortPharmacy =
    pharmacyAddress.length > 14
      ? `${pharmacyAddress.slice(0, 6)}…${pharmacyAddress.slice(-6)}`
      : pharmacyAddress;

  return (
    <div
      className={`rounded-lg border p-3 text-xs space-y-1.5 ${
        effectiveStatus === 'expired' || effectiveStatus === 'revoked'
          ? 'border-red-200 bg-red-50 text-red-900'
          : effectiveStatus === 'redeemed'
            ? 'border-emerald-200 bg-emerald-50 text-emerald-900'
            : countdown.isExpiringSoon
              ? 'border-amber-200 bg-amber-50 text-amber-900'
              : 'border-border bg-surface-card text-text-1'
      }`}
      role="status"
      aria-live="polite"
      data-testid="prescription-claim-countdown"
    >
      <div className="flex items-center justify-between gap-2">
        <span className="font-semibold flex items-center gap-1.5">
          {effectiveStatus === 'redeemed' ? (
            <ShieldCheck className="w-3.5 h-3.5 text-emerald-600 shrink-0" />
          ) : effectiveStatus === 'expired' || effectiveStatus === 'revoked' ? (
            <ShieldOff className="w-3.5 h-3.5 text-red-600 shrink-0" />
          ) : countdown.isExpiringSoon ? (
            <AlertTriangle className="w-3.5 h-3.5 text-amber-600 shrink-0" />
          ) : (
            <Clock className="w-3.5 h-3.5 text-primary-400 shrink-0" />
          )}
          Prescription Claim Token
        </span>
        <span
          className="font-mono font-bold tabular-nums"
          data-testid="prescription-countdown-timer"
        >
          {effectiveStatus === 'redeemed'
            ? 'Redeemed'
            : effectiveStatus === 'revoked'
              ? 'Revoked'
              : countdown.formatted}
        </span>
      </div>
      <div className="flex items-center justify-between text-2xs opacity-80">
        <span>Pharmacy: {shortPharmacy}</span>
        <span className="font-mono">{tokenId}</span>
      </div>
    </div>
  );
}
