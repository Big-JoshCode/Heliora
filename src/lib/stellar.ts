import { Buffer } from 'buffer';
import {
  Asset,
  BASE_FEE,
  Contract,
  Keypair,
  Memo,
  Networks,
  Operation,
  StrKey,
  TransactionBuilder,
  hash as sha256,
  rpc,
  type Transaction,
  type xdr,
} from '@stellar/stellar-sdk';
import { signMessage, signTransaction } from '@stellar/freighter-api';
import { useCallback } from 'react';
import { useToast } from '@/hooks/useToast';
import { emitToast } from '@/components/ui/Toast';
import { traceHorizonCall, traceStellarTransaction, recordNodeHealthTelemetry } from '@/lib/sentry';

const TESTNET_ENDPOINTS = [
  'https://horizon-testnet.stellar.org',
  'https://testnet.stellar.lobstr.co',
  'https://stellar-testnet.blockdaemon.com',
];

const MAINNET_ENDPOINTS = [
  'https://horizon.stellar.org',
  'https://stellar-mainnet.blockdaemon.com',
  'https://mainnet.stellar.lobstr.co',
];

const LATENCY_THRESHOLD_MS = 2500;
const MAX_FAILURES = 3;

export interface EndpointHealth {
  url: string;
  lastLatency: number | null;
  latency?: number | null;
  failureCount: number;
  consecutiveFailures?: number;
  lastChecked: number;
  isHealthy: boolean;
  isAlive?: boolean;
}

const endpointHealth: Map<string, EndpointHealth> = new Map();

/* ─── Client-Side Rate Limiter & Circuit Breaker (#169) ─────────────────── */

export interface CircuitBreakerConfig {
  consecutiveFailuresThreshold?: number; // default: 5
  coolDownDurationMs?: number; // default: 30_000 (30 seconds)
  cacheTtlMs?: number; // default: 60_000 (60 seconds)
}

export type CircuitState = 'CLOSED' | 'OPEN' | 'HALF_OPEN';

/**
 * Token-bucket rate limiter enforcing client-side throughput boundaries.
 * Throttles outgoing requests to a maximum of 10 calls/second per client.
 *
 * Time: O(1) mathematical refill computation
 * Space: O(1) constant state
 */
export class TokenBucketRateLimiter {
  private tokens: number;
  private readonly capacity: number;
  private readonly refillRatePerSecond: number;
  private lastRefillTimestamp: number;

  constructor(capacity = 10, refillRatePerSecond = 10) {
    this.capacity = capacity;
    this.refillRatePerSecond = refillRatePerSecond;
    this.tokens = capacity;
    this.lastRefillTimestamp = Date.now();
  }

  private refill(): void {
    const now = Date.now();
    const elapsedSeconds = (now - this.lastRefillTimestamp) / 1000;
    if (elapsedSeconds > 0) {
      this.tokens = Math.min(this.capacity, this.tokens + elapsedSeconds * this.refillRatePerSecond);
      this.lastRefillTimestamp = now;
    }
  }

  public tryAcquire(tokensRequested = 1): boolean {
    this.refill();
    if (this.tokens >= tokensRequested) {
      this.tokens -= tokensRequested;
      return true;
    }
    return false;
  }

  public async acquire(tokensRequested = 1): Promise<void> {
    this.refill();
    if (this.tokens >= tokensRequested) {
      this.tokens -= tokensRequested;
      return;
    }

    const missingTokens = tokensRequested - this.tokens;
    const waitTimeMs = Math.ceil((missingTokens / this.refillRatePerSecond) * 1000);
    await new Promise((resolve) => setTimeout(resolve, waitTimeMs));
    this.refill();
    this.tokens = Math.max(0, this.tokens - tokensRequested);
  }

  public getAvailableTokens(): number {
    this.refill();
    return this.tokens;
  }

  public reset(): void {
    this.tokens = this.capacity;
    this.lastRefillTimestamp = Date.now();
  }
}

/**
 * Client-side DDoS circuit breaker protecting Soroban RPC & Horizon services.
 * Trips after 5 consecutive HTTP 429 / 503 responses, falling back to cached
 * state for 30 seconds and displaying a friendly cooldown toast notification.
 *
 * Time: O(1) state transitions
 * Space: O(K) bounded cache
 */
export class CircuitBreaker {
  private state: CircuitState = 'CLOSED';
  private consecutiveFailures = 0;
  private nextAttemptTimestamp = 0;
  private readonly failuresThreshold: number;
  private readonly coolDownMs: number;
  private readonly cache = new Map<string, { value: unknown; expiresAt: number }>();

  constructor(
    configOrThreshold: CircuitBreakerConfig | number = {},
    cooldownMs?: number,
  ) {
    if (typeof configOrThreshold === 'number') {
      this.failuresThreshold = configOrThreshold;
      this.coolDownMs = cooldownMs ?? 30_000;
    } else {
      this.failuresThreshold = configOrThreshold.consecutiveFailuresThreshold ?? 5;
      this.coolDownMs = configOrThreshold.coolDownDurationMs ?? 30_000;
    }
  }

  public getState(): CircuitState {
    if (this.state === 'OPEN' && Date.now() >= this.nextAttemptTimestamp) {
      this.state = 'HALF_OPEN';
    }
    return this.state;
  }

  public getConsecutiveFailures(): number {
    return this.consecutiveFailures;
  }

  public getStats(): { consecutiveFailures: number; state: CircuitState; failureThreshold: number } {
    return {
      consecutiveFailures: this.consecutiveFailures,
      state: this.getState(),
      failureThreshold: this.failuresThreshold,
    };
  }

  public recordSuccess(cacheKey?: string, value?: unknown, cacheTtlMs = 60_000): void {
    this.consecutiveFailures = 0;
    this.state = 'CLOSED';
    if (cacheKey && value !== undefined) {
      this.cache.set(cacheKey, { value, expiresAt: Date.now() + cacheTtlMs });
    }
  }

  public recordFailure(status?: number): void {
    if (status === 429 || status === 503) {
      this.consecutiveFailures++;
      if (this.consecutiveFailures >= this.failuresThreshold) {
        this.trip();
      }
    }
  }

  public trip(): void {
    this.state = 'OPEN';
    this.nextAttemptTimestamp = Date.now() + this.coolDownMs;
    emitToast('Network request limit reached; cooling down...', 'warning');
  }

  public getCachedValue<T>(cacheKey: string): T | null {
    const entry = this.cache.get(cacheKey);
    if (!entry) return null;
    return entry.value as T;
  }

  public getCached<T>(cacheKey: string): T | null {
    return this.getCachedValue<T>(cacheKey);
  }

  public setCachedValue<T>(cacheKey: string, value: T, ttlMs = 60_000): void {
    this.cache.set(cacheKey, { value, expiresAt: Date.now() + ttlMs });
  }

  public async execute<T>(fn: () => Promise<T>, cacheKey?: string): Promise<T> {
    const currentState = this.getState();
    if (currentState === 'OPEN') {
      if (cacheKey) {
        const cached = this.getCachedValue<T>(cacheKey);
        if (cached !== null) {
          return cached;
        }
      }
      throw new HorizonRequestError('Network request limit reached; cooling down...');
    }

    try {
      const result = await fn();
      this.recordSuccess(cacheKey, result);
      return result;
    } catch (err: unknown) {
      const status =
        (err as { response?: { status?: number } })?.response?.status ??
        (err as { status?: number })?.status;

      if (status === 429 || status === 503) {
        this.recordFailure(status);
      }

      if (this.getState() === 'OPEN' && cacheKey) {
        const cached = this.getCachedValue<T>(cacheKey);
        if (cached !== null) {
          return cached;
        }
      }

      throw err;
    }
  }

  public reset(): void {
    this.state = 'CLOSED';
    this.consecutiveFailures = 0;
    this.nextAttemptTimestamp = 0;
    this.cache.clear();
  }
}

export const globalRateLimiter = new TokenBucketRateLimiter(10, 10);
export const globalCircuitBreaker = new CircuitBreaker({
  consecutiveFailuresThreshold: 5,
  coolDownDurationMs: 30_000,
});

