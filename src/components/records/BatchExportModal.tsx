'use client';

import { useEffect, useMemo, useState } from 'react';
import {
  Archive,
  CheckCircle2,
  Download,
  FileText,
  Loader2,
  Lock,
  Paperclip,
  ShieldCheck,
  X,
} from 'lucide-react';
import type { MedicalRecord } from '@/types';
import {
  buildBatchRecordExportArchive,
  downloadBatchExportArchive,
  type BatchExportAttachment,
  type BatchExportResult,
} from '@/lib/publicHealthExport';

export interface BatchExportModalProps {
  records: MedicalRecord[];
  attachments?: BatchExportAttachment[];
  patientName?: string;
  isOpen?: boolean;
  onClose: () => void;
  onExportComplete?: (result: BatchExportResult) => void;
}

export function BatchExportModal({
  records,
  attachments = [],
  patientName,
  isOpen = true,
  onClose,
  onExportComplete,
}: BatchExportModalProps) {
  const [selectedIds, setSelectedIds] = useState<Set<string>>(
    () => new Set(records.map((r) => r.id)),
  );
  const [includeAttachments, setIncludeAttachments] = useState(true);
  const [encryptArchive, setEncryptArchive] = useState(false);
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [isExporting, setIsExporting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<BatchExportResult | null>(null);

  useEffect(() => {
    setSelectedIds(new Set(records.map((r) => r.id)));
  }, [records]);

  useEffect(() => {
    if (!isOpen) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isOpen, onClose]);

  const selectedRecords = useMemo(
    () => records.filter((record) => selectedIds.has(record.id)),
    [records, selectedIds],
  );

  const selectedAttachments = useMemo(() => {
    if (!includeAttachments) return [];
    return attachments.filter(
      (att) => att.recordId === undefined || selectedIds.has(att.recordId),
    );
  }, [attachments, includeAttachments, selectedIds]);

  if (!isOpen) return null;

  const allSelected = records.length > 0 && selectedIds.size === records.length;

  function toggleRecord(id: string) {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) {
        next.delete(id);
      } else {
        next.add(id);
      }
      return next;
    });
  }

  function toggleAll() {
    if (allSelected) {
      setSelectedIds(new Set());
    } else {
      setSelectedIds(new Set(records.map((r) => r.id)));
    }
  }

  async function handleExport() {
    setError(null);

    if (selectedRecords.length === 0) {
      setError('Select at least one medical record to export.');
      return;
    }

    if (encryptArchive) {
      if (password.trim().length < 8) {
        setError('Encryption password must be at least 8 characters long.');
        return;
      }
      if (password !== confirmPassword) {
        setError('Encryption passwords do not match.');
        return;
      }
    }

    setIsExporting(true);
    try {
      const archive = await buildBatchRecordExportArchive(selectedRecords, {
        attachments: selectedAttachments,
        ...(patientName !== undefined ? { patientName } : {}),
        ...(encryptArchive ? { password: password.trim() } : {}),
      });
      downloadBatchExportArchive(archive);
      setResult(archive);
      onExportComplete?.(archive);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Failed to build export archive.');
    } finally {
      setIsExporting(false);
    }
  }

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="batch-export-modal-title"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4 backdrop-blur-xs"
    >
      <div className="w-full max-w-2xl rounded-2xl border border-slate-200 bg-white p-6 shadow-xl dark:border-slate-800 dark:bg-slate-950 max-h-[90vh] overflow-y-auto space-y-5">
        <div className="flex items-start justify-between border-b border-slate-100 pb-4 dark:border-slate-800">
          <div className="flex items-center gap-3">
            <div className="rounded-xl bg-teal-50 p-2.5 text-teal-600 dark:bg-teal-900/30 dark:text-teal-300">
              <Archive className="h-5 w-5" />
            </div>
            <div>
              <h2
                id="batch-export-modal-title"
                className="text-lg font-semibold text-slate-900 dark:text-white"
              >
                Batch Record Export Archive
              </h2>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                Client-side ZIP archive with PDF summaries, decrypted attachments, and SHA-256
                manifest index
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close batch export modal"
            className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-100 hover:text-slate-600 dark:hover:bg-slate-800"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        {/* Record Selection */}
        <div className="space-y-2">
          <div className="flex items-center justify-between">
            <span className="text-sm font-medium text-slate-800 dark:text-slate-200">
              Records to Include ({selectedRecords.length} of {records.length})
            </span>
            <button
              type="button"
              onClick={toggleAll}
              className="text-xs font-medium text-teal-600 hover:underline dark:text-teal-400"
            >
              {allSelected ? 'Deselect All' : 'Select All'}
            </button>
          </div>

          <div className="max-h-48 overflow-y-auto rounded-xl border border-slate-200 divide-y divide-slate-100 dark:border-slate-800 dark:divide-slate-800">
            {records.length === 0 ? (
              <p className="p-4 text-center text-sm text-slate-500">
                No medical records available to export.
              </p>
            ) : (
              records.map((record) => {
                const checked = selectedIds.has(record.id);
                return (
                  <label
                    key={record.id}
                    className="flex cursor-pointer items-center gap-3 px-3.5 py-2.5 hover:bg-slate-50 dark:hover:bg-slate-900"
                  >
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={() => toggleRecord(record.id)}
                      className="h-4 w-4 rounded border-slate-300 text-teal-600 focus:ring-teal-500"
                    />
                    <FileText className="h-4 w-4 shrink-0 text-slate-400" />
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-sm font-medium text-slate-900 dark:text-slate-100">
                        {record.diagnosis}
                      </p>
                      <p className="truncate text-xs text-slate-500 dark:text-slate-400">
                        {record.date} &middot; {record.doctorName}
                      </p>
                    </div>
                  </label>
                );
              })
            )}
          </div>
        </div>

        {/* Attachments Toggle */}
        {attachments.length > 0 && (
          <label className="flex items-center justify-between rounded-xl border border-slate-200 bg-slate-50 px-4 py-3 dark:border-slate-800 dark:bg-slate-900/50">
            <div className="flex items-center gap-2.5">
              <Paperclip className="h-4 w-4 text-slate-500" />
              <div>
                <p className="text-sm font-medium text-slate-800 dark:text-slate-200">
                  Include Decrypted Attachments ({selectedAttachments.length})
                </p>
                <p className="text-xs text-slate-500">
                  Bundles associated lab files and images under <code>attachments/</code>
                </p>
              </div>
            </div>
            <input
              type="checkbox"
              checked={includeAttachments}
              onChange={(e) => setIncludeAttachments(e.target.checked)}
              className="h-4 w-4 rounded border-slate-300 text-teal-600 focus:ring-teal-500"
            />
          </label>
        )}

        {/* Optional Password Encryption */}
        <div className="rounded-xl border border-slate-200 p-4 space-y-3 dark:border-slate-800">
          <label className="flex cursor-pointer items-center justify-between">
            <div className="flex items-center gap-2.5">
              <Lock className="h-4 w-4 text-slate-600 dark:text-slate-400" />
              <div>
                <p className="text-sm font-medium text-slate-900 dark:text-slate-100">
                  Encrypt Archive with Password (AES-256-GCM)
                </p>
                <p className="text-xs text-slate-500">
                  Optional PBKDF2-SHA256 passphrase protection before download
                </p>
              </div>
            </div>
            <input
              type="checkbox"
              aria-label="Encrypt archive with password"
              checked={encryptArchive}
              onChange={(e) => {
                setEncryptArchive(e.target.checked);
                setError(null);
              }}
              className="h-4 w-4 rounded border-slate-300 text-teal-600 focus:ring-teal-500"
            />
          </label>

          {encryptArchive && (
            <div className="grid grid-cols-1 gap-3 pt-1 sm:grid-cols-2">
              <div>
                <label
                  htmlFor="batch-export-password"
                  className="mb-1 block text-xs font-medium text-slate-700 dark:text-slate-300"
                >
                  Archive Password
                </label>
                <input
                  id="batch-export-password"
                  type="password"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder="Min. 8 characters"
                  className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm focus:border-teal-500 focus:outline-none dark:border-slate-700 dark:bg-slate-900"
                />
              </div>
              <div>
                <label
                  htmlFor="batch-export-confirm-password"
                  className="mb-1 block text-xs font-medium text-slate-700 dark:text-slate-300"
                >
                  Confirm Password
                </label>
                <input
                  id="batch-export-confirm-password"
                  type="password"
                  value={confirmPassword}
                  onChange={(e) => setConfirmPassword(e.target.value)}
                  placeholder="Re-enter password"
                  className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm focus:border-teal-500 focus:outline-none dark:border-slate-700 dark:bg-slate-900"
                />
              </div>
            </div>
          )}
        </div>

        {/* Manifest Info */}
        <div className="flex items-start gap-2.5 rounded-xl bg-blue-50 p-3 text-xs text-blue-800 dark:bg-blue-900/20 dark:text-blue-200">
          <ShieldCheck className="mt-0.5 h-4 w-4 shrink-0" />
          <p>
            An <code>index.html</code> manifest containing SHA-256 cryptographic hashes of every
            exported PDF and attachment is automatically embedded in the archive for tamper
            verification.
          </p>
        </div>

        {error && (
          <div
            role="alert"
            className="rounded-xl border border-red-200 bg-red-50 px-3.5 py-2.5 text-sm text-red-700 dark:border-red-900 dark:bg-red-900/20 dark:text-red-300"
          >
            {error}
          </div>
        )}

        {result && (
          <div className="rounded-xl border border-emerald-200 bg-emerald-50 p-3.5 text-xs text-emerald-900 dark:border-emerald-900 dark:bg-emerald-900/20 dark:text-emerald-200 space-y-1">
            <div className="flex items-center gap-2 font-semibold">
              <CheckCircle2 className="h-4 w-4 text-emerald-600" />
              <span>Export Ready: {result.filename}</span>
            </div>
            <p>
              {result.manifest.recordCount} PDF(s), {result.manifest.attachmentCount} attachment(s),{' '}
              {result.bytes.byteLength.toLocaleString('en-US')} bytes
              {result.encrypted ? ' (AES-256-GCM encrypted)' : ''}.
            </p>
            <p className="truncate font-mono text-[11px] opacity-80">
              SHA-256: {result.archiveSha256}
            </p>
          </div>
        )}

        <div className="flex items-center justify-end gap-3 border-t border-slate-100 pt-4 dark:border-slate-800">
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg border border-slate-300 px-4 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-900"
          >
            Cancel
          </button>
          <button
            type="button"
            disabled={isExporting || selectedRecords.length === 0}
            onClick={() => void handleExport()}
            className="inline-flex items-center gap-2 rounded-lg bg-teal-600 px-4 py-2 text-sm font-medium text-white hover:bg-teal-700 disabled:cursor-not-allowed disabled:opacity-50"
          >
            {isExporting ? (
              <>
                <Loader2 className="h-4 w-4 animate-spin" />
                Building Archive...
              </>
            ) : (
              <>
                <Download className="h-4 w-4" />
                {encryptArchive ? 'Export Encrypted ZIP' : 'Export ZIP Archive'}
              </>
            )}
          </button>
        </div>
      </div>
    </div>
  );
}

export default BatchExportModal;
