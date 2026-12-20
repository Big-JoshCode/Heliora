/**
 * Soroban contract event ingestion, RPC getEvents polling, and real-time event streaming.
 * (Issues #3, #193)
 */

import { rpc, xdr, scValToNative } from '@stellar/stellar-sdk';
import { get, set } from 'idb-keyval';
import { STELLAR_CONFIG } from './stellar';

export interface ContractEvent {
  id: string;
  type: EventType;
  contractId: string;
  ledgerSequence: number;
  transactionHash: string;
  timestamp: number;
  data: Record<string, unknown>;
  processedAt: number;
}

export enum EventType {
  AccessGranted = 'access_granted',
  AccessRevoked = 'access_revoked',
  RecordShared = 'record_shared',
  EscrowReleased = 'escrow_released',
  ConsultationCompleted = 'consultation_completed',
  PaymentProcessed = 'payment_processed',
  DelegationCreated = 'delegation_created',
  DelegationExpired = 'delegation_expired',
  AppointmentBooked = 'appointment_booked',
}

export interface EventListener {
  id: string;
  contractId: string;
  eventTypes: EventType[];
  callback: (event: ContractEvent) => void;
  isActive: boolean;
}

export type ConnectionStatus = 'disconnected' | 'connecting' | 'connected' | 'reconnecting';

export interface WebSocketConfig {
  url: string;
  reconnectAttempts: number;
  reconnectDelay: number;
  /** Optional auth token (or lazy getter) sent via first-message auth over WSS. */
  authToken?: string | (() => string | null | undefined);
  /** Allow insecure `ws://` only for loopback hosts (`localhost`/`127.0.0.1`/`[::1]`). Default: `true`. */
  allowInsecureLocal?: boolean;
  /** Ping/pong heartbeat interval in ms. Default: `30_000` (30s). */
  heartbeatIntervalMs?: number;
  /** Max time to wait for a pong before treating the socket as dead and reconnecting. Default: `10_000`. */
  heartbeatTimeoutMs?: number;
  /** Upper bound for outgoing messages queued while disconnected. Default: `100`. */
  maxQueueSize?: number;
  /** Upper bound for exponential reconnection delay in ms. Default: `60_000`. */
  maxReconnectDelayMs?: number;
  /** Optional WebSocket constructor override (used for unit tests). */
  webSocketFactory?: (url: string) => WebSocket;
  /** Optional callback fired when a heartbeat pong times out. */
  onHeartbeatTimeout?: () => void;
}

const DEFAULT_HEARTBEAT_INTERVAL_MS = 30_000;
const DEFAULT_HEARTBEAT_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_QUEUE_SIZE = 100;
const DEFAULT_MAX_RECONNECT_DELAY_MS = 60_000;
const HEARTBEAT_TIMEOUT_CLOSE_CODE = 4000;
const WS_OPEN_READY_STATE = 1;

/**
 * Normalizes and validates a WebSocket event-stream URL:
 * - Accepts `wss://` unconditionally.
 * - Upgrades remote `ws://` URLs to `wss://` so tokens and events travel over TLS.
 * - Permits `ws://` only on loopback hosts when `allowInsecureLocal` is true.
 *
 * Time: O(1). Space: O(1).
 */
export function enforceWssUrl(rawUrl: string, allowInsecureLocal = true): string {
  const trimmed = rawUrl.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid WebSocket URL: "${rawUrl}"`);
  }

  if (parsed.protocol === 'wss:') {
    return parsed.toString();
  }

  if (parsed.protocol === 'ws:') {
    const isLoopback =
      parsed.hostname === 'localhost' ||
      parsed.hostname === '127.0.0.1' ||
      parsed.hostname === '[::1]';
    if (isLoopback && allowInsecureLocal) {
      return parsed.toString();
    }
    parsed.protocol = 'wss:';
    return parsed.toString();
  }

  throw new Error(`Unsupported WebSocket protocol "${parsed.protocol}"; expected wss://`);
}