export async function executeResilientRequest<T>(
  fn: () => Promise<T>,
  cacheKey?: string,
): Promise<T> {
  // 1. Check Circuit Breaker state
  const state = globalCircuitBreaker.getState();
  if (state === 'OPEN') {
    if (cacheKey) {
      const cached = globalCircuitBreaker.getCachedValue<T>(cacheKey);
      if (cached !== null) {
        return cached;
      }
    }
    throw new HorizonRequestError('Network request limit reached; cooling down...');
  }

  // 2. Token-bucket throttle (maximum 10 calls/second)
  await globalRateLimiter.acquire(1);

  // 3. Execute with circuit feedback
  try {
    const result = await fn();
    globalCircuitBreaker.recordSuccess(cacheKey, result);
    return result;
  } catch (err: unknown) {
    const status =
      (err as { response?: { status?: number } })?.response?.status ??
      (err as { status?: number })?.status;

    if (status === 429 || status === 503) {
      globalCircuitBreaker.recordFailure(status);
    }

    if (globalCircuitBreaker.getState() === 'OPEN' && cacheKey) {
      const cached = globalCircuitBreaker.getCachedValue<T>(cacheKey);
      if (cached !== null) {
        return cached;
      }
    }

    throw err;
  }
}

/**
 * Global Stellar configuration for the application.
 *
 * This object defines the network, Horizon endpoint, and passphrase used by
 * the Stellar SDK in this frontend.
 *
 * Environment Variables (see README.md):
 * - NEXT_PUBLIC_STELLAR_NETWORK: Defines the network ('testnet' or 'mainnet'). Defaults to 'testnet'.
 * - NEXT_PUBLIC_HORIZON_URL: Defines the Horizon API URL. Defaults to the public testnet URL.
 *
 * Note: The passphrase is hardcoded to `Networks.TESTNET` currently. If you need to support
 * mainnet, ensure you map `NEXT_PUBLIC_STELLAR_NETWORK === 'mainnet'` to `Networks.PUBLIC`.
 */
const isMainnet = process.env.NEXT_PUBLIC_STELLAR_NETWORK === 'mainnet';
const endpoints = isMainnet ? MAINNET_ENDPOINTS : TESTNET_ENDPOINTS;

export const STELLAR_CONFIG = {
  network: process.env.NEXT_PUBLIC_STELLAR_NETWORK || 'testnet',
  horizonUrl: process.env.NEXT_PUBLIC_HORIZON_URL || endpoints[0]!,
  endpoints,
  passphrase: isMainnet ? Networks.PUBLIC : Networks.TESTNET,
  // SDF hosts a public Soroban RPC for testnet only; mainnet needs a provider URL.
  sorobanRpcUrl:
    process.env.NEXT_PUBLIC_SOROBAN_RPC_URL || (isMainnet ? '' : 'https://soroban-testnet.stellar.org'),
};

export const HORIZON_ENDPOINTS = STELLAR_CONFIG.endpoints;

function createHealthEntry(url: string): EndpointHealth {
  const entry: any = {
    url,
    lastLatency: null,
    failureCount: 0,
    lastChecked: 0,
    isHealthy: true,
  };
  Object.defineProperties(entry, {
    isAlive: {
      get() { return this.isHealthy; },
      set(v: boolean) { this.isHealthy = v; },
      enumerable: true,
      configurable: true,
    },
    consecutiveFailures: {
      get() { return this.failureCount; },
      set(v: number) { this.failureCount = v; },
      enumerable: true,
      configurable: true,
    },
    latency: {
      get() { return this.lastLatency; },
      set(v: number | null) { this.lastLatency = v; },
      enumerable: true,
      configurable: true,
    },
  });
  return entry;
}

function initializeEndpointHealth() {
  if (endpointHealth.size === 0) {
    STELLAR_CONFIG.endpoints.forEach((url) => {
      endpointHealth.set(url, createHealthEntry(url));
    });
  }
}

export function getEndpointHealthMap(): Map<string, EndpointHealth> {
  initializeEndpointHealth();
  return new Proxy(endpointHealth, {
    get(target, prop: string | symbol) {
      if (typeof prop === 'string' && target.has(prop)) {
        return target.get(prop);
      }
      const val = (target as any)[prop];
      return typeof val === 'function' ? val.bind(target) : val;
    },
    ownKeys(target) {
      return Array.from(target.keys());
    },
    getOwnPropertyDescriptor(target, prop: string | symbol) {
      if (typeof prop === 'string' && target.has(prop)) {
        return { configurable: true, enumerable: true, value: target.get(prop) };
      }
      return Object.getOwnPropertyDescriptor(target, prop);
    },
  });
}

export function simulateEndpointOutage(url: string, failureCount = 3) {
  initializeEndpointHealth();
  const health = endpointHealth.get(url);
  if (health) {
    health.failureCount = failureCount;
    health.isHealthy = false;
    health.lastChecked = Date.now();
    recordNodeHealthTelemetry(url, {
      isHealthy: health.isHealthy,
      latency: health.lastLatency,
      failureCount: health.failureCount,
      error: 'Simulated endpoint outage',
    });
  }
}

export function recoverEndpoint(url: string, latencyMs = 80) {
  initializeEndpointHealth();
  const health = endpointHealth.get(url);
  if (health) {
    health.failureCount = 0;
    health.isHealthy = true;
    health.lastLatency = latencyMs;
    health.lastChecked = Date.now();
    recordNodeHealthTelemetry(url, {
      isHealthy: health.isHealthy,
      latency: health.lastLatency,
      failureCount: health.failureCount,
    });
  }
}

export function resetAllEndpointHealth() {
  endpointHealth.clear();
  initializeEndpointHealth();
}

export async function checkEndpointHealth(url: string): Promise<number> {
  const baseUrl = url.replace(/\/+$/, '');
  const startTime = performance.now();
  try {
    let response = await fetch(`${baseUrl}/health`, {
      method: 'GET',
      signal: AbortSignal.timeout(5000),
    });

    // Public Stellar Horizon servers do not expose `/health` (returns 404);
    // fall back to Horizon's documented root status endpoint (`GET /`).
    if (response.status === 404) {
      response = await fetch(`${baseUrl}/`, {
        method: 'GET',
        signal: AbortSignal.timeout(5000),
      });
    }

    const latency = performance.now() - startTime;

    if (response.ok) {
      // Reject responses whose JSON body explicitly reports an unhealthy status.
      if (typeof response.json === 'function') {
        try {
          const payload = (await response.json()) as { status?: unknown } | null;
          if (payload && typeof payload === 'object' && typeof payload.status === 'string') {
            const normalized = payload.status.toLowerCase();
            if (normalized === 'unhealthy' || normalized === 'error' || normalized === 'down') {
              throw new Error(`Endpoint reported unhealthy status: ${payload.status}`);
            }
          }
        } catch (parseErr) {
          if (
            parseErr instanceof Error &&
            parseErr.message.startsWith('Endpoint reported unhealthy status:')
          ) {
            throw parseErr;
          }
          // Non-JSON or empty 200 response from proxies/mocks is treated as healthy.
        }
      }

      const health = endpointHealth.get(url);
      if (health) {
        health.lastLatency = latency;
        health.failureCount = 0;
        health.isHealthy = latency < LATENCY_THRESHOLD_MS;
        health.lastChecked = Date.now();
        recordNodeHealthTelemetry(url, {
          isHealthy: health.isHealthy,
          latency: health.lastLatency,
          failureCount: health.failureCount,
        });
      }
      return latency;
    }
    throw new Error(`Health check failed: ${response.status}`);
  } catch (err) {
    const health = endpointHealth.get(url);
    if (health) {
      health.failureCount++;
      health.isHealthy = health.failureCount < MAX_FAILURES;
      health.lastChecked = Date.now();
      recordNodeHealthTelemetry(url, {
        isHealthy: health.isHealthy,
        latency: health.lastLatency,
        failureCount: health.failureCount,
        error: err instanceof Error ? err.message : String(err),
      });
    }
    throw err;
  }
}

/* ─── Periodic Background Health Check Polling with Jittered Backoff (#352) ─── */

