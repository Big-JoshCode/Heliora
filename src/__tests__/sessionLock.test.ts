import { sessionSync, INACTIVITY_TIMEOUT_MS } from '@/lib/sessionSync';
import { useAuthStore } from '@/store/authStore';

class MockBroadcastChannel {
  static instances: MockBroadcastChannel[] = [];
  name: string;
  onmessage: ((evt: { data: unknown }) => void) | null = null;
  constructor(name: string) {
    this.name = name;
    MockBroadcastChannel.instances.push(this);
  }
  postMessage() {}
  close() {}
}

describe('session auto-lock', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    (global as any).BroadcastChannel = MockBroadcastChannel;
    MockBroadcastChannel.instances = [];
    sessionSync.cleanup();
    useAuthStore.setState({
      walletAddress: null,
      role: null,
      isLoading: false,
      roleSignature: null,
      roleTrustLevel: 'unverified',
      shieldStatus: null,
      lastActivityAt: null,
      isLocked: false,
    });
  });

  afterEach(() => {
    sessionSync.cleanup();
    jest.useRealTimers();
  });

  it('tracks last activity timestamp and triggers timeout after 15 minutes of inactivity', () => {
    const onEvent = jest.fn();
    sessionSync.initialize(onEvent);

    expect(sessionSync.getLastActivityAt()).toBe(new Date('2026-01-01T00:00:00Z').getTime());
    expect(onEvent).not.toHaveBeenCalled();

    jest.advanceTimersByTime(INACTIVITY_TIMEOUT_MS - 1);
    expect(onEvent).not.toHaveBeenCalled();

    jest.advanceTimersByTime(1);
    expect(onEvent).toHaveBeenCalledTimes(1);
    expect(onEvent).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'SESSION_TIMEOUT' })
    );
  });

  it('resets inactivity timer on activity', () => {
    const onEvent = jest.fn();
    sessionSync.initialize(onEvent);

    jest.advanceTimersByTime(INACTIVITY_TIMEOUT_MS - 1000);
    jest.setSystemTime(new Date('2026-01-01T00:14:59Z'));
    sessionSync.resetInactivityTimer(onEvent);
    expect(sessionSync.getLastActivityAt()).toBe(new Date('2026-01-01T00:14:59Z').getTime());

    jest.advanceTimersByTime(1000);
    expect(onEvent).not.toHaveBeenCalled();

    jest.advanceTimersByTime(INACTIVITY_TIMEOUT_MS - 1000);
    expect(onEvent).toHaveBeenCalledTimes(1);
  });

  it('locks and unlocks session state in auth store', () => {
    const store = useAuthStore.getState();
    store.setWalletAddress('GABC123');
    store.setLastActivityAt(123);

    useAuthStore.getState().lockSession();
    expect(useAuthStore.getState().isLocked).toBe(true);
    expect(useAuthStore.getState().walletAddress).toBe('GABC123');

    jest.setSystemTime(new Date('2026-01-01T00:20:00Z'));
    useAuthStore.getState().unlockSession();
    expect(useAuthStore.getState().isLocked).toBe(false);
    expect(useAuthStore.getState().lastActivityAt).toBe(new Date('2026-01-01T00:20:00Z').getTime());
  });
});

describe('session lock persistence', () => {
  // A reload is fresh in-memory state followed by rehydration from storage.
  // setState persists immediately, so the saved value is restored before rehydrating.
  async function reloadFrom(saved: string) {
    useAuthStore.setState({ walletAddress: null, role: null, isLocked: false });
    window.localStorage.setItem('heliora-auth', saved);
    await useAuthStore.persist.rehydrate();
  }

  it('stays locked after a page reload (store rehydration)', async () => {
    window.localStorage.clear();
    useAuthStore.setState({ walletAddress: 'GTEST', role: 'PATIENT', roleSignature: null, isLocked: false });
    useAuthStore.getState().lockSession();

    const saved = window.localStorage.getItem('heliora-auth') ?? '{}';
    expect(JSON.parse(saved).state?.isLocked).toBe(true);

    await reloadFrom(saved);
    expect(useAuthStore.getState().isLocked).toBe(true);
    expect(useAuthStore.getState().walletAddress).toBe('GTEST');
  });

  it('loads auth saved before isLocked existed', async () => {
    await reloadFrom(
      JSON.stringify({ state: { walletAddress: 'GOLD', role: 'DOCTOR', roleSignature: null }, version: 0 }),
    );
    expect(useAuthStore.getState().walletAddress).toBe('GOLD');
    expect(useAuthStore.getState().isLocked).toBe(false);
  });
});