export interface SorobanPollerConfig {
  rpcUrl?: string;
  contractIds?: string[];
  pollIntervalMs?: number;
  storageKey?: string;
  startLedger?: number;
  maxEventsPerPoll?: number;
  server?: any;
}

const DEFAULT_EVENT_CURSOR_STORAGE_KEY = 'heliora-soroban-event-cursor';
const inMemoryCursorStore = new Map<string, number>();

/**
 * Decodes an XDR topic element into a string symbol.
 * Handles xdr.ScVal (scvSymbol), base64 XDR strings, and raw string symbols.
 */
export function decodeXdrTopicSymbol(topic: unknown): string {
  if (!topic) return '';

  // 1. Direct xdr.ScVal
  if (typeof topic === 'object' && typeof (topic as any).switch === 'function') {
    const scVal = topic as xdr.ScVal;
    try {
      if (scVal.switch().name === 'scvSymbol') {
        return scVal.sym().toString();
      }
      const native = scValToNative(scVal);
      return typeof native === 'string' ? native : String(native);
    } catch {
      return '';
    }
  }

  // 2. Base64-encoded XDR string or plain string
  if (typeof topic === 'string') {
    const trimmed = topic.trim();
    try {
      const scVal = xdr.ScVal.fromXDR(trimmed, 'base64');
      if (scVal.switch().name === 'scvSymbol') {
        return scVal.sym().toString();
      }
      const native = scValToNative(scVal);
      return typeof native === 'string' ? native : String(native);
    } catch {
      // Fallback: If not valid base64 XDR, return trimmed string
      return trimmed;
    }
  }

  return String(topic);
}

/**
 * Maps decoded XDR topic symbols to domain EventType.
 */
export const TOPIC_SYMBOL_MAP: Record<string, EventType> = {
  AppointmentBooked: EventType.AppointmentBooked,
  appointment_booked: EventType.AppointmentBooked,
  RecordShared: EventType.RecordShared,
  record_shared: EventType.RecordShared,
  AccessGranted: EventType.AccessGranted,
  access_granted: EventType.AccessGranted,
  AccessRevoked: EventType.AccessRevoked,
  access_revoked: EventType.AccessRevoked,
  EscrowReleased: EventType.EscrowReleased,
  escrow_released: EventType.EscrowReleased,
  ConsultationCompleted: EventType.ConsultationCompleted,
  consultation_completed: EventType.ConsultationCompleted,
  PaymentProcessed: EventType.PaymentProcessed,
  payment_processed: EventType.PaymentProcessed,
  DelegationCreated: EventType.DelegationCreated,
  delegation_created: EventType.DelegationCreated,
  DelegationExpired: EventType.DelegationExpired,
  delegation_expired: EventType.DelegationExpired,
};

/**
 * Loads the persisted startLedger cursor from IndexedDB with safe in-memory fallback.
 */
export async function loadPersistedCursor(storageKey: string): Promise<number | null> {
  try {
    const val = await get(storageKey);
    if (typeof val === 'number' && !isNaN(val)) return val;
    if (typeof val === 'string') {
      const parsed = parseInt(val, 10);
      if (!isNaN(parsed)) return parsed;
    }
  } catch {
    // Non-fatal: IndexedDB might be unavailable
  }
  return inMemoryCursorStore.get(storageKey) ?? null;
}

/**
 * Persists the cursor in IndexedDB with safe in-memory fallback.
 */
export async function savePersistedCursor(storageKey: string, cursor: number): Promise<void> {
  inMemoryCursorStore.set(storageKey, cursor);
  try {
    await set(storageKey, cursor);
  } catch {
    // Non-fatal: IndexedDB might be unavailable
  }
}

/**
 * Real-time polling worker for Soroban RPC getEvents.
 * Tracks startLedger, decodes topics, deduplicates event processing, and advances cursor.
 */
export class SorobanRpcEventPoller {
  private rpcUrl: string;
  private contractIds: string[];
  private pollIntervalMs: number;
  private storageKey: string;
  private maxEventsPerPoll: number;
  private currentLedger: number;
  private isRunning = false;
  private pollTimer: ReturnType<typeof setTimeout> | null = null;
  private seenEventIds = new Set<string>();
  private maxSeenIds = 2000;
  private listeners: Set<(event: ContractEvent) => void> = new Set();
  private server: rpc.Server | null = null;