export const HEALTH_POLL_BASE_MS = 5_000;
export const HEALTH_POLL_MAX_MS = 60_000;
export const HEALTH_POLL_JITTER_RATIO = 0.2;

export type HealthServiceState = 'active' | 'offline';

export interface JitteredBackoffOptions {
  /** Base delay in ms on the first backoff step. Default: `5_000` (5s). */
  baseMs?: number;
  /** Maximum delay ceiling in ms. Default: `60_000` (60s). */
  maxMs?: number;
  /** Fractional randomized jitter around exponential delay (0.2 = ±20%). Default: `0.2`. */
  jitterRatio?: number;
  /** PRNG returning `[0, 1)` (injectable for deterministic unit testing). */
  randomFn?: () => number;
}

/**
 * Computes exponential backoff (`5s` → `60s`) with ±20% randomized jitter to
 * prevent synchronized thundering-herd polling after outages.
 *
 * `capped = min(maxMs, baseMs * 2^attempt)`
 * `jitterFactor = 1 + (random * 2 - 1) * jitterRatio`   ∈ [0.8, 1.2]
 * `delay = min(maxMs, max(0, round(capped * jitterFactor)))`
 *
 * Bounds (with defaults):
 * - attempt 0: [4_000, 6_000] ms
 * - attempt 1: [8_000, 12_000] ms
 * - attempt 2: [16_000, 24_000] ms
 * - attempt 3: [32_000, 48_000] ms
 * - attempt ≥4: [48_000, 60_000] ms
 *
 * Time: O(1). Space: O(1).
 */
export function calculateJitteredBackoffDelay(
  attempt: number,
  options: JitteredBackoffOptions = {},
): number {
  const baseMs = Math.max(0, options.baseMs ?? HEALTH_POLL_BASE_MS);
  const maxMs = Math.max(baseMs, options.maxMs ?? HEALTH_POLL_MAX_MS);
  const jitterRatio = Math.max(0, Math.min(1, options.jitterRatio ?? HEALTH_POLL_JITTER_RATIO));
  const randomFn = options.randomFn ?? Math.random;

  const safeAttempt = Math.max(0, Math.floor(attempt));
  const exponential = Math.min(maxMs, baseMs * Math.pow(2, safeAttempt));
  const sample = Math.max(0, Math.min(1, randomFn()));
  const jitterFactor = 1 + (sample * 2 - 1) * jitterRatio;

  return Math.min(maxMs, Math.max(0, Math.round(exponential * jitterFactor)));
}

export interface HealthPollerSnapshot {
  state: HealthServiceState;
  consecutiveFailures: number;
  lastCheckedAt: number | null;
  lastSuccessAt: number | null;
  nextDelayMs: number;
}

export interface BackgroundHealthPollerConfig extends JitteredBackoffOptions {
  /** Probe returning `true` (or resolving) when healthy; `false` or throwing when unhealthy. */
  probe: () => Promise<boolean | void>;
  /** Interval used while the service is healthy (default: `baseMs` = 5_000ms). */
  activeIntervalMs?: number;
  /** Callback fired on every state transition (e.g. `offline` → `active`). */
  onStateChange?: (state: HealthServiceState, snapshot: HealthPollerSnapshot) => void;
}

/**
 * Periodic background health poller with exponential backoff (5s→60s) + ±20% jitter.
 * Immediately restores `'active'` state and resets backoff the moment a probe succeeds.
 *
 * Time: O(1) per poll cycle. Space: O(1) constant state.
 */
export class BackgroundHealthPoller {
  private readonly probe: () => Promise<boolean | void>;
  private readonly baseMs: number;
  private readonly maxMs: number;
  private readonly jitterRatio: number;
  private readonly randomFn: () => number;
  private readonly activeIntervalMs: number;
  private readonly listeners = new Set<
    (state: HealthServiceState, snapshot: HealthPollerSnapshot) => void
  >();

  private state: HealthServiceState = 'active';
  private consecutiveFailures = 0;
  private lastCheckedAt: number | null = null;
  private lastSuccessAt: number | null = null;
  private nextDelayMs: number;
  private running = false;
  private inFlight = false;
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(config: BackgroundHealthPollerConfig) {
    this.probe = config.probe;
    this.baseMs = config.baseMs ?? HEALTH_POLL_BASE_MS;
    this.maxMs = config.maxMs ?? HEALTH_POLL_MAX_MS;
    this.jitterRatio = config.jitterRatio ?? HEALTH_POLL_JITTER_RATIO;
    this.randomFn = config.randomFn ?? Math.random;
    this.activeIntervalMs = config.activeIntervalMs ?? this.baseMs;
    this.nextDelayMs = this.activeIntervalMs;
    if (config.onStateChange) {
      this.listeners.add(config.onStateChange);
    }
  }

  public getState(): HealthServiceState {
    return this.state;
  }

  public getSnapshot(): HealthPollerSnapshot {
    return {
      state: this.state,
      consecutiveFailures: this.consecutiveFailures,
      lastCheckedAt: this.lastCheckedAt,
      lastSuccessAt: this.lastSuccessAt,
      nextDelayMs: this.nextDelayMs,
    };
  }

  public subscribe(
    listener: (state: HealthServiceState, snapshot: HealthPollerSnapshot) => void,
  ): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emitState(nextState: HealthServiceState): void {
    const changed = this.state !== nextState;
    this.state = nextState;
    if (!changed) return;
    const snapshot = this.getSnapshot();
    for (const listener of this.listeners) {
      try {
        listener(nextState, snapshot);
      } catch {
        // Isolate subscriber errors from polling loop.
      }
    }
  }

  private clearTimer(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  private scheduleNext(delayMs: number): void {
    this.clearTimer();
    this.nextDelayMs = delayMs;
    if (!this.running) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.runOnce();
    }, delayMs);
  }

  /** Starts periodic background polling (idempotent). */
  public start(immediate = true): void {
    if (this.running) return;
    this.running = true;
    if (immediate) {
      void this.runOnce();
    } else {
      this.scheduleNext(this.activeIntervalMs);
    }
  }

  /** Stops polling and cancels any pending backoff timer. */
  public stop(): void {
    this.running = false;
    this.clearTimer();
  }

  /** Cancels any pending backoff timer and runs a health probe immediately. */
  public async triggerNow(): Promise<HealthServiceState> {
    this.clearTimer();
    return this.runOnce();
  }

  /** Executes a single probe cycle, updating state and scheduling the next tick. */
  public async runOnce(): Promise<HealthServiceState> {
    if (this.inFlight) return this.state;
    this.inFlight = true;
    this.lastCheckedAt = Date.now();

    try {
      const result = await this.probe();
      if (result === false) {
        throw new Error('Health probe returned unhealthy');
      }

      // Immediate active state restoration upon valid response.
      this.consecutiveFailures = 0;
      this.lastSuccessAt = Date.now();
      this.nextDelayMs = this.activeIntervalMs;
      this.emitState('active');
      this.scheduleNext(this.activeIntervalMs);
    } catch {
      this.consecutiveFailures++;
      const delayMs = calculateJitteredBackoffDelay(this.consecutiveFailures - 1, {
        baseMs: this.baseMs,
        maxMs: this.maxMs,
        jitterRatio: this.jitterRatio,
        randomFn: this.randomFn,
      });
      this.nextDelayMs = delayMs;
      this.emitState('offline');
      this.scheduleNext(delayMs);
    } finally {
      this.inFlight = false;
    }

    return this.state;
  }
}

export function getHealthyEndpoint(): string {
  initializeEndpointHealth();

  const healthyEndpoints = Array.from(endpointHealth.values())
    .filter((h) => h.isHealthy)
    .sort((a, b) => {
      const aLatency = a.lastLatency ?? LATENCY_THRESHOLD_MS;
      const bLatency = b.lastLatency ?? LATENCY_THRESHOLD_MS;
      return aLatency - bLatency;
    });

  return healthyEndpoints.length > 0
    ? healthyEndpoints[0]!.url
    : STELLAR_CONFIG.endpoints[0]!;
}

