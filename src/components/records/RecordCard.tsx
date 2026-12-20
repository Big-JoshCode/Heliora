'use client';

import { memo, useEffect, useMemo, useState } from 'react';
import { AlertOctagon, AlertTriangle, Image as ImageIcon, Pin } from 'lucide-react';
import type { MedicalRecord } from '@/types';
import { shareRecord } from '@/services/api.service';
import RecordDetailDrawer from './RecordDetailDrawer';
import { useToast } from '@/hooks/useToast';
import { useContactResolver } from '@/hooks/useAddressBook';
import { useWalletStore } from '@/store/useWalletStore';
import { resolveInputAddress, federationErrorMessage } from '@/lib/federationInput';
import { detectRecordVitalAnomalies } from '@/lib/biomarkerExtractor';
import {
  getDefaultPinnedRecordCache,
  type PinnedRecordCache,
} from '@/lib/encryptedLocalStore';
import {
  DICOM_THUMBNAIL_SIZE,
  generateDicomThumbnail,
  indexedDbDicomThumbnailCache,
  type DicomThumbnailCache,
} from '@/lib/dicomImage';
import ContactAddressInput from '@/components/contacts/ContactAddressInput';
import ResolvedAddress from '@/components/contacts/ResolvedAddress';

interface Props {
  record: MedicalRecord;
  patientAgeYears?: number;
  /** Optional protected pinned record cache override (primarily for tests). */
  pinnedCache?: PinnedRecordCache<MedicalRecord>;
  /** Optional DICOM thumbnail cache override (primarily for tests). */
  thumbnailCache?: DicomThumbnailCache;
  /** Optional Web Worker override for DICOM thumbnail generation (tests). */
  thumbnailWorker?: Worker | null;
}

function RecordCard({
  record,
  patientAgeYears,
  pinnedCache,
  thumbnailCache = indexedDbDicomThumbnailCache,
  thumbnailWorker,
}: Props) {
  const { toast } = useToast();
  const { contacts } = useContactResolver();
  const { publicKey } = useWalletStore();
  const offlinePinCache = useMemo(
    () => pinnedCache ?? getDefaultPinnedRecordCache(),
    [pinnedCache],
  );
  const owner = publicKey || record.patientAddress || 'local-patient';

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

  // Selective offline pin status (#355).
  const [isPinnedOffline, setIsPinnedOffline] = useState(false);

  // Cached 128x128 DICOM preview (#353).
  const [dicomThumbUrl, setDicomThumbUrl] = useState<string | null>(null);
  const [dicomThumbStatus, setDicomThumbStatus] = useState<'idle' | 'loading' | 'ready' | 'error'>(
    'idle',
  );

  useEffect(() => {
    let cancelled = false;
    offlinePinCache
      .isPinned(owner, record.id)
      .then((pinned) => {
        if (!cancelled) setIsPinnedOffline(pinned);
      })
      .catch(() => {
        if (!cancelled) setIsPinnedOffline(false);
      });

    const unsubscribe = offlinePinCache.subscribe((event) => {
      if (event.owner === owner && event.recordId === record.id) {
        setIsPinnedOffline(event.pinned);
      }
    });

    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, [offlinePinCache, owner, record.id]);

  useEffect(() => {
    if (!record.dicomUrl) {
      setDicomThumbUrl(null);
      setDicomThumbStatus('idle');
      return;
    }

    let cancelled = false;
    const controller = new AbortController();
    const cacheKey = `dicom-thumb:${record.id}:${record.dicomUrl}`;

    setDicomThumbStatus('loading');
    void (async () => {
      try {
        const dataUrl = await generateDicomThumbnail(record.dicomUrl!, {
          cacheKey,
          size: DICOM_THUMBNAIL_SIZE,
          cache: thumbnailCache,
          signal: controller.signal,
          ...(thumbnailWorker !== undefined ? { worker: thumbnailWorker } : {}),
        });
        if (!cancelled) {
          setDicomThumbUrl(dataUrl);
          setDicomThumbStatus('ready');
        }
      } catch {
        if (!cancelled) {
          setDicomThumbUrl(null);
          setDicomThumbStatus('error');
        }
      }
    })();

    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [record.dicomUrl, record.id, thumbnailCache, thumbnailWorker]);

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
          <div className="flex items-center gap-1.5">
            <p className="text-xs text-text-3">{new Date(record.date).toLocaleDateString()}</p>
            {isPinnedOffline && (
              <span
                data-testid="record-pinned-icon"
                title="Available offline"
                aria-label="Available offline (pinned)"
                className="inline-flex items-center text-green"
              >
                <Pin className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              </span>
            )}
          </div>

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

        {record.dicomUrl && (
          <button
            type="button"
            onClick={() => setShowDrawer(true)}
            aria-label={`Open DICOM preview for ${record.diagnosis}`}
            className="mt-3 flex h-32 w-32 items-center justify-center overflow-hidden rounded-lg border border-border bg-slate-950 focus:outline-none focus:ring-2 focus:ring-green"
          >
            {dicomThumbStatus === 'ready' && dicomThumbUrl ? (
              <img
                src={dicomThumbUrl}
                alt={`DICOM thumbnail for ${record.diagnosis}`}
                width={DICOM_THUMBNAIL_SIZE}
                height={DICOM_THUMBNAIL_SIZE}
                className="h-full w-full object-contain"
              />
            ) : dicomThumbStatus === 'loading' ? (
              <div
                aria-label="Loading DICOM thumbnail"
                className="h-full w-full animate-pulse bg-slate-800"
              />
            ) : (
              <span className="flex flex-col items-center gap-1 text-[10px] text-slate-400">
                <ImageIcon className="h-5 w-5" aria-hidden="true" />
                DICOM
              </span>
            )}
          </button>
        )}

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

      {showDrawer && (
        <RecordDetailDrawer
          record={record}
          onClose={() => setShowDrawer(false)}
          pinnedCache={offlinePinCache}
        />
      )}
    </>
  );
}

export default memo(RecordCard);