  constructor(config: SorobanPollerConfig = {}) {
    this.rpcUrl = config.rpcUrl || STELLAR_CONFIG.sorobanRpcUrl || 'https://soroban-testnet.stellar.org';
    this.contractIds = config.contractIds || [];
    this.pollIntervalMs = config.pollIntervalMs || 3000;
    this.storageKey = config.storageKey || DEFAULT_EVENT_CURSOR_STORAGE_KEY;
    this.maxEventsPerPoll = config.maxEventsPerPoll || 100;
    this.currentLedger = config.startLedger ?? 0;
    if (config.server) {
      this.server = config.server;
    }
  }

  public subscribe(callback: (event: ContractEvent) => void): () => void {
    this.listeners.add(callback);
    return () => this.listeners.delete(callback);
  }

  public async start(): Promise<void> {
    if (this.isRunning) return;
    this.isRunning = true;

    if (!this.server) {
      this.server = new rpc.Server(this.rpcUrl);
    }

    // Initialize startLedger cursor from IndexedDB if not explicitly set
    if (!this.currentLedger) {
      const persisted = await loadPersistedCursor(this.storageKey);
      if (persisted && persisted > 0) {
        this.currentLedger = persisted;
      } else {
        try {
          const latest = await this.server.getLatestLedger();
          this.currentLedger = latest.sequence;
          await savePersistedCursor(this.storageKey, this.currentLedger);
        } catch {
          this.currentLedger = 1;
        }
      }
    }

    this.scheduleNextPoll(0);
  }