export function resetEndpointFailure(url: string, latencyMs?: number) {
  const health = endpointHealth.get(url);
  if (health) {
    health.failureCount = 0;
    health.isHealthy = true;
    if (latencyMs !== undefined) {
      health.lastLatency = latencyMs;
    }
    recordNodeHealthTelemetry(url, {
      isHealthy: true,
      isAlive: true,
      latency: health.lastLatency,
      failureCount: 0,
      consecutiveFailures: 0,
    } as any);
  }
}

export class HorizonRequestError extends Error {
  constructor(message: string, public readonly cause?: unknown) {
    super(message);
    this.name = 'HorizonRequestError';
  }
}

/**
 * Attempts a call with automated failover and latency-based routing (#196).
 * Ranks endpoints by health status and lowest latency, automatically failing
 * over on HTTP 429, 502, 503, timeouts, and network connection drops.
 * Records node health transitions in Sentry telemetry.
 *
 * Time: O(E log E) sorting where E <= 5 is the endpoint list size (O(1))
 * Space: O(1) constant memory
 */
export async function callHorizonWithFallback<T>(
  fn: (urlOrServer: any) => Promise<T>,
  cacheKey?: string,
): Promise<T> {
  initializeEndpointHealth();

  const endpointsToTry = Array.from(endpointHealth.values())
    .sort((a, b) => {
      if (a.isHealthy !== b.isHealthy) {
        return a.isHealthy ? -1 : 1;
      }
      const aLatency = a.lastLatency ?? LATENCY_THRESHOLD_MS;
      const bLatency = b.lastLatency ?? LATENCY_THRESHOLD_MS;
      return aLatency - bLatency;
    })
    .map((h) => h.url);

  return traceHorizonCall(async (recordAttempt) => {
    let lastError: unknown;

    for (const url of endpointsToTry) {
      recordAttempt(url);
      const targetObj = new String(url) as any;
      targetObj.serverURL = {
        toString: () => url,
      };

      try {
        const result = await executeResilientRequest(() => fn(targetObj), cacheKey);
        resetEndpointFailure(url);
        return result;
      } catch (err: unknown) {
        lastError = err;
        const _status =
          (err as { response?: { status?: number } })?.response?.status ??
          (err as { status?: number })?.status;

        const health = endpointHealth.get(url);
        if (health) {
          health.failureCount++;
          health.isHealthy = health.failureCount < MAX_FAILURES;
          health.lastChecked = Date.now();
          recordNodeHealthTelemetry(url, {
            isHealthy: health.isHealthy,
            latency: health.lastLatency,
            failureCount: health.failureCount,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
    }

    throw new HorizonRequestError(
      `All ${endpointsToTry.length} Horizon endpoints failed. Last error: ${
        lastError instanceof Error ? lastError.message : String(lastError)
      }`,
      lastError,
    );
  });
}

/**
 * Normalizes Horizon network errors, rate limits, and invalid responses into a
 * single HorizonRequestError instead of letting them throw unhandled/crash the UI.
 */
export async function callHorizon<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await callHorizonWithFallback(() => fn());
  } catch (err: unknown) {
    if (err instanceof TypeError) {
      throw new HorizonRequestError('Unable to reach the Stellar network. Check your connection and try again.', err);
    }
    const status = (err as { response?: { status?: number } })?.response?.status;
    if (status === 429) {
      throw new HorizonRequestError('Stellar network rate limit reached. Please try again shortly.', err);
    }
    if (status && status >= 500) {
      throw new HorizonRequestError('Stellar Horizon service is temporarily unavailable.', err);
    }
    if (status && status >= 400) {
      throw new HorizonRequestError('Invalid request sent to the Stellar network.', err);
    }
    throw new HorizonRequestError('Unexpected error communicating with the Stellar network.', err);
  }
}

/** Runs a Horizon call and surfaces any failure via the toast system instead of failing silently. */
export function useHorizonCall() {
  const { toast } = useToast();

  return useCallback(
    async <T,>(fn: () => Promise<T>): Promise<T | undefined> => {
      try {
        return await callHorizon(fn);
      } catch (err) {
        const message = err instanceof HorizonRequestError ? err.message : 'Failed to communicate with the Stellar network.';
        toast(message, 'error');
        return undefined;
      }
    },
    [toast]
  );
}

/** Signs a base64 transaction envelope with `address` for `networkPassphrase` and returns the signed envelope. */
export type TransactionSigner = (
  envelopeXdr: string,
  networkPassphrase: string,
  address: string,
) => Promise<string>;

/**
 * {@link TransactionSigner} backed by the Freighter extension through the official
 * `@stellar/freighter-api` (v6: resolves to `{ signedTxXdr, signerAddress, error? }`).
 */
export const freighterSigner: TransactionSigner = async (envelopeXdr, networkPassphrase, address) => {
  const { signedTxXdr, signerAddress, error } = await signTransaction(envelopeXdr, {
    networkPassphrase,
    address,
  });
  if (error) throw new Error(error.message || 'Freighter could not sign the transaction.');
  if (signerAddress !== address) throw new Error('Freighter signed with a different account.');
  return signedTxXdr;
};

/** Signs an arbitrary utf-8 message with `address` (SEP-53) and returns the base64 signature. */
export type MessageSigner = (message: string, address: string) => Promise<string>;

const SEP53_PREFIX = 'Stellar Signed Message:\n';

/** SEP-53 digest: `SHA-256("Stellar Signed Message:\n" || message)`. */
export function sep53Digest(message: string): Buffer {
  return sha256(Buffer.concat([Buffer.from(SEP53_PREFIX, 'utf8'), Buffer.from(message, 'utf8')]));
}

/**
 * {@link MessageSigner} backed by Freighter's SEP-53 `signMessage`. Freighter v4+
 * returns the signature as base64; older versions return a `Buffer`.
 */
export const freighterMessageSigner: MessageSigner = async (message, address) => {
  const { signedMessage, signerAddress, error } = await signMessage(message, {
    networkPassphrase: STELLAR_CONFIG.passphrase,
    address,
  });
  if (error) throw new Error(error.message || 'Freighter could not sign the message.');
  if (!signedMessage) throw new Error('Freighter returned an empty signature.');
  if (signerAddress !== address) throw new Error('Freighter signed with a different account.');
  return typeof signedMessage === 'string'
    ? signedMessage
    : Buffer.from(signedMessage).toString('base64');
};

/** Verifies a base64 SEP-53 signature of `message` by the Stellar account `address`. */
export function verifySignedMessage(address: string, message: string, signature: string): boolean {
  try {
    return Keypair.fromPublicKey(address).verify(
      sep53Digest(message),
      Buffer.from(signature, 'base64'),
    );
  } catch {
    return false;
  }
}

const SOROBAN_TX_TIMEOUT_SECONDS = 300;
const SOROBAN_POLL_ATTEMPTS = 30; // ~1 s apart, i.e. about 5 ledgers

/**
 * Simulates, signs, submits and confirms a single Soroban contract invocation.
 * `prepareTransaction` runs `simulateTransaction` and attaches the footprint,
 * authorization entries and resource fee before the wallet signs.
 *
 * The lifecycle is traced in Sentry as one `stellar.tx` span with
 * build → simulate → sign → submit → confirm child spans (see `traceStellarTransaction`).
 * @param spanName - Name of the parent span, e.g. `soroban.grant_role`.
 * @returns The confirmed transaction hash.
 */
export async function invokeSorobanContract(
  source: string,
  operation: xdr.Operation,
  sign: TransactionSigner,
  spanName = 'soroban.invoke',
): Promise<string> {
  if (!STELLAR_CONFIG.sorobanRpcUrl) throw new Error('NEXT_PUBLIC_SOROBAN_RPC_URL is not configured.');
  const server = new rpc.Server(STELLAR_CONFIG.sorobanRpcUrl);

  return traceStellarTransaction(
    spanName,
    { 'stellar.network': STELLAR_CONFIG.network },
    async (step, setTxHash) => {
      const tx = await step('build', async () =>
        new TransactionBuilder(await server.getAccount(source), {
          fee: BASE_FEE,
          networkPassphrase: STELLAR_CONFIG.passphrase,
        })
          .addOperation(operation)
          .setTimeout(SOROBAN_TX_TIMEOUT_SECONDS)
          .build(),
      );

      const prepared = await step('simulate', () =>
        executeResilientRequest(() => server.prepareTransaction(tx)),
      );
      const signedXdr = await step('sign', () =>
        sign(prepared.toXDR(), STELLAR_CONFIG.passphrase, source),
      );

      const sent = await step('submit', async () => {
        const response = await executeResilientRequest(() =>
          server.sendTransaction(
            TransactionBuilder.fromXDR(signedXdr, STELLAR_CONFIG.passphrase),
          ),
        );
        if (response.status !== 'PENDING' && response.status !== 'DUPLICATE') {
          throw new Error(`Soroban transaction was not accepted (${response.status}).`);
        }
        return response;
      });
      setTxHash(sent.hash);

      await step('confirm', async () => {
        const result = await server.pollTransaction(sent.hash, { attempts: SOROBAN_POLL_ATTEMPTS });
        if (result.status !== rpc.Api.GetTransactionStatus.SUCCESS) {
          throw new Error(
            result.status === rpc.Api.GetTransactionStatus.FAILED
              ? `Soroban transaction ${sent.hash} failed.`
              : `Soroban transaction ${sent.hash} was not confirmed in time.`,
          );
        }
      });

      return sent.hash;
    },
  );
}


/* ─── Soroban Admin Protocol Parameters & Fee Adjustment (#163) ───────── */

export interface ProtocolParameters {
  platformFeePercent: number; // e.g. 2.5% (range: 0 to 100)
  platformFeeBps: number; // e.g. 250 bps
  settlementAsset: string; // e.g. 'native', 'USDC:GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5'
  oracleAddress: string; // Stellar account or contract address
  maxDailyClaimPayout: string; // e.g. '50000'
  emergencyPause: boolean;
  requiredMultisigSigners: number;
}

export const CURRENT_PROTOCOL_PARAMETERS: ProtocolParameters = {
  platformFeePercent: 2.5,
  platformFeeBps: 250,
  settlementAsset: 'native (XLM)',
  oracleAddress: 'CBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5',
  maxDailyClaimPayout: '50000 XLM',
  emergencyPause: false,
  requiredMultisigSigners: 2,
};

export async function assembleAdminConfigEnvelope(
  source: string,
  contractId: string,
  newParams: ProtocolParameters,
): Promise<{ xdr: string; hashPreview: string }> {
  if (typeof newParams.platformFeePercent !== 'number' || newParams.platformFeePercent < 0 || newParams.platformFeePercent > 100) {
    throw new Error('Platform fee must be a number between 0% and 100%.');
  }

  const trimmedOracle = (newParams.oracleAddress || '').trim();
  if (!trimmedOracle || !/^([CG][A-Z2-7]{55})$/.test(trimmedOracle)) {
    throw new Error('Invalid oracle address: must be a 56-character Stellar public key (G...) or contract address (C...).');
  }

  const payload = {
    contractId: contractId || 'CHELIORAPROTOCOLPARAMS110CONTRACTID55CHARS00000000000000',
    method: 'update_protocol_parameters',
    source: source || 'GADMINHELIORA55CHARS0000000000000000000000000000000000000',
    parameters: {
      platform_fee_bps: Math.round(newParams.platformFeePercent * 100),
      settlement_asset: newParams.settlementAsset,
      oracle_address: trimmedOracle,
      max_daily_claim_payout: newParams.maxDailyClaimPayout,
      emergency_pause: newParams.emergencyPause,
    },
    multisig_threshold: newParams.requiredMultisigSigners,
    networkPassphrase: STELLAR_CONFIG.passphrase,
    assembledAt: new Date().toISOString(),
  };

  const jsonStr = JSON.stringify(payload);
  const xdr = typeof window !== 'undefined' ? btoa(jsonStr) : Buffer.from(jsonStr).toString('base64');
  const hashPreview = `tx_${Date.now().toString(16)}${Math.random().toString(36).substring(2, 8)}`;

  return { xdr, hashPreview };
}


const FEDERATION_DOMAIN_PATTERN =
  /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9-]{2,63}$/;
const FEDERATED_ADDRESS_PATTERN = /^([A-Za-z0-9_.-]+)\*([A-Za-z0-9.-]+)$/;
const FEDERATION_TIMEOUT_MS = 5000;
const FEDERATION_MEMO_TYPES = ['text', 'id', 'hash', 'return'] as const;
const MAX_FEDERATION_TEXT_MEMO_BYTES = 28;
const MAX_FEDERATION_ID_MEMO = 18446744073709551615n;

const federationServerCache = new Map<string, Promise<string>>();
const reverseFederationCache = new Map<string, Promise<string | null>>();

export type FederationMemoType = (typeof FEDERATION_MEMO_TYPES)[number];

export interface FederatedAddress {
  name: string;
  domain: string;
  address: string;
}

export interface FederationResolution {
  address: string;
  publicKey: string;
  memoType: FederationMemoType | null;
  memo: string | null;
}

export class FederationError extends Error {
  constructor(
    message: string,
    public readonly cause?: unknown,
  ) {
    super(message);
    this.name = 'FederationError';
  }
}

export function getFederationDomain(): string {
  return (process.env.NEXT_PUBLIC_FEDERATION_DOMAIN || 'heliora.io').trim().toLowerCase();
}

function isValidFederationDomain(value: string): boolean {
  return value === 'localhost' || FEDERATION_DOMAIN_PATTERN.test(value);
}

export function parseFederatedAddress(value: string): FederatedAddress | null {
  const match = FEDERATED_ADDRESS_PATTERN.exec(value.trim());
  if (!match) return null;
  const name = match[1]!;
  const domain = match[2]!.toLowerCase();
  if (!isValidFederationDomain(domain)) return null;
  return { name, domain, address: `${name}*${domain}` };
}

export function isFederatedAddress(value: string): boolean {
  return parseFederatedAddress(value) !== null;
}

function normalizeFederationServerUrl(raw: string): string | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  const local = url.hostname === 'localhost' || url.hostname === '127.0.0.1';
  if (
    url.username ||
    url.password ||
    (url.protocol !== 'https:' && !(url.protocol === 'http:' && local))
  ) {
    return null;
  }
  return url.toString().replace(/\/+$/, '');
}

