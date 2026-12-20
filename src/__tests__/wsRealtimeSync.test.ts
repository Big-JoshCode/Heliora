import { renderHook } from '@testing-library/react';
import {
  ContractEventManager,
  enforceWssUrl,
  EventType,
  type ConnectionStatus,
} from '@/lib/contractEventListener';
import { useNotifications } from '@/hooks/useNotifications';

class FakeWebSocket {
  static instances: FakeWebSocket[] = [];
  public readyState = 0; // CONNECTING
  public sent: string[] = [];
  public closeArgs: Array<{ code?: number | undefined; reason?: string | undefined }> = [];
  public url: string;
  public onopen: (() => void) | null = null;
  public onmessage: ((event: { data: string }) => void) | null = null;
  public onerror: ((event: unknown) => void) | null = null;
  public onclose: (() => void) | null = null;

  constructor(url: string) {
    this.url = url;
    FakeWebSocket.instances.push(this);
  }

  send(data: string) {
    this.sent.push(data);
  }

  close(code?: number, reason?: string) {
    this.readyState = 3; // CLOSED
    this.closeArgs.push({ code, reason });
    this.onclose?.();
  }

  simulateOpen() {
    this.readyState = 1; // OPEN
    this.onopen?.();
  }

  simulateMessage(payload: Record<string, unknown>) {
    this.onmessage?.({ data: JSON.stringify(payload) });
  }
}