  public stop(): void {
    this.isRunning = false;
    if (this.pollTimer) {
      clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
  }

  public getCurrentCursor(): number {
    return this.currentLedger;
  }

  public async advanceCursor(nextLedger: number): Promise<void> {
    if (nextLedger > this.currentLedger) {
      this.currentLedger = nextLedger;
      await savePersistedCursor(this.storageKey, nextLedger);
    }
  }

  public async pollOnce(): Promise<ContractEvent[]> {
    if (!this.server) {
      this.server = new rpc.Server(this.rpcUrl);
    }

    try {
      const filters = this.contractIds.length > 0
        ? [{ type: 'contract' as const, contractIds: this.contractIds }]
        : [{ type: 'contract' as const }];

      const response = await this.server.getEvents({
        startLedger: this.currentLedger,
        filters,
        limit: this.maxEventsPerPoll,
      });

      const events: ContractEvent[] = [];
      let highestSeenLedger = this.currentLedger;

      if (response && Array.isArray(response.events)) {
        for (const rawEv of response.events) {
          if (!rawEv.id || this.seenEventIds.has(rawEv.id)) {
            continue;
          }

          // Bound memory for deduplication
          this.seenEventIds.add(rawEv.id);
          if (this.seenEventIds.size > this.maxSeenIds) {
            const oldest = this.seenEventIds.values().next().value;
            if (oldest) this.seenEventIds.delete(oldest);
          }

          // Decode topic symbols (e.g. AppointmentBooked, RecordShared)
          const topics = Array.isArray(rawEv.topic) ? rawEv.topic : [];
          const decodedTopics = topics.map(decodeXdrTopicSymbol);
          const primaryTopic = decodedTopics[0] || '';
          const eventType = TOPIC_SYMBOL_MAP[primaryTopic] || EventType.RecordShared;

          // Decode payload value
          let eventData: Record<string, unknown> = {
            topics: decodedTopics,
            rawTopic: topics,
          };

          if (rawEv.value) {
            try {
              const nativeVal = scValToNative(rawEv.value);
              if (nativeVal && typeof nativeVal === 'object') {
                eventData = { ...eventData, ...nativeVal };
              } else {
                eventData.value = nativeVal;
              }
            } catch {
              // Ignore value decoding error
            }
          }

          const contractIdStr = typeof rawEv.contractId === 'string'
            ? rawEv.contractId
            : (rawEv.contractId as any)?.contractId?.() || '';

          const contractEvent: ContractEvent = {
            id: rawEv.id,
            type: eventType,
            contractId: contractIdStr,
            ledgerSequence: rawEv.ledger,
            transactionHash: rawEv.txHash || '',
            timestamp: rawEv.ledgerClosedAt ? new Date(rawEv.ledgerClosedAt).getTime() : Date.now(),
            data: eventData,
            processedAt: Date.now(),
          };

          events.push(contractEvent);
          if (rawEv.ledger > highestSeenLedger) {
            highestSeenLedger = rawEv.ledger;
          }
        }
      }

      // Advance cursor beyond highest processed ledger
      if (highestSeenLedger >= this.currentLedger && events.length > 0) {
        await this.advanceCursor(highestSeenLedger + 1);
      } else if (response && (response as any).latestLedger && (response as any).latestLedger > this.currentLedger) {
        // If no events matched, advance to latestLedger to keep cursor fresh
        await this.advanceCursor((response as any).latestLedger);
      }

      // Dispatch to active subscribers
      for (const event of events) {
        this.listeners.forEach(cb => {
          try {
            cb(event);
          } catch (err) {
            console.error('Error in Soroban event subscriber callback:', err);
          }
        });
      }

      return events;
    } catch (err) {
      // Non-fatal: temporary network error
      console.warn('Soroban getEvents poll failed:', err);
      return [];
    }
  }

  private scheduleNextPoll(delayMs = this.pollIntervalMs): void {
    if (!this.isRunning) return;
    this.pollTimer = setTimeout(() => {
      void this.pollOnce().finally(() => {
        if (this.isRunning) {
          this.scheduleNextPoll(this.pollIntervalMs);
        }
      });
    }, delayMs);
  }
}


export class ContractEventManager {
  private listeners: Map<string, EventListener> = new Map();
  private statusListeners: Set<(status: ConnectionStatus) => void> = new Set();
  private ws: WebSocket | null = null;
  private config: WebSocketConfig;
  private reconnectAttempts = 0;
  private maxReconnectAttempts: number;
  private connectionStatus: ConnectionStatus = 'disconnected';
  private manualClose = false;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private pongTimeoutTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private awaitingPong = false;
  private lastPongAt: number | null = null;
  /** Bounded FIFO queue storing serialized outgoing frames while disconnected. */
  private outgoingQueue: string[] = [];
  public rpcPoller: SorobanRpcEventPoller;

  constructor(config: WebSocketConfig, pollerConfig?: SorobanPollerConfig) {
    this.config = config;
    this.maxReconnectAttempts = config.reconnectAttempts;
    this.rpcPoller = new SorobanRpcEventPoller(pollerConfig);
    this.rpcPoller.subscribe((event) => this.dispatchEvent(event));
  }

  /** Subscribes to WebSocket connection lifecycle transitions. */
  public subscribeStatus(listener: (status: ConnectionStatus) => void): () => void {
    this.statusListeners.add(listener);
    listener(this.connectionStatus);
    return () => {
      this.statusListeners.delete(listener);
    };
  }

  public getConnectionStatus(): ConnectionStatus {
    return this.connectionStatus;
  }

  public getQueuedMessageCount(): number {
    return this.outgoingQueue.length;
  }

  public getLastPongAt(): number | null {
    return this.lastPongAt;
  }

  /** Updates the auth token dynamically (e.g. after SEP-10 re-authentication). */
  public setAuthToken(token: string | (() => string | null | undefined) | undefined): void {
    if (token === undefined) {
      const next = { ...this.config };
      delete next.authToken;
      this.config = next;
      return;
    }
    this.config = { ...this.config, authToken: token };
  }

  /** Updates the target WebSocket URL (applied on next connect/reconnect). */
  public setUrl(url: string): void {
    this.config = { ...this.config, url };
  }