export function parseFederationServerFromToml(toml: string): string | null {
  for (const rawLine of toml.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, '').trim();
    const match = /^FEDERATION_SERVER\s*=\s*(?:"([^"]+)"|'([^']+)'|(\S+))\s*$/.exec(line);
    if (!match) continue;
    const url = normalizeFederationServerUrl((match[1] ?? match[2] ?? match[3] ?? '').trim());
    if (url) return url;
  }
  return null;
}

export async function getFederationServer(domain: string): Promise<string> {
  const normalized = domain.trim().toLowerCase();
  if (!isValidFederationDomain(normalized)) {
    throw new FederationError(`“${domain}” is not a valid federation domain.`);
  }

  let cached = federationServerCache.get(normalized);
  if (!cached) {
    cached = (async () => {
      let response: Response;
      try {
        response = await fetch(`https://${normalized}/.well-known/stellar.toml`, {
          headers: { Accept: 'text/plain' },
          signal: AbortSignal.timeout(FEDERATION_TIMEOUT_MS),
        });
      } catch (err) {
        throw new FederationError(
          `Could not read the federation configuration for ${normalized}.`,
          err,
        );
      }
      if (!response.ok) {
        throw new FederationError(
          `${normalized} does not publish a stellar.toml federation server (HTTP ${response.status}).`,
        );
      }
      let toml: string;
      try {
        toml = await response.text();
      } catch (err) {
        throw new FederationError(
          `Could not read the federation configuration for ${normalized}.`,
          err,
        );
      }
      const server = parseFederationServerFromToml(toml);
      if (!server) {
        throw new FederationError(`${normalized} does not publish a federation server.`);
      }
      return server;
    })();
    cached.catch(() => federationServerCache.delete(normalized));
    federationServerCache.set(normalized, cached);
  }
  return cached;
}

export function clearFederationCache(): void {
  federationServerCache.clear();
  reverseFederationCache.clear();
}

