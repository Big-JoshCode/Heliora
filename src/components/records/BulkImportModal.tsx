'use client';

import { useCallback, useRef, useState } from 'react';
import { AlertCircle, FileText, Loader2, Upload, X } from 'lucide-react';
import { useToast } from '@/hooks/useToast';
import { useFocusTrap } from '@/hooks/useFocusTrap';
import { parseCCDA, type CcdaParseResult } from '@/lib/bulkRecordParser';

interface Props {
  open: boolean;
  onClose: () => void;
  /** Called with the parsed sections when the user confirms the import. */
  onConfirm?: (result: CcdaParseResult) => void;
}

type Section = { key: keyof CcdaParseResult; title: string };

const SECTIONS: Section[] = [
  { key: 'problems', title: 'Problems' },
  { key: 'medications', title: 'Medications' },
  { key: 'allergies', title: 'Allergies' },
  { key: 'immunizations', title: 'Immunizations' },
];

/** The primary human-readable label for a parsed clinical item. */
function labelOf(key: keyof CcdaParseResult, item: Record<string, unknown>): string {
  if (key === 'problems') return String(item.problem);
  if (key === 'medications') return String(item.name);
  if (key === 'allergies') return String(item.substance);
  return String(item.vaccine);
}

/** A short secondary detail for a parsed clinical item. */
function detailOf(key: keyof CcdaParseResult, item: Record<string, unknown>): string {
  if (key === 'problems') return String(item.onsetDate ?? item.status ?? '');
  if (key === 'medications') return String(item.dose ?? item.effectiveTime ?? '');
  if (key === 'allergies') return String(item.reaction ?? item.status ?? '');
  return String(item.date ?? item.status ?? '');
}

const totalItems = (result: CcdaParseResult): number =>
  result.allergies.length + result.medications.length + result.problems.length + result.immunizations.length;

/**
 * C-CDA (HL7 CDA) bulk EHR import preview (#278). Parses an uploaded C-CDA XML
 * document and shows the extracted Allergies, Medications, Problems, and
 * Immunizations for review before import.
 */
