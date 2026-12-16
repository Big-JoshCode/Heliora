/**
 * Soroban time-bound record access delegation.
 * Allows temporary, expiring access grants to medical records.
 * (Issue #2)
 */

import { Contract, Address, StrKey, nativeToScVal } from '@stellar/stellar-sdk';

export interface TimeBoundAccessGrant {
  grantId: string;
  recordId: string;
  granterAddress: string;
  granteeAddress: string;
  expiresAt: number; // Unix timestamp in seconds
  permissions: AccessPermission[];
  createdAt: number;
  revokedAt?: number;
  accessCount: number;
}

export enum AccessPermission {
  READ = 'read',
  DOWNLOAD = 'download',
  SHARE = 'share',
}

export interface AccessValidation {
  isValid: boolean;
  isExpired: boolean;
  remainingSeconds: number;
  remainingDays: number;
}

/**
 * Creates a time-bound access delegation for a medical record.
 */
export function createTimeBoundAccessGrant(
  recordId: string,
  granterAddress: string,
  granteeAddress: string,
  expirationDays: number,
  permissions: AccessPermission[] = [AccessPermission.READ],
): TimeBoundAccessGrant {
  const now = Math.floor(Date.now() / 1000);
  const expiresAt = now + expirationDays * 24 * 60 * 60;
  
  return {
    grantId: generateGrantId(),
    recordId,
    granterAddress,
    granteeAddress,
    expiresAt,
    permissions,
    createdAt: now,
    accessCount: 0,
  };
}

/**
 * Validates if an access grant is still active and not expired.
 */
export function validateAccessGrant(grant: TimeBoundAccessGrant): AccessValidation {
  const now = Math.floor(Date.now() / 1000);
  const isExpired = grant.expiresAt <= now;
  const remainingSeconds = Math.max(0, grant.expiresAt - now);
  const remainingDays = Math.floor(remainingSeconds / (24 * 60 * 60));
  
  return {
    isValid: !isExpired && !grant.revokedAt,
    isExpired,
    remainingSeconds,
    remainingDays,
  };
}

/**
 * Checks if an access grant permits a specific action.
 */
export function hasPermission(grant: TimeBoundAccessGrant, permission: AccessPermission): boolean {
  const validation = validateAccessGrant(grant);
  return validation.isValid && grant.permissions.includes(permission);
}

/**
 * Extends the expiration time of an existing grant.
 */
export function extendAccessGrant(
  grant: TimeBoundAccessGrant,
  additionalDays: number,
): TimeBoundAccessGrant {
  return {
    ...grant,
    expiresAt: grant.expiresAt + additionalDays * 24 * 60 * 60,
  };
}

/**
 * Revokes an access grant immediately.
 */
export function revokeAccessGrant(grant: TimeBoundAccessGrant): TimeBoundAccessGrant {
  return {
    ...grant,
    revokedAt: Math.floor(Date.now() / 1000),
  };
}

/**
 * Builds Soroban contract invocation for delegating time-bound access.
 */
export function buildDelegateAccessInvocation(
  contractId: string,
  grant: TimeBoundAccessGrant,
) {
  const contract = new Contract(contractId);
  const granterAddr = new Address(grant.granterAddress);
  const granteeAddr = new Address(grant.granteeAddress);
  
  const permissionStrings = grant.permissions.map(p => p.toString());
  
  return contract.call(
    'delegate_time_bound_access',
    granterAddr.toScVal(),
    granteeAddr.toScVal(),
    nativeToScVal(grant.recordId),
    nativeToScVal(grant.expiresAt),
    nativeToScVal(permissionStrings),
  );
}

/**
 * Generates a unique grant ID.
 */
function generateGrantId(): string {
  return `grant_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`;
}

/**
 * Formats access validation for display.
 */
export function formatAccessStatus(validation: AccessValidation): string {
  if (validation.isExpired) {
    return 'Access expired';
  }
  
  if (validation.remainingDays > 0) {
    return `Expires in ${validation.remainingDays} days`;
  }
  
  if (validation.remainingSeconds > 0) {
    return `Expires in ${validation.remainingSeconds} seconds`;
  }
  
  return 'Expires soon';
}