describe('Issue #354: WebSocket real-time sync with automatic reconnection heartbeat', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    FakeWebSocket.instances = [];
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('enforces wss:// for remote hosts and allows ws:// only for loopback when opted in', () => {
    expect(enforceWssUrl('wss://events.heliora.io/ws')).toBe('wss://events.heliora.io/ws');
    expect(enforceWssUrl('ws://events.heliora.io/ws')).toBe('wss://events.heliora.io/ws');
    expect(enforceWssUrl('ws://localhost:8000/events', true)).toBe('ws://localhost:8000/events');
    expect(enforceWssUrl('ws://localhost:8000/events', false)).toBe('wss://localhost:8000/events');
    expect(() => enforceWssUrl('https://events.heliora.io/ws')).toThrow(/Unsupported WebSocket/);
    expect(() => enforceWssUrl('not-a-url')).toThrow(/Invalid WebSocket URL/);
  });

  it('sends auth token via first message over WSS and flushes queued outgoing messages on reconnect', async () => {
    const manager = new ContractEventManager({
      url: 'ws://events.heliora.io/stream',
      authToken: 'jwt-sep10-token',
      reconnectAttempts: 3,
      reconnectDelay: 1000,
      maxQueueSize: 2,
      webSocketFactory: (url) => new FakeWebSocket(url) as unknown as WebSocket,
    });

    // Queue 3 messages while disconnected (bounded cap = 2 drops oldest).
    expect(manager.send({ type: 'sub', channel: 'dropped' })).toBe(false);
    expect(manager.send({ type: 'sub', channel: 'records' })).toBe(false);
    expect(manager.send({ type: 'sub', channel: 'appointments' })).toBe(false);
    expect(manager.getQueuedMessageCount()).toBe(2);

    const connectPromise = manager.connect();
    const ws = FakeWebSocket.instances[0]!;
    // Upgraded automatically to WSS; token is NOT leaked in URL query string.
    expect(ws.url).toBe('wss://events.heliora.io/stream');
    expect(ws.url).not.toContain('jwt-sep10-token');

    ws.simulateOpen();
    await connectPromise;

    expect(manager.getConnectionStatus()).toBe('connected');
    expect(manager.getQueuedMessageCount()).toBe(0);

    const frames = ws.sent.map((s) => JSON.parse(s));
    expect(frames[0]).toMatchObject({ type: 'auth', token: 'jwt-sep10-token' });
    expect(frames[1]).toMatchObject({ type: 'sub', channel: 'records' });
    expect(frames[2]).toMatchObject({ type: 'sub', channel: 'appointments' });

    manager.disconnect();
    expect(manager.getConnectionStatus()).toBe('disconnected');
  });

  it('sends ping every 30s and stays connected when pong is received', async () => {
    const onHeartbeatTimeout = jest.fn();
    const manager = new ContractEventManager({
      url: 'wss://events.heliora.io/stream',
      reconnectAttempts: 3,
      reconnectDelay: 1000,
      heartbeatIntervalMs: 30_000,
      heartbeatTimeoutMs: 10_000,
      onHeartbeatTimeout,
      webSocketFactory: (url) => new FakeWebSocket(url) as unknown as WebSocket,
    });

    const connectPromise = manager.connect();
    const ws = FakeWebSocket.instances[0]!;
    ws.simulateOpen();
    await connectPromise;

    // Advance 30s: client sends ping.
    jest.advanceTimersByTime(30_000);
    expect(ws.sent.map((s) => JSON.parse(s))).toContainEqual(
      expect.objectContaining({ type: 'ping' }),
    );

    // Server answers pong before timeout expires.
    ws.simulateMessage({ type: 'pong', timestamp: Date.now() });
    jest.advanceTimersByTime(15_000);

    expect(onHeartbeatTimeout).not.toHaveBeenCalled();
    expect(ws.closeArgs).toHaveLength(0);
    expect(manager.getConnectionStatus()).toBe('connected');

    // Incoming server ping receives client pong response.
    ws.simulateMessage({ type: 'ping', timestamp: Date.now() });
    expect(ws.sent.map((s) => JSON.parse(s)).at(-1)).toMatchObject({ type: 'pong' });

    manager.disconnect();
  });

  it('detects heartbeat timeout, closes stale socket, queues messages, and auto-reconnects', async () => {
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const onHeartbeatTimeout = jest.fn();
    const statuses: ConnectionStatus[] = [];

    const manager = new ContractEventManager({
      url: 'wss://events.heliora.io/stream',
      authToken: 'token-123',
      reconnectAttempts: 3,
      reconnectDelay: 1000,
      heartbeatIntervalMs: 30_000,
      heartbeatTimeoutMs: 5_000,
      onHeartbeatTimeout,
      webSocketFactory: (url) => new FakeWebSocket(url) as unknown as WebSocket,
    });
    manager.subscribeStatus((s) => statuses.push(s));

    const connectPromise = manager.connect();
    const ws1 = FakeWebSocket.instances[0]!;
    ws1.simulateOpen();
    await connectPromise;

    // Advance 30s (ping sent) + 5s (pong missing -> heartbeat timeout).
    jest.advanceTimersByTime(30_000);
    jest.advanceTimersByTime(5_000);

    expect(onHeartbeatTimeout).toHaveBeenCalledTimes(1);
    expect(ws1.closeArgs[0]).toEqual({ code: 4000, reason: 'Heartbeat timeout' });
    expect(manager.getConnectionStatus()).toBe('reconnecting');

    // Outgoing message while reconnecting is queued.
    expect(manager.send({ type: 'sync', cursor: 42 })).toBe(false);
    expect(manager.getQueuedMessageCount()).toBe(1);

    // Advance reconnect backoff (1s): second socket opens and flushes queue.
    jest.advanceTimersByTime(1_000);
    expect(FakeWebSocket.instances).toHaveLength(2);
    const ws2 = FakeWebSocket.instances[1]!;
    ws2.simulateOpen();

    expect(manager.getConnectionStatus()).toBe('connected');
    expect(manager.getQueuedMessageCount()).toBe(0);
    expect(ws2.sent.map((s) => JSON.parse(s))).toEqual([
      expect.objectContaining({ type: 'auth', token: 'token-123' }),
      expect.objectContaining({ type: 'sync', cursor: 42 }),
    ]);
    expect(statuses).toContain('reconnecting');

    // Domain events still dispatch normally after reconnect.
    const listener = jest.fn();
    manager.registerListener('C1', [EventType.RecordShared], listener);
    ws2.simulateMessage({
      id: 'ev-1',
      type: EventType.RecordShared,
      contractId: 'C1',
      ledgerSequence: 100,
      transactionHash: '0xabc',
      timestamp: Date.now(),
      data: {},
      processedAt: 0,
    });
    expect(listener).toHaveBeenCalledTimes(1);

    warnSpy.mockRestore();
    manager.disconnect();
  });

  it('exposes connectionStatus and sendRealtimeMessage from useNotifications', () => {
    const { result } = renderHook(() => useNotifications({ address: 'GUSER_WS' }));
    expect(['disconnected', 'connecting', 'connected', 'reconnecting']).toContain(
      result.current.connectionStatus,
    );
    expect(typeof result.current.sendRealtimeMessage).toBe('function');
  });
});
