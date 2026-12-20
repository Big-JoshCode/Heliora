'use client';

import { useState, useEffect, useMemo } from 'react';
import type { MedicalRecord } from '@/types';
import RecordIpfsStatus from './RecordIpfsStatus';
import DicomViewer from './DicomViewer';
import OfflinePdfViewer from './OfflinePdfViewer';
import { cacheRecordPdfForOffline, loadOfflineRecordPdf } from '@/lib/medicalPdfGenerator';
import { indexedDbRecordPdfCache, type RecordPdfBinaryCache } from '@/lib/offlineRecordCache';
import type { PdfEngine } from '@/lib/offlinePdfViewer';
import { useWalletStore } from '@/store/useWalletStore';
import { sanitizeText } from '@/lib/svgSanitizer';
import { useFocusTrap } from '@/hooks/useFocusTrap';
import {
  createMemoryKeyProvider,
  createRecordVersionStore,
  getDefaultPinnedRecordCache,
  indexedDbKeyProvider,
  verifyVersionChain,
  type AmendableRecordField,
  type PinnedRecordCache,
  type RecordVersionEntry,
  type RecordVersionStore,
} from '@/lib/encryptedLocalStore';
import {
  History,
  GitCommit,
  PlusCircle,
  ShieldCheck,
  Clock,
  User,
  FileText,
  Columns2,
  AlignJustify,
  Link2,
  FileDown,
  Pin,
} from 'lucide-react';

interface Props {
  record: MedicalRecord;
  onClose: () => void;
  /** Optional encrypted version store override (primarily for tests). */
  versionStore?: RecordVersionStore;
  /** Encrypted PDF binary cache override (tests). */
  pdfCache?: RecordPdfBinaryCache;
  /** PDF.js engine override (tests). */
  pdfEngine?: PdfEngine;
  /** Optional protected pinned record cache override (primarily for tests). */
  pinnedCache?: PinnedRecordCache<MedicalRecord>;
}

interface DiffSegment {
  type: 'added' | 'deleted' | 'unchanged';
  value: string;
}
 const drawerRef = useFocusTrap<HTMLDivElement>(true, onClose);

function computeDiff(original: string, updated: string): DiffSegment[] {
  if (!original && !updated) return [];
  if (!original) return [{ type: 'added', value: updated }];
  if (!updated) return [{ type: 'deleted', value: original }];

  const origWords = original.split(/(\s+)/);
  const updWords = updated.split(/(\s+)/);
  const segments: DiffSegment[] = [];

  let i = 0;
  let j = 0;

  while (i < origWords.length || j < updWords.length) {
    if (i < origWords.length && j < updWords.length && origWords[i] === updWords[j]) {
      segments.push({ type: 'unchanged', value: origWords[i]! });
      i++;
      j++;
    } else if (j < updWords.length && !origWords.includes(updWords[j]!, i)) {
      segments.push({ type: 'added', value: updWords[j]! });
      j++;
    } else if (i < origWords.length) {
      segments.push({ type: 'deleted', value: origWords[i]! });
      i++;
    } else {
      segments.push({ type: 'added', value: updWords[j]! });
      j++;
    }
  }

  return segments;
}

let defaultStoreSingleton: RecordVersionStore | null = null;
function getDefaultVersionStore(): RecordVersionStore {
  if (!defaultStoreSingleton) {
    defaultStoreSingleton = createRecordVersionStore({
      keyProvider: typeof indexedDB !== 'undefined' ? indexedDbKeyProvider : createMemoryKeyProvider(),
    });
  }
  return defaultStoreSingleton;
}

