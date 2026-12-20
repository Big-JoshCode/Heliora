import { Keypair, StrKey } from '@stellar/stellar-sdk';

interface CredentialAttestationData {
  clinicianAddress: string;
  credentialType: 'MD' | 'DO' | 'RN' | 'PA' | 'NP' | 'SPECIALIST';
  licenseNumber: string;
  issuer: string;
  issuedAt: number;
  expiresAt: number;
  specialties?: string[];
  metadata?: {
    jurisdiction?: string;
    verificationUrl?: string;
    registrationBody?: string;
  };
}

interface NFTMetadata {
  name: string;
  description: string;
  image: string;
  attributes: Array<{
    trait_type: string;
    value: string;
  }>;
}

interface SBTMetadata extends NFTMetadata {
  soulbound: true;
  transferable: false;
  burnable: true;
}

class ClinicianCredentialAttestation {
  private sorobanContractId: string;
  private networkPassphrase: string;

  constructor(contractId: string, networkPassphrase: string) {
    this.sorobanContractId = contractId;
    this.networkPassphrase = networkPassphrase;
  }

  /**
   * Generate a verifiable credential hash for a clinician
   * Combines credential data with digital signature for immutability
   */
  generateCredentialHash(credentialData: CredentialAttestationData, issuerKeypair: Keypair): string {
    const payload = JSON.stringify({
      clinician: credentialData.clinicianAddress,
      type: credentialData.credentialType,
      license: credentialData.licenseNumber,
      issued: credentialData.issuedAt,
      expires: credentialData.expiresAt,
      issuer: credentialData.issuer,
      specialties: credentialData.specialties || [],
      metadata: credentialData.metadata || {},
    });

    const signature = issuerKeypair.sign(Buffer.from(payload)).toString('hex');
    const hash = Buffer.from(signature).toString('base64').substring(0, 64);

    return hash;
  }

  /**
   * Create an NFT metadata object for credential attestation
   * Used for non-soulbound credential tokens
   */
  createNFTMetadata(credentialData: CredentialAttestationData): NFTMetadata {
    return {
      name: `${credentialData.credentialType} - ${credentialData.clinicianAddress.substring(0, 8)}`,
      description: `Medical License Attestation - ${credentialData.licenseNumber}`,
      image: this.generateCredentialQRCode(credentialData),
      attributes: [
        {
          trait_type: 'Credential Type',
          value: credentialData.credentialType,
        },
        {
          trait_type: 'License Number',
          value: credentialData.licenseNumber,
        },
        {
          trait_type: 'Issuer',
          value: credentialData.issuer,
        },
        {
          trait_type: 'Specialties',
          value: credentialData.specialties?.join(', ') || 'General',
        },
        {
          trait_type: 'Issued Date',
          value: new Date(credentialData.issuedAt * 1000).toISOString(),
        },
        {
          trait_type: 'Expiry Date',
          value: new Date(credentialData.expiresAt * 1000).toISOString(),
        },
        {
          trait_type: 'Jurisdiction',
          value: credentialData.metadata?.jurisdiction || 'Unknown',
        },
      ],
    };
  }

  /**
   * Create an SBT (Soulbound Token) metadata object for credentials
   * SBTs are non-transferable, ensuring credentials stay with clinician
   */
  createSBTMetadata(credentialData: CredentialAttestationData): SBTMetadata {
    return {
      ...this.createNFTMetadata(credentialData),
      soulbound: true,
      transferable: false,
      burnable: true,
    };
  }

  /**
   * Validate a credential's expiration status
   */
  isCredentialValid(expiresAt: number): boolean {
    const now = Math.floor(Date.now() / 1000);
    return expiresAt > now;
  }

