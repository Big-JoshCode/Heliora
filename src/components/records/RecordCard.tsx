'use client';

import { memo, useMemo, useState } from 'react';
import { AlertOctagon, AlertTriangle } from 'lucide-react';
import type { MedicalRecord } from '@/types';
import { shareRecord } from '@/services/api.service';
import RecordDetailDrawer from './RecordDetailDrawer';
import { useToast } from '@/hooks/useToast';
import { useContactResolver } from '@/hooks/useAddressBook';
import { resolveInputAddress, federationErrorMessage } from '@/lib/federationInput';
import { detectRecordVitalAnomalies } from '@/lib/biomarkerExtractor';
import ContactAddressInput from '@/components/contacts/ContactAddressInput';
import ResolvedAddress from '@/components/contacts/ResolvedAddress';

interface Props {
  record: MedicalRecord;
  patientAgeYears?: number;
}

function RecordCard({ record, patientAgeYears }: Props) {
  const { toast } = useToast();
  const { contacts } = useContactResolver();
  const [showDrawer, setShowDrawer] = useState(false);
  const [sharing, setSharing] = useState(false);
  const [showShareForm, setShowShareForm] = useState(false);
  const [showVitalTooltip, setShowVitalTooltip] = useState(false);
  const [provider, setProvider] = useState('');
  const [shareInfo, setShareInfo] = useState<{
    token: string;
    expiresAt: string;
    providerAddress: string;
  } | null>(null);

  const vitalSummary = useMemo(
    () =>
      detectRecordVitalAnomalies(record, {
        ...(patientAgeYears !== undefined ? { ageYears: patientAgeYears } : {}),
      }),
    [record, patientAgeYears],
  );

  async function handleShare() {
    setSharing(true);
    try {
      const resolution = await resolveInputAddress(provider, contacts);
      if (!resolution) {
        toast('Enter a valid Stellar address, federated address or trusted contact.', 'error');
        return;
      }
      const result = await shareRecord(record.id, resolution.publicKey);
      setShareInfo({
        token: result.token,
        expiresAt: result.expiresAt,
        providerAddress: resolution.publicKey,
      });
      setShowShareForm(false);
      setProvider('');
    } catch (err) {
      toast(federationErrorMessage(err), 'error');
    } finally {
      setSharing(false);
    }
  }

  return (
    <>
      <div className="rounded-xl border border-border bg-surface-card p-4 shadow-card transition-shadow">
        <div className="flex items-start justify-between gap-2">
          <p className="text-xs text-text-3">{new Date(record.date).toLocaleDateString()}</p>

          {vitalSummary.anomalies.length > 0 && (
            <div
              className="relative inline-flex"
              onMouseEnter={() => setShowVitalTooltip(true)}
              onMouseLeave={() => setShowVitalTooltip(false)}
            >
              <button
                type="button"
                onFocus={() => setShowVitalTooltip(true)}
                onBlur={() => setShowVitalTooltip(false)}
                onKeyDown={(e) => {
                  if (e.key === 'Escape') setShowVitalTooltip(false);
                }}
                aria-describedby={
                  showVitalTooltip ? `vital-anomaly-tooltip-${record.id}` : undefined
                }
                data-severity={vitalSummary.highestSeverity}
                className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-2xs font-semibold transition-colors ${
                  vitalSummary.highestSeverity === 'critical'
                    ? 'border-red-300 bg-red-500/15 text-red-700'
                    : 'border-amber-300 bg-amber-500/15 text-amber-800'
                }`}
              >
                {vitalSummary.highestSeverity === 'critical' ? (
                  <AlertOctagon className="w-3 h-3 shrink-0" />
                ) : (
                  <AlertTriangle className="w-3 h-3 shrink-0" />
                )}
                <span>
                  {vitalSummary.highestSeverity === 'critical' ? 'Critical Vital' : 'Vital Warning'}
                  {vitalSummary.anomalies.length > 1 ? ` (${vitalSummary.anomalies.length})` : ''}
                </span>
              </button>

              {showVitalTooltip && (
                <div
                  id={`vital-anomaly-tooltip-${record.id}`}
                  role="tooltip"
                  className="absolute right-0 top-full z-20 mt-1.5 w-64 rounded-lg border border-border bg-surface-card p-2.5 text-xs shadow-lg"
                >
                  <p className="font-semibold text-text-1 mb-1">
                    Biometric Vitals Alert · {vitalSummary.ageGroupLabel}
                  </p>
                  <ul className="space-y-1.5">
                    {vitalSummary.anomalies.map((item) => (
                      <li key={item.metric} className="text-2xs leading-snug">
                        <span
                          className={`font-semibold ${
                            item.severity === 'critical' ? 'text-red-600' : 'text-amber-700'
                          }`}
                        >
                          {item.label}: {item.value} {item.unit} ({item.severity})
                        </span>
                        <span className="block text-text-3">
                          Normal range: {item.referenceText}
                        </span>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </div>
          )}
        </div>
        <p className="mt-1 font-semibold text-text-1">{record.diagnosis}</p>
        <p className="text-sm text-text-2">Dr. {record.doctorName}</p>

        {shareInfo && (
          <div className="mt-2 rounded-md bg-green-50 p-2 text-xs text-green-700">
            Shared with <ResolvedAddress address={shareInfo.providerAddress} />
            <br />
            Token: <span className="font-mono break-all">{shareInfo.token}</span>
            <br />
            Expires: {new Date(shareInfo.expiresAt).toLocaleString()}
          </div>
        )}

        <div className="mt-3 flex gap-2">
          <button
            onClick={() => setShowDrawer(true)}
            className="rounded-md bg-green px-3 py-1.5 text-xs font-medium text-[#030D09] hover:bg-green-600"
          >
            View
          </button>
          <button
            onClick={() => setShowShareForm((open) => !open)}
            disabled={sharing}
            aria-expanded={showShareForm}
            className="rounded-md border border-border px-3 py-1.5 text-xs font-medium text-text-1 hover:bg-surface-hover disabled:opacity-50"
          >
            Share
          </button>
        </div>

        {showShareForm && (
          <form
            className="mt-3 flex items-start gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              void handleShare();
            }}
          >
            <ContactAddressInput
              id={`share-provider-${record.id}`}
              label="Provider Stellar address"
              value={provider}
              onChange={setProvider}
            />
            <button
              type="submit"
              disabled={sharing || !provider.trim()}
              className="rounded-md bg-green px-3 py-2 text-xs font-medium text-[#030D09] hover:bg-green-600 disabled:opacity-50"
            >
              {sharing ? 'Sharing…' : 'Generate token'}
            </button>
          </form>
        )}
      </div>

      {showDrawer && <RecordDetailDrawer record={record} onClose={() => setShowDrawer(false)} />}
    </>
  );
}

export default memo(RecordCard);
