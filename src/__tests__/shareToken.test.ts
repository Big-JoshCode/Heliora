/**
 * @jest-environment node
 */
import {
  AccessPermission,
  createShareToken,
  generateShareLink,
  hashShareToken,
  revokeShareToken,
  validateShareToken,
} from '@/lib/timeBoundAccess';

const GRANTER = 'GDRXE2BQUC3AZNPVFSCEZ76NJ3WWL25FYFK6RGZGIEKWE4SOOHSUJUJ6';
const GRANTEE = 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF';

describe('createShareToken (#283)', () => {
  it('mints a 256-bit base64url capability secret with the requested window', () => {
    const now = 1_700_000_000;
    const share = createShareToken({
      recordId: 'rec-1',
      granterAddress: GRANTER,
      expirationDays: 7,
      permissions: [AccessPermission.READ, AccessPermission.DOWNLOAD],
      nowSeconds: now,
    });
    expect(share.token).toMatch(/^[A-Za-z0-9_-]{43}$/); // 32 bytes, unpadded base64url
    expect(share.expiresAt).toBe(now + 7 * 24 * 60 * 60);
    expect(share.createdAt).toBe(now);
    expect(share.permissions).toEqual([AccessPermission.READ, AccessPermission.DOWNLOAD]);
  });

  it('is unguessable: 500 tokens are all distinct', () => {
    const tokens = new Set(
      Array.from({ length: 500 }, () => createShareToken({ recordId: 'r', granterAddress: GRANTER }).token),
    );
    expect(tokens.size).toBe(500);
  });

  it('honours ttlSeconds over expirationDays and rejects bad input', () => {
    const share = createShareToken({ recordId: 'r', granterAddress: GRANTER, ttlSeconds: 3600, nowSeconds: 100 });
    expect(share.expiresAt).toBe(3700);
    expect(() => createShareToken({ recordId: '', granterAddress: GRANTER })).toThrow('Record ID');
    expect(() => createShareToken({ recordId: 'r', granterAddress: 'not-a-key' })).toThrow('Ed25519');
    expect(() => createShareToken({ recordId: 'r', granterAddress: GRANTER, granteeAddress: 'bad' })).toThrow('Grantee');
  });
});

describe('validateShareToken / revokeShareToken (#283)', () => {
  const now = 1_700_000_000;
  const share = createShareToken({ recordId: 'r', granterAddress: GRANTER, ttlSeconds: 1000, nowSeconds: now });

  it('is valid before expiry, expired after, and revocable', () => {
    expect(validateShareToken(share, now + 10)).toMatchObject({ isValid: true, isExpired: false, remainingSeconds: 990 });
    expect(validateShareToken(share, now + 2000)).toMatchObject({ isValid: false, isExpired: true, remainingSeconds: 0 });

    const revoked = revokeShareToken(share, now + 5);
    expect(revoked.revokedAt).toBe(now + 5);
    expect(validateShareToken(revoked, now + 10)).toMatchObject({ isValid: false, isRevoked: true });
  });
});

describe('hashShareToken & generateShareLink (#283)', () => {
  it('hashes to a deterministic 64-char hex digest', async () => {
    const h1 = await hashShareToken('abc');
    const h2 = await hashShareToken('abc');
    expect(h1).toMatch(/^[0-9a-f]{64}$/);
    expect(h1).toBe(h2);
    expect(await hashShareToken('abd')).not.toBe(h1);
  });

  it('puts the secret in the URL fragment so it is not sent to servers', () => {
    const share = createShareToken({ recordId: 'rec-9', granterAddress: GRANTER, granteeAddress: GRANTEE, nowSeconds: 100, ttlSeconds: 60 });
    const link = generateShareLink(share, 'https://app.heliora.io/');
    expect(link).toContain(`#token=${share.token}`);
    expect(link).toContain('record=rec-9');
    expect(link).toContain('exp=160');
    // The secret must be after the '#', never in the query string.
    expect(link.split('#')[0]).not.toContain(share.token);
  });
});
