'use client';

import { useEffect, useRef, useState } from 'react';
import {
  Activity,
  CheckCircle2,
  FileSpreadsheet,
  HeartPulse,
  Loader2,
  Upload,
  Watch,
  X,
} from 'lucide-react';
import {
  handleBiometricWorkerRequest,
  type BiometricImportFilter,
  type BiometricParseResult,
  type WorkerParseRequest,
  type WorkerParseResponse,
} from '@/lib/biometricParser.worker';

export type WearableFormatOption = 'auto' | 'apple-health' | 'fitbit-csv' | 'wearable-json';

export interface WearablesImportModalProps {
  isOpen?: boolean;
  onClose: () => void;
  onImportComplete?: (result: BiometricParseResult) => void;
  /** Optional Web Worker factory override (used by tests or custom bundler worker paths). */
  createWorker?: () => Worker;
}

function mapFormatToWorkerOp(format: WearableFormatOption): WorkerParseRequest['op'] {
  switch (format) {
    case 'apple-health':
      return 'parseAppleHealth';
    case 'fitbit-csv':
      return 'parseFitbitCsv';
    case 'wearable-json':
      return 'parseWearableJson';
    case 'auto':
    default:
      return 'auto';
  }
}

export function WearablesImportModal({
  isOpen = true,
  onClose,
  onImportComplete,
  createWorker,
}: WearablesImportModalProps) {
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [format, setFormat] = useState<WearableFormatOption>('auto');
  const [startDate, setStartDate] = useState('');
  const [endDate, setEndDate] = useState('');
  const [isParsing, setIsParsing] = useState(false);
  const [progress, setProgress] = useState<{ pct: number; extracted: number } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<BiometricParseResult | null>(null);

  const workerRef = useRef<Worker | null>(null);

  useEffect(() => {
    return () => {
      if (workerRef.current) {
        workerRef.current.terminate();
        workerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    if (!isOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isOpen, onClose]);

  if (!isOpen) return null;

  async function runParse() {
    if (!selectedFile) {
      setError('Please select an Apple Health XML, Fitbit CSV, or Wearable JSON file.');
      return;
    }

    setError(null);
    setResult(null);
    setIsParsing(true);
    setProgress({ pct: 0, extracted: 0 });

    const filter: BiometricImportFilter = {
      ...(startDate ? { startDate } : {}),
      ...(endDate ? { endDate } : {}),
    };

    const requestId = `bio-${Date.now()}`;
    const request: WorkerParseRequest = {
      id: requestId,
      op: mapFormatToWorkerOp(format),
      file: selectedFile,
      filename: selectedFile.name,
      filter,
    };

    try {
      const parsed = await executeInWorkerOrFallback(request);
      setResult(parsed);
      setProgress({ pct: 100, extracted: parsed.summary.totalRecordsProcessed });
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Failed to parse wearable dataset.');
    } finally {
      setIsParsing(false);
    }
  }

  function executeInWorkerOrFallback(request: WorkerParseRequest): Promise<BiometricParseResult> {
    const canUseCustomWorker = typeof createWorker === 'function';
    const canUseBrowserWorker =
      !canUseCustomWorker && typeof window !== 'undefined' && typeof Worker !== 'undefined';

    if (canUseCustomWorker || canUseBrowserWorker) {
      return new Promise<BiometricParseResult>((resolve, reject) => {
        let worker: Worker;
        try {
          worker = canUseCustomWorker
            ? createWorker()
            : new Worker('/workers/biometricParser.worker.js', { type: 'module' });
        } catch {
          // Fall back to in-process async parsing if worker script cannot be loaded
          void handleBiometricWorkerRequest(request, (progressMsg) => {
            const pct =
              progressMsg.totalBytes > 0
                ? Math.min(100, Math.round((progressMsg.processedBytes / progressMsg.totalBytes) * 100))
                : 100;
            setProgress({ pct, extracted: progressMsg.recordsExtracted });
          }).then((res) => {
            if (res.op === 'success') {
              resolve({
                observations: res.observations,
                dailyTrends: res.dailyTrends,
                summary: res.summary,
              });
            } else {
              reject(new Error(res.message));
            }
          });
          return;
        }

        if (workerRef.current) {
          workerRef.current.terminate();
        }
        workerRef.current = worker;

        const cleanup = () => {
          worker.terminate();
          if (workerRef.current === worker) {
            workerRef.current = null;
          }
        };

        worker.onmessage = (event: MessageEvent<WorkerParseResponse>) => {
          const msg = event.data;
          if (!msg || msg.id !== request.id) return;

          if (msg.op === 'progress') {
            const pct =
              msg.totalBytes > 0
                ? Math.min(100, Math.round((msg.processedBytes / msg.totalBytes) * 100))
                : 100;
            setProgress({ pct, extracted: msg.recordsExtracted });
          } else if (msg.op === 'success') {
            cleanup();
            resolve({
              observations: msg.observations,
              dailyTrends: msg.dailyTrends,
              summary: msg.summary,
            });
          } else if (msg.op === 'error') {
            cleanup();
            reject(new Error(msg.message));
          }
        };

        worker.onerror = () => {
          cleanup();
          // Graceful fallback if the worker bundle is unavailable in the current runtime
          void handleBiometricWorkerRequest(request).then((res) => {
            if (res.op === 'success') {
              resolve({
                observations: res.observations,
                dailyTrends: res.dailyTrends,
                summary: res.summary,
              });
            } else {
              reject(new Error(res.message));
            }
          });
        };

        worker.postMessage(request);
      });
    }

    return handleBiometricWorkerRequest(request, (progressMsg) => {
      const pct =
        progressMsg.totalBytes > 0
          ? Math.min(100, Math.round((progressMsg.processedBytes / progressMsg.totalBytes) * 100))
          : 100;
      setProgress({ pct, extracted: progressMsg.recordsExtracted });
    }).then((res) => {
      if (res.op === 'success') {
        return {
          observations: res.observations,
          dailyTrends: res.dailyTrends,
          summary: res.summary,
        };
      }
      throw new Error(res.message);
    });
  }

  function handleConfirmImport() {
    if (!result) return;
    onImportComplete?.(result);
    onClose();
  }

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="wearables-import-title"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4 backdrop-blur-xs"
    >
      <div className="w-full max-w-3xl rounded-2xl border border-slate-200 bg-white p-6 shadow-xl dark:border-slate-800 dark:bg-slate-950 max-h-[90vh] overflow-y-auto space-y-5">
        <div className="flex items-start justify-between border-b border-slate-100 pb-4 dark:border-slate-800">
          <div className="flex items-center gap-3">
            <div className="rounded-xl bg-indigo-50 p-2.5 text-indigo-600 dark:bg-indigo-900/30 dark:text-indigo-300">
              <Watch className="h-5 w-5" />
            </div>
            <div>
              <h2
                id="wearables-import-title"
                className="text-lg font-semibold text-slate-900 dark:text-white"
              >
                Import Continuous Wearable Data
              </h2>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                Offloads Apple Health XML, Fitbit CSV, and Wearable JSON parsing to a background
                Web Worker
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close wearables import modal"
            className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-100 hover:text-slate-600 dark:hover:bg-slate-800"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        {/* File & Format Controls */}
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
          <div className="sm:col-span-2">
            <label
              htmlFor="wearable-file-input"
              className="mb-1.5 block text-xs font-medium text-slate-700 dark:text-slate-300"
            >
              Wearable Export File (.xml, .csv, .json)
            </label>
            <label
              htmlFor="wearable-file-input"
              className="flex cursor-pointer items-center gap-3 rounded-xl border border-dashed border-slate-300 bg-slate-50 px-4 py-3 text-sm text-slate-600 hover:border-indigo-400 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300"
            >
              <Upload className="h-4 w-4 shrink-0 text-indigo-500" />
              <span className="truncate">
                {selectedFile ? selectedFile.name : 'Choose Apple Health XML, Fitbit CSV, or JSON...'}
              </span>
              <input
                id="wearable-file-input"
                type="file"
                accept=".xml,.csv,.json,text/xml,text/csv,application/json"
                className="sr-only"
                onChange={(e) => {
                  const f = e.target.files?.[0] ?? null;
                  setSelectedFile(f);
                  setError(null);
                  setResult(null);
                }}
              />
            </label>
          </div>

          <div>
            <label
              htmlFor="wearable-format-select"
              className="mb-1.5 block text-xs font-medium text-slate-700 dark:text-slate-300"
            >
              Stream Format
            </label>
            <select
              id="wearable-format-select"
              value={format}
              onChange={(e) => setFormat(e.target.value as WearableFormatOption)}
              className="w-full rounded-xl border border-slate-300 bg-white px-3 py-2.5 text-sm focus:border-indigo-500 focus:outline-none dark:border-slate-700 dark:bg-slate-900"
            >
              <option value="auto">Auto-detect</option>
              <option value="apple-health">Apple Health XML</option>
              <option value="fitbit-csv">Fitbit CSV</option>
              <option value="wearable-json">Wearable / Google Fit JSON</option>
            </select>
          </div>
        </div>

        {/* Optional Date Range Filter */}
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div>
            <label
              htmlFor="wearable-start-date"
              className="mb-1 block text-xs font-medium text-slate-700 dark:text-slate-300"
            >
              Start Date (Optional)
            </label>
            <input
              id="wearable-start-date"
              type="date"
              value={startDate}
              onChange={(e) => setStartDate(e.target.value)}
              className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm dark:border-slate-700 dark:bg-slate-900"
            />
          </div>
          <div>
            <label
              htmlFor="wearable-end-date"
              className="mb-1 block text-xs font-medium text-slate-700 dark:text-slate-300"
            >
              End Date (Optional)
            </label>
            <input
              id="wearable-end-date"
              type="date"
              value={endDate}
              onChange={(e) => setEndDate(e.target.value)}
              className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm dark:border-slate-700 dark:bg-slate-900"
            />
          </div>
        </div>

        {/* Worker Progress */}
        {isParsing && progress && (
          <div className="space-y-1.5 rounded-xl bg-slate-50 p-3 dark:bg-slate-900">
            <div className="flex items-center justify-between text-xs text-slate-600 dark:text-slate-300">
              <span className="inline-flex items-center gap-1.5">
                <Loader2 className="h-3.5 w-3.5 animate-spin text-indigo-600" />
                Parsing biometric stream in Web Worker...
              </span>
              <span>
                {progress.pct}% ({progress.extracted} samples)
              </span>
            </div>
            <div className="h-2 w-full overflow-hidden rounded-full bg-slate-200 dark:bg-slate-800">
              <div
                className="h-full rounded-full bg-indigo-600 transition-all"
                style={{ width: `${progress.pct}%` }}
              />
            </div>
          </div>
        )}

        {error && (
          <div
            role="alert"
            className="rounded-xl border border-red-200 bg-red-50 px-3.5 py-2.5 text-sm text-red-700 dark:border-red-900 dark:bg-red-900/20 dark:text-red-300"
          >
            {error}
          </div>
        )}

        {/* Daily Resting & Peak Trends Preview */}
        {result && (
          <div className="space-y-4">
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
              <div className="rounded-xl border border-slate-200 p-3 dark:border-slate-800">
                <p className="text-[11px] font-medium text-slate-500">Avg Resting HR</p>
                <p className="mt-1 flex items-center gap-1 text-lg font-bold text-slate-900 dark:text-white">
                  <HeartPulse className="h-4 w-4 text-rose-500" />
                  {result.summary.overallRestingAvgBpm !== null
                    ? `${result.summary.overallRestingAvgBpm} bpm`
                    : '—'}
                </p>
              </div>
              <div className="rounded-xl border border-slate-200 p-3 dark:border-slate-800">
                <p className="text-[11px] font-medium text-slate-500">Peak Max HR</p>
                <p className="mt-1 flex items-center gap-1 text-lg font-bold text-slate-900 dark:text-white">
                  <Activity className="h-4 w-4 text-amber-500" />
                  {result.summary.overallPeakMaxBpm !== null
                    ? `${result.summary.overallPeakMaxBpm} bpm`
                    : '—'}
                </p>
              </div>
              <div className="rounded-xl border border-slate-200 p-3 dark:border-slate-800">
                <p className="text-[11px] font-medium text-slate-500">Daily Trends</p>
                <p className="mt-1 text-lg font-bold text-slate-900 dark:text-white">
                  {result.dailyTrends.length}
                </p>
              </div>
              <div className="rounded-xl border border-slate-200 p-3 dark:border-slate-800">
                <p className="text-[11px] font-medium text-slate-500">Raw Samples</p>
                <p className="mt-1 text-lg font-bold text-slate-900 dark:text-white">
                  {result.summary.totalRecordsProcessed}
                </p>
              </div>
            </div>

            <div className="max-h-56 overflow-y-auto rounded-xl border border-slate-200 dark:border-slate-800">
              <table className="w-full text-left text-xs">
                <thead className="bg-slate-50 text-slate-600 dark:bg-slate-900 dark:text-slate-400">
                  <tr>
                    <th className="px-3 py-2 font-semibold">Date</th>
                    <th className="px-3 py-2 font-semibold">Resting HR</th>
                    <th className="px-3 py-2 font-semibold">Peak HR</th>
                    <th className="px-3 py-2 font-semibold">Steps</th>
                    <th className="px-3 py-2 font-semibold">Sleep</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                  {result.dailyTrends.map((trend) => (
                    <tr key={trend.date}>
                      <td className="px-3 py-2 font-mono">{trend.date}</td>
                      <td className="px-3 py-2">
                        {trend.restingHeartRateBpm !== undefined
                          ? `${trend.restingHeartRateBpm} bpm`
                          : '—'}
                      </td>
                      <td className="px-3 py-2">
                        {trend.peakHeartRateBpm !== undefined
                          ? `${trend.peakHeartRateBpm} bpm`
                          : '—'}
                      </td>
                      <td className="px-3 py-2">
                        {trend.totalSteps !== undefined
                          ? trend.totalSteps.toLocaleString('en-US')
                          : '—'}
                      </td>
                      <td className="px-3 py-2">
                        {trend.sleepHours !== undefined ? `${trend.sleepHours} h` : '—'}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}

        {/* Actions */}
        <div className="flex items-center justify-end gap-3 border-t border-slate-100 pt-4 dark:border-slate-800">
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg border border-slate-300 px-4 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-300"
          >
            Cancel
          </button>

          {!result ? (
            <button
              type="button"
              disabled={isParsing || !selectedFile}
              onClick={() => void runParse()}
              className="inline-flex items-center gap-2 rounded-lg bg-indigo-600 px-4 py-2 text-sm font-medium text-white hover:bg-indigo-700 disabled:cursor-not-allowed disabled:opacity-50"
            >
              {isParsing ? (
                <>
                  <Loader2 className="h-4 w-4 animate-spin" />
                  Parsing...
                </>
              ) : (
                <>
                  <FileSpreadsheet className="h-4 w-4" />
                  Parse Biometrics
                </>
              )}
            </button>
          ) : (
            <button
              type="button"
              onClick={handleConfirmImport}
              className="inline-flex items-center gap-2 rounded-lg bg-emerald-600 px-4 py-2 text-sm font-medium text-white hover:bg-emerald-700"
            >
              <CheckCircle2 className="h-4 w-4" />
              Import {result.observations.length} Observations
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

export default WearablesImportModal;