/**
 * Calculates the actual access window in days.
 */
export function calculateAccessDuration(grant: TimeBoundAccessGrant): number {
  const durationSeconds = grant.expiresAt - grant.createdAt;
  return Math.ceil(durationSeconds / (24 * 60 * 60));
}


/* ─── Time-Bound Prescription Claim Tokens (#204) ──────────────────────── */

export type PrescriptionClaimStatus = 'active' | 'redeemed' | 'expired' | 'revoked';

export interface PrescriptionClaimToken {
  tokenId: string;
  prescriptionId: string;
  patientAddress: string;
  pharmacyAddress: string;
  prescriberAddress: string;
  issuedAt: number; // Unix timestamp in seconds
  expiresAt: number; // Unix timestamp in seconds
  redeemedAt?: number | undefined;
  status: PrescriptionClaimStatus;
}

export interface CreatePrescriptionClaimParams {
  prescriptionId: string;
  patientAddress: string;
  pharmacyAddress: string;
  prescriberAddress: string;
  /** Explicit Unix expiration timestamp in seconds. Takes precedence over ttlSeconds. */
  expirationTimestamp?: number | undefined;
  /** Relative TTL in seconds (default: 72 hours = 259200s) when expirationTimestamp is omitted. */
  ttlSeconds?: number | undefined;
  /** Reference current timestamp in seconds (defaults to Math.floor(Date.now() / 1000)). */
  nowSeconds?: number | undefined;
}

export type PrescriptionRedemptionErrorCode =
  | 'EXPIRED'
  | 'ALREADY_REDEEMED'
  | 'REVOKED'
  | 'UNAUTHORIZED_PHARMACY';

export interface PrescriptionRedemptionResult {
  allowed: boolean;
  reason?: string | undefined;
  errorCode?: PrescriptionRedemptionErrorCode | undefined;
  ledgerTimestamp: number;
  expiresAt: number;
  remainingSeconds: number;
}

export interface ExpirationCountdown {
  days: number;
  hours: number;
  minutes: number;
  seconds: number;
  totalRemainingSeconds: number;
  isExpired: boolean;
  isExpiringSoon: boolean;
  formatted: string;
}

export class PrescriptionTokenExpiredError extends Error {
  public readonly tokenId: string;
  public readonly expiresAt: number;
  public readonly ledgerTimestamp: number;

  constructor(tokenId: string, expiresAt: number, ledgerTimestamp: number) {
    super(
      `Prescription claim token ${tokenId} expired at ${expiresAt} (ledger timestamp ${ledgerTimestamp} > ${expiresAt}).`,
    );
    this.name = 'PrescriptionTokenExpiredError';
    this.tokenId = tokenId;
    this.expiresAt = expiresAt;
    this.ledgerTimestamp = ledgerTimestamp;
    Object.setPrototypeOf(this, PrescriptionTokenExpiredError.prototype);
  }
}

const DEFAULT_PRESCRIPTION_TTL_SECONDS = 72 * 60 * 60; // 72 hours
const EXPIRING_SOON_THRESHOLD_SECONDS = 3600; // 1 hour

/**
 * Creates a time-bound prescription claim token scoped to a patient and pharmacy
 * with an immutable Unix expiration timestamp (in seconds).
 */
