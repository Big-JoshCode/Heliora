import React from 'react';
import { render, screen, act } from '@testing-library/react';
import { Keypair, StrKey } from '@stellar/stellar-sdk';
import {
  PrescriptionTokenExpiredError,
  buildIssuePrescriptionClaimInvocation,
  buildRedeemPrescriptionClaimInvocation,
  computeExpirationCountdown,
  createPrescriptionClaimToken,
  redeemPrescriptionClaimToken,
  validatePrescriptionRedemption,
} from '@/lib/timeBoundAccess';
import PrescriptionClaimCountdown from '@/components/patient/PrescriptionClaimCountdown';

describe('Issue #204: Time-bound prescription claim tokens with auto-expiration', () => {
  const patientAddress = Keypair.random().publicKey();
  const pharmacyAddress = Keypair.random().publicKey();
  const otherPharmacyAddress = Keypair.random().publicKey();
  const prescriberAddress = Keypair.random().publicKey();
  const contractId = StrKey.encodeContract(Buffer.alloc(32, 9));

  const BASE_NOW = 1_760_000_000;
  const EXPIRES_AT = BASE_NOW + 3600; // +1 hour

  describe('createPrescriptionClaimToken & Soroban invocation', () => {
    it('creates a valid time-bound token and builds the Soroban issue invocation', () => {
      const token = createPrescriptionClaimToken({
        prescriptionId: 'rx-204',
        patientAddress,
        pharmacyAddress,
        prescriberAddress,
        expirationTimestamp: EXPIRES_AT,
        nowSeconds: BASE_NOW,
      });

      expect(token.patientAddress).toBe(patientAddress);
      expect(token.pharmacyAddress).toBe(pharmacyAddress);
      expect(token.issuedAt).toBe(BASE_NOW);
      expect(token.expiresAt).toBe(EXPIRES_AT);
      expect(token.status).toBe('active');

      const op = buildIssuePrescriptionClaimInvocation(contractId, {
        patientAddress: token.patientAddress,
        pharmacyAddress: token.pharmacyAddress,
        expirationTimestamp: token.expiresAt,
        prescriptionId: token.prescriptionId,
      });

      expect(op).toBeDefined();
      expect(op.body().switch().name).toBe('invokeHostFunction');
    });

    it('rejects token creation when expiration timestamp is not after issuance', () => {
      expect(() =>
        createPrescriptionClaimToken({
          prescriptionId: 'rx-bad',
          patientAddress,
          pharmacyAddress,
          prescriberAddress,
          expirationTimestamp: BASE_NOW,
          nowSeconds: BASE_NOW,
        }),
      ).toThrow(/strictly greater/i);
    });
  });

  describe('validatePrescriptionRedemption & redeemPrescriptionClaimToken with varying ledger timestamps', () => {
    const token = createPrescriptionClaimToken({
      prescriptionId: 'rx-204-var',
      patientAddress,
      pharmacyAddress,
      prescriberAddress,
      expirationTimestamp: EXPIRES_AT,
      nowSeconds: BASE_NOW,
    });

    it('allows redemption well before expiration', () => {
      const res = validatePrescriptionRedemption(token, BASE_NOW + 600, pharmacyAddress);
      expect(res.allowed).toBe(true);
      expect(res.remainingSeconds).toBe(3000);
    });

    it('allows redemption 1 second before expiration', () => {
      const res = validatePrescriptionRedemption(token, EXPIRES_AT - 1, pharmacyAddress);
      expect(res.allowed).toBe(true);
      expect(res.remainingSeconds).toBe(1);
    });

    it('allows redemption at exact expiration boundary (ledgerTimestamp === expiresAt)', () => {
      const res = validatePrescriptionRedemption(token, EXPIRES_AT, pharmacyAddress);
      expect(res.allowed).toBe(true);
      expect(res.remainingSeconds).toBe(0);

      const redeemed = redeemPrescriptionClaimToken(token, EXPIRES_AT, pharmacyAddress);
      expect(redeemed.status).toBe('redeemed');
      expect(redeemed.redeemedAt).toBe(EXPIRES_AT);
    });

    it('rejects redemption when ledgerTimestamp > expiresAt by 1 second', () => {
      const res = validatePrescriptionRedemption(token, EXPIRES_AT + 1, pharmacyAddress);
      expect(res.allowed).toBe(false);
      expect(res.errorCode).toBe('EXPIRED');
      expect(res.remainingSeconds).toBe(0);

      expect(() => redeemPrescriptionClaimToken(token, EXPIRES_AT + 1, pharmacyAddress)).toThrow(
        PrescriptionTokenExpiredError,
      );
    });

    it('rejects redemption far past expiration and blocks Soroban redeem invocation', () => {
      const farFuture = EXPIRES_AT + 86_400 * 7;
      expect(() =>
        buildRedeemPrescriptionClaimInvocation(contractId, {
          tokenId: token.tokenId,
          pharmacyAddress,
          ledgerTimestamp: farFuture,
          expirationTimestamp: token.expiresAt,
        }),
      ).toThrow(PrescriptionTokenExpiredError);
    });

    it('rejects unauthorized pharmacy and double redemption', () => {
      const wrongPharmacy = validatePrescriptionRedemption(
        token,
        BASE_NOW + 100,
        otherPharmacyAddress,
      );
      expect(wrongPharmacy.allowed).toBe(false);
      expect(wrongPharmacy.errorCode).toBe('UNAUTHORIZED_PHARMACY');

      const redeemed = redeemPrescriptionClaimToken(token, BASE_NOW + 100, pharmacyAddress);
      const secondAttempt = validatePrescriptionRedemption(
        redeemed,
        BASE_NOW + 200,
        pharmacyAddress,
      );
      expect(secondAttempt.allowed).toBe(false);
      expect(secondAttempt.errorCode).toBe('ALREADY_REDEEMED');
    });
  });

  describe('computeExpirationCountdown & PrescriptionClaimCountdown UI', () => {
    it('formats countdowns accurately across varying timestamps', () => {
      const twoDays = computeExpirationCountdown(BASE_NOW + 2 * 86400 + 3665, BASE_NOW);
      expect(twoDays.isExpired).toBe(false);
      expect(twoDays.days).toBe(2);
      expect(twoDays.hours).toBe(1);
      expect(twoDays.minutes).toBe(1);
      expect(twoDays.seconds).toBe(5);
      expect(twoDays.formatted).toBe('2d 01h 01m 05s');

      const expired = computeExpirationCountdown(BASE_NOW, BASE_NOW + 10);
      expect(expired.isExpired).toBe(true);
      expect(expired.formatted).toBe('Expired');
    });

    it('renders live countdown timer in patient UI and transitions to Expired', () => {
      jest.useFakeTimers();
      const onExpire = jest.fn();

      render(
        <PrescriptionClaimCountdown
          tokenId="rxclaim_test_1"
          pharmacyAddress={pharmacyAddress}
          expiresAt={BASE_NOW + 2}
          initialNowSeconds={BASE_NOW}
          onExpire={onExpire}
        />,
      );

      expect(screen.getByTestId('prescription-countdown-timer')).toHaveTextContent('00m 02s');

      act(() => {
        jest.advanceTimersByTime(3000);
      });

      expect(screen.getByTestId('prescription-countdown-timer')).toHaveTextContent('Expired');
      expect(onExpire).toHaveBeenCalledTimes(1);

      jest.useRealTimers();
    });
  });
});