export default function RecordDetailDrawer({
  record,
  onClose,
  versionStore,
  pdfCache = indexedDbRecordPdfCache,
  pdfEngine,
  pinnedCache,
}: Props) {
  const { publicKey } = useWalletStore();
  const store = useMemo(() => versionStore ?? getDefaultVersionStore(), [versionStore]);
  const offlinePinCache = useMemo(
    () => pinnedCache ?? getDefaultPinnedRecordCache(),
    [pinnedCache],
  );
  const owner = publicKey || record.patientAddress || 'local-patient';

  const [activeTab, setActiveTab] = useState<'record' | 'amendments'>('record');
  const [diffMode, setDiffMode] = useState<'side-by-side' | 'unified'>('side-by-side');
  const [versions, setVersions] = useState<RecordVersionEntry[]>([]);
  const [showAmendmentForm, setShowAmendmentForm] = useState(false);

  // Form state for creating a new amendment
  const [amendField, setAmendField] = useState<AmendableRecordField>('notes');
  const [newContent, setNewContent] = useState('');
  const [rationale, setRationale] = useState('');
  const [formError, setFormError] = useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);

  // Offline PDF copy (#350): read from the encrypted local cache only.
  const [cachedPdf, setCachedPdf] = useState<Uint8Array | null>(null);
  const [showPdf, setShowPdf] = useState(false);
  const [pdfBusy, setPdfBusy] = useState(false);
  const [pdfError, setPdfError] = useState<string | null>(null);

  // Selective offline record pinning (#355): protected cache partition excluded from LRU eviction.
  const [isPinnedOffline, setIsPinnedOffline] = useState(false);
  const [pinBusy, setPinBusy] = useState(false);
  const [pinError, setPinError] = useState<string | null>(null);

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

  async function handleToggleOfflinePin() {
    setPinBusy(true);
    setPinError(null);
    try {
      if (isPinnedOffline) {
        await offlinePinCache.unpin(owner, record.id);
        setIsPinnedOffline(false);
      } else {
        await offlinePinCache.pin(owner, record.id, record);
        setIsPinnedOffline(true);
      }
    } catch (err) {
      setPinError(
        err instanceof Error ? err.message : 'Unable to update offline availability setting.',
      );
    } finally {
      setPinBusy(false);
    }
  }

  useEffect(() => {
    let cancelled = false;
    setCachedPdf(null);
    setShowPdf(false);
    loadOfflineRecordPdf(record, owner, pdfCache)
      .then((bytes) => {
        if (!cancelled) setCachedPdf(bytes);
      })
      .catch(() => {
        // No IndexedDB or an unreadable entry: there is simply no offline copy.
        if (!cancelled) setCachedPdf(null);
      });
    return () => {
      cancelled = true;
    };
  }, [owner, record, pdfCache]);

  async function handleSavePdfOffline() {
    setPdfBusy(true);
    setPdfError(null);
    try {
      const bytes = await cacheRecordPdfForOffline(
        record,
        { patientName: owner, patientAddress: owner },
        pdfCache,
      );
      setCachedPdf(bytes);
      setShowPdf(true);
    } catch (err) {
      setPdfError(err instanceof Error ? err.message : 'The PDF could not be saved for offline use.');
    } finally {
      setPdfBusy(false);
    }
  }

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        let history = await store.getHistory(owner, record.id);
        if (history.length === 0) {
          const genesis = await store.initializeRecord(owner, record, owner);
          history = [genesis];
        }
        if (!cancelled) {
          setVersions(history);
        }
      } catch {
        if (!cancelled) {
          setVersions([]);
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [owner, record, store]);

  const latestVersion = versions[versions.length - 1];
  const amendments = useMemo(() => versions.filter((v) => v.version > 1), [versions]);
  const chainVerification = useMemo(() => verifyVersionChain(versions), [versions]);

  const currentFieldValue = useMemo(() => {
    const snap = latestVersion?.snapshot;
    if (amendField === 'notes') return snap?.notes ?? record.notes ?? '';
    if (amendField === 'diagnosis') return snap?.diagnosis ?? record.diagnosis ?? '';
    if (amendField === 'prescription') return snap?.prescription ?? record.prescription ?? '';
    return '';
  }, [amendField, latestVersion, record]);

  async function handleCreateAmendment(e: React.FormEvent) {
    e.preventDefault();
    setFormError(null);

    if (!rationale.trim()) {
      setFormError('Amendment rationale is required before committing a new version.');
      return;
    }
    if (!newContent.trim()) {
      setFormError('Amended content is required.');
      return;
    }

    setIsSubmitting(true);
    try {
      await store.appendAmendment(owner, record, {
        amendedField: amendField,
        newValue: newContent.trim(),
        rationale: rationale.trim(),
        author: record.doctorName || 'Attending Physician',
        authorAddress: owner,
      });

      const updatedHistory = await store.getHistory(owner, record.id);
      setVersions(updatedHistory);
      setNewContent('');
      setRationale('');
      setShowAmendmentForm(false);
      setActiveTab('amendments');
    } catch (err: unknown) {
      setFormError(err instanceof Error ? err.message : 'Failed to save amendment.');
    } finally {
      setIsSubmitting(false);
    }
  }

  return (
    <div
      className="fixed inset-0 z-50 flex justify-end bg-black/40 backdrop-blur-sm"
      onClick={onClose} ref={drawerRef}
      role="dialog"
      aria-modal="true"
      aria-labelledby="record-detail-title"
    >
      <div
        className="h-full w-full max-w-2xl bg-white shadow-2xl overflow-y-auto flex flex-col"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="p-6 border-b border-slate-200 flex justify-between items-center bg-slate-50/50">
          <div>
            <div className="flex items-center gap-2">
              <h2 id="record-detail-title" className="text-lg font-bold text-slate-900">
                Record Details
              </h2>
              {latestVersion && (
                <span className="rounded-full bg-slate-900 px-2 py-0.5 font-mono text-[11px] font-bold text-white">
                  v{latestVersion.version}
                </span>
              )}
            </div>
            <p className="text-xs text-slate-500">
              Clinical Medical Record · Record ID: {record.id}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close record details"
            className="text-slate-400 hover:text-slate-700 text-2xl leading-none px-2 py-1 rounded"
          >
            &times;
          </button>
        </div>

        {/* Tab Switcher */}
        <div className="flex border-b border-slate-200 px-6 bg-white">
          <button
            type="button"
            onClick={() => setActiveTab('record')}
            className={`py-3 text-xs font-semibold border-b-2 flex items-center gap-1.5 transition-colors mr-6 ${
              activeTab === 'record'
                ? 'border-green text-slate-900'
                : 'border-transparent text-slate-400 hover:text-slate-700'
            }`}
          >
            <FileText className="w-3.5 h-3.5" />
            Original Record (v1)
          </button>
          <button
            type="button"
            onClick={() => setActiveTab('amendments')}
            className={`py-3 text-xs font-semibold border-b-2 flex items-center gap-1.5 transition-colors ${
              activeTab === 'amendments'
                ? 'border-green text-slate-900'
                : 'border-transparent text-slate-400 hover:text-slate-700'
            }`}
          >
            <History className="w-3.5 h-3.5" />
            Version History &amp; Amendments ({versions.length})
          </button>
        </div>

        <div className="p-6 flex-1 space-y-6">
          {activeTab === 'record' ? (
            <div className="space-y-4">
              <div className="rounded-lg bg-green/10 border border-green/20 p-3 text-xs text-slate-700 flex items-center justify-between">
                <span className="flex items-center gap-1.5 font-medium text-slate-900">
                  <ShieldCheck className="w-4 h-4 text-green" />
                  Preserved Original Clinical Record (Version 1)
                </span>
                <span className="text-2xs font-mono bg-white px-2 py-0.5 rounded border border-green/30">
                  {chainVerification.valid ? 'Chain Verified' : 'Chain Warning'}
                </span>
              </div>

              <dl className="grid grid-cols-2 gap-4 text-sm bg-slate-50 p-4 rounded-xl border border-slate-100">
                <div>
                  <dt className="text-xs font-medium text-slate-400">Date of Encounter</dt>
                  <dd className="mt-0.5 font-medium text-slate-900">
                    {new Date(record.date).toLocaleDateString(undefined, {
                      dateStyle: 'long',
                    })}
                  </dd>
                </div>
                <div>
                  <dt className="text-xs font-medium text-slate-400">Attending Physician</dt>
                  <dd className="mt-0.5 font-medium text-slate-900">{record.doctorName}</dd>
                </div>
                <div className="col-span-2">
                  <dt className="text-xs font-medium text-slate-400">Clinical Diagnosis</dt>
                  <dd className="mt-0.5 font-medium text-slate-900">{record.diagnosis}</dd>
                </div>
                {record.prescription && (
                  <div className="col-span-2">
                    <dt className="text-xs font-medium text-slate-400">Prescription</dt>
                    <dd className="mt-0.5 font-mono text-xs text-slate-800 bg-white p-2 rounded border border-slate-200">
                      {record.prescription}
                    </dd>
                  </div>
                )}
                {record.notes && (
                  <div className="col-span-2">
                    <dt className="text-xs font-medium text-slate-400">Clinical Notes</dt>
                    <dd className="mt-0.5 text-xs text-slate-800 whitespace-pre-wrap bg-white p-3 rounded-lg border border-slate-200 leading-relaxed">
                      {sanitizeText(record.notes)}
                    </dd>
                  </div>
                )}
                <RecordIpfsStatus recordId={record.id} />
              </dl>

              <section
                className="flex items-center justify-between gap-3 rounded-lg border border-slate-200 bg-slate-50 px-3 py-2.5"
                aria-label="Offline availability"
              >
                <div className="flex items-start gap-2">
                  <Pin
                    className={`mt-0.5 h-4 w-4 shrink-0 ${
                      isPinnedOffline ? 'text-green' : 'text-slate-400'
                    }`}
                    aria-hidden="true"
                  />
                  <div>
                    <p
                      id={`offline-pin-label-${record.id}`}
                      className="text-xs font-semibold text-slate-800"
                    >
                      Keep available offline
                    </p>
                    <p className="text-[11px] text-slate-500">
                      {isPinnedOffline
                        ? 'Pinned in protected storage and excluded from automatic cache eviction.'
                        : 'Save this record locally so it stays accessible without mobile connectivity.'}
                    </p>
                    {pinError && (
                      <p role="alert" className="mt-1 text-[11px] text-red-700">
                        {pinError}
                      </p>
                    )}
                  </div>
                </div>
                <button
                  type="button"
                  role="switch"
                  aria-checked={isPinnedOffline}
                  aria-labelledby={`offline-pin-label-${record.id}`}
                  disabled={pinBusy}
                  onClick={() => void handleToggleOfflinePin()}
                  className={`relative inline-flex h-6 w-11 shrink-0 cursor-pointer items-center rounded-full border-2 border-transparent transition-colors focus:outline-none focus:ring-2 focus:ring-green disabled:opacity-50 ${
                    isPinnedOffline ? 'bg-green' : 'bg-slate-300'
                  }`}
                >
                  <span
                    className={`pointer-events-none inline-block h-5 w-5 transform rounded-full bg-white shadow transition-transform ${
                      isPinnedOffline ? 'translate-x-5' : 'translate-x-0'
                    }`}
                  />
                </button>
              </section>

              <section className="mt-4" aria-labelledby="offline-pdf-heading">
                <div className="mb-2 flex items-center justify-between gap-2">
                  <h3 id="offline-pdf-heading" className="text-xs font-semibold text-slate-700">
                    Offline PDF copy
                  </h3>
                  <div className="flex items-center gap-2">
                    {cachedPdf && (
                      <button
                        type="button"
                        onClick={() => setShowPdf((v) => !v)}
                        aria-expanded={showPdf}
                        className="rounded border border-slate-200 bg-white px-2 py-1 text-xs font-medium text-slate-700 hover:bg-slate-50"
                      >
                        {showPdf ? 'Hide PDF' : 'View offline PDF'}
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => void handleSavePdfOffline()}
                      disabled={pdfBusy}
                      className="inline-flex items-center gap-1 rounded border border-slate-200 bg-white px-2 py-1 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50"
                    >
                      <FileDown className="h-3.5 w-3.5" aria-hidden="true" />
                      {pdfBusy ? 'Saving…' : cachedPdf ? 'Refresh offline copy' : 'Save PDF for offline viewing'}
                    </button>
                  </div>
                </div>
                {pdfError && (
                  <p role="alert" className="mb-2 text-xs text-red-700">
                    {pdfError}
                  </p>
                )}
                {cachedPdf && showPdf && (
                  <OfflinePdfViewer
                    data={cachedPdf}
                    title={`Record ${record.id} PDF`}
                    {...(pdfEngine ? { engine: pdfEngine } : {})}
                  />
                )}
              </section>

              {record.dicomUrl && (
                <section className="mt-4">
                  <h3 className="mb-2 text-xs font-semibold text-slate-700">
                    Medical Imaging (DICOM)
                  </h3>
                  <DicomViewer src={record.dicomUrl} />
                </section>
              )}

              <div className="pt-2">
                <button
                  type="button"
                  onClick={() => {
                    setNewContent(currentFieldValue);
                    setFormError(null);
                    setShowAmendmentForm(true);
                  }}
                  className="w-full rounded-lg border-2 border-dashed border-slate-300 py-3 text-xs font-semibold text-slate-700 hover:border-green hover:bg-green/5 transition-colors flex items-center justify-center gap-2"
                >
                  <PlusCircle className="w-4 h-4 text-green" />
                  Issue Clinical Amendment / Addendum
                </button>
              </div>
            </div>
          ) : (
            <div className="space-y-5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h3 className="text-sm font-bold text-slate-900">
                    Monotonic Version Chain &amp; Amendment History
                  </h3>
                  <p className="text-2xs text-slate-500">
                    Every version links via a cryptographic Parent CID pointer with mandatory
                    rationale
                  </p>
                </div>
                <div className="flex items-center gap-2">
                  <div
                    role="group"
                    aria-label="Diff view mode"
                    className="inline-flex rounded-lg border border-slate-200 bg-slate-50 p-0.5 text-[11px]"
                  >
                    <button
                      type="button"
                      onClick={() => setDiffMode('side-by-side')}
                      className={`inline-flex items-center gap-1 rounded-md px-2 py-1 font-medium ${
                        diffMode === 'side-by-side'
                          ? 'bg-white text-slate-900 shadow-xs'
                          : 'text-slate-500 hover:text-slate-800'
                      }`}
                    >
                      <Columns2 className="h-3 w-3" />
                      Side-by-Side
                    </button>
                    <button
                      type="button"
                      onClick={() => setDiffMode('unified')}
                      className={`inline-flex items-center gap-1 rounded-md px-2 py-1 font-medium ${
                        diffMode === 'unified'
                          ? 'bg-white text-slate-900 shadow-xs'
                          : 'text-slate-500 hover:text-slate-800'
                      }`}
                    >
                      <AlignJustify className="h-3 w-3" />
                      Unified
                    </button>
                  </div>

                  <button
                    type="button"
                    onClick={() => {
                      setNewContent(currentFieldValue);
                      setFormError(null);
                      setShowAmendmentForm(true);
                    }}
                    className="rounded-md bg-green px-3 py-1.5 text-xs font-semibold text-[#030D09] hover:bg-green-600 flex items-center gap-1.5 transition-colors"
                  >
                    <PlusCircle className="w-3.5 h-3.5" />
                    New Amendment
                  </button>
                </div>
              </div>

              {amendments.length === 0 && (
                <div className="rounded-xl border border-slate-200 bg-slate-50 p-4 text-xs text-slate-600">
                  No amendments recorded yet. Version 1 (genesis CID:{' '}
                  <code className="font-mono">{versions[0]?.cid ?? 'pending'}</code>) is intact.
                </div>
              )}

              {/* Chronological version chain */}
              <div className="space-y-4">
                {versions.map((entry) => {
                  const isGenesis = entry.version === 1;
                  const diffSegments = isGenesis
                    ? []
                    : computeDiff(entry.previousValue ?? '', entry.amendedValue ?? '');

                  return (
                    <div
                      key={entry.cid}
                      className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm space-y-3"
                    >
                      <div className="flex items-center justify-between border-b border-slate-100 pb-2">
                        <div className="flex items-center gap-2">
                          <span className="px-2 py-0.5 rounded-full bg-slate-900 text-white font-mono text-2xs font-bold">
                            Version {entry.version}
                          </span>
                          <span className="text-xs font-semibold text-slate-800 capitalize">
                            {isGenesis
                              ? 'Genesis Record'
                              : `Amendment to ${entry.amendedField ?? 'notes'}`}
                          </span>
                        </div>
                        <div className="flex items-center gap-1 text-2xs text-slate-500">
                          <Clock className="w-3 h-3 text-slate-400" />
                          {new Date(entry.timestamp).toLocaleString()}
                        </div>
                      </div>

                      {/* Author & Amendment Rationale */}
                      <div className="rounded-lg bg-amber-50/70 border border-amber-200 p-3 space-y-1.5 text-xs">
                        <div className="flex items-center justify-between text-amber-900 font-semibold text-2xs">
                          <span className="flex items-center gap-1">
                            <User className="w-3 h-3 text-amber-700" />
                            {entry.author} ({entry.authorAddress.slice(0, 10)}…)
                          </span>
                          <span className="bg-amber-100 text-amber-800 px-1.5 py-0.5 rounded text-3xs uppercase font-extrabold">
                            Amendment Rationale
                          </span>
                        </div>
                        <p className="text-slate-800 italic text-xs leading-normal">
                          &ldquo;{entry.rationale}&rdquo;
                        </p>
                      </div>

                      {/* Side-by-Side or Unified Diff for Amendments */}
                      {!isGenesis && (
                        <div className="space-y-1.5">
                          <div className="text-2xs font-semibold text-slate-500">
                            {diffMode === 'side-by-side'
                              ? `Side-by-Side Diff (v${entry.version - 1} vs v${entry.version})`
                              : `Unified Diff (v${entry.version - 1} → v${entry.version})`}
                          </div>

                          {diffMode === 'side-by-side' ? (
                            <div
                              data-testid={`side-by-side-diff-v${entry.version}`}
                              className="grid grid-cols-1 gap-2 sm:grid-cols-2"
                            >
                              <div className="rounded-lg border border-red-200 bg-red-50/40 p-3 text-xs font-mono leading-relaxed">
                                <div className="mb-1 text-[10px] font-bold uppercase tracking-wide text-red-700">
                                  Past Value (v{entry.version - 1})
                                </div>
                                <div className="whitespace-pre-wrap text-slate-800">
                                  {diffSegments
                                    .filter((seg) => seg.type !== 'added')
                                    .map((seg, idx) =>
                                      seg.type === 'deleted' ? (
                                        <span
                                          key={idx}
                                          className="rounded bg-red-100 px-0.5 text-red-800 line-through"
                                        >
                                          {seg.value}
                                        </span>
                                      ) : (
                                        <span key={idx}>{seg.value}</span>
                                      ),
                                    )}
                                </div>
                              </div>

                              <div className="rounded-lg border border-green-200 bg-green-50/40 p-3 text-xs font-mono leading-relaxed">
                                <div className="mb-1 text-[10px] font-bold uppercase tracking-wide text-green-700">
                                  Amended Value (v{entry.version})
                                </div>
                                <div className="whitespace-pre-wrap text-slate-900">
                                  {diffSegments
                                    .filter((seg) => seg.type !== 'deleted')
                                    .map((seg, idx) =>
                                      seg.type === 'added' ? (
                                        <span
                                          key={idx}
                                          className="rounded bg-green-100 px-0.5 font-semibold text-green-900"
                                        >
                                          {seg.value}
                                        </span>
                                      ) : (
                                        <span key={idx}>{seg.value}</span>
                                      ),
                                    )}
                                </div>
                              </div>
                            </div>
                          ) : (
                            <div className="rounded-lg border border-slate-200 bg-slate-50/50 p-3 text-xs leading-relaxed font-mono">
                              {diffSegments.map((seg, sIdx) => {
                                if (seg.type === 'added') {
                                  return (
                                    <span
                                      key={sIdx}
                                      className="bg-green-100 text-green-900 font-semibold px-0.5 rounded border-b border-green-400"
                                    >
                                      {seg.value}
                                    </span>
                                  );
                                }
                                if (seg.type === 'deleted') {
                                  return (
                                    <span
                                      key={sIdx}
                                      className="bg-red-100 text-red-700 line-through opacity-75 px-0.5 rounded mx-0.5"
                                    >
                                      {seg.value}
                                    </span>
                                  );
                                }
                                return <span key={sIdx}>{seg.value}</span>;
                              })}
                            </div>
                          )}
                        </div>
                      )}

                      {/* CID Pointer Metadata */}
                      <div className="rounded-lg bg-slate-900 text-slate-200 p-2.5 space-y-1 text-2xs font-mono">
                        <div className="flex items-center justify-between text-slate-400 border-b border-slate-800 pb-1">
                          <span className="flex items-center gap-1 text-green">
                            <Link2 className="w-3 h-3 text-green" />
                            Content-Addressed Version Link
                          </span>
                          <span className="text-3xs text-slate-500">v{entry.version}</span>
                        </div>
                        <div className="flex justify-between items-center pt-0.5">
                          <span className="text-slate-400">Parent CID:</span>
                          <span className="text-slate-300 truncate max-w-[300px]">
                            {entry.parentCid ?? 'genesis (null)'}
                          </span>
                        </div>
                        <div className="flex justify-between items-center">
                          <span className="text-slate-400">Version CID:</span>
                          <span className="text-green truncate max-w-[300px]">{entry.cid}</span>
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {/* Add Amendment Inline Form */}
          {showAmendmentForm && (
            <div className="rounded-xl border border-slate-300 bg-slate-50 p-4 space-y-3">
              <div className="flex items-center justify-between">
                <h4 className="text-xs font-bold text-slate-900 flex items-center gap-1.5">
                  <GitCommit className="w-4 h-4 text-green" />
                  Issue New Amendment (v{(latestVersion?.version ?? 1) + 1})
                </h4>
                <button
                  type="button"
                  onClick={() => setShowAmendmentForm(false)}
                  className="text-slate-400 hover:text-slate-700 text-xs"
                >
                  Cancel
                </button>
              </div>

              {formError && (
                <div
                  role="alert"
                  className="rounded-md border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700"
                >
                  {formError}
                </div>
              )}

              <form onSubmit={(e) => void handleCreateAmendment(e)} noValidate className="space-y-3">
                <div>
                  <label
                    htmlFor="amend-target-field"
                    className="block text-2xs font-bold text-slate-600 mb-1"
                  >
                    Target Field
                  </label>
                  <select
                    id="amend-target-field"
                    value={amendField}
                    onChange={(e) => {
                      const val = e.target.value as AmendableRecordField;
                      setAmendField(val);
                      const snap = latestVersion?.snapshot;
                      if (val === 'notes') setNewContent(snap?.notes ?? record.notes ?? '');
                      if (val === 'diagnosis')
                        setNewContent(snap?.diagnosis ?? record.diagnosis ?? '');
                      if (val === 'prescription')
                        setNewContent(snap?.prescription ?? record.prescription ?? '');
                      if (val === 'addendum') setNewContent('');
                    }}
                    className="w-full rounded-md border border-slate-300 bg-white px-3 py-1.5 text-xs text-slate-800"
                  >
                    <option value="notes">Clinical Notes</option>
                    <option value="diagnosis">Diagnosis</option>
                    <option value="prescription">Prescription</option>
                    <option value="addendum">Addendum (Appended Note)</option>
                  </select>
                </div>

                <div>
                  <label
                    htmlFor="amend-rationale-input"
                    className="block text-2xs font-bold text-slate-600 mb-1"
                  >
                    Amendment Rationale (Required) *
                  </label>
                  <textarea
                    id="amend-rationale-input"
                    required
                    rows={2}
                    value={rationale}
                    onChange={(e) => {
                      setRationale(e.target.value);
                      if (formError) setFormError(null);
                    }}
                    placeholder="Explain clinical rationale for this amendment (e.g. updated lab staging, dosage correction)…"
                    className="w-full rounded-md border border-slate-300 bg-white px-3 py-1.5 text-xs text-slate-900 focus:outline-none focus:ring-1 focus:ring-green"
                  />
                </div>

                <div>
                  <label
                    htmlFor="amend-content-input"
                    className="block text-2xs font-bold text-slate-600 mb-1"
                  >
                    Amended Value *
                  </label>
                  <textarea
                    id="amend-content-input"
                    required
                    rows={3}
                    value={newContent}
                    onChange={(e) => setNewContent(e.target.value)}
                    placeholder="Enter amended text…"
                    className="w-full rounded-md border border-slate-300 bg-white px-3 py-1.5 text-xs text-slate-900 focus:outline-none focus:ring-1 focus:ring-green font-mono"
                  />
                </div>

                <div className="flex gap-2 pt-1">
                  <button
                    type="button"
                    onClick={() => setShowAmendmentForm(false)}
                    className="flex-1 rounded-md border border-slate-300 bg-white py-1.5 text-xs font-semibold text-slate-600 hover:bg-slate-100"
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    disabled={isSubmitting}
                    className="flex-1 rounded-md bg-green py-1.5 text-xs font-bold text-[#030D09] hover:bg-green-600 disabled:opacity-50"
                  >
                    {isSubmitting ? 'Saving Version…' : 'Commit Amended Version'}
                  </button>
                </div>
              </form>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
