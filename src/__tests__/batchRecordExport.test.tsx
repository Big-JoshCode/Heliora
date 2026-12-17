import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { MedicalRecord } from '@/types';
import {
  buildBatchRecordExportArchive,
  decryptBatchArchive,
  parseZipArchive,
  sha256Hex,
  type BatchExportAttachment,
} from '@/lib/publicHealthExport';
import { BatchExportModal } from '@/components/records/BatchExportModal';

const sampleRecords: MedicalRecord[] = [
  {
    id: 'rec-001',
    date: '2026-03-10',
    doctorName: 'Dr. Elena Vance',
    diagnosis: 'Essential Hypertension',
    prescription: 'Lisinopril 10mg daily',
    notes: 'Blood pressure stable at 124/78 mmHg.',
    patientAddress: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF',
    providerSpecialty: 'Cardiology',
    classification: 'clinical-note',
  },
  {
    id: 'rec-002',
    date: '2026-04-02',
    doctorName: 'Dr. Marcus Chen',
    diagnosis: 'Annual Lipid Panel',
    notes: 'LDL 92 mg/dL, HDL 58 mg/dL.',
    patientAddress: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF',
    classification: 'lab',
  },
];

const sampleAttachments: BatchExportAttachment[] = [
  {
    filename: 'lipid-panel-chart.txt',
    recordId: 'rec-002',
    mimeType: 'text/plain',
    data: new TextEncoder().encode('LDL=92;HDL=58;TRIG=110'),
  },
];

describe('Batch Record Export Archive (#288)', () => {
  beforeEach(() => {
    Object.defineProperty(URL, 'createObjectURL', {
      configurable: true,
      writable: true,
      value: jest.fn(() => 'blob:mock-archive-url'),
    });
    Object.defineProperty(URL, 'revokeObjectURL', {
      configurable: true,
      writable: true,
      value: jest.fn(),
    });
  });

  it('builds a valid client-side ZIP with pdf-lib PDFs, decrypted attachments, and index.html hash manifest', async () => {
    const result = await buildBatchRecordExportArchive(sampleRecords, {
      attachments: sampleAttachments,
      patientName: 'Ada Lovelace',
      generatedAt: '2026-05-01T12:00:00.000Z',
    });

    expect(result.encrypted).toBe(false);
    expect(result.filename).toBe('heliora-records-export-2026-05-01.zip');
    expect(result.mimeType).toBe('application/zip');

    // Standard PKZIP local header magic "PK\x03\x04"
    expect(result.bytes[0]).toBe(0x50);
    expect(result.bytes[1]).toBe(0x4b);
    expect(result.bytes[2]).toBe(0x03);
    expect(result.bytes[3]).toBe(0x04);

    const entries = parseZipArchive(result.bytes);
    const names = entries.map((e) => e.name);
    expect(names).toEqual([
      'index.html',
      'records/rec-001.pdf',
      'records/rec-002.pdf',
      'attachments/lipid-panel-chart.txt',
    ]);

    // Verify generated PDFs are genuine pdf-lib documents
    const pdf1 = entries.find((e) => e.name === 'records/rec-001.pdf')!;
    expect(new TextDecoder().decode(pdf1.data.subarray(0, 5))).toBe('%PDF-');

    // Verify attachment bytes survived intact
    const att = entries.find((e) => e.name === 'attachments/lipid-panel-chart.txt')!;
    expect(new TextDecoder().decode(att.data)).toBe('LDL=92;HDL=58;TRIG=110');

    // Verify index.html contains every file path and exact SHA-256 hash
    const indexEntry = entries.find((e) => e.name === 'index.html')!;
    const indexHtml = new TextDecoder().decode(indexEntry.data);
    expect(indexHtml).toContain('Ada Lovelace');
    expect(indexHtml).toContain('records/rec-001.pdf');
    expect(indexHtml).toContain('records/rec-002.pdf');
    expect(indexHtml).toContain('attachments/lipid-panel-chart.txt');

    for (const manifestEntry of result.manifest.entries) {
      const zipEntry = entries.find((e) => e.name === manifestEntry.path)!;
      const expectedHash = await sha256Hex(zipEntry.data);
      expect(manifestEntry.sha256).toBe(expectedHash);
      expect(indexHtml).toContain(expectedHash);
    }
  });

  it('encrypts the ZIP archive when a password is provided and decrypts with the matching password', async () => {
    const result = await buildBatchRecordExportArchive([sampleRecords[0]!], {
      password: 'CorrectHorseBatteryStaple!',
      generatedAt: '2026-05-01T12:00:00.000Z',
    });

    expect(result.encrypted).toBe(true);
    expect(result.filename).toBe('heliora-records-export-2026-05-01.zip.enc');
    expect(result.mimeType).toBe('application/octet-stream');

    // Should NOT start with raw PKZIP signature
    expect(result.bytes[0]).not.toBe(0x50);

    // Decrypt with valid password and inspect ZIP entries
    const decryptedZip = await decryptBatchArchive(result.bytes, 'CorrectHorseBatteryStaple!');
    const entries = parseZipArchive(decryptedZip);
    expect(entries.map((e) => e.name)).toEqual(['index.html', 'records/rec-001.pdf']);

    // Wrong password must fail AES-GCM authentication
    await expect(decryptBatchArchive(result.bytes, 'WrongPassword123')).rejects.toThrow();
  });

  it('throws when attempting to export zero records', async () => {
    await expect(buildBatchRecordExportArchive([])).rejects.toThrow(/at least one/i);
  });

  it('renders BatchExportModal, validates encryption passwords, and triggers export', async () => {
    const onClose = jest.fn();
    const onExportComplete = jest.fn();
    const clickSpy = jest.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});

    render(
      <BatchExportModal
        records={sampleRecords}
        attachments={sampleAttachments}
        patientName="Ada Lovelace"
        onClose={onClose}
        onExportComplete={onExportComplete}
      />,
    );

    expect(screen.getByText(/Batch Record Export Archive/i)).toBeInTheDocument();
    expect(screen.getByText(/Records to Include \(2 of 2\)/i)).toBeInTheDocument();

    // Enable password encryption and test mismatch validation
    fireEvent.click(screen.getByLabelText(/Encrypt archive with password/i));
    fireEvent.change(screen.getByLabelText(/^Archive Password$/i), {
      target: { value: 'StrongPass123' },
    });
    fireEvent.change(screen.getByLabelText(/Confirm Password/i), {
      target: { value: 'DifferentPass' },
    });
    fireEvent.click(screen.getByRole('button', { name: /Export Encrypted ZIP/i }));

    expect(await screen.findByRole('alert')).toHaveTextContent(/do not match/i);

    // Fix confirmation password and export
    fireEvent.change(screen.getByLabelText(/Confirm Password/i), {
      target: { value: 'StrongPass123' },
    });
    fireEvent.click(screen.getByRole('button', { name: /Export Encrypted ZIP/i }));

    await waitFor(() => {
      expect(onExportComplete).toHaveBeenCalledTimes(1);
    });
    const exportResult = onExportComplete.mock.calls[0][0];
    expect(exportResult.encrypted).toBe(true);
    expect(exportResult.manifest.recordCount).toBe(2);
    expect(exportResult.manifest.attachmentCount).toBe(1);
    expect(clickSpy).toHaveBeenCalled();

    clickSpy.mockRestore();
  });
});
