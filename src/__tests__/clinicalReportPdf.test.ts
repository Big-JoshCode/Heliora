/**
 * @jest-environment node
 */
import { PDFDocument } from 'pdf-lib';
import { generateClinicalReportPDF, type ClinicalReportOptions } from '@/lib/medicalPdfGenerator';
import type { BiomarkerTrendData } from '@/lib/biomarkerExtractor';
import type { MedicalRecord } from '@/types';

const record = (i: number): MedicalRecord => ({
  id: `r${i}`,
  date: new Date(Date.UTC(2025, i % 12, 1 + (i % 27))).toISOString(),
  doctorName: `Dr. Provider ${i}`,
  diagnosis: `Condition number ${i} with a reasonably long description to exercise wrapping`,
  prescription: `Drug-${i} 10mg`,
  notes: 'Patient stable. Continue therapy and review in four weeks.',
  patientAddress: 'GABCDEF',
});

const vitals: BiomarkerTrendData[] = [
  {
    biomarkerName: 'Glucose',
    code: '2345-7',
    unit: 'mg/dL',
    observations: [
      { date: '2025-01-01', value: 95, unit: 'mg/dL', status: 'normal' },
      { date: '2025-02-01', value: 130, unit: 'mg/dL', status: 'abnormal' },
      { date: '2025-03-01', value: 88, unit: 'mg/dL', status: 'normal' },
    ],
  },
];

// pdf-lib font embedding + qrcode PNG generation are slow on first (cold) load under ts-jest.
jest.setTimeout(20_000);

const baseOptions: ClinicalReportOptions = {
  patientName: 'Jane Doe',
  patientAddress: 'GABCDEF1234567890',
  signature: { doctorName: 'Alice Smith', licenseId: 'MD-123' },
  transactionHash: 'a'.repeat(64),
  recordDigest: 'b'.repeat(64),
  vitals,
};

describe('generateClinicalReportPDF (#282)', () => {
  it('produces a valid PDF with a signature, vitals and verification footer', async () => {
    const bytes = await generateClinicalReportPDF([record(1), record(2)], baseOptions);
    expect(bytes).toBeInstanceOf(Uint8Array);
    expect(Buffer.from(bytes.subarray(0, 5)).toString()).toBe('%PDF-');
    const doc = await PDFDocument.load(bytes);
    expect(doc.getPageCount()).toBeGreaterThanOrEqual(1);
  });

  it('paginates across many records', async () => {
    const many = Array.from({ length: 40 }, (_, i) => record(i));
    const doc = await PDFDocument.load(await generateClinicalReportPDF(many, baseOptions));
    expect(doc.getPageCount()).toBeGreaterThan(1);
  });

  it('still renders without a transaction hash or vitals (QR/footer optional)', async () => {
    const bytes = await generateClinicalReportPDF([record(1)], {
      patientName: 'Jane Doe',
      patientAddress: 'GABCDEF',
      signature: { doctorName: 'Alice Smith' },
    });
    const doc = await PDFDocument.load(bytes);
    expect(doc.getPageCount()).toBe(1);
  });
});