export default function BulkImportModal({ open, onClose, onConfirm }: Props) {
  const { toast } = useToast();
  const inputRef = useRef<HTMLInputElement>(null);
  const dialogRef = useFocusTrap<HTMLDivElement>(open, onClose);

  const [fileName, setFileName] = useState('');
  const [parsing, setParsing] = useState(false);
  const [result, setResult] = useState<CcdaParseResult | null>(null);

  const reset = useCallback(() => {
    setFileName('');
    setResult(null);
    setParsing(false);
    if (inputRef.current) inputRef.current.value = '';
  }, []);

  const handleClose = useCallback(() => {
    reset();
    onClose();
  }, [reset, onClose]);

  const handleFile = useCallback(
    async (file: File) => {
      setFileName(file.name);
      setResult(null);
      setParsing(true);
      try {
        const parsed = parseCCDA(await file.text());
        if (totalItems(parsed) === 0) {
          throw new Error('No Allergies, Medications, Problems, or Immunizations were found in this document.');
        }
        setResult(parsed);
        toast(`Parsed ${totalItems(parsed)} clinical items from ${file.name}.`, 'info');
      } catch (err) {
        toast(err instanceof Error ? err.message : 'Failed to parse the C-CDA document.', 'error');
        setFileName('');
      } finally {
        setParsing(false);
      }
    },
    [toast],
  );

  function handleFileChange(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (file) void handleFile(file);
  }

  if (!open) return null;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4">
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="ccda-import-title"
        tabIndex={-1}
        className="w-full max-w-3xl max-h-[85vh] overflow-y-auto rounded-xl bg-white p-6 shadow-xl"
      >
        <div className="mb-4 flex items-start justify-between gap-3">
          <div>
            <h2 id="ccda-import-title" className="font-semibold text-slate-900">
              Import Health Records (C-CDA)
            </h2>
            <p className="text-xs text-slate-500">
              Upload an HL7 C-CDA / CCDA XML export and review its clinical sections before importing.
            </p>
          </div>
          <button
            onClick={handleClose}
            aria-label="Close"
            className="rounded p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-700"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        {!result && (
          <>
            <button
              onClick={() => inputRef.current?.click()}
              disabled={parsing}
              className="flex w-full flex-col items-center gap-3 rounded-lg border-2 border-dashed border-slate-200 py-10 transition-colors hover:border-green hover:bg-slate-50/50 disabled:opacity-50"
            >
              {parsing ? (
                <>
                  <Loader2 className="h-7 w-7 animate-spin text-green" />
                  <span className="text-sm font-medium text-slate-700">Parsing {fileName}…</span>
                </>
              ) : (
                <>
                  <FileText className="h-8 w-8 text-slate-400" />
                  <span className="text-sm font-semibold text-slate-700">Choose a C-CDA XML file</span>
                  <span className="text-xs text-slate-400">Extracts Allergies, Medications, Problems, and Immunizations</span>
                </>
              )}
            </button>
            <input
              ref={inputRef}
              type="file"
              accept=".xml,application/xml,text/xml"
              className="hidden"
              onChange={handleFileChange}
            />
          </>
        )}

        {result && (
          <div className="space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-200 bg-slate-50 p-3 text-sm">
              <span className="flex items-center gap-2">
                <FileText className="h-4 w-4 text-slate-600" />
                <span className="font-semibold text-slate-800">{fileName}</span>
                <span className="text-slate-400">—</span>
                <span className="text-slate-600">{totalItems(result)} items</span>
              </span>
              <button
                onClick={reset}
                className="rounded border border-slate-200 px-2 py-1 text-xs text-slate-500 hover:bg-slate-100 hover:text-slate-800"
              >
                Change File
              </button>
            </div>

            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              {SECTIONS.map(({ key, title }) => {
                const items = result[key] as Array<Record<string, unknown>>;
                return (
                  <section key={key} className="rounded-lg border border-slate-200">
                    <header className="flex items-center justify-between border-b border-slate-100 px-3 py-2">
                      <h3 className="text-sm font-semibold text-slate-800">{title}</h3>
                      <span className="rounded-full bg-slate-100 px-2 py-0.5 text-xs font-medium text-slate-600">
                        {items.length}
                      </span>
                    </header>
                    {items.length === 0 ? (
                      <p className="px-3 py-3 text-xs text-slate-400">None found</p>
                    ) : (
                      <ul className="max-h-48 divide-y divide-slate-100 overflow-y-auto">
                        {items.map((item, i) => (
                          <li key={i} className="flex items-baseline justify-between gap-2 px-3 py-2">
                            <span className="text-sm text-slate-800">{labelOf(key, item)}</span>
                            {detailOf(key, item) && (
                              <span className="shrink-0 font-mono text-xs text-slate-400">{detailOf(key, item)}</span>
                            )}
                          </li>
                        ))}
                      </ul>
                    )}
                  </section>
                );
              })}
            </div>

            <div className="flex items-start gap-2 rounded-lg bg-amber-50 p-3 text-xs text-amber-800">
              <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-amber-600" />
              <span>Review the extracted items above. Confirm to hand them to the import workflow.</span>
            </div>

            <div className="flex items-center gap-3 pt-1">
              <button
                onClick={handleClose}
                className="flex-1 rounded-lg border border-slate-200 py-2.5 text-sm font-medium text-slate-600 hover:bg-slate-50"
              >
                Cancel
              </button>
              <button
                onClick={() => {
                  onConfirm?.(result);
                  handleClose();
                }}
                className="flex items-center justify-center gap-2 rounded-lg bg-green px-4 py-2.5 text-sm font-bold text-[#030D09] shadow-sm hover:bg-green-600"
              >
                <Upload className="h-4 w-4" />
                Confirm Import ({totalItems(result)})
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