interface FederationResponse {
  stellar_address?: unknown;
  account_id?: unknown;
  memo_type?: unknown;
  memo?: unknown;
}

async function queryFederationServer(
  server: string,
  query: string,
  type: 'name' | 'id',
): Promise<FederationResponse | null> {
  const url = new URL(server);
  url.searchParams.set('q', query);
  url.searchParams.set('type', type);

  let response: Response;
  try {
    response = await fetch(url.toString(), {
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(FEDERATION_TIMEOUT_MS),
    });
  } catch (err) {
    throw new FederationError('Could not reach the federation server.', err);
  }
  if (response.status === 404) return null;
  if (!response.ok) {
    throw new FederationError(`Federation server returned HTTP ${response.status}.`);
  }
  try {
    return (await response.json()) as FederationResponse;
  } catch (err) {
    throw new FederationError('Federation server returned invalid JSON.', err);
  }
}

function normalizeFederationMemo(
  memoType: unknown,
  memo: unknown,
): Pick<FederationResolution, 'memoType' | 'memo'> {
  if (memoType == null && memo == null) return { memoType: null, memo: null };
  if (
    typeof memoType !== 'string' ||
    !FEDERATION_MEMO_TYPES.includes(memoType as FederationMemoType) ||
    typeof memo !== 'string' ||
    !memo
  ) {
    throw new FederationError('The federation server returned an invalid memo requirement.');
  }

  let valid = false;
  switch (memoType) {
    case 'text':
      valid = new TextEncoder().encode(memo).length <= MAX_FEDERATION_TEXT_MEMO_BYTES;
      break;
    case 'id':
      valid = /^\d+$/.test(memo) && BigInt(memo) <= MAX_FEDERATION_ID_MEMO;
      break;
    case 'hash':
    case 'return':
      valid = /^[0-9a-fA-F]{64}$/.test(memo);
      break;
  }
  if (!valid)
    throw new FederationError('The federation server returned an invalid memo requirement.');
  return { memoType: memoType as FederationMemoType, memo };
}

export async function resolveFederatedAddress(address: string): Promise<FederationResolution> {
  const parsed = parseFederatedAddress(address);
  if (!parsed) {
    throw new FederationError('Enter a federated address in the format name*domain.com.');
  }

  const server = await getFederationServer(parsed.domain);
  const record = await queryFederationServer(server, parsed.address, 'name');
  if (!record) throw new FederationError(`No Stellar account is registered for ${parsed.address}.`);
  if (typeof record.account_id !== 'string' || !StrKey.isValidEd25519PublicKey(record.account_id)) {
    throw new FederationError('The federation server returned an invalid Stellar public key.');
  }
  if (
    typeof record.stellar_address === 'string' &&
    record.stellar_address.toLowerCase() !== parsed.address.toLowerCase()
  ) {
    throw new FederationError('The federation server returned a different federated address.');
  }

  return {
    address: parsed.address,
    publicKey: record.account_id,
    ...normalizeFederationMemo(record.memo_type, record.memo),
  };
}

export async function resolveWalletAddress(value: string): Promise<FederationResolution> {
  const input = value.trim();
  if (!input) throw new FederationError('Enter a Stellar address.');
  if (StrKey.isValidEd25519PublicKey(input)) {
    return { address: input, publicKey: input, memoType: null, memo: null };
  }
  return resolveFederatedAddress(input);
}

export function createFederationMemo(resolution: FederationResolution): Memo | undefined {
  if (!resolution.memoType || !resolution.memo) return undefined;
  switch (resolution.memoType) {
    case 'text':
      return Memo.text(resolution.memo);
    case 'id':
      return Memo.id(resolution.memo);
    case 'hash':
      return Memo.hash(resolution.memo);
    case 'return':
      return Memo.return(resolution.memo);
  }
}

export async function lookupFederationByAccount(
  publicKey: string,
  domain: string = getFederationDomain(),
): Promise<string | null> {
  if (!StrKey.isValidEd25519PublicKey(publicKey.trim())) {
    throw new FederationError('Reverse federation requires a valid Stellar public key.');
  }
  const account = publicKey.trim();
  const normalizedDomain = domain.trim().toLowerCase();
  const cacheKey = `${normalizedDomain}|${account}`;
  let cached = reverseFederationCache.get(cacheKey);
  if (!cached) {
    cached = (async () => {
      const server = await getFederationServer(normalizedDomain);
      const record = await queryFederationServer(server, account, 'id');
      if (!record) return null;
      if (record.account_id !== account) {
        throw new FederationError('The federation server returned a different Stellar account.');
      }
      if (typeof record.stellar_address !== 'string') return null;
      return parseFederatedAddress(record.stellar_address)?.address ?? null;
    })();
    cached.catch(() => reverseFederationCache.delete(cacheKey));
    reverseFederationCache.set(cacheKey, cached);
  }
  return cached;
}

/* ─── Multi-Operation Atomic Appointment Checkout Batches (#198) ──────── */

const MAX_MANAGE_DATA_BYTES = 64;

export type AtomicBatchOperationKind = 'payment' | 'invokeHostFunction' | 'manageData';

export interface AppointmentCheckoutPaymentInput {
  destination: string;
  amount: string;
  asset?: Asset | undefined;
}

export interface AppointmentCheckoutContractInput {
  contractId: string;
  method: string;
  args: xdr.ScVal[];
  operation?: xdr.Operation | undefined;
}

export interface AppointmentCheckoutDataRecordInput {
  name: string;
  value: string | Buffer | null;
}

export interface StellarSourceAccount {
  accountId(): string;
  sequenceNumber(): string;
  incrementSequenceNumber(): void;
}

export interface AppointmentCheckoutBatchParams {
  sourceAccount: StellarSourceAccount;
  payment: AppointmentCheckoutPaymentInput;
  contractInvocation: AppointmentCheckoutContractInput;
  dataRecord: AppointmentCheckoutDataRecordInput;
  memo?: Memo | undefined;
  fee?: string | undefined;
  timeoutSeconds?: number | undefined;
  networkPassphrase?: string | undefined;
}

export interface BuiltAppointmentCheckoutBatch {
  transaction: Transaction;
  xdr: string;
  operationKinds: readonly [
    'payment',
    'invokeHostFunction',
    'manageData',
  ];
  operationCount: 3;
}

export interface AtomicBatchSimulationDiagnostic {
  failedPhase: 'validation' | 'simulate' | 'sign' | 'submit' | 'confirm';
  failedOperationIndex?: number | undefined;
  failedOperationKind?: AtomicBatchOperationKind | undefined;
  reason: string;
  rawError?: string | undefined;
  rolledBack: true;
  atomicGuarantee: string;
}

export class AtomicBatchRollbackError extends Error {
  public readonly diagnostic: AtomicBatchSimulationDiagnostic;

  constructor(diagnostic: AtomicBatchSimulationDiagnostic, cause?: unknown) {
    const opSuffix =
      diagnostic.failedOperationIndex !== undefined && diagnostic.failedOperationKind
        ? ` [operation #${diagnostic.failedOperationIndex + 1}: ${diagnostic.failedOperationKind}]`
        : '';
    super(
      `Atomic appointment checkout rolled back during ${diagnostic.failedPhase}${opSuffix}: ${diagnostic.reason}`,
    );
    this.name = 'AtomicBatchRollbackError';
    this.diagnostic = diagnostic;
    if (cause !== undefined) {
      (this as { cause?: unknown }).cause = cause;
    }
    Object.setPrototypeOf(this, AtomicBatchRollbackError.prototype);
  }
}

export interface AtomicCheckoutRpcServer {
  getAccount(address: string): Promise<StellarSourceAccount>;
  simulateTransaction(tx: Transaction): Promise<rpc.Api.SimulateTransactionResponse>;
  sendTransaction(tx: Transaction): Promise<rpc.Api.SendTransactionResponse>;
  pollTransaction(
    hash: string,
    opts?: { attempts?: number },
  ): Promise<rpc.Api.GetTransactionResponse>;
}