  /**
   * Generate QR code representation for credential (base64 data URI)
   * Contains credential hash and verification URL
   */
  private generateCredentialQRCode(credentialData: CredentialAttestationData): string {
    const svgQR = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 200">
      <rect fill="white" width="200" height="200"/>
      <text x="100" y="100" text-anchor="middle" dominant-baseline="middle" font-size="12">
        ${credentialData.licenseNumber}
      </text>
    </svg>`;

    return `data:image/svg+xml;base64,${Buffer.from(svgQR).toString('base64')}`;
  }

  /**
   * Prepare credential data for Soroban contract invocation
   * Encodes all credential information for on-chain storage
   */
  prepareCredentialForSoroban(credentialData: CredentialAttestationData, issuerKeypair: Keypair) {
    const hash = this.generateCredentialHash(credentialData, issuerKeypair);
    const sbtMetadata = this.createSBTMetadata(credentialData);

    return {
      contractId: this.sorobanContractId,
      method: 'issue_credential',
      params: {
        clinician: credentialData.clinicianAddress,
        credential_type: credentialData.credentialType,
        license_number: credentialData.licenseNumber,
        issuer: credentialData.issuer,
        issued_at: credentialData.issuedAt,
        expires_at: credentialData.expiresAt,
        credential_hash: hash,
        metadata_uri: `data:application/json;base64,${Buffer.from(JSON.stringify(sbtMetadata)).toString('base64')}`,
        is_sbt: true,
      },
    };
  }

  /**
   * Verify a credential signature using the issuer's public key
   */
  verifyCredentialSignature(
    credentialData: CredentialAttestationData,
    signature: string,
    issuerPublicKey: string,
  ): boolean {
    try {
      if (!StrKey.isValidEd25519PublicKey(issuerPublicKey)) {
        return false;
      }

      const keypair = Keypair.fromPublicKey(issuerPublicKey);
      const payload = JSON.stringify({
        clinician: credentialData.clinicianAddress,
        type: credentialData.credentialType,
        license: credentialData.licenseNumber,
        issued: credentialData.issuedAt,
        expires: credentialData.expiresAt,
        issuer: credentialData.issuer,
        specialties: credentialData.specialties || [],
        metadata: credentialData.metadata || {},
      });

      const signatureBuffer = Buffer.from(signature, 'hex');
      return keypair.verify(Buffer.from(payload), signatureBuffer);
    } catch {
      return false;
    }
  }

  /**
   * Revoke a credential by marking it as expired
   * Returns updated credential with new expiration date
   */
  revokeCredential(credentialData: CredentialAttestationData): CredentialAttestationData {
    return {
      ...credentialData,
      expiresAt: Math.floor(Date.now() / 1000),
    };
  }

  /**
   * Renew a credential by extending its expiration date
   */
  renewCredential(
    credentialData: CredentialAttestationData,
    renewalPeriodDays: number,
  ): CredentialAttestationData {
    const newExpiresAt = Math.floor(Date.now() / 1000) + renewalPeriodDays * 24 * 60 * 60;

    return {
      ...credentialData,
      expiresAt: newExpiresAt,
      issuedAt: Math.floor(Date.now() / 1000),
    };
  }

  /**
   * Aggregate multiple credentials for a clinician
   * Useful for credentials with multiple specialties or issuing bodies
   */
  aggregateCredentials(credentials: CredentialAttestationData[]): {
    clinicianAddress: string;
    credentials: CredentialAttestationData[];
    aggregatedAt: number;
    allValid: boolean;
  } {
    const now = Math.floor(Date.now() / 1000);
    const allValid = credentials.every((cred) => cred.expiresAt > now);

    return {
      clinicianAddress: credentials[0]?.clinicianAddress || '',
      credentials,
      aggregatedAt: now,
      allValid,
    };
  }

  /**
   * Prepares a Soroban credential registry query for licenses expiring within
   * `thresholdDays` based on explicit ledger timestamps (Unix seconds), rather
   * than relying on storage entry TTLs which third parties can extend.
   */
  prepareExpiringRegistryQueryForSoroban(
    thresholdDays = LICENSE_RENEWAL_WINDOW_DAYS,
    nowSeconds = Math.floor(Date.now() / 1000),
  ) {
    return {
      contractId: this.sorobanContractId,
      networkPassphrase: this.networkPassphrase,
      method: 'list_expiring_credentials',
      params: {
        now_timestamp: nowSeconds,
        max_expires_at: nowSeconds + thresholdDays * SECONDS_PER_DAY,
      },
    };
  }
}

/* ── Automated Medical License Renewal Verification Cron (#338) ────── */

export const LICENSE_RENEWAL_WINDOW_DAYS = 30;
export const CRITICAL_RENEWAL_WINDOW_DAYS = 7;
export const SECONDS_PER_DAY = 86_400;
export const DEFAULT_CRON_INTERVAL_MS = 60 * 60 * 1000; // 1 hour
export const DEFAULT_NOTICE_COOLDOWN_SECONDS = SECONDS_PER_DAY; // 24 hours
export const LICENSE_RENEWAL_EVENT_NAME = 'heliora:license-renewal-notice';

export type LicenseExpirySeverity = 'expired' | 'critical' | 'warning' | 'valid';
export type ExpiringSeverity = Exclude<LicenseExpirySeverity, 'valid'>;
export type RenewalNoticeChannel = 'email' | 'in_app';

export interface RegisteredClinicianCredential extends CredentialAttestationData {
  clinicianName?: string;
  email?: string;
  revoked?: boolean;
}

export interface ExpiringLicenseRecord {
  credential: RegisteredClinicianCredential;
  /** Exact remaining time in seconds (<= 0 when already expired). */
  secondsRemaining: number;
  /** Whole days remaining (<= 0 when expired or < 24h left; inspect `severity` for status). */
  daysRemaining: number;
  severity: ExpiringSeverity;
  expiresAtIso: string;
}

export interface RenewalNoticeRecord {
  noticeId: string;
  clinicianAddress: string;
  clinicianName: string;
  licenseNumber: string;
  credentialType: CredentialAttestationData['credentialType'];
  daysRemaining: number;
  severity: ExpiringSeverity;
  channels: RenewalNoticeChannel[];
  email?: string;
  subject: string;
  message: string;
  dispatchedAt: number;
  status: 'sent' | 'failed';
  error?: string;
}

export interface CredentialRegistrySource {
  listCredentials(): Promise<RegisteredClinicianCredential[]>;
}

export interface RenewalNoticeDispatcher {
  sendEmail(params: {
    to: string;
    subject: string;
    body: string;
    licenseNumber: string;
    clinicianAddress: string;
  }): Promise<void>;
  sendInApp(params: {
    recipientAddress: string;
    title: string;
    message: string;
    severity: ExpiringSeverity;
    licenseNumber: string;
  }): Promise<void>;
}

export interface LicenseRenewalCronReport {
  runAt: number;
  thresholdDays: number;
  totalScanned: number;
  expiringLicenses: ExpiringLicenseRecord[];
  noticesDispatched: RenewalNoticeRecord[];
  skippedDuplicateNotices: number;
}

export interface LicenseRenewalCronOptions {
  registry: CredentialRegistrySource;
  dispatcher?: RenewalNoticeDispatcher;
  thresholdDays?: number;
  /** Minimum seconds before re-sending a notice for the same license & severity tier. */
  noticeCooldownSeconds?: number;
  includeExpired?: boolean;
  onReport?: (report: LicenseRenewalCronReport) => void;
}

/**
 * Computes remaining seconds until `expiresAtSeconds` relative to `nowSeconds`.
 *
 * Time: O(1). Space: O(1).
 */
export function calculateSecondsUntilExpiration(
  expiresAtSeconds: number,
  nowSeconds = Math.floor(Date.now() / 1000),
): number {
  return expiresAtSeconds - nowSeconds;
}

/**
 * Computes whole days remaining until expiration using exact Unix-second math.
 * Returns negative values for licenses expired more than 24h ago.
 *
 * Time: O(1). Space: O(1).
 */
export function calculateDaysUntilExpiration(
  expiresAtSeconds: number,
  nowSeconds = Math.floor(Date.now() / 1000),
): number {
  return Math.floor((expiresAtSeconds - nowSeconds) / SECONDS_PER_DAY);
}

/**
 * Classifies a medical license expiration timestamp against the renewal window:
 * - `<= 0s`             -> `expired`
 * - `<= 7 days`         -> `critical`
 * - `< thresholdDays`   -> `warning` (strictly `< 30 days` by default)
 * - `>= thresholdDays`  -> `valid`
 *
 * Time: O(1). Space: O(1).
 */
export function classifyLicenseExpiration(
  expiresAtSeconds: number,
  nowSeconds = Math.floor(Date.now() / 1000),
  thresholdDays = LICENSE_RENEWAL_WINDOW_DAYS,
): LicenseExpirySeverity {
  const secondsRemaining = calculateSecondsUntilExpiration(expiresAtSeconds, nowSeconds);
  if (secondsRemaining <= 0) return 'expired';
  if (secondsRemaining <= CRITICAL_RENEWAL_WINDOW_DAYS * SECONDS_PER_DAY) return 'critical';
  if (secondsRemaining < thresholdDays * SECONDS_PER_DAY) return 'warning';
  return 'valid';
}

/**
 * Filters a credential registry snapshot for non-revoked clinician licenses
 * expiring in strictly less than `thresholdDays` (default 30 days), sorted
 * ascending by urgency (`expiresAt` ascending).
 *
 * Time: O(N + K log K) where N is total credentials and K <= N are expiring.
 * Space: O(K).
 */
export function findExpiringCredentials(
  credentials: readonly RegisteredClinicianCredential[],
  options?: {
    nowSeconds?: number;
    thresholdDays?: number;
    includeExpired?: boolean;
  },
): ExpiringLicenseRecord[] {
  const nowSeconds = options?.nowSeconds ?? Math.floor(Date.now() / 1000);
  const thresholdDays = options?.thresholdDays ?? LICENSE_RENEWAL_WINDOW_DAYS;
  const includeExpired = options?.includeExpired ?? true;

  const expiring: ExpiringLicenseRecord[] = [];
  for (const credential of credentials) {
    if (credential.revoked) continue;
    const severity = classifyLicenseExpiration(credential.expiresAt, nowSeconds, thresholdDays);
    if (severity === 'valid') continue;
    if (severity === 'expired' && !includeExpired) continue;

    const secondsRemaining = calculateSecondsUntilExpiration(credential.expiresAt, nowSeconds);
    const daysRemaining = calculateDaysUntilExpiration(credential.expiresAt, nowSeconds);

    expiring.push({
      credential,
      secondsRemaining,
      daysRemaining,
      severity,
      expiresAtIso: new Date(credential.expiresAt * 1000).toISOString(),
    });
  }

  expiring.sort((a, b) => a.credential.expiresAt - b.credential.expiresAt);
  return expiring;
}

/** Builds standardized subject and body text for email & in-app renewal notices. */
export function buildRenewalNoticeContent(record: ExpiringLicenseRecord): {
  subject: string;
  message: string;
} {
  const name =
    record.credential.clinicianName ||
    `${record.credential.clinicianAddress.slice(0, 6)}…${record.credential.clinicianAddress.slice(-4)}`;
  const expiryDate = record.expiresAtIso.slice(0, 10);

  if (record.severity === 'expired') {
    const overdueDays = Math.abs(record.daysRemaining);
    return {
      subject: `[Action Required] Medical License ${record.credential.licenseNumber} Expired`,
      message: `${name}, your ${record.credential.credentialType} license (${record.credential.licenseNumber}) expired on ${expiryDate}${overdueDays > 0 ? ` (${overdueDays}d ago)` : ''}. Submit renewed board documentation immediately to restore active prescribing privileges.`,
    };
  }

  const remainingLabel =
    record.daysRemaining === 0 ? 'less than 24 hours' : `${record.daysRemaining} day(s)`;

  return {
    subject: `[Renewal Notice] Medical License ${record.credential.licenseNumber} Expires in ${remainingLabel}`,
    message: `${name}, your ${record.credential.credentialType} license (${record.credential.licenseNumber}) expires on ${expiryDate} (${remainingLabel} remaining). Upload renewed credentials to maintain uninterrupted clinical access.`,
  };
}

/**
 * Default renewal notice dispatcher: emits in-app CustomEvents in the browser
 * and optionally POSTs email notices to a backend endpoint when configured.
 */
export function createDefaultRenewalNoticeDispatcher(options?: {
  emailEndpoint?: string;
  fetchImpl?: typeof fetch;
}): RenewalNoticeDispatcher {
  return {
    async sendEmail(params) {
      if (!options?.emailEndpoint) return;
      const fetchFn = options.fetchImpl ?? fetch;
      const response = await fetchFn(options.emailEndpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(params),
      });
      if (!response.ok) {
        throw new Error(`Renewal email endpoint responded with HTTP ${response.status}.`);
      }
    },
    async sendInApp(params) {
      if (typeof window !== 'undefined' && typeof CustomEvent !== 'undefined') {
        window.dispatchEvent(new CustomEvent(LICENSE_RENEWAL_EVENT_NAME, { detail: params }));
      }
    },
  };
}

/**
 * Automated cron runner that polls the clinician credential registry for
 * medical licenses expiring in < 30 days and dispatches deduplicated email
 * and in-app renewal notices (#338).
 *
 * Complexity per run:
 * - Time: O(N + K log K) for N registry credentials and K expiring entries;
 *   O(1) deduplication lookup per expiring license via Map.
 * - Space: O(K) for report entries and deduplication timestamps.
 */
export class LicenseRenewalVerificationCron {
  private readonly registry: CredentialRegistrySource;
  private readonly dispatcher: RenewalNoticeDispatcher;
  private readonly thresholdDays: number;
  private readonly noticeCooldownSeconds: number;
  private readonly includeExpired: boolean;
  private readonly onReport?: (report: LicenseRenewalCronReport) => void;

  private readonly lastNotified = new Map<string, number>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private inFlightPromise: Promise<LicenseRenewalCronReport> | null = null;
  private lastReport: LicenseRenewalCronReport | null = null;

  constructor(options: LicenseRenewalCronOptions) {
    this.registry = options.registry;
    this.dispatcher = options.dispatcher ?? createDefaultRenewalNoticeDispatcher();
    this.thresholdDays = options.thresholdDays ?? LICENSE_RENEWAL_WINDOW_DAYS;
    this.noticeCooldownSeconds =
      options.noticeCooldownSeconds ?? DEFAULT_NOTICE_COOLDOWN_SECONDS;
    this.includeExpired = options.includeExpired ?? true;
    if (options.onReport) {
      this.onReport = options.onReport;
    }
  }

  private dedupeKey(record: ExpiringLicenseRecord): string {
    return `${record.credential.clinicianAddress}:${record.credential.licenseNumber}:${record.severity}`;
  }

  async dispatchNoticeFor(
    record: ExpiringLicenseRecord,
    nowSeconds = Math.floor(Date.now() / 1000),
  ): Promise<RenewalNoticeRecord> {
    const { subject, message } = buildRenewalNoticeContent(record);
    const clinicianName =
      record.credential.clinicianName ||
      `${record.credential.clinicianAddress.slice(0, 6)}…${record.credential.clinicianAddress.slice(-4)}`;
    const channels: RenewalNoticeChannel[] = [];
    const noticeId = `rn_${record.credential.licenseNumber}_${nowSeconds}`;

    try {
      await this.dispatcher.sendInApp({
        recipientAddress: record.credential.clinicianAddress,
        title: subject,
        message,
        severity: record.severity,
        licenseNumber: record.credential.licenseNumber,
      });
      channels.push('in_app');

      if (record.credential.email) {
        await this.dispatcher.sendEmail({
          to: record.credential.email,
          subject,
          body: message,
          licenseNumber: record.credential.licenseNumber,
          clinicianAddress: record.credential.clinicianAddress,
        });
        channels.push('email');
      }

      this.lastNotified.set(this.dedupeKey(record), nowSeconds);

      return {
        noticeId,
        clinicianAddress: record.credential.clinicianAddress,
        clinicianName,
        licenseNumber: record.credential.licenseNumber,
        credentialType: record.credential.credentialType,
        daysRemaining: record.daysRemaining,
        severity: record.severity,
        channels,
        ...(record.credential.email ? { email: record.credential.email } : {}),
        subject,
        message,
        dispatchedAt: nowSeconds,
        status: 'sent',
      };
    } catch (err) {
      return {
        noticeId,
        clinicianAddress: record.credential.clinicianAddress,
        clinicianName,
        licenseNumber: record.credential.licenseNumber,
        credentialType: record.credential.credentialType,
        daysRemaining: record.daysRemaining,
        severity: record.severity,
        channels,
        ...(record.credential.email ? { email: record.credential.email } : {}),
        subject,
        message,
        dispatchedAt: nowSeconds,
        status: 'failed',
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async runOnce(nowSeconds = Math.floor(Date.now() / 1000)): Promise<LicenseRenewalCronReport> {
    if (this.inFlightPromise) {
      return this.inFlightPromise;
    }

    const execute = async (): Promise<LicenseRenewalCronReport> => {
      try {
        const credentials = await this.registry.listCredentials();
        const expiringLicenses = findExpiringCredentials(credentials, {
          nowSeconds,
          thresholdDays: this.thresholdDays,
          includeExpired: this.includeExpired,
        });

        const noticesDispatched: RenewalNoticeRecord[] = [];
        let skippedDuplicateNotices = 0;

        for (const record of expiringLicenses) {
          const prevSentAt = this.lastNotified.get(this.dedupeKey(record));
          if (
            prevSentAt !== undefined &&
            nowSeconds - prevSentAt < this.noticeCooldownSeconds
          ) {
            skippedDuplicateNotices++;
            continue;
          }

          const notice = await this.dispatchNoticeFor(record, nowSeconds);
          noticesDispatched.push(notice);
        }

        const report: LicenseRenewalCronReport = {
          runAt: nowSeconds,
          thresholdDays: this.thresholdDays,
          totalScanned: credentials.length,
          expiringLicenses,
          noticesDispatched,
          skippedDuplicateNotices,
        };

        this.lastReport = report;
        this.onReport?.(report);
        return report;
      } finally {
        this.inFlightPromise = null;
      }
    };

    this.inFlightPromise = execute();
    return this.inFlightPromise;
  }

  start(intervalMs = DEFAULT_CRON_INTERVAL_MS, runImmediately = true): void {
    if (this.timer) return;
    if (runImmediately) {
      void this.runOnce();
    }
    this.timer = setInterval(() => {
      void this.runOnce();
    }, intervalMs);
  }

  stop(): void {
    if (!this.timer) return;
    clearInterval(this.timer);
    this.timer = null;
  }

  isRunning(): boolean {
    return this.timer !== null;
  }

  getLastReport(): LicenseRenewalCronReport | null {
    return this.lastReport;
  }

  clearNoticeHistory(): void {
    this.lastNotified.clear();
  }
}

export { ClinicianCredentialAttestation };
export type { CredentialAttestationData, NFTMetadata, SBTMetadata };