  private setStatus(status: ConnectionStatus): void {
    if (this.connectionStatus === status) return;
    this.connectionStatus = status;
    this.statusListeners.forEach((listener) => {
      try {
        listener(status);
      } catch {
        // Isolate subscriber exceptions from socket lifecycle transitions.
      }
    });
  }

  private resolveAuthToken(): string | null {
    const raw =
      typeof this.config.authToken === 'function'
        ? this.config.authToken()
        : this.config.authToken;
    return raw && raw.trim().length > 0 ? raw.trim() : null;
  }

  private get maxQueueSize(): number {
    return Math.max(0, this.config.maxQueueSize ?? DEFAULT_MAX_QUEUE_SIZE);
  }

  private get heartbeatIntervalMs(): number {
    return this.config.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS;
  }

  private get heartbeatTimeoutMs(): number {
    return this.config.heartbeatTimeoutMs ?? DEFAULT_HEARTBEAT_TIMEOUT_MS;
  }

  private enqueue(serialized: string): void {
    const cap = this.maxQueueSize;
    if (cap === 0) return;
    if (this.outgoingQueue.length >= cap) {
      this.outgoingQueue.shift();
    }
    this.outgoingQueue.push(serialized);
  }

  /**
   * Sends a message immediately when the WSS socket is open; otherwise queues it
   * in a bounded FIFO buffer to be flushed automatically upon reconnection.
   *
   * Time: O(1) when open or below queue cap. Space: O(maxQueueSize) bounded.
   * @returns `true` if sent immediately, `false` if queued for later flush.
   */
  public send(payload: Record<string, unknown> | string): boolean {
    const serialized = typeof payload === 'string' ? payload : JSON.stringify(payload);
    if (this.ws && this.ws.readyState === WS_OPEN_READY_STATE) {
      this.ws.send(serialized);
      return true;
    }
    this.enqueue(serialized);
    return false;
  }

  /** Flushes queued outgoing frames in strict FIFO order after connection/auth. */
  private flushQueue(): number {
    if (!this.ws || this.ws.readyState !== WS_OPEN_READY_STATE) return 0;
    const queued = this.outgoingQueue;
    if (queued.length === 0) return 0;
    this.outgoingQueue = [];

    let sent = 0;
    for (let i = 0; i < queued.length; i++) {
      const frame = queued[i]!;
      if (!this.ws || this.ws.readyState !== WS_OPEN_READY_STATE) {
        // Socket dropped mid-flush; preserve unsent tail in original FIFO order.
        this.outgoingQueue = [...queued.slice(i), ...this.outgoingQueue];
        break;
      }
      this.ws.send(frame);
      sent++;
    }
    return sent;
  }

  private clearHeartbeat(): void {
    if (this.heartbeatTimer !== null) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.pongTimeoutTimer !== null) {
      clearTimeout(this.pongTimeoutTimer);
      this.pongTimeoutTimer = null;
    }
    this.awaitingPong = false;
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  /** Starts the 30s application-level ping/pong heartbeat monitor. */
  private startHeartbeat(): void {
    this.clearHeartbeat();
    const intervalMs = this.heartbeatIntervalMs;
    if (intervalMs <= 0) return;

    this.heartbeatTimer = setInterval(() => {
      if (!this.ws || this.ws.readyState !== WS_OPEN_READY_STATE) {
        this.clearHeartbeat();
        return;
      }
      if (this.awaitingPong) {
        return;
      }

      this.awaitingPong = true;
      try {
        this.ws.send(JSON.stringify({ type: 'ping', timestamp: Date.now() }));
      } catch {
        this.handleHeartbeatTimeout();
        return;
      }

      this.pongTimeoutTimer = setTimeout(() => {
        if (this.awaitingPong) {
          this.handleHeartbeatTimeout();
        }
      }, this.heartbeatTimeoutMs);
    }, intervalMs);
  }

  private handleHeartbeatTimeout(): void {
    console.warn('WebSocket heartbeat timeout; closing stale connection and reconnecting.');
    this.clearHeartbeat();
    this.config.onHeartbeatTimeout?.();

    const staleSocket = this.ws;
    this.ws = null;
    if (staleSocket) {
      try {
        staleSocket.close(HEARTBEAT_TIMEOUT_CLOSE_CODE, 'Heartbeat timeout');
      } catch {
        // Ignore close errors on already-broken sockets.
      }
    }

    if (!this.manualClose) {
      this.setStatus('reconnecting');
      this.attemptReconnect();
    }
  }

