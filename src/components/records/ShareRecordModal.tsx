'use client';

import { useCallback, useState } from 'react';
import { Check, Copy, Link2, ShieldCheck, Trash2, X } from 'lucide-react';
import { useToast } from '@/hooks/useToast';
import { useFocusTrap } from '@/hooks/useFocusTrap';
import {
  AccessPermission,
  computeExpirationCountdown,
  createShareToken,
  generateShareLink,
  revokeShareToken,
  validateShareToken,
  type ShareLinkToken,
} from '@/lib/timeBoundAccess';

interface Props {
  open: boolean;
  onClose: () => void;
  recordId: string;
  granterAddress: string;
  /** Active shares to display (controlled); the modal also tracks ones it mints. */
  shares?: ShareLinkToken[];
  /** Persist a newly minted share. */
  onCreate?: (share: ShareLinkToken) => void;
  /** Revoke a share. */
  onRevoke?: (share: ShareLinkToken) => void;
  /** Log the grant on-chain (parent signs via wallet); resolves to the tx hash. */
  onLogOnChain?: (share: ShareLinkToken) => Promise<string>;
}

const EXPIRY_OPTIONS = [
  { label: '24 hours', days: 1 },
  { label: '7 days', days: 7 },
  { label: '30 days', days: 30 },
];
const ALL_PERMISSIONS = [AccessPermission.READ, AccessPermission.DOWNLOAD, AccessPermission.SHARE];

/**
 * Time-bound selective record sharing (#283): mints a cryptographic share link,
 * optionally logs the grant on-chain, and manages active shares with manual revoke.
 */
