import {
  BackgroundHealthPoller,
  calculateJitteredBackoffDelay,
  checkEndpointHealth,
  globalCircuitBreaker,
  HEALTH_POLL_BASE_MS,
  HEALTH_POLL_JITTER_RATIO,
  HEALTH_POLL_MAX_MS,
  HORIZON_ENDPOINTS,
  resetAllEndpointHealth,
} from '@/lib/stellar';

jest.mock('@/lib/sentry', () => ({
  recordNodeHealthTelemetry: jest.fn(),
  traceHorizonCall: jest.fn((cb) => cb(jest.fn())),
  addBreadcrumbSafe: jest.fn(),
  captureExceptionSafe: jest.fn(),
}));

describe('Issue #352: Periodic background health check polling with jittered backoff', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    resetAllEndpointHealth();
    globalCircuitBreaker.reset();
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  describe('calculateJitteredBackoffDelay', () => {
    it('uses 5s base, 60s max, and ±20% jitter defaults', () => {
      expect(HEALTH_POLL_BASE_MS).toBe(5_000);
      expect(HEALTH_POLL_MAX_MS).toBe(60_000);
      expect(HEALTH_POLL_JITTER_RATIO).toBe(0.2);
    });

    it('computes exact deterministic min/mid/max bounds across exponential attempts', () => {
      const min = () => 0; // jitterFactor = 0.8
      const mid = () => 0.5; // jitterFactor = 1.0
      const max = () => 1; // jitterFactor = 1.2

      // Attempt 0: base 5_000ms -> [4_000, 6_000]
      expect(calculateJitteredBackoffDelay(0, { randomFn: min })).toBe(4_000);
      expect(calculateJitteredBackoffDelay(0, { randomFn: mid })).toBe(5_000);
      expect(calculateJitteredBackoffDelay(0, { randomFn: max })).toBe(6_000);

      // Attempt 1: base 10_000ms -> [8_000, 12_000]
      expect(calculateJitteredBackoffDelay(1, { randomFn: min })).toBe(8_000);
      expect(calculateJitteredBackoffDelay(1, { randomFn: mid })).toBe(10_000);
      expect(calculateJitteredBackoffDelay(1, { randomFn: max })).toBe(12_000);

      // Attempt 2: base 20_000ms -> [16_000, 24_000]
      expect(calculateJitteredBackoffDelay(2, { randomFn: min })).toBe(16_000);
      expect(calculateJitteredBackoffDelay(2, { randomFn: max })).toBe(24_000);

      // Attempt 3: base 40_000ms -> [32_000, 48_000]
      expect(calculateJitteredBackoffDelay(3, { randomFn: min })).toBe(32_000);
      expect(calculateJitteredBackoffDelay(3, { randomFn: max })).toBe(48_000);

      // Attempt 4+: capped at 60_000ms -> [48_000, 60_000]
      expect(calculateJitteredBackoffDelay(4, { randomFn: min })).toBe(48_000);
      expect(calculateJitteredBackoffDelay(4, { randomFn: mid })).toBe(60_000);
      expect(calculateJitteredBackoffDelay(4, { randomFn: max })).toBe(60_000);
      expect(calculateJitteredBackoffDelay(10, { randomFn: max })).toBe(60_000);
    });

    it('keeps randomized samples uniformly bounded within ±20% of the capped exponential curve', () => {
      for (let attempt = 0; attempt <= 6; attempt++) {
        const expectedBase = Math.min(60_000, 5_000 * Math.pow(2, attempt));
        const lower = Math.round(expectedBase * 0.8);
        const upper = Math.min(60_000, Math.round(expectedBase * 1.2));

        for (let i = 0; i < 200; i++) {
          const delay = calculateJitteredBackoffDelay(attempt);
          expect(delay).toBeGreaterThanOrEqual(lower);
          expect(delay).toBeLessThanOrEqual(upper);
        }
      }
    });
  });

  describe('BackgroundHealthPoller', () => {
    it('backs off exponentially on failures and immediately restores active state upon response', async () => {
      const transitions: string[] = [];
      let healthy = false;
      const probe = jest.fn(async () => healthy);

      const poller = new BackgroundHealthPoller({
        probe,
        baseMs: 5_000,
        maxMs: 60_000,
        jitterRatio: 0.2,
        randomFn: () => 0.5, // deterministic midpoint
        onStateChange: (state) => transitions.push(state),
      });

      // Failure 1 -> offline, nextDelay = 5_000ms
      await poller.runOnce();
      expect(poller.getState()).toBe('offline');
      expect(poller.getSnapshot().consecutiveFailures).toBe(1);
      expect(poller.getSnapshot().nextDelayMs).toBe(5_000);

      // Failure 2 -> offline, nextDelay = 10_000ms
      await poller.runOnce();
      expect(poller.getSnapshot().consecutiveFailures).toBe(2);
      expect(poller.getSnapshot().nextDelayMs).toBe(10_000);

      // Failure 3 -> offline, nextDelay = 20_000ms
      await poller.runOnce();
      expect(poller.getSnapshot().nextDelayMs).toBe(20_000);

      // Backend recovers -> immediate active state restoration & reset to 5_000ms!
      healthy = true;
      await poller.runOnce();
      expect(poller.getState()).toBe('active');
      expect(poller.getSnapshot().consecutiveFailures).toBe(0);
      expect(poller.getSnapshot().nextDelayMs).toBe(5_000);
      expect(transitions).toEqual(['offline', 'active']);

      poller.stop();
    });

    it('schedules background polling timers and supports immediate triggerNow()', async () => {
      let shouldFail = true;
      const probe = jest.fn(async () => {
        if (shouldFail) throw new Error('ECONNREFUSED');
        return true;
      });

      const poller = new BackgroundHealthPoller({
        probe,
        baseMs: 5_000,
        maxMs: 60_000,
        jitterRatio: 0.2,
        randomFn: () => 0.5,
      });

      poller.start(true);
      for (let i = 0; i < 6; i++) await Promise.resolve();
      expect(probe).toHaveBeenCalledTimes(1);
      expect(poller.getState()).toBe('offline');

      // Advance by 5s triggers the next scheduled poll.
      jest.advanceTimersByTime(5_000);
      for (let i = 0; i < 6; i++) await Promise.resolve();
      expect(probe).toHaveBeenCalledTimes(2);
      expect(poller.getSnapshot().nextDelayMs).toBe(10_000);

      // Recover and invoke triggerNow() without waiting the 10s backoff.
      shouldFail = false;
      const state = await poller.triggerNow();
      expect(state).toBe('active');
      expect(probe).toHaveBeenCalledTimes(3);

      poller.stop();
    });
  });

  describe('Horizon health endpoint fallback and payload inspection', () => {
    it('falls back to Horizon root endpoint GET / when /health returns 404', async () => {
      const url = HORIZON_ENDPOINTS[0]!;
      const fetchSpy = jest
        .spyOn(globalThis, 'fetch')
        .mockResolvedValueOnce({
          ok: false,
          status: 404,
        } as unknown as Response)
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          json: async () => ({
            horizon_version: '2.x',
            history_latest_ledger: 1000,
            core_latest_ledger: 1000,
          }),
        } as unknown as Response);

      const latency = await checkEndpointHealth(url);
      expect(latency).toBeGreaterThanOrEqual(0);
      expect(fetchSpy).toHaveBeenNthCalledWith(
        1,
        `${url}/health`,
        expect.objectContaining({ method: 'GET' }),
      );
      expect(fetchSpy).toHaveBeenNthCalledWith(
        2,
        `${url}/`,
        expect.objectContaining({ method: 'GET' }),
      );
    });

    it('treats /health returning explicit unhealthy status as failed', async () => {
      const url = HORIZON_ENDPOINTS[0]!;
      const fetchSpy = jest.spyOn(globalThis, 'fetch').mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ status: 'unhealthy' }),
      } as unknown as Response);

      await expect(checkEndpointHealth(url)).rejects.toThrow(
        'Endpoint reported unhealthy status: unhealthy',
      );
      expect(fetchSpy).toHaveBeenCalledWith(
        `${url}/health`,
        expect.objectContaining({ method: 'GET' }),
      );
    });
  });
});