export function createPrescriptionClaimToken(
  params: CreatePrescriptionClaimParams,
): PrescriptionClaimToken {
  if (!params.prescriptionId.trim()) {
    throw new Error('Prescription ID is required to issue a claim token.');
  }
  if (!StrKey.isValidEd25519PublicKey(params.patientAddress)) {
    throw new Error('Patient address must be a valid Stellar Ed25519 public key.');
  }
  if (!StrKey.isValidEd25519PublicKey(params.pharmacyAddress)) {
    throw new Error('Pharmacy address must be a valid Stellar Ed25519 public key.');
  }
  if (!StrKey.isValidEd25519PublicKey(params.prescriberAddress)) {
    throw new Error('Prescriber address must be a valid Stellar Ed25519 public key.');
  }

  const issuedAt = params.nowSeconds ?? Math.floor(Date.now() / 1000);
  const expiresAt =
    params.expirationTimestamp !== undefined
      ? Math.floor(params.expirationTimestamp)
      : issuedAt + Math.floor(params.ttlSeconds ?? DEFAULT_PRESCRIPTION_TTL_SECONDS);

  if (!Number.isFinite(expiresAt) || expiresAt <= issuedAt) {
    throw new Error('Expiration timestamp must be strictly greater than issuance timestamp.');
  }

  return {
    tokenId: `rxclaim_${issuedAt}_${Math.random().toString(36).slice(2, 9)}`,
    prescriptionId: params.prescriptionId.trim(),
    patientAddress: params.patientAddress,
    pharmacyAddress: params.pharmacyAddress,
    prescriberAddress: params.prescriberAddress,
    issuedAt,
    expiresAt,
    status: 'active',
  };
}

/**
 * Evaluates whether a prescription claim token may be redeemed at the given
 * Stellar ledger timestamp. Rejects redemption whenever `ledgerTimestamp > token.expiresAt`.
 */
export function validatePrescriptionRedemption(
  token: PrescriptionClaimToken,
  ledgerTimestamp: number,
  redeemingPharmacyAddress?: string,
): PrescriptionRedemptionResult {
  const remainingSeconds = Math.max(0, token.expiresAt - ledgerTimestamp);

  if (token.status === 'revoked') {
    return {
      allowed: false,
      errorCode: 'REVOKED',
      reason: 'Prescription claim token has been revoked by the prescriber.',
      ledgerTimestamp,
      expiresAt: token.expiresAt,
      remainingSeconds,
    };
  }

  if (token.status === 'redeemed' || token.redeemedAt !== undefined) {
    return {
      allowed: false,
      errorCode: 'ALREADY_REDEEMED',
      reason: 'Prescription claim token has already been redeemed.',
      ledgerTimestamp,
      expiresAt: token.expiresAt,
      remainingSeconds,
    };
  }

  if (
    redeemingPharmacyAddress !== undefined &&
    redeemingPharmacyAddress !== token.pharmacyAddress
  ) {
    return {
      allowed: false,
      errorCode: 'UNAUTHORIZED_PHARMACY',
      reason: 'Only the designated pharmacy may redeem this prescription claim token.',
      ledgerTimestamp,
      expiresAt: token.expiresAt,
      remainingSeconds,
    };
  }

  if (ledgerTimestamp > token.expiresAt) {
    return {
      allowed: false,
      errorCode: 'EXPIRED',
      reason: `Prescription claim token expired at ${token.expiresAt}; ledger timestamp ${ledgerTimestamp} exceeds expiration.`,
      ledgerTimestamp,
      expiresAt: token.expiresAt,
      remainingSeconds: 0,
    };
  }

  return {
    allowed: true,
    ledgerTimestamp,
    expiresAt: token.expiresAt,
    remainingSeconds,
  };
}

/**
 * Transitions an active prescription claim token to `redeemed` if valid for the
 * supplied ledger timestamp, or throws `PrescriptionTokenExpiredError` / `Error`.
 */
export function redeemPrescriptionClaimToken(
  token: PrescriptionClaimToken,
  ledgerTimestamp: number,
  redeemingPharmacyAddress?: string,
): PrescriptionClaimToken {
  const result = validatePrescriptionRedemption(token, ledgerTimestamp, redeemingPharmacyAddress);
  if (!result.allowed) {
    if (result.errorCode === 'EXPIRED') {
      throw new PrescriptionTokenExpiredError(token.tokenId, token.expiresAt, ledgerTimestamp);
    }
    throw new Error(result.reason ?? 'Prescription claim token cannot be redeemed.');
  }

  return {
    ...token,
    status: 'redeemed',
    redeemedAt: ledgerTimestamp,
  };
}

/**
 * Builds the Soroban contract invocation to issue a time-bound prescription claim
 * token with patient, pharmacy, and u64 expiration timestamp arguments.
 */
