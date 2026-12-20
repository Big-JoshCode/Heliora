'use client';

import { useEffect, useState } from 'react';
import {
  getClinicalSyncPolicy,
  listClinicalResolutionAudit,
  setClinicalSyncPolicy,
  type ClinicalResolutionAuditEntry,
  type ClinicalSyncPolicy,
} from '@/lib/clinicalOutbox';

interface Props {
  owner: string;
  onClose: () => void;
}

const POLICY_OPTIONS: {
  value: ClinicalSyncPolicy;
  label: string;
  description: string;
}[] = [
  {
    value: 'server_wins',
    label: 'Server Wins',
    description: 'Automatically keep the server copy when clinical notes conflict.',
  },
  {
    value: 'client_wins',
    label: 'Client Wins',
    description: 'Automatically keep this device’s clinical notes when they conflict.',
  },
  {
    value: 'manual_merge',
    label: 'Manual Merge',
    description: 'Pause and let the clinician choose which copy to keep.',
  },
];

function policyLabel(policy: ClinicalResolutionAuditEntry['policy']): string {
  return policy === 'server_wins' ? 'Server Wins' : 'Client Wins';
}

export default function SyncSettingsModal({ owner, onClose }: Props) {
  const [policy, setPolicy] = useState<ClinicalSyncPolicy>('manual_merge');
  const [audit, setAudit] = useState<ClinicalResolutionAuditEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    Promise.all([getClinicalSyncPolicy(owner), listClinicalResolutionAudit(owner)])
      .then(([savedPolicy, entries]) => {
        if (!active) return;
        setPolicy(savedPolicy);
        setAudit(entries);
      })
      .catch((cause: unknown) => {
        if (active) {
          setError(cause instanceof Error ? cause.message : 'Unable to load sync settings.');
        }
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [owner]);

  async function save() {
    setSaving(true);
    setError(null);
    try {
      await setClinicalSyncPolicy(owner, policy);
      onClose();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Unable to save sync settings.');
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4">
      <section
        role="dialog"
        aria-modal="true"
        aria-labelledby="sync-settings-title"
        className="max-h-[90vh] w-full max-w-xl overflow-y-auto rounded-xl border border-border bg-surface-card p-5 shadow-2xl"
      >
        <h2 id="sync-settings-title" className="text-base font-semibold text-text-1">
          Clinical Sync Settings
        </h2>
        <p className="mt-1 text-xs text-text-3">
          Choose how conflicting clinical records are handled during synchronization.
        </p>

        {loading ? (
          <p role="status" className="py-6 text-sm text-text-2">
            Loading sync settings…
          </p>
        ) : (
          <>
            <fieldset className="mt-4 space-y-3">
              <legend className="sr-only">Conflict resolution policy</legend>
              {POLICY_OPTIONS.map((option) => (
                <label
                  key={option.value}
                  className="flex cursor-pointer gap-3 rounded-lg border border-border p-3"
                >
                  <input
                    type="radio"
                    name="clinical-sync-policy"
                    value={option.value}
                    checked={policy === option.value}
                    onChange={() => setPolicy(option.value)}
                  />
                  <span>
                    <span className="block text-sm font-medium text-text-1">{option.label}</span>
                    <span className="block text-xs text-text-3">{option.description}</span>
                  </span>
                </label>
              ))}
            </fieldset>

            <section aria-labelledby="sync-audit-title" className="mt-5">
              <h3 id="sync-audit-title" className="text-sm font-semibold text-text-1">
                Automated resolution audit history
              </h3>
              {audit.some((entry) => entry.discardedClinicalNotes) && (
                <p
                  role="alert"
                  className="mt-2 rounded-md border border-amber-500/40 bg-amber-500/10 p-2 text-xs text-amber-200"
                >
                  A sync resolution discarded clinical notes. Review the audit entries below.
                </p>
              )}
              {audit.length === 0 ? (
                <p className="mt-2 text-xs text-text-3">No automated resolutions recorded.</p>
              ) : (
                <ul className="mt-2 max-h-40 space-y-2 overflow-y-auto">
                  {audit.map((entry) => (
                    <li
                      key={entry.id}
                      className="rounded border border-border p-2 text-xs text-text-2"
                    >
                      <time dateTime={new Date(entry.resolvedAt).toISOString()}>
                        {new Date(entry.resolvedAt).toLocaleString()}
                      </time>
                      {' · '}
                      {policyLabel(entry.policy)}
                      {entry.discardedClinicalNotes && (
                        <span className="ml-2 font-semibold text-amber-300">Notes discarded</span>
                      )}
                    </li>
                  ))}
                </ul>
              )}
            </section>
          </>
        )}

        {error && (
          <p role="alert" className="mt-3 text-xs text-red-400">
            {error}
          </p>
        )}
        <div className="mt-5 flex justify-end gap-2">
          <button
            type="button"
            onClick={onClose}
            className="rounded border border-border px-3 py-2 text-sm"
          >
            Cancel
          </button>
          <button
            type="button"
            disabled={loading || saving}
            onClick={() => void save()}
            className="rounded bg-green px-3 py-2 text-sm font-medium text-[#030D09] disabled:opacity-50"
          >
            {saving ? 'Saving…' : 'Save policy'}
          </button>
        </div>
      </section>
    </div>
  );
}