  /**
   * Dispatches a contract event to registered matching listeners.
   */
  public dispatchEvent(event: ContractEvent): void {
    this.listeners.forEach((listener) => {
      if (!listener.isActive) return;

      const contractMatches = !listener.contractId || listener.contractId === event.contractId;
      const typeMatches = listener.eventTypes.length === 0 || listener.eventTypes.includes(event.type);

      if (contractMatches && typeMatches) {
        try {
          listener.callback(event);
        } catch (err) {
          console.error(`Listener error for ${listener.id}:`, err);
        }
      }
    });
  }

  /**
   * Starts Soroban RPC getEvents polling worker.
   */
  public async startRpcPolling(config?: SorobanPollerConfig): Promise<void> {
    if (config) {
      this.rpcPoller.stop();
      this.rpcPoller = new SorobanRpcEventPoller(config);
      this.rpcPoller.subscribe((event) => this.dispatchEvent(event));
    }
    await this.rpcPoller.start();
  }

  /**
   * Stops Soroban RPC getEvents polling worker.
   */
  public stopRpcPolling(): void {
    this.rpcPoller.stop();
  }

  /**
   * Registers an event listener for specific contract events.
   */
  registerListener(
    contractId: string,
    eventTypes: EventType[],
    callback: (event: ContractEvent) => void,
  ): string {
    const listenerId = `listener_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`;
    
    this.listeners.set(listenerId, {
      id: listenerId,
      contractId,
      eventTypes,
      callback,
      isActive: true,
    });
    
    return listenerId;
  }

  /**
   * Unregisters an event listener.
   */
  unregisterListener(listenerId: string): boolean {
    return this.listeners.delete(listenerId);
  }

  /**
   * Connects to the WSS event stream, performs first-message authentication
   * (avoiding auth tokens in URL query strings per OWASP WebSocket guidance),
   * flushes queued outgoing messages, and starts the 30s ping/pong heartbeat.
   */
  async connect(): Promise<void> {
    this.manualClose = false;
    this.clearReconnectTimer();

    const targetUrl = enforceWssUrl(this.config.url, this.config.allowInsecureLocal ?? true);
    const factory = this.config.webSocketFactory ?? ((url: string) => new WebSocket(url));

    if (this.reconnectAttempts === 0) {
      this.setStatus('connecting');
    } else {
      this.setStatus('reconnecting');
    }

    return new Promise((resolve, reject) => {
      let settled = false;
      try {
        const socket = factory(targetUrl);
        this.ws = socket;

        socket.onopen = () => {
          if (this.ws !== socket) return;
          this.reconnectAttempts = 0;
          this.lastPongAt = Date.now();
          this.setStatus('connected');

          // First-message auth keeps bearer tokens out of proxy/URL logs (OWASP).
          const token = this.resolveAuthToken();
          if (token) {
            socket.send(
              JSON.stringify({
                type: 'auth',
                token,
                timestamp: Date.now(),
              }),
            );
          }

          this.flushQueue();
          this.startHeartbeat();
          if (!settled) {
            settled = true;
            resolve();
          }
        };

        socket.onmessage = (event) => {
          if (this.ws !== socket) return;
          this.handleMessage(typeof event.data === 'string' ? event.data : String(event.data));
        };

        socket.onerror = (error) => {
          if (this.ws !== socket) return;
          console.error('WebSocket error:', error);
          if (!settled) {
            settled = true;
            reject(new Error('WebSocket connection failed'));
          }
        };

        socket.onclose = () => {
          if (this.ws !== socket) return;
          this.clearHeartbeat();
          this.ws = null;
          if (this.manualClose) {
            this.setStatus('disconnected');
            return;
          }
          this.setStatus('reconnecting');
          this.attemptReconnect();
        };
      } catch (error) {
        this.clearHeartbeat();
        this.ws = null;
        this.setStatus('disconnected');
        if (!settled) {
          settled = true;
          reject(error);
        }
      }
    });
  }

