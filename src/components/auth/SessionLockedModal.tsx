'use client';

import { Lock, LogOut, Wallet } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { useAuthStore } from '@/store/authStore';
import { useWalletStore } from '@/store/useWalletStore';

export default function SessionLockedModal() {
  const router = useRouter();
  const { isLocked, walletAddress, clearAuth } = useAuthStore();
  const { disconnect } = useWalletStore();

  if (!isLocked || !walletAddress) return null;

  const handleResign = () => {
    // Require a fresh wallet sign-in to unlock the session.
    clearAuth();
    disconnect();
    router.replace('/login');
  };

  return (
    <div
      className="fixed inset-0 z-[100] flex items-center justify-center bg-black/60 px-4 backdrop-blur-sm"
      role="dialog"
      aria-modal="true"
      aria-labelledby="session-locked-title"
    >
      <div className="w-full max-w-md rounded-2xl border border-border bg-card p-6 shadow-2xl">
        <div className="mx-auto mb-4 flex h-12 w-12 items-center justify-center rounded-full bg-amber-500/10 text-amber-500">
          <Lock className="h-6 w-6" aria-hidden="true" />
        </div>
        <h2 id="session-locked-title" className="text-center text-xl font-semibold text-text-1">
          Session Locked
        </h2>
        <p className="mt-2 text-center text-sm text-text-2">
          Your session was locked after 15 minutes of inactivity to protect your health data.
          Re-sign with your wallet to continue.
        </p>
        <p className="mt-2 text-center text-xs text-text-3">
          Wallet: {walletAddress.slice(0, 6)}...{walletAddress.slice(-6)}
        </p>

        <div className="mt-6 space-y-3">
          <button
            type="button"
            onClick={handleResign}
            className="flex w-full items-center justify-center gap-2 rounded-xl bg-primary px-4 py-3 text-sm font-medium text-white transition-opacity hover:opacity-90"
          >
            <Wallet className="h-4 w-4" aria-hidden="true" />
            Re-sign with wallet
          </button>
          <button
            type="button"
            onClick={handleResign}
            className="flex w-full items-center justify-center gap-2 rounded-xl border border-border px-4 py-3 text-sm font-medium text-text-2 transition-colors hover:bg-surface"
          >
            <LogOut className="h-4 w-4" aria-hidden="true" />
            Disconnect
          </button>
        </div>
      </div>
    </div>
  );
}