export function buildIssuePrescriptionClaimInvocation(
  contractId: string,
  params: {
    patientAddress: string;
    pharmacyAddress: string;
    expirationTimestamp: number;
    prescriptionId: string;
  },
) {
  if (!StrKey.isValidContract(contractId)) {
    throw new Error('Contract ID must be a valid Stellar contract address (C...).');
  }
  if (!StrKey.isValidEd25519PublicKey(params.patientAddress)) {
    throw new Error('Patient address must be a valid Stellar Ed25519 public key.');
  }
  if (!StrKey.isValidEd25519PublicKey(params.pharmacyAddress)) {
    throw new Error('Pharmacy address must be a valid Stellar Ed25519 public key.');
  }
  if (!Number.isFinite(params.expirationTimestamp) || params.expirationTimestamp <= 0) {
    throw new Error('Expiration timestamp must be a positive Unix timestamp in seconds.');
  }

  const contract = new Contract(contractId);
  return contract.call(
    'issue_prescription_claim',
    new Address(params.patientAddress).toScVal(),
    new Address(params.pharmacyAddress).toScVal(),
    nativeToScVal(BigInt(Math.floor(params.expirationTimestamp)), { type: 'u64' }),
    nativeToScVal(params.prescriptionId, { type: 'string' }),
  );
}

/**
 * Builds the Soroban contract invocation to redeem a prescription claim token,
 * rejecting expired tokens client-side whenever `ledgerTimestamp > expirationTimestamp`.
 */
export function buildRedeemPrescriptionClaimInvocation(
  contractId: string,
  params: {
    tokenId: string;
    pharmacyAddress: string;
    ledgerTimestamp: number;
    expirationTimestamp: number;
  },
) {
  if (params.ledgerTimestamp > params.expirationTimestamp) {
    throw new PrescriptionTokenExpiredError(
      params.tokenId,
      params.expirationTimestamp,
      params.ledgerTimestamp,
    );
  }
  if (!StrKey.isValidContract(contractId)) {
    throw new Error('Contract ID must be a valid Stellar contract address (C...).');
  }
  if (!StrKey.isValidEd25519PublicKey(params.pharmacyAddress)) {
    throw new Error('Pharmacy address must be a valid Stellar Ed25519 public key.');
  }

  const contract = new Contract(contractId);
  return contract.call(
    'redeem_prescription_claim',
    nativeToScVal(params.tokenId, { type: 'string' }),
    new Address(params.pharmacyAddress).toScVal(),
  );
}

/**
 * Computes a human-readable countdown breakdown for patient UI display.
 */
export function computeExpirationCountdown(
  expiresAt: number,
  nowSeconds: number = Math.floor(Date.now() / 1000),
): ExpirationCountdown {
  const isExpired = nowSeconds > expiresAt;
  const totalRemainingSeconds = Math.max(0, Math.floor(expiresAt - nowSeconds));

  const days = Math.floor(totalRemainingSeconds / 86400);
  const hours = Math.floor((totalRemainingSeconds % 86400) / 3600);
  const minutes = Math.floor((totalRemainingSeconds % 3600) / 60);
  const seconds = totalRemainingSeconds % 60;

  const pad = (n: number) => String(n).padStart(2, '0');
  let formatted: string;
  if (isExpired || totalRemainingSeconds === 0) {
    formatted = isExpired ? 'Expired' : '00m 00s';
  } else if (days > 0) {
    formatted = `${days}d ${pad(hours)}h ${pad(minutes)}m ${pad(seconds)}s`;
  } else if (hours > 0) {
    formatted = `${pad(hours)}h ${pad(minutes)}m ${pad(seconds)}s`;
  } else {
    formatted = `${pad(minutes)}m ${pad(seconds)}s`;
  }

  return {
    days,
    hours,
    minutes,
    seconds,
    totalRemainingSeconds,
    isExpired,
    isExpiringSoon: !isExpired && totalRemainingSeconds <= EXPIRING_SOON_THRESHOLD_SECONDS,
    formatted,
  };
}
