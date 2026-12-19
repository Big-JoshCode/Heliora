/**
 * SEP-1 anchor discovery and SEP-10 Stellar Web Authentication.
 * Provides the JWT that SEP-38 `POST /quote` requires.
 *
 * Specs:
 * - https://github.com/stellar/stellar-protocol/blob/master/ecosystem/sep-0001.md
 * - https://github.com/stellar/stellar-protocol/blob/master/ecosystem/sep-0010.md
 */

import axios from 'axios';
import { StellarToml, WebAuth, TransactionBuilder, Keypair } from '@stellar/stellar-sdk';
import { STELLAR_CONFIG, type TransactionSigner } from '@/lib/stellar';

/** Anchor endpoints published in its stellar.toml. */
export interface AnchorEndpoints {
  homeDomain: string;
  quoteServer: string;
  webAuthEndpoint: string;
  signingKey: string;
}

/** Refresh the token this many seconds before its `exp`, so it never expires mid-request. */
const TOKEN_EXPIRY_SKEW_SECONDS = 60;

export class RateLimitError extends Error {
  retryAfterMs: number;
  constructor(retryAfterMs: number, message = 'Rate limited. Please wait before retrying.') {
    super(message);
    this.name = 'RateLimitError';
    this.retryAfterMs = retryAfterMs;
  }
}

/** Parses Retry-After header (seconds or HTTP-date) into milliseconds. */
export function parseRetryAfter(value: unknown): number | null {
  if (value === undefined || value === null || value === '') return null;
  const seconds = typeof value === 'number' ? value : Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.round(seconds * 1000);
  const dateMs = Date.parse(String(value));
  if (Number.isFinite(dateMs)) return Math.max(0, dateMs - Date.now());
  return null;
}

function backoffDelayMs(attempt: number, retryAfterMs: number | null): number {
  const base = Math.min(1000 * 2 ** Math.max(0, attempt - 1), 8000);
  return Math.max(base, retryAfterMs ?? 0);
}

async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

const anchorCache = new Map<string, Promise<AnchorEndpoints>>();
// Kept in memory only: a SEP-10 JWT is a bearer credential and is never persisted.
const tokenCache = new Map<string, { token: string; exp: number }>();

/**
 * Resolves `ANCHOR_QUOTE_SERVER`, `WEB_AUTH_ENDPOINT` and `SIGNING_KEY` from the
 * anchor's stellar.toml. Each domain is resolved once per session.
 */
export function resolveAnchor(homeDomain: string): Promise<AnchorEndpoints> {
  let cached = anchorCache.get(homeDomain);
  if (!cached) {
    cached = StellarToml.Resolver.resolve(homeDomain).then((toml) => {
      const { ANCHOR_QUOTE_SERVER, WEB_AUTH_ENDPOINT, SIGNING_KEY } = toml;
      if (!ANCHOR_QUOTE_SERVER || !WEB_AUTH_ENDPOINT || !SIGNING_KEY) {
        throw new Error(`${homeDomain} does not support SEP-38 quotes with SEP-10 authentication.`);
      }
      return {
        homeDomain,
        quoteServer: ANCHOR_QUOTE_SERVER.replace(/\/+$/, ''),
        webAuthEndpoint: WEB_AUTH_ENDPOINT,
        signingKey: SIGNING_KEY,
      };
    });
    cached.catch(() => anchorCache.delete(homeDomain));
    anchorCache.set(homeDomain, cached);
  }
  return cached;
}

/** Reads the `exp` claim (seconds) from a JWT payload. The anchor verifies the signature, not the client. */
export function jwtExpiry(token: string): number {
  const payload = token.split('.')[1];
  if (!payload) throw new Error('SEP-10: malformed token.');
  const json = atob(
    payload
      .replace(/-/g, '+')
      .replace(/_/g, '/')
      .padEnd(Math.ceil(payload.length / 4) * 4, '='),
  );
  const { exp } = JSON.parse(json) as { exp?: number };
  if (typeof exp !== 'number') throw new Error('SEP-10: token has no expiry.');
  return exp;
}

/**
 * Returns a SEP-10 JWT for `account`, reusing a cached token until shortly before it expires.
 *
 * Flow: GET challenge → validate it (sequence 0, server signature, time bounds,
 * `<home_domain> auth` and `web_auth_domain` operations) → sign it with the
 * wallet → POST it → receive the token.
 */
