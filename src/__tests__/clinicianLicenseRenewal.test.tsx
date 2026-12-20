import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { Keypair, Networks } from '@stellar/stellar-sdk';
import ExpiringLicensesTable from '@/components/admin/ExpiringLicensesTable';
import {
  calculateDaysUntilExpiration,
  calculateSecondsUntilExpiration,
  classifyLicenseExpiration,
  ClinicianCredentialAttestation,
  findExpiringCredentials,
  LICENSE_RENEWAL_WINDOW_DAYS,
  LicenseRenewalVerificationCron,
  SECONDS_PER_DAY,
  type RegisteredClinicianCredential,
  type RenewalNoticeDispatcher,
} from '@/lib/clinicianCredentialAttestation';

const NOW = 1_800_000_000; // fixed Unix timestamp (seconds)
const DR_EXPIRED = Keypair.random().publicKey();
const DR_CRITICAL = Keypair.random().publicKey();
const DR_WARNING = Keypair.random().publicKey();
const DR_VALID = Keypair.random().publicKey();
const DR_REVOKED = Keypair.random().publicKey();

function makeCredential(
  overrides: Partial<RegisteredClinicianCredential> & {
    clinicianAddress: string;
    expiresAt: number;
  },
): RegisteredClinicianCredential {
  return {
    credentialType: 'MD',
    licenseNumber: 'MD-10001',
    issuer: 'State Medical Board',
    issuedAt: NOW - 365 * SECONDS_PER_DAY,
    metadata: { jurisdiction: 'California' },
    ...overrides,
  };
}

const SAMPLE_REGISTRY: RegisteredClinicianCredential[] = [
  makeCredential({
    clinicianAddress: DR_VALID,
    clinicianName: 'Dr. Valid Far',
    licenseNumber: 'MD-90001',
    email: 'valid@heliora.test',
    expiresAt: NOW + 45 * SECONDS_PER_DAY, // well outside 30d renewal window
  }),
  makeCredential({
    clinicianAddress: DR_WARNING,
    clinicianName: 'Dr. Amara Obi',
    licenseNumber: 'MD-20002',
    email: 'amara@heliora.test',
    expiresAt: NOW + 18 * SECONDS_PER_DAY, // 18d -> warning
  }),
  makeCredential({
    clinicianAddress: DR_CRITICAL,
    clinicianName: 'Dr. Musa Bello',
    licenseNumber: 'DO-30003',
    credentialType: 'DO',
    email: 'musa@heliora.test',
    expiresAt: NOW + 5 * SECONDS_PER_DAY, // 5d -> critical
  }),
  makeCredential({
    clinicianAddress: DR_EXPIRED,
    clinicianName: 'Dr. Clara Chen',
    licenseNumber: 'MD-40004',
    email: 'clara@heliora.test',
    expiresAt: NOW - 2 * SECONDS_PER_DAY, // -2d -> expired
  }),
  makeCredential({
    clinicianAddress: DR_REVOKED,
    clinicianName: 'Dr. Revoked',
    licenseNumber: 'MD-50005',
    revoked: true,
    expiresAt: NOW + 3 * SECONDS_PER_DAY, // revoked -> excluded
  }),
];

describe('clinician medical license expiration calculation (#338)', () => {
  it('calculates seconds and whole days until expiration accurately', () => {
    expect(calculateSecondsUntilExpiration(NOW + 100, NOW)).toBe(100);
    expect(calculateDaysUntilExpiration(NOW + 30 * SECONDS_PER_DAY, NOW)).toBe(30);
    expect(calculateDaysUntilExpiration(NOW + 29 * SECONDS_PER_DAY + 43_200, NOW)).toBe(29);
    expect(calculateDaysUntilExpiration(NOW + 12 * 3600, NOW)).toBe(0);
    expect(calculateDaysUntilExpiration(NOW, NOW)).toBe(0);
    expect(calculateDaysUntilExpiration(NOW - 2 * SECONDS_PER_DAY, NOW)).toBe(-2);
  });

  it('classifies severity across exact 30-day, 7-day, sub-day, and expired boundaries', () => {
    expect(LICENSE_RENEWAL_WINDOW_DAYS).toBe(30);
    expect(classifyLicenseExpiration(NOW + 30 * SECONDS_PER_DAY, NOW)).toBe('valid');
    expect(classifyLicenseExpiration(NOW + 30 * SECONDS_PER_DAY - 1, NOW)).toBe('warning');
    expect(classifyLicenseExpiration(NOW + 8 * SECONDS_PER_DAY, NOW)).toBe('warning');
    expect(classifyLicenseExpiration(NOW + 7 * SECONDS_PER_DAY, NOW)).toBe('critical');
    expect(classifyLicenseExpiration(NOW + 3600, NOW)).toBe('critical'); // 1h left -> still critical, not expired
    expect(classifyLicenseExpiration(NOW, NOW)).toBe('expired');
    expect(classifyLicenseExpiration(NOW - 1, NOW)).toBe('expired');
  });

  it('filters registry for expiration < 30 days, excludes revoked & valid, and sorts by urgency', () => {
    const expiring = findExpiringCredentials(SAMPLE_REGISTRY, { nowSeconds: NOW });
    expect(expiring.map((r) => r.credential.licenseNumber)).toEqual([
      'MD-40004', // expired (-2d)
      'DO-30003', // critical (5d)
      'MD-20002', // warning (18d)
    ]);
    expect(expiring.map((r) => r.severity)).toEqual(['expired', 'critical', 'warning']);

    const nonExpiredOnly = findExpiringCredentials(SAMPLE_REGISTRY, {
      nowSeconds: NOW,
      includeExpired: false,
    });
    expect(nonExpiredOnly.map((r) => r.credential.licenseNumber)).toEqual(['DO-30003', 'MD-20002']);
  });

  it('prepares Soroban ledger-timestamp registry query descriptor', () => {
    const attestation = new ClinicianCredentialAttestation('CCRED123', Networks.TESTNET);
    const query = attestation.prepareExpiringRegistryQueryForSoroban(30, NOW);
    expect(query).toEqual({
      contractId: 'CCRED123',
      networkPassphrase: Networks.TESTNET,
      method: 'list_expiring_credentials',
      params: {
        now_timestamp: NOW,
        max_expires_at: NOW + 30 * SECONDS_PER_DAY,
      },
    });
  });
});