  /**
   * Gracefully disconnects from the WebSocket event stream and halts timers/reconnects.
   */
  disconnect(): void {
    this.manualClose = true;
    this.clearHeartbeat();
    this.clearReconnectTimer();
    this.reconnectAttempts = 0;

    if (this.ws) {
      const socket = this.ws;
      this.ws = null;
      try {
        socket.close(1000, 'Client disconnect');
      } catch {
        // Ignore errors when closing an already-closed socket.
      }
    }
    this.setStatus('disconnected');
  }

  /**
   * Handles incoming WebSocket frames, intercepting heartbeat control messages
   * before dispatching domain ContractEvents.
   */
  private handleMessage(message: string): void {
    try {
      const parsed = JSON.parse(message) as Record<string, unknown>;

      if (parsed.type === 'pong') {
        this.awaitingPong = false;
        this.lastPongAt = Date.now();
        if (this.pongTimeoutTimer !== null) {
          clearTimeout(this.pongTimeoutTimer);
          this.pongTimeoutTimer = null;
        }
        return;
      }

      if (parsed.type === 'ping') {
        if (this.ws && this.ws.readyState === WS_OPEN_READY_STATE) {
          this.ws.send(JSON.stringify({ type: 'pong', timestamp: Date.now() }));
        }
        return;
      }

      const event = parsed as unknown as ContractEvent;
      event.processedAt = Date.now();
      this.dispatchEvent(event);
    } catch (err) {
      console.error('Failed to parse event message:', err);
    }
  }

  /**
   * Attempts to reconnect after disconnection using capped exponential backoff.
   */
  private attemptReconnect(): void {
    if (this.manualClose) return;
    if (this.reconnectTimer !== null) return;
    if (this.reconnectAttempts >= this.maxReconnectAttempts) {
      console.error('Max reconnection attempts reached');
      this.setStatus('disconnected');
      return;
    }

    this.reconnectAttempts++;
    const maxDelay = this.config.maxReconnectDelayMs ?? DEFAULT_MAX_RECONNECT_DELAY_MS;
    const delay = Math.min(
      maxDelay,
      this.config.reconnectDelay * Math.pow(2, this.reconnectAttempts - 1),
    );

    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.manualClose) return;
      this.connect().catch((err) => {
        console.error('Reconnection failed:', err);
        if (!this.manualClose) {
          this.attemptReconnect();
        }
      });
    }, delay);
  }

  /**
   * Gets all active listeners.
   */
  getActiveListeners(): EventListener[] {
    return Array.from(this.listeners.values()).filter(l => l.isActive);
  }

  /**
   * Disables a listener temporarily without removing it.
   */
  disableListener(listenerId: string): boolean {
    const listener = this.listeners.get(listenerId);
    if (listener) {
      listener.isActive = false;
      return true;
    }
    return false;
  }

  /**
   * Re-enables a previously disabled listener.
   */
  enableListener(listenerId: string): boolean {
    const listener = this.listeners.get(listenerId);
    if (listener) {
      listener.isActive = true;
      return true;
    }
    return false;
  }
}

// Export singleton instance
export const eventManager = new ContractEventManager({
  url: process.env.NEXT_PUBLIC_EVENT_STREAM_URL || 'ws://localhost:8000/events',
  reconnectAttempts: 5,
  reconnectDelay: 1000,
  heartbeatIntervalMs: DEFAULT_HEARTBEAT_INTERVAL_MS,
  heartbeatTimeoutMs: DEFAULT_HEARTBEAT_TIMEOUT_MS,
  maxQueueSize: DEFAULT_MAX_QUEUE_SIZE,
});

/**
 * Formats a contract event for logging.
 */
export function formatContractEvent(event: ContractEvent): string {
  return `[${event.type}] Contract: ${event.contractId} | Ledger: ${event.ledgerSequence} | Tx: ${event.transactionHash}`;
}
