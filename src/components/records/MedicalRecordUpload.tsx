'use client';

import React, { useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import {
  CheckCircle2,
  FileText,
  UploadCloud,
  X,
  AlertTriangle,
  Ban,
} from 'lucide-react';
import { encryptFileToEnvelope, serializeEnvelope } from '@/lib/crypto';
import {
  MAX_ATTACHMENT_SIZE_BYTES,
  sanitizeFile,
  UnsafeFileError,
} from '@/lib/fileSanitizer';
import { isSvgFile, sanitizeSvg, UnsafeSvgError } from '@/lib/svgSanitizer';
import { computeCid } from '@/lib/ipfs';
import {
  createIpfsUploadUrl,
  uploadCiphertextToIpfs,
  uploadEncryptedRecord,
} from '@/services/api.service';
import { loadOrCreateRecipientKeyPair } from '@/lib/envelopeKeys';
import { useToast } from '@/hooks/useToast';
import type { EncryptedRecord } from '@/types';

const ACCEPTED = [
  'application/pdf',
  'image/jpeg',
  'image/png',
  'image/svg+xml',
  'application/dicom',
];
// Fallback keeps the 50 MB limit active even when fileSanitizer is partially mocked in tests.
const MAX_FILE_BYTES = MAX_ATTACHMENT_SIZE_BYTES ?? 50 * 1024 * 1024;

// Browsers usually report DICOM scans with an empty MIME type; the sanitizer checks the real format from the bytes.
const isAccepted = (file: File) =>
  ACCEPTED.includes(file.type) || /\.dcm$/i.test(file.name) || isSvgFile(file);

interface SanitizedUpload {
  file: File;
  removed: string[];
}

export type UploadStage =
  | 'queued'
  | 'sanitizing'
  | 'encrypting'
  | 'uploading'
  | 'completed'
  | 'cancelled'
  | 'error';

export interface UploadQueueItem {
  id: string;
  file: File;
  stage: UploadStage;
  percent: number;
  error?: string | undefined;
  threats?: string[] | undefined;
  removed?: string[] | undefined;
}

/** SVG lab charts and dental diagrams are sanitized in place before encryption. */
async function sanitizeSvgUpload(file: File): Promise<SanitizedUpload> {
  const { svg, removed } = sanitizeSvg(await file.text());
  return {
    file: new File([svg], file.name, { type: 'image/svg+xml' }),
    removed: [...removed, 'unsafe SVG script, event handler and URI constructs'],
  };
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function stageLabel(item: UploadQueueItem): string {
  switch (item.stage) {
    case 'queued':
      return 'Queued…';
    case 'sanitizing':
      return 'Removing identifying metadata…';
    case 'encrypting':
      return `Encrypting file… ${item.percent}%`;
    case 'uploading':
      return 'Uploading to IPFS…';
    case 'completed':
      return 'Encrypted & uploaded';
    case 'cancelled':
      return 'Upload cancelled';
    case 'error':
      return item.error ?? 'Upload failed';
  }
}

interface Props {
  patientAddress: string;
  onUploaded?: ((record: EncryptedRecord) => void) | undefined;
}

export default function MedicalRecordUpload({ patientAddress, onUploaded }: Props) {
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const inputRef = useRef<HTMLInputElement>(null);
  const controllersRef = useRef<Map<string, AbortController>>(new Map());
  const nextIdRef = useRef(0);

  const [isDragging, setIsDragging] = useState(false);
  const [items, setItems] = useState<UploadQueueItem[]>([]);

  function updateItem(id: string, patch: Partial<UploadQueueItem>) {
    setItems((prev) => prev.map((it) => (it.id === id ? { ...it, ...patch } : it)));
  }

  function removeItem(id: string) {
    controllersRef.current.get(id)?.abort();
    controllersRef.current.delete(id);
    setItems((prev) => prev.filter((it) => it.id !== id));
  }

  function cancelUpload(id: string) {
    const controller = controllersRef.current.get(id);
    if (controller) {
      controller.abort();
      controllersRef.current.delete(id);
    }
    updateItem(id, { stage: 'cancelled', percent: 0 });
  }

  async function processFile(id: string, file: File, signal: AbortSignal) {
    const checkAborted = () => {
      if (signal.aborted) {
        throw new DOMException('Upload cancelled', 'AbortError');
      }
    };

    try {
      // Validate type and 50 MB per-file limit
      if (!isAccepted(file)) {
        throw new Error(
          `Unsupported file type for "${file.name}". Please upload a PDF, JPEG, PNG, SVG, or DICOM file.`,
        );
      }
      if (file.size > MAX_FILE_BYTES) {
        throw new Error(`File "${file.name}" exceeds the 50 MB per-file limit.`);
      }

      checkAborted();
      updateItem(id, { stage: 'sanitizing', percent: 15 });
      const sanitized = isSvgFile(file)
        ? await sanitizeSvgUpload(file)
        : await sanitizeFile(file);

      checkAborted();
      updateItem(id, { stage: 'encrypting', percent: 30 });
      const recipientKeyPair = await loadOrCreateRecipientKeyPair(patientAddress);
      checkAborted();
      const recipientPublicKey = await crypto.subtle.exportKey('jwk', recipientKeyPair.publicKey);
      checkAborted();

      const envelope = await encryptFileToEnvelope(
        sanitized.file,
        [{ id: patientAddress, publicKey: recipientPublicKey }],
        (p) => {
          if (!signal.aborted) {
            const scaled = 30 + Math.round((Math.min(Math.max(p, 0), 100) / 100) * 45);
            updateItem(id, { percent: scaled });
          }
        },
      );

      checkAborted();
      const envelopeBlob = serializeEnvelope(envelope.header, envelope.body);
      const encryptedBuffer = await envelopeBlob.arrayBuffer();
      const contentHash = envelope.contentHash;
      const { cid } = await computeCid(new Uint8Array(encryptedBuffer));

      checkAborted();
      updateItem(id, { stage: 'uploading', percent: 85 });
      const uploadUrl = await createIpfsUploadUrl();
      checkAborted();
      const pinnedCid = await uploadCiphertextToIpfs(uploadUrl, envelopeBlob);
      checkAborted();

      if (pinnedCid !== cid) {
        throw new Error(
          'IPFS returned a CID that does not match the encrypted file. Upload aborted.',
        );
      }

      const formData = new FormData();
      formData.append('patientAddress', patientAddress);
      formData.append('fileName', file.name);
      formData.append('fileType', sanitized.file.type);
      formData.append('contentHash', contentHash);
      formData.append('cid', cid);
      formData.append('envelopeHeader', JSON.stringify(envelope.header));

      const record = await uploadEncryptedRecord(formData);
      checkAborted();

      controllersRef.current.delete(id);
      updateItem(id, { stage: 'completed', percent: 100, removed: sanitized.removed });

      toast(
        sanitized.removed.length > 0
          ? `Record encrypted and uploaded. Removed: ${sanitized.removed.join(', ')}.`
          : 'Record uploaded and encrypted successfully.',
        'success',
      );
      void queryClient.invalidateQueries({ queryKey: ['encryptedRecords', patientAddress] });
      onUploaded?.(record);
    } catch (err) {
      controllersRef.current.delete(id);
      if (signal.aborted || (err instanceof DOMException && err.name === 'AbortError')) {
        updateItem(id, { stage: 'cancelled', percent: 0 });
        return;
      }
      const error = err instanceof Error ? err : new Error('Upload failed. Please try again.');
      const threats =
        error instanceof UnsafeFileError || error instanceof UnsafeSvgError
          ? error.threats
          : undefined;
      updateItem(id, {
        stage: 'error',
        percent: 0,
        error: error.message || 'Upload failed. Please try again.',
        ...(threats ? { threats } : {}),
      });
      toast(error.message || 'Upload failed. Please try again.', 'error');
      console.error('[MedicalRecordUpload]', error);
    }
  }

  function enqueueFiles(fileList: FileList | File[]) {
    const incoming = Array.from(fileList);
    if (incoming.length === 0) return;

    const newEntries: Array<{ item: UploadQueueItem; controller: AbortController }> = incoming.map(
      (file) => {
        nextIdRef.current += 1;
        const id = `upload-${nextIdRef.current}-${file.name}`;
        const controller = new AbortController();
        controllersRef.current.set(id, controller);
        return {
          item: { id, file, stage: 'queued', percent: 5 },
          controller,
        };
      },
    );

    setItems((prev) => [...prev, ...newEntries.map((e) => e.item)]);
    for (const { item, controller } of newEntries) {
      void processFile(item.id, item.file, controller.signal);
    }
  }

  function handleChange(e: React.ChangeEvent<HTMLInputElement>) {
    if (e.target.files && e.target.files.length > 0) {
      enqueueFiles(e.target.files);
    }
    if (inputRef.current) inputRef.current.value = '';
  }

  function handleDragOver(e: React.DragEvent<HTMLDivElement>) {
    e.preventDefault();
    e.stopPropagation();
    if (!isDragging) setIsDragging(true);
  }

  function handleDragLeave(e: React.DragEvent<HTMLDivElement>) {
    e.preventDefault();
    e.stopPropagation();
    setIsDragging(false);
  }

  function handleDrop(e: React.DragEvent<HTMLDivElement>) {
    e.preventDefault();
    e.stopPropagation();
    setIsDragging(false);
    if (e.dataTransfer?.files && e.dataTransfer.files.length > 0) {
      enqueueFiles(e.dataTransfer.files);
    }
  }

  const activeCount = items.filter(
    (it) =>
      it.stage === 'queued' ||
      it.stage === 'sanitizing' ||
      it.stage === 'encrypting' ||
      it.stage === 'uploading',
  ).length;

  const allThreats = items.flatMap((it) => it.threats ?? []);

  return (
    <div className="space-y-4">
      <div
        data-testid="upload-dropzone"
        role="region"
        aria-label="Drop medical records here or choose files"
        onDragEnter={handleDragOver}
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        onDrop={handleDrop}
        className={`rounded-xl border-2 border-dashed p-6 text-center transition-colors ${
          isDragging
            ? 'border-[#00C896] bg-[#00C896]/10'
            : 'border-border bg-surface-card hover:border-[#00C896]/50'
        }`}
      >
        <div
          className="mx-auto mb-3 flex h-12 w-12 items-center justify-center rounded-xl"
          style={{
            background: 'rgba(0, 200, 150, 0.1)',
            border: '1px solid rgba(0, 200, 150, 0.2)',
          }}
        >
          <UploadCloud className="h-6 w-6 text-[#00C896]" aria-hidden="true" />
        </div>
        <p className="font-medium text-text-1">
          {isDragging ? 'Drop files to encrypt & upload' : 'Upload Encrypted Medical Records'}
        </p>
        <p className="text-xs text-text-3 mt-1">
          Drag and drop PDF, DICOM, PNG, or JPEG files · max 50 MB per file · sanitized &amp; encrypted before upload
        </p>

        <button
          type="button"
          onClick={() => inputRef.current?.click()}
          className="mt-4 rounded-md bg-green px-4 py-2 text-sm font-medium text-[#030D09] hover:bg-green-600 focus:outline-none focus-visible:ring-2 focus-visible:ring-[#00C896]"
        >
          {activeCount > 0 ? `Add More Files (${activeCount} active)` : 'Choose Files'}
        </button>

        <input
          ref={inputRef}
          type="file"
          multiple
          accept=".pdf,.jpg,.jpeg,.png,.svg,.dcm"
          className="hidden"
          onChange={handleChange}
        />
      </div>

      {allThreats.length > 0 && (
        <div role="alert" className="rounded-md bg-red-50 p-3 text-left text-xs text-red-700">
          <p className="font-semibold">This file was blocked for your safety:</p>
          <ul className="mt-1 list-disc pl-4">
            {allThreats.map((t, i) => (
              <li key={`${t}-${i}`}>{t}</li>
            ))}
          </ul>
        </div>
      )}

      {items.length > 0 && (
        <ul aria-label="Upload queue" className="space-y-2.5 text-left">
          {items.map((item) => {
            const inFlight =
              item.stage === 'queued' ||
              item.stage === 'sanitizing' ||
              item.stage === 'encrypting' ||
              item.stage === 'uploading';
            return (
              <li
                key={item.id}
                className="rounded-lg border border-border bg-surface-card p-3.5"
              >
                <div className="flex items-center justify-between gap-3">
                  <div className="flex items-center gap-2.5 min-w-0">
                    <FileText className="h-4 w-4 shrink-0 text-text-3" aria-hidden="true" />
                    <div className="min-w-0">
                      <p className="text-xs font-medium text-text-1 truncate">{item.file.name}</p>
                      <p className="text-2xs text-text-3">
                        {formatBytes(item.file.size)} · {stageLabel(item)}
                      </p>
                    </div>
                  </div>

                  <div className="flex items-center gap-2 shrink-0">
                    {item.stage === 'completed' && (
                      <CheckCircle2
                        className="h-4 w-4 text-[#00C896]"
                        aria-label="Upload complete"
                      />
                    )}
                    {item.stage === 'error' && (
                      <AlertTriangle
                        className="h-4 w-4 text-red-500"
                        aria-label="Upload failed"
                      />
                    )}
                    {item.stage === 'cancelled' && (
                      <Ban
                        className="h-4 w-4 text-text-3"
                        aria-label="Upload cancelled"
                      />
                    )}

                    {inFlight ? (
                      <button
                        type="button"
                        onClick={() => cancelUpload(item.id)}
                        aria-label={`Cancel upload for ${item.file.name}`}
                        className="inline-flex items-center gap-1 rounded-md border border-border px-2 py-1 text-2xs font-medium text-text-2 hover:text-text-1 hover:border-red-400/50"
                      >
                        <X className="h-3 w-3" aria-hidden="true" />
                        Cancel
                      </button>
                    ) : (
                      <button
                        type="button"
                        onClick={() => removeItem(item.id)}
                        aria-label={`Dismiss ${item.file.name}`}
                        className="rounded-md p-1 text-text-3 hover:text-text-1"
                      >
                        <X className="h-3.5 w-3.5" aria-hidden="true" />
                      </button>
                    )}
                  </div>
                </div>

                <div
                  role="progressbar"
                  aria-label={`Upload progress for ${item.file.name}`}
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={item.percent}
                  className="mt-2.5 h-1.5 w-full overflow-hidden rounded-full bg-surface-hover"
                >
                  <div
                    className={`h-full rounded-full transition-all duration-200 ${
                      item.stage === 'error'
                        ? 'bg-red-500'
                        : item.stage === 'cancelled'
                          ? 'bg-text-3'
                          : 'bg-[#00C896]'
                    }`}
                    style={{ width: `${item.percent}%` }}
                  />
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