describe('LicenseRenewalVerificationCron', () => {
  it('queries registry, dispatches automated email and in-app notices, and deduplicates within cooldown', async () => {
    const dispatcher: jest.Mocked<RenewalNoticeDispatcher> = {
      sendEmail: jest.fn().mockResolvedValue(undefined),
      sendInApp: jest.fn().mockResolvedValue(undefined),
    };
    const registry = {
      listCredentials: jest.fn().mockResolvedValue(SAMPLE_REGISTRY),
    };

    const cron = new LicenseRenewalVerificationCron({
      registry,
      dispatcher,
      noticeCooldownSeconds: SECONDS_PER_DAY,
    });

    const first = await cron.runOnce(NOW);
    expect(first.totalScanned).toBe(5);
    expect(first.expiringLicenses).toHaveLength(3);
    expect(first.noticesDispatched).toHaveLength(3);
    expect(first.skippedDuplicateNotices).toBe(0);
    expect(dispatcher.sendEmail).toHaveBeenCalledTimes(3);
    expect(dispatcher.sendInApp).toHaveBeenCalledTimes(3);
    expect(first.noticesDispatched.every((n) => n.status === 'sent')).toBe(true);

    // Second run 1 hour later -> deduplicated within 24h cooldown
    const second = await cron.runOnce(NOW + 3600);
    expect(second.noticesDispatched).toHaveLength(0);
    expect(second.skippedDuplicateNotices).toBe(3);

    // Run 12 days later -> Dr. Amara Obi transitions from warning (18d) -> critical (6d) and gets escalated notice
    const third = await cron.runOnce(NOW + 12 * SECONDS_PER_DAY);
    expect(third.noticesDispatched.length).toBeGreaterThanOrEqual(1);
    expect(
      third.noticesDispatched.some(
        (n) => n.licenseNumber === 'MD-20002' && n.severity === 'critical',
      ),
    ).toBe(true);
  });

  it('starts and stops periodic cron execution cleanly', async () => {
    jest.useFakeTimers();
    const listCredentials = jest.fn().mockResolvedValue([]);
    const cron = new LicenseRenewalVerificationCron({
      registry: { listCredentials },
    });

    cron.start(60_000, true);
    expect(cron.isRunning()).toBe(true);
    expect(listCredentials).toHaveBeenCalledTimes(1);

    await jest.advanceTimersByTimeAsync(60_000);
    expect(listCredentials).toHaveBeenCalledTimes(2);

    cron.stop();
    expect(cron.isRunning()).toBe(false);
    await jest.advanceTimersByTimeAsync(120_000);
    expect(listCredentials).toHaveBeenCalledTimes(2);
    jest.useRealTimers();
  });
});

describe('ExpiringLicensesTable admin component', () => {
  it('renders expiring licenses with warning badges, dispatches automated notices, and supports filtering', async () => {
    const dispatcher: jest.Mocked<RenewalNoticeDispatcher> = {
      sendEmail: jest.fn().mockResolvedValue(undefined),
      sendInApp: jest.fn().mockResolvedValue(undefined),
    };

    render(
      <ExpiringLicensesTable
        credentials={SAMPLE_REGISTRY}
        dispatcher={dispatcher}
        nowSeconds={NOW}
        autoStartCron={false}
      />,
    );

    expect(await screen.findByText('Dr. Clara Chen')).toBeInTheDocument();
    expect(screen.getByText('Dr. Musa Bello')).toBeInTheDocument();
    expect(screen.getByText('Dr. Amara Obi')).toBeInTheDocument();
    expect(screen.queryByText('Dr. Valid Far')).not.toBeInTheDocument();

    // Warning badges rendered
    expect(screen.getByText('Expired')).toBeInTheDocument();
    expect(screen.getByText('Critical (≤7d)')).toBeInTheDocument();
    expect(screen.getByText('Expiring (<30d)')).toBeInTheDocument();

    // Automated email + in-app notices dispatched on initial scan
    await waitFor(() => {
      expect(dispatcher.sendEmail).toHaveBeenCalledTimes(3);
      expect(dispatcher.sendInApp).toHaveBeenCalledTimes(3);
    });
    expect(screen.getAllByText('Email + In-App sent')).toHaveLength(3);

    // Filter to Critical only
    fireEvent.click(screen.getByRole('button', { name: 'Critical ≤7d (1)' }));
    expect(screen.getByText('Dr. Musa Bello')).toBeInTheDocument();
    expect(screen.queryByText('Dr. Clara Chen')).not.toBeInTheDocument();

    // Manual resend notice triggers dispatcher
    fireEvent.click(screen.getByRole('button', { name: 'Resend Notice' }));
    await waitFor(() => {
      expect(dispatcher.sendEmail).toHaveBeenCalledTimes(4);
      expect(dispatcher.sendInApp).toHaveBeenCalledTimes(4);
    });
  });
});
