'use client';

import { useEffect, useState } from 'react';
import { AlertTriangle, ShieldCheck } from 'lucide-react';
import { checkOfficialDomain, type DomainCheck } from '@/lib/antiPhishing';

export default function AntiPhishingBadge() {
  const [check, setCheck] = useState<DomainCheck | null>(null);

  useEffect(() => {
    setCheck(checkOfficialDomain(window.location));
  }, []);

  if (!check) return null;

  const verified = check.status === 'official' || check.status === 'development';
  const danger = check.status === 'unofficial' || check.status === 'insecure';

  if (!verified && !danger && check.status !== 'unconfigured') return null;

  if (verified) {
    return (
      <div
        className="inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-xs font-medium"
        style={{
          background: 'rgba(0,200,150,0.08)',
          border: '1px solid rgba(0,200,150,0.2)',
          color: '#00C896',
        }}
        title={`Verified domain: ${check.hostname}`}
        aria-label="Verified official domain"
      >
        <ShieldCheck className="h-3.5 w-3.5" aria-hidden="true" />
        <span>Verified</span>
      </div>
    );
  }

  if (danger) {
    const label = check.status === 'unofficial' && check.spoofing ? 'Spoofing risk' : 'Not verified';
    return (
      <div
        className="inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-xs font-medium"
        style={{
          background: 'rgba(248,113,113,0.08)',
          border: '1px solid rgba(248,113,113,0.25)',
          color: '#F87171',
        }}
        title={`Untrusted domain: ${check.hostname}`}
        role="alert"
        aria-label="Unverified domain warning"
      >
        <AlertTriangle className="h-3.5 w-3.5" aria-hidden="true" />
        <span>{label}</span>
      </div>
    );
  }

  return (
    <div
      className="inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-xs font-medium text-text-3"
      style={{ background: 'var(--bg-inset)', border: '1px solid rgba(255,255,255,0.08)' }}
      title="Official domains are not configured"
    >
      <ShieldCheck className="h-3.5 w-3.5" aria-hidden="true" />
      <span>Domain unconfigured</span>
    </div>
  );
}