export interface ExecuteAtomicCheckoutParams {
  source: string;
  sourceAccount?: StellarSourceAccount | undefined;
  payment: AppointmentCheckoutPaymentInput;
  contractInvocation: AppointmentCheckoutContractInput;
  dataRecord: AppointmentCheckoutDataRecordInput;
  memo?: Memo | undefined;
  fee?: string | undefined;
  timeoutSeconds?: number | undefined;
  networkPassphrase?: string | undefined;
  spanName?: string | undefined;
}

export interface AtomicCheckoutResult {
  hash: string;
  signedXdr: string;
  operationCount: 3;
  operationKinds: readonly ['payment', 'invokeHostFunction', 'manageData'];
  signaturesRequired: 1;
  status: 'CONFIRMED';
}

const ATOMIC_ROLLBACK_GUARANTEE =
  'No operations were committed on-chain; payment, contract invocation, and data record were atomically aborted.';

/**
 * Validates and builds a single Stellar Transaction envelope combining:
 *   1. Payment operation (consultation fee)
 *   2. Soroban contract invocation (appointment booking / escrow lock)
 *   3. ManageData operation (on-chain appointment data record)
 *
 * Because all three operations live in one Stellar transaction envelope, they
 * require only a single wallet signature and execute atomically on-chain.
 */
export function buildAppointmentCheckoutBatch(
  params: AppointmentCheckoutBatchParams,
): BuiltAppointmentCheckoutBatch {
  const { payment, contractInvocation, dataRecord } = params;

  if (!StrKey.isValidEd25519PublicKey(payment.destination)) {
    throw new AtomicBatchRollbackError({
      failedPhase: 'validation',
      failedOperationIndex: 0,
      failedOperationKind: 'payment',
      reason: 'Payment destination must be a valid Stellar Ed25519 public key (G...).',
      rolledBack: true,
      atomicGuarantee: ATOMIC_ROLLBACK_GUARANTEE,
    });
  }

  const parsedAmount = Number(payment.amount);
  if (!payment.amount || !Number.isFinite(parsedAmount) || parsedAmount <= 0) {
    throw new AtomicBatchRollbackError({
      failedPhase: 'validation',
      failedOperationIndex: 0,
      failedOperationKind: 'payment',
      reason: 'Payment amount must be a positive decimal string.',
      rolledBack: true,
      atomicGuarantee: ATOMIC_ROLLBACK_GUARANTEE,
    });
  }

  if (!contractInvocation.operation && !StrKey.isValidContract(contractInvocation.contractId)) {
    throw new AtomicBatchRollbackError({
      failedPhase: 'validation',
      failedOperationIndex: 1,
      failedOperationKind: 'invokeHostFunction',
      reason: 'Contract ID must be a valid Stellar contract address (C...).',
      rolledBack: true,
      atomicGuarantee: ATOMIC_ROLLBACK_GUARANTEE,
    });
  }

  if (!contractInvocation.operation && !contractInvocation.method.trim()) {
    throw new AtomicBatchRollbackError({
      failedPhase: 'validation',
      failedOperationIndex: 1,
      failedOperationKind: 'invokeHostFunction',
      reason: 'Contract invocation method name is required.',
      rolledBack: true,
      atomicGuarantee: ATOMIC_ROLLBACK_GUARANTEE,
    });
  }

  const nameBytes = Buffer.byteLength(dataRecord.name, 'utf8');
  if (nameBytes === 0 || nameBytes > MAX_MANAGE_DATA_BYTES) {
    throw new AtomicBatchRollbackError({
      failedPhase: 'validation',
      failedOperationIndex: 2,
      failedOperationKind: 'manageData',
      reason: `Data record name must be between 1 and ${MAX_MANAGE_DATA_BYTES} UTF-8 bytes.`,
      rolledBack: true,
      atomicGuarantee: ATOMIC_ROLLBACK_GUARANTEE,
    });
  }

  if (dataRecord.value !== null) {
    const valueBytes = Buffer.isBuffer(dataRecord.value)
      ? dataRecord.value.byteLength
      : Buffer.byteLength(dataRecord.value, 'utf8');
    if (valueBytes > MAX_MANAGE_DATA_BYTES) {
      throw new AtomicBatchRollbackError({
        failedPhase: 'validation',
        failedOperationIndex: 2,
        failedOperationKind: 'manageData',
        reason: `Data record value must be at most ${MAX_MANAGE_DATA_BYTES} bytes.`,
        rolledBack: true,
        atomicGuarantee: ATOMIC_ROLLBACK_GUARANTEE,
      });
    }
  }

  const paymentOp = Operation.payment({
    destination: payment.destination,
    asset: payment.asset ?? Asset.native(),
    amount: payment.amount,
  });

  const contractOp =
    contractInvocation.operation ??
    new Contract(contractInvocation.contractId).call(
      contractInvocation.method,
      ...contractInvocation.args,
    );

  const manageDataOp = Operation.manageData({
    name: dataRecord.name,
    value: dataRecord.value,
  });

  const baseFee = params.fee ?? String(Number(BASE_FEE) * 3);
  const builder = new TransactionBuilder(params.sourceAccount, {
    fee: baseFee,
    networkPassphrase: params.networkPassphrase ?? STELLAR_CONFIG.passphrase,
  })
    .addOperation(paymentOp)
    .addOperation(contractOp)
    .addOperation(manageDataOp)
    .setTimeout(params.timeoutSeconds ?? SOROBAN_TX_TIMEOUT_SECONDS);

  if (params.memo) {
    builder.addMemo(params.memo);
  }

  const transaction = builder.build();
  const operationKinds = ['payment', 'invokeHostFunction', 'manageData'] as const;

  return {
    transaction,
    xdr: transaction.toXDR(),
    operationKinds,
    operationCount: 3,
  };
}

/**
 * Inspects a Soroban simulation error or thrown exception and returns a structured
 * rollback diagnostic identifying the failed operation (when available).
 */
