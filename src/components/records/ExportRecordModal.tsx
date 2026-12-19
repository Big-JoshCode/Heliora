'use client';

import { useMemo, useState } from 'react';
import { Download, FileText, Loader2, X } from 'lucide-react';
import { useToast } from '@/hooks/useToast';
import { useFocusTrap } from '@/hooks/useFocusTrap';
import { downloadClinicalReportPDF } from '@/lib/medicalPdfGenerator';
import { extractMultipleBiomarkers, getAvailableBiomarkers } from '@/lib/biomarkerExtractor';
import type { MedicalRecord } from '@/types';

interface Props {
  open: boolean;
  onClose: () => void;
  records: MedicalRecord[];
  patientName: string;
  patientAddress: string;
  doctorName: string;
  doctorLicenseId?: string;
  transactionHash?: string;
  recordDigest?: string;
}

/**
 * Clinical report PDF export (#282): builds a paginated, doctor-signed report
 * with optional vitals charts and a verification footer (tx hash + QR).
 */
export default function ExportRecordModal({
  open,
  onClose,
  records,
  patientName,
  patientAddress,
  doctorName,
  doctorLicenseId,
  transactionHash,
  recordDigest,
}: Props) {
  const { toast } = useToast();
  const dialogRef = useFocusTrap<HTMLDivElement>(open, onClose);

  const [includeVitals, setIncludeVitals] = useState(true);
  const [busy, setBusy] = useState(false);

  // Derive vitals trends from the records using the existing biomarker extractor.
  const vitals = useMemo(
    () => extractMultipleBiomarkers(records, getAvailableBiomarkers()),
    [records],
  );

  async function handleExport() {
    setBusy(true);
    try {
      await downloadClinicalReportPDF(
        records,
        {
          patientName,
          patientAddress,
          signature: { doctorName, ...(doctorLicenseId ? { licenseId: doctorLicenseId } : {}) },
          ...(transactionHash ? { transactionHash } : {}),
          ...(recordDigest ? { recordDigest } : {}),
          ...(includeVitals && vitals.length > 0 ? { vitals } : {}),
        },
        `clinical_report_${patientAddress.slice(0, 8)}.pdf`,
      );
      toast('Clinical report exported.', 'success');
      onClose();
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Failed to export report.', 'error');
    } finally {
      setBusy(false);
    }
  }

  if (!open) return null;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4">
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="export-record-title"
        tabIndex={-1}
        className="w-full max-w-md rounded-xl bg-white p-6 shadow-xl"
      >
        <div className="mb-4 flex items-start justify-between gap-3">
          <h2 id="export-record-title" className="flex items-center gap-2 font-semibold text-slate-900">
            <FileText className="h-5 w-5 text-green" /> Export Clinical Report
          </h2>
          <button onClick={onClose} aria-label="Close" className="rounded p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-700">
            <X className="h-5 w-5" />
          </button>
        </div>

        <dl className="mb-4 space-y-1 text-sm text-slate-600">
          <div className="flex justify-between"><dt>Patient</dt><dd className="font-medium text-slate-900">{patientName}</dd></div>
          <div className="flex justify-between"><dt>Records</dt><dd className="font-medium text-slate-900">{records.length}</dd></div>
          <div className="flex justify-between"><dt>Signed by</dt><dd className="font-medium text-slate-900">Dr. {doctorName}</dd></div>
          <div className="flex justify-between"><dt>Vitals trends found</dt><dd className="font-medium text-slate-900">{vitals.length}</dd></div>
        </dl>

        <label className="mb-4 flex items-center gap-2 text-sm text-slate-700">
          <input
            type="checkbox"
            checked={includeVitals}
            onChange={(e) => setIncludeVitals(e.target.checked)}
            disabled={vitals.length === 0}
          />
          Include vitals trend charts {vitals.length === 0 && <span className="text-slate-400">(none detected)</span>}
        </label>

        <div className="flex items-center gap-3">
          <button onClick={onClose} className="flex-1 rounded-lg border border-slate-200 py-2.5 text-sm font-medium text-slate-600 hover:bg-slate-50">
            Cancel
          </button>
          <button
            onClick={() => void handleExport()}
            disabled={busy || records.length === 0}
            className="flex flex-[2] items-center justify-center gap-2 rounded-lg bg-green py-2.5 text-sm font-bold text-[#030D09] hover:bg-green-600 disabled:opacity-50"
          >
            {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Download className="h-4 w-4" />}
            {busy ? 'Generating…' : 'Download PDF'}
          </button>
        </div>
      </div>
    </div>
  );
}