export default function ShareRecordModal({
  open,
  onClose,
  recordId,
  granterAddress,
  shares = [],
  onCreate,
  onRevoke,
  onLogOnChain,
}: Props) {
  const { toast } = useToast();
  const dialogRef = useFocusTrap<HTMLDivElement>(open, onClose);

  const [active, setActive] = useState<ShareLinkToken[]>(shares);
  const [expiryDays, setExpiryDays] = useState(7);
  const [permissions, setPermissions] = useState<AccessPermission[]>([AccessPermission.READ]);
  const [lastLink, setLastLink] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [busy, setBusy] = useState(false);

  const togglePermission = (p: AccessPermission) =>
    setPermissions((prev) => (prev.includes(p) ? prev.filter((x) => x !== p) : [...prev, p]));

  const handleGenerate = useCallback(async () => {
    setBusy(true);
    try {
      const share = createShareToken({
        recordId,
        granterAddress,
        expirationDays: expiryDays,
        permissions: permissions.length > 0 ? permissions : [AccessPermission.READ],
      });
      const link = generateShareLink(share);
      if (onLogOnChain) {
        const txHash = await onLogOnChain(share);
        toast(`Access grant logged on-chain (${txHash.slice(0, 8)}…).`, 'success');
      }
      setActive((prev) => [share, ...prev]);
      setLastLink(link);
      setCopied(false);
      onCreate?.(share);
      toast('Time-bound share link generated.', 'success');
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Failed to generate share link.', 'error');
    } finally {
      setBusy(false);
    }
  }, [recordId, granterAddress, expiryDays, permissions, onLogOnChain, onCreate, toast]);

  const handleCopy = useCallback(async () => {
    if (!lastLink) return;
    await navigator.clipboard.writeText(lastLink);
    setCopied(true);
    toast('Link copied to clipboard.', 'info');
  }, [lastLink, toast]);

  const handleRevoke = useCallback(
    (share: ShareLinkToken) => {
      const revoked = revokeShareToken(share);
      setActive((prev) => prev.map((s) => (s.token === share.token ? revoked : s)));
      onRevoke?.(revoked);
      toast('Share revoked.', 'info');
    },
    [onRevoke, toast],
  );

  if (!open) return null;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4">
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="share-record-title"
        tabIndex={-1}
        className="max-h-[85vh] w-full max-w-2xl overflow-y-auto rounded-xl bg-white p-6 shadow-xl"
      >
        <div className="mb-4 flex items-start justify-between gap-3">
          <div>
            <h2 id="share-record-title" className="flex items-center gap-2 font-semibold text-slate-900">
              <ShieldCheck className="h-5 w-5 text-green" /> Share Record Securely
            </h2>
            <p className="text-xs text-slate-500">
              Generate an expiring, cryptographically random link. The secret stays in the link fragment and never reaches a server.
            </p>
          </div>
          <button onClick={onClose} aria-label="Close" className="rounded p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-700">
            <X className="h-5 w-5" />
          </button>
        </div>

        {/* Generate */}
        <div className="space-y-3 rounded-lg border border-slate-200 p-4">
          <div className="flex flex-wrap items-center gap-4">
            <label className="text-sm text-slate-700">
              Expires in
              <select
                value={expiryDays}
                onChange={(e) => setExpiryDays(Number(e.target.value))}
                className="ml-2 rounded border border-slate-200 px-2 py-1 text-sm"
              >
                {EXPIRY_OPTIONS.map((o) => (
                  <option key={o.days} value={o.days}>
                    {o.label}
                  </option>
                ))}
              </select>
            </label>
            <div className="flex items-center gap-3 text-sm text-slate-700">
              {ALL_PERMISSIONS.map((p) => (
                <label key={p} className="flex items-center gap-1 capitalize">
                  <input type="checkbox" checked={permissions.includes(p)} onChange={() => togglePermission(p)} />
                  {p}
                </label>
              ))}
            </div>
          </div>
          <button
            onClick={() => void handleGenerate()}
            disabled={busy}
            className="flex items-center gap-2 rounded-lg bg-green px-4 py-2 text-sm font-bold text-[#030D09] hover:bg-green-600 disabled:opacity-50"
          >
            <Link2 className="h-4 w-4" />
            {busy ? 'Generating…' : 'Generate Share Link'}
          </button>

          {lastLink && (
            <div className="flex items-center gap-2 rounded bg-slate-50 p-2">
              <code className="flex-1 truncate font-mono text-xs text-slate-700">{lastLink}</code>
              <button onClick={() => void handleCopy()} className="flex items-center gap-1 rounded border border-slate-200 px-2 py-1 text-xs hover:bg-white">
                {copied ? <Check className="h-3.5 w-3.5 text-green" /> : <Copy className="h-3.5 w-3.5" />}
                {copied ? 'Copied' : 'Copy'}
              </button>
            </div>
          )}
        </div>

        {/* Active shares management table */}
        <div className="mt-5">
          <h3 className="mb-2 text-sm font-semibold text-slate-800">Active shares</h3>
          {active.length === 0 ? (
            <p className="text-xs text-slate-400">No shares yet.</p>
          ) : (
            <div className="overflow-x-auto rounded-lg border border-slate-200">
              <table className="w-full text-left text-xs">
                <thead className="bg-slate-50 text-slate-600">
                  <tr>
                    <th className="px-3 py-2 font-semibold">Grantee</th>
                    <th className="px-3 py-2 font-semibold">Permissions</th>
                    <th className="px-3 py-2 font-semibold">Status</th>
                    <th className="px-3 py-2 font-semibold text-right">Action</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {active.map((s) => {
                    const v = validateShareToken(s);
                    const countdown = computeExpirationCountdown(s.expiresAt);
                    const status = v.isRevoked ? 'Revoked' : v.isExpired ? 'Expired' : countdown.formatted;
                    return (
                      <tr key={s.token}>
                        <td className="px-3 py-2 font-mono">{s.granteeAddress ? `${s.granteeAddress.slice(0, 8)}…` : 'Anyone with link'}</td>
                        <td className="px-3 py-2 capitalize">{s.permissions.join(', ')}</td>
                        <td className={`px-3 py-2 ${v.isValid ? 'text-slate-700' : 'text-red-600'}`}>{status}</td>
                        <td className="px-3 py-2 text-right">
                          <button
                            onClick={() => handleRevoke(s)}
                            disabled={!v.isValid}
                            className="inline-flex items-center gap-1 rounded border border-red-200 px-2 py-1 text-red-600 hover:bg-red-50 disabled:opacity-40"
                          >
                            <Trash2 className="h-3.5 w-3.5" /> Revoke
                          </button>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