export async function getSep10Token(
  anchor: AnchorEndpoints,
  account: string,
  sign: TransactionSigner,
): Promise<string> {
  const cacheKey = `${anchor.webAuthEndpoint}|${account}`;
  const cached = tokenCache.get(cacheKey);
  if (cached && cached.exp - TOKEN_EXPIRY_SKEW_SECONDS > Date.now() / 1000) return cached.token;

  const maxAttempts = 3;
  let challenge: { transaction: string; network_passphrase?: string } | null = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const res = await axios.get<{ transaction: string; network_passphrase?: string }>(
        anchor.webAuthEndpoint,
        { params: { account, home_domain: anchor.homeDomain } },
      );
      challenge = res.data;
      break;
    } catch (err) {
      const status = axios.isAxiosError(err) ? err.response?.status : undefined;
      const retryAfterMs = axios.isAxiosError(err)
        ? parseRetryAfter(err.response?.headers?.['retry-after'])
        : null;
      if (status === 429 && attempt < maxAttempts) {
        await sleep(backoffDelayMs(attempt, retryAfterMs));
        continue;
      }
      if (status === 429) {
        throw new RateLimitError(retryAfterMs ?? backoffDelayMs(attempt, null));
      }
      throw err;
    }
  }
  if (!challenge) throw new Error('SEP-10: challenge request failed.');

  if (challenge.network_passphrase && challenge.network_passphrase !== STELLAR_CONFIG.passphrase) {
    throw new Error('SEP-10: the anchor challenge is for a different Stellar network.');
  }

  const signed = await signChallenge(
    challenge.transaction,
    anchor.signingKey,
    anchor.homeDomain,
    new URL(anchor.webAuthEndpoint).hostname,
    account,
    sign,
  );

  let token: string | null = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const { data } = await axios.post<{ token: string }>(anchor.webAuthEndpoint, {
        transaction: signed,
      });
      token = data.token;
      break;
    } catch (err) {
      const status = axios.isAxiosError(err) ? err.response?.status : undefined;
      const retryAfterMs = axios.isAxiosError(err)
        ? parseRetryAfter(err.response?.headers?.['retry-after'])
        : null;
      if (status === 429 && attempt < maxAttempts) {
        await sleep(backoffDelayMs(attempt, retryAfterMs));
        continue;
      }
      if (status === 429) {
        throw new RateLimitError(retryAfterMs ?? backoffDelayMs(attempt, null));
      }
      throw err;
    }
  }
  if (!token) throw new Error('SEP-10: token request failed.');

  tokenCache.set(cacheKey, { token, exp: jwtExpiry(token) });
  return token;
}

export interface StrictChallengeOptions {
  serverSigningKey: string;
  homeDomain: string;
  webAuthDomain: string;
  account?: string;
  networkPassphrase?: string;
  strict?: boolean;
  expectedServerSigningKey?: string;
  expectedHomeDomain?: string;
  maxValidityWindowSeconds?: number;
}

/** Maximum challenge validity window in strict mode (5 minutes = 300 seconds). */
export const MAX_CHALLENGE_VALIDITY_WINDOW_SECONDS = 300;

/**
 * Validates a SEP-10 challenge transaction in strict mode:
 * 1. Enforces sequence number is 0.
 * 2. Enforces valid time bounds within a 5-minute (300s) validity window and non-expired.
 * 3. Verifies server signature against expected key (NEXT_PUBLIC_AUTH_SIGNING_KEY).
 * 4. Verifies home domain and web auth domain matching.
 * 5. Verifies client account ID matches target account if supplied.
 */
