import { useEffect } from 'react';
import { useRouter } from 'next/navigation';
import { useWalletStore } from '@/store/useWalletStore';
import { useAuthStore } from '@/store/authStore';
import { sessionSync, type SessionEvent } from '@/lib/sessionSync';

import { generateSecureToken } from "../lib/crypto";

const sessionId = generateSecureToken(32);

export function useSessionSync() {
  const router = useRouter();
  const { publicKey, disconnect } = useWalletStore();
  const { clearAuth, lockSession, setLastActivityAt } = useAuthStore();

  useEffect(() => {
    const handleSessionEvent = (event: SessionEvent) => {
      switch (event.type) {
        case 'AUTH_LOGOUT':
          clearAuth();
          disconnect();
          router.replace('/login');
          break;

        case 'WALLET_CHANGED':
          if (event.walletAddress && event.walletAddress !== publicKey) {
            disconnect();
            router.replace('/login');
          }
          break;

        case 'SESSION_TIMEOUT':
          // Lock the active session after inactivity instead of dropping it silently.
          // The Session Locked modal requires wallet re-sign to continue.
          if (useAuthStore.getState().walletAddress && !useAuthStore.getState().isLocked) {
            lockSession();
          }
          break;
      }
    };

    sessionSync.initialize(handleSessionEvent);
    setLastActivityAt(sessionSync.getLastActivityAt());

    // Reset inactivity timer on user interaction
    const resetTimer = () => {
      if (useAuthStore.getState().isLocked) return;
      sessionSync.resetInactivityTimer(handleSessionEvent);
      setLastActivityAt(sessionSync.getLastActivityAt());
    };

    document.addEventListener('mousemove', resetTimer);
    document.addEventListener('keydown', resetTimer);
    document.addEventListener('click', resetTimer);

    return () => {
      sessionSync.cleanup();
      document.removeEventListener('mousemove', resetTimer);
      document.removeEventListener('keydown', resetTimer);
      document.removeEventListener('click', resetTimer);
    };
  }, [publicKey, router, disconnect, clearAuth, lockSession, setLastActivityAt]);
}