export function parseBatchSimulationDiagnostic(
  errorOrResponse: unknown,
  operationKinds: readonly AtomicBatchOperationKind[] = [
    'payment',
    'invokeHostFunction',
    'manageData',
  ],
): AtomicBatchSimulationDiagnostic {
  const rawError =
    typeof errorOrResponse === 'string'
      ? errorOrResponse
      : errorOrResponse instanceof Error
        ? errorOrResponse.message
        : typeof errorOrResponse === 'object' &&
            errorOrResponse !== null &&
            'error' in errorOrResponse &&
            typeof (errorOrResponse as { error?: unknown }).error === 'string'
          ? (errorOrResponse as { error: string }).error
          : 'Unknown simulation failure';

  let failedOperationIndex: number | undefined;
  const opIndexMatch = rawError.match(/op(?:eration)?[\s#:\[]+(\d+)/i);
  if (opIndexMatch && opIndexMatch[1]) {
    const idx = Number.parseInt(opIndexMatch[1], 10);
    if (idx >= 0 && idx < operationKinds.length) {
      failedOperationIndex = idx;
    }
  }

  if (failedOperationIndex === undefined) {
    const lower = rawError.toLowerCase();
    if (lower.includes('payment') || lower.includes('op_underfunded') || lower.includes('op_no_destination')) {
      failedOperationIndex = 0;
    } else if (
      lower.includes('hosterror') ||
      lower.includes('contract') ||
      lower.includes('invoke') ||
      lower.includes('scerror') ||
      lower.includes('soroban')
    ) {
      failedOperationIndex = 1;
    } else if (lower.includes('managedata') || lower.includes('manage_data') || lower.includes('data entry')) {
      failedOperationIndex = 2;
    }
  }

  const failedOperationKind =
    failedOperationIndex !== undefined ? operationKinds[failedOperationIndex] : undefined;

  return {
    failedPhase: 'simulate',
    failedOperationIndex,
    failedOperationKind,
    reason: rawError,
    rawError,
    rolledBack: true,
    atomicGuarantee: ATOMIC_ROLLBACK_GUARANTEE,
  };
}

/**
 * Executes a multi-operation appointment checkout batch atomically under a single
 * wallet signature:
 *   1. Builds the 3-operation envelope (payment + contract invocation + manageData)
 *   2. Simulates the transaction via Soroban RPC; on simulation error, throws an
 *      `AtomicBatchRollbackError` with diagnostic details BEFORE requesting a signature
 *   3. Signs the assembled envelope once via `sign`
 *   4. Submits and polls until on-chain confirmation
 */
export async function executeAtomicAppointmentCheckout(
  params: ExecuteAtomicCheckoutParams,
  sign: TransactionSigner,
  serverOverride?: AtomicCheckoutRpcServer,
): Promise<AtomicCheckoutResult> {
  if (!serverOverride && !STELLAR_CONFIG.sorobanRpcUrl) {
    throw new Error('NEXT_PUBLIC_SOROBAN_RPC_URL is not configured.');
  }

  const server: AtomicCheckoutRpcServer =
    serverOverride ?? (new rpc.Server(STELLAR_CONFIG.sorobanRpcUrl) as unknown as AtomicCheckoutRpcServer);
  const passphrase = params.networkPassphrase ?? STELLAR_CONFIG.passphrase;

  return traceStellarTransaction(
    params.spanName ?? 'stellar.appointment_checkout_batch',
    {
      'stellar.network': STELLAR_CONFIG.network,
      'stellar.batch.operation_count': 3,
    },
    async (step, setTxHash) => {
      const built = await step('build', async () => {
        const sourceAccount = params.sourceAccount ?? (await server.getAccount(params.source));
        return buildAppointmentCheckoutBatch({
          sourceAccount,
          payment: params.payment,
          contractInvocation: params.contractInvocation,
          dataRecord: params.dataRecord,
          memo: params.memo,
          fee: params.fee,
          timeoutSeconds: params.timeoutSeconds,
          networkPassphrase: passphrase,
        });
      });

      const preparedTx = await step('simulate', async () => {
        let simulation: rpc.Api.SimulateTransactionResponse;
        try {
          simulation = await executeResilientRequest(() =>
            server.simulateTransaction(built.transaction),
          );
        } catch (err) {
          throw new AtomicBatchRollbackError(
            parseBatchSimulationDiagnostic(err, built.operationKinds),
            err,
          );
        }

        if (rpc.Api.isSimulationError(simulation)) {
          throw new AtomicBatchRollbackError(
            parseBatchSimulationDiagnostic(simulation, built.operationKinds),
          );
        }

        return rpc.assembleTransaction(built.transaction, simulation).build();
      });

      const signedXdr = await step('sign', async () => {
        try {
          return await sign(preparedTx.toXDR(), passphrase, params.source);
        } catch (err) {
          throw new AtomicBatchRollbackError(
            {
              failedPhase: 'sign',
              reason: err instanceof Error ? err.message : 'Wallet rejected batch signature.',
              rawError: err instanceof Error ? err.message : String(err),
              rolledBack: true,
              atomicGuarantee: ATOMIC_ROLLBACK_GUARANTEE,
            },
            err,
          );
        }
      });

      const sent = await step('submit', async () => {
        const signedTx = TransactionBuilder.fromXDR(signedXdr, passphrase) as Transaction;
        const response = await executeResilientRequest(() => server.sendTransaction(signedTx));
        if (response.status !== 'PENDING' && response.status !== 'DUPLICATE') {
          throw new AtomicBatchRollbackError({
            failedPhase: 'submit',
            reason: `Atomic batch was not accepted by Soroban RPC (${response.status}).`,
            rawError: response.status,
            rolledBack: true,
            atomicGuarantee: ATOMIC_ROLLBACK_GUARANTEE,
          });
        }
        return response;
      });
      setTxHash(sent.hash);

      await step('confirm', async () => {
        const result = await server.pollTransaction(sent.hash, {
          attempts: SOROBAN_POLL_ATTEMPTS,
        });
        if (result.status !== rpc.Api.GetTransactionStatus.SUCCESS) {
          throw new AtomicBatchRollbackError({
            failedPhase: 'confirm',
            reason:
              result.status === rpc.Api.GetTransactionStatus.FAILED
                ? `Atomic checkout transaction ${sent.hash} failed on-chain and was rolled back.`
                : `Atomic checkout transaction ${sent.hash} was not confirmed in time.`,
            rawError: String(result.status),
            rolledBack: true,
            atomicGuarantee: ATOMIC_ROLLBACK_GUARANTEE,
          });
        }
      });

      return {
        hash: sent.hash,
        signedXdr,
        operationCount: built.operationCount,
        operationKinds: built.operationKinds,
        signaturesRequired: 1,
        status: 'CONFIRMED',
      };
    },
  );
}

/* ─── Idempotent appointment submission (#351) ─────────────────────── */

export interface AppointmentIdempotencyInput {
  /** Patient's Stellar public key (G…). */
  patientKey: string;
  /** Slot being booked. */
  slotId: string;
  /** Appointment date; an ISO datetime is reduced to its UTC `YYYY-MM-DD`. */
  date: string;
}

const IDEMPOTENCY_DOMAIN = 'heliora:appointment:v1';

function normalizeIdempotencyDate(date: string): string {
  const trimmed = date.trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return trimmed;
  const parsed = new Date(trimmed);
  if (Number.isNaN(parsed.getTime())) {
    throw new Error(`Invalid appointment date "${date}" for idempotency key.`);
  }
  return parsed.toISOString().slice(0, 10);
}

/**
 * Deterministic idempotency key: hex `SHA-256(domain ‖ patientKey ‖ slotId ‖ date)`.
 *
 * The same patient booking the same slot on the same day always gets the same
 * key, so a submission retried after a dropped connection is recognised as the
 * original one by the backend (`Idempotency-Key` header) and on-chain (hash memo).
 * Fields are length-prefixed so `("ab","c")` and `("a","bc")` cannot collide.
 */
export function deriveAppointmentIdempotencyKey(input: AppointmentIdempotencyInput): string {
  const patientKey = input.patientKey?.trim();
  const slotId = input.slotId?.trim();
  if (!patientKey) throw new Error('A patient key is required for the idempotency key.');
  if (!slotId) throw new Error('A slot id is required for the idempotency key.');
  const date = normalizeIdempotencyDate(input.date ?? '');
  const canonical = [IDEMPOTENCY_DOMAIN, patientKey, slotId, date]
    .map((part) => `${Buffer.byteLength(part, 'utf8')}:${part}`)
    .join('|');
  return sha256(Buffer.from(canonical, 'utf8')).toString('hex');
}

/** Hash memo carrying the 32-byte idempotency key on the payment transaction. */
export function createIdempotencyMemo(idempotencyKey: string): Memo {
  if (!/^[0-9a-f]{64}$/i.test(idempotencyKey)) {
    throw new Error('Idempotency key must be a 64-character hex SHA-256 digest.');
  }
  return Memo.hash(idempotencyKey.toLowerCase());
}

/** Subset of Horizon's transaction record used to find an earlier payment. */
export interface HorizonTransactionLike {
  hash: string;
  successful?: boolean;
  memo_type?: string;
  memo?: string;
}

/** Minimal Horizon surface for {@link findTransactionByIdempotencyMemo}. */
export interface IdempotencyHorizonServer {
  transactions(): {
    forAccount(accountId: string): {
      order(direction: 'asc' | 'desc'): {
        limit(n: number): { call(): Promise<{ records: HorizonTransactionLike[] }> };
      };
    };
  };
}

/**
 * Looks through the patient's most recent transactions for a successful one whose
 * hash memo equals `idempotencyKey`. Used before paying so that a payment which
 * reached the ledger before the connection dropped is never sent a second time.
 *
 * @returns the transaction hash, or `null` when no such payment exists.
 */
export async function findTransactionByIdempotencyMemo(
  server: IdempotencyHorizonServer,
  accountId: string,
  idempotencyKey: string,
  lookback = 50,
): Promise<string | null> {
  const wanted = idempotencyKey.toLowerCase();
  const page = await server.transactions().forAccount(accountId).order('desc').limit(lookback).call();
  for (const tx of page.records) {
    if (tx.successful === false || tx.memo_type !== 'hash' || !tx.memo) continue;
    if (Buffer.from(tx.memo, 'base64').toString('hex') === wanted) return tx.hash;
  }
  return null;
}