export function verifyStrictSep10Challenge(
  challengeXdr: string,
  options: StrictChallengeOptions,
): { clientAccountID: string; matchedHomeDomain: string } {
  const {
    serverSigningKey,
    homeDomain,
    webAuthDomain,
    account,
    networkPassphrase = STELLAR_CONFIG.passphrase,
    strict = true,
    expectedServerSigningKey = process.env.NEXT_PUBLIC_AUTH_SIGNING_KEY?.trim(),
    expectedHomeDomain = process.env.NEXT_PUBLIC_AUTH_HOME_DOMAIN?.trim(),
    maxValidityWindowSeconds = MAX_CHALLENGE_VALIDITY_WINDOW_SECONDS,
  } = options;

  // 1. In strict mode, verify server signing key matches configured key if set
  if (strict && expectedServerSigningKey && serverSigningKey !== expectedServerSigningKey) {
    throw new Error('SEP-10: Server signing key does not match configured NEXT_PUBLIC_AUTH_SIGNING_KEY.');
  }

  // 2. In strict mode, verify home domain matches configured domain if set
  if (strict && expectedHomeDomain && homeDomain !== expectedHomeDomain) {
    throw new Error('SEP-10: Home domain does not match configured NEXT_PUBLIC_AUTH_HOME_DOMAIN.');
  }

  // 3. Parse transaction envelope to inspect sequence and time bounds
  let tx;
  try {
    tx = TransactionBuilder.fromXDR(challengeXdr, networkPassphrase);
  } catch (err) {
    throw new Error(
      `SEP-10: Failed to decode challenge transaction XDR: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  // 4. Enforce sequence number 0
  if (tx.sequence !== '0') {
    throw new Error('SEP-10: Challenge transaction sequence number must be 0.');
  }

  // 5. Enforce 5-minute validity window on challenge nonces
  if (!tx.timeBounds) {
    throw new Error('SEP-10: Challenge transaction missing required time bounds.');
  }

  const minTime = Number(tx.timeBounds.minTime);
  const maxTime = Number(tx.timeBounds.maxTime);

  if (isNaN(minTime) || isNaN(maxTime) || maxTime <= minTime) {
    throw new Error('SEP-10: Invalid challenge transaction time bounds.');
  }

  const validityWindow = maxTime - minTime;
  if (strict && validityWindow > maxValidityWindowSeconds) {
    throw new Error(
      `SEP-10: Challenge validity window exceeds ${maxValidityWindowSeconds} seconds (5 minutes).`,
    );
  }

  const now = Math.floor(Date.now() / 1000);
  // Allow 60s clock skew
  if (now > maxTime + 60) {
    throw new Error('SEP-10: Challenge transaction has expired.');
  }
  if (now < minTime - 60) {
    throw new Error('SEP-10: Challenge transaction is not yet valid.');
  }

  // 6. Verify server signature exists and is cryptographically valid
  if (!tx.signatures || tx.signatures.length === 0) {
    throw new Error('SEP-10: Challenge transaction contains no signatures.');
  }

  let serverKp: Keypair;
  try {
    serverKp = Keypair.fromPublicKey(serverSigningKey);
  } catch {
    throw new Error('SEP-10: Invalid server signing public key.');
  }

  const txHash = tx.hash();
  const hasValidServerSig = tx.signatures.some((sig) => {
    try {
      return serverKp.verify(txHash, sig.signature());
    } catch {
      return false;
    }
  });

  if (!hasValidServerSig) {
    throw new Error('SEP-10: Challenge transaction is not signed by the expected server key.');
  }

  // 7. Verify SEP-10 structural requirements via WebAuth.readChallengeTx
  const { clientAccountID, matchedHomeDomain } = WebAuth.readChallengeTx(
    challengeXdr,
    serverSigningKey,
    networkPassphrase,
    homeDomain,
    webAuthDomain,
  );

  if (account && clientAccountID !== account) {
    throw new Error('SEP-10: challenge was issued for a different account.');
  }

  return { clientAccountID, matchedHomeDomain };
}

/**
 * Validates a SEP-10 challenge in strict mode (sequence 0, server signature against
 * NEXT_PUBLIC_AUTH_SIGNING_KEY, 5-minute validity window on challenge nonces, home domain)
 * and signs it with the wallet. The signed envelope is returned for the auth server only.
 */
export async function signChallenge(
  challengeXdr: string,
  serverSigningKey: string,
  homeDomain: string,
  webAuthDomain: string,
  account: string,
  sign: TransactionSigner,
  strictOptions?: Partial<StrictChallengeOptions>,
): Promise<string> {
  // Throws if any strict SEP-10 challenge requirement is not met.
  verifyStrictSep10Challenge(challengeXdr, {
    serverSigningKey,
    homeDomain,
    webAuthDomain,
    account,
    ...strictOptions,
  });

  return sign(challengeXdr, STELLAR_CONFIG.passphrase, account);
}

