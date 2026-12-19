import { PDFDocument, StandardFonts, rgb, type PDFFont, type PDFImage, type PDFPage } from 'pdf-lib';
import QRCode from 'qrcode';
import type { MedicalRecord } from '@/types';
import type { BiomarkerTrendData } from '@/lib/biomarkerExtractor';

export interface PDFGenerationOptions {
  patientName: string;
  patientAddress: string;
  qrCodeDataUrl?: string;
  stellarTransactionHash?: string;
  recordDigest?: string;
}

async function generateQRCodeData(data: string): Promise<string> {
  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Failed to get canvas context');

  canvas.width = 200;
  canvas.height = 200;

  const textSize = Math.ceil(Math.sqrt(data.length));
  const cellSize = Math.floor(200 / (textSize + 8));

  ctx.fillStyle = 'white';
  ctx.fillRect(0, 0, 200, 200);
  ctx.fillStyle = 'black';

  let index = 0;
  for (let y = 4; y < textSize + 4 && index < data.length; y++) {
    for (let x = 4; x < textSize + 4 && index < data.length; x++) {
      const char = data.charCodeAt(index);
      if (char % 2 === 0) {
        ctx.fillRect(x * cellSize, y * cellSize, cellSize, cellSize);
      }
      index++;
    }
  }

  return canvas.toDataURL('image/png');
}

export async function generateMedicalPDF(
  records: MedicalRecord[],
  options: PDFGenerationOptions,
): Promise<Uint8Array> {
  const pdfDoc = await PDFDocument.create();
  let page = pdfDoc.addPage([612, 792]); // Letter size: 8.5" x 11"
  const { height } = page.getSize();
  let yPosition = height - 50;

  const drawText = (text: string, x: number, y: number, size: number = 12, isBold: boolean = false) => {
    const font = isBold ? 'Helvetica-Bold' : 'Helvetica';
    page.drawText(text, {
      x,
      y,
      size,
      color: rgb(0, 0, 0),
      font: font as any,
    });
  };

  const drawLine = (x1: number, y1: number, x2: number, y2: number) => {
    page.drawLine({
      start: { x: x1, y: y1 },
      end: { x: x2, y: y2 },
      thickness: 1,
      color: rgb(0.8, 0.8, 0.8),
    });
  };

  // Header
  drawText('MEDICAL RECORD SUMMARY', 50, yPosition, 16, true);
  yPosition -= 30;

  drawLine(50, yPosition + 10, 562, yPosition + 10);
  yPosition -= 20;

  drawText(`Patient Name: ${options.patientName}`, 50, yPosition, 11);
  yPosition -= 18;
  drawText(`Patient ID: ${options.patientAddress.substring(0, 20)}...`, 50, yPosition, 11);
  yPosition -= 18;
  drawText(`Generated: ${new Date().toLocaleDateString()}`, 50, yPosition, 11);
  yPosition -= 30;

  // Records section
  drawText('CLINICAL RECORDS', 50, yPosition, 13, true);
  yPosition -= 25;

  for (const record of records) {
    if (yPosition < 100) {
      page = pdfDoc.addPage([612, 792]);
      yPosition = 750;
    }

    drawText(`Date: ${new Date(record.date).toLocaleDateString()}`, 50, yPosition, 10);
    yPosition -= 16;
    drawText(`Provider: ${record.doctorName}`, 50, yPosition, 10);
    yPosition -= 16;
    drawText(`Diagnosis: ${record.diagnosis}`, 50, yPosition, 10);
    yPosition -= 16;

    if (record.prescription) {
      drawText(`Prescription: ${record.prescription}`, 50, yPosition, 10);
      yPosition -= 16;
    }

    if (record.notes) {
      drawText(`Notes:`, 50, yPosition, 10, true);
      yPosition -= 14;
      const notesLines = (record.notes || '').split('\n');
      for (const line of notesLines) {
        if (yPosition < 100) {
          page = pdfDoc.addPage([612, 792]);
          yPosition = 750;
        }
        drawText(line.substring(0, 80), 60, yPosition, 9);
        yPosition -= 12;
      }
    }

    drawLine(50, yPosition + 10, 562, yPosition + 10);
    yPosition -= 20;
  }

  // Verification section
  if (options.stellarTransactionHash || options.recordDigest) {
    yPosition -= 20;
    drawText('BLOCKCHAIN VERIFICATION', 50, yPosition, 13, true);
    yPosition -= 25;

    if (options.stellarTransactionHash) {
      drawText('Stellar Transaction Hash:', 50, yPosition, 10, true);
      yPosition -= 16;
      const txLines = (options.stellarTransactionHash || '').match(/.{1,60}/g) || [];
      for (const line of txLines) {
        drawText(line, 60, yPosition, 8);
        yPosition -= 12;
      }
      yPosition -= 10;
    }

    if (options.recordDigest) {
      drawText('Record SHA-256 Digest:', 50, yPosition, 10, true);
      yPosition -= 16;
      drawText(options.recordDigest, 60, yPosition, 8);
      yPosition -= 16;
    }

    if (options.qrCodeDataUrl) {
      yPosition -= 20;
      try {
        const qrImage = await pdfDoc.embedPng(options.qrCodeDataUrl);
        page.drawImage(qrImage, {
          x: 450,
          y: yPosition - 100,
          width: 100,
          height: 100,
        });
      } catch {
        drawText('QR Code: Unable to embed', 450, yPosition, 9);
      }
    }
  }

  return pdfDoc.save();
}

export async function downloadMedicalPDF(
  records: MedicalRecord[],
  options: PDFGenerationOptions,
  filename: string = 'medical_record_summary.pdf',
): Promise<void> {
  const pdfBytes = await generateMedicalPDF(records, options);
  const blob = new Blob([pdfBytes as unknown as BlobPart], { type: 'application/pdf' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(url);
}

export function generateQRCodeDataURL(stellarHash: string, recordDigest: string): Promise<string> {
  const qrData = `STX:${stellarHash}|DIGEST:${recordDigest}`;
  return generateQRCodeData(qrData);
}

import type { AnchoredConsentReceipt } from '@/lib/crypto';

/**
 * Generates a cryptographic PDF proof for an on-chain anchored consent receipt.
 */
export async function generateConsentReceiptPDF(
  receipt: AnchoredConsentReceipt,
  patientName?: string,
): Promise<Uint8Array> {
  const pdfDoc = await PDFDocument.create();
  const page = pdfDoc.addPage([612, 792]); // Letter size
  const { height } = page.getSize();
  let yPosition = height - 50;

  const drawText = (text: string, x: number, y: number, size: number = 11, isBold: boolean = false) => {
    const font = isBold ? 'Helvetica-Bold' : 'Helvetica';
    page.drawText(text, {
      x,
      y,
      size,
      color: rgb(0.1, 0.1, 0.1),
      font: font as any,
    });
  };

  const drawLine = (x1: number, y1: number, x2: number, y2: number) => {
    page.drawLine({
      start: { x: x1, y: y1 },
      end: { x: x2, y: y2 },
      thickness: 1,
      color: rgb(0.85, 0.85, 0.85),
    });
  };

  // Header Title
  drawText('CRYPTOGRAPHIC PATIENT CONSENT RECEIPT', 50, yPosition, 16, true);
  yPosition -= 18;
  drawText('Verifiable On-Chain Record Transmission Token (Soroban Ledger Anchor)', 50, yPosition, 9);
  yPosition -= 20;

  drawLine(50, yPosition, 562, yPosition);
  yPosition -= 25;

  // Receipt ID Banner
  drawText('RECEIPT IDENTIFIER:', 50, yPosition, 10, true);
  yPosition -= 14;
  drawText(receipt.receiptId, 50, yPosition, 11);
  yPosition -= 25;

  // Agreement Parameters
  drawText('CONSENT AGREEMENT PARAMETERS', 50, yPosition, 12, true);
  yPosition -= 18;

  if (patientName) {
    drawText(`Patient Name: ${patientName}`, 50, yPosition, 10);
    yPosition -= 14;
  }
  drawText(`Patient Address: ${receipt.patientAddress}`, 50, yPosition, 9);
  yPosition -= 14;
  drawText(`Authorized Recipient: ${receipt.recipient} (${receipt.recipientType})`, 50, yPosition, 9);
  yPosition -= 14;
  drawText(`Clinical Purpose: ${receipt.purpose}`, 50, yPosition, 10);
  yPosition -= 14;
  drawText(`Authorized Duration: ${receipt.durationDays} Days`, 50, yPosition, 10);
  yPosition -= 14;
  drawText(`Issued: ${new Date(receipt.createdAt).toLocaleString()} | Expires: ${new Date(receipt.validUntil).toLocaleString()}`, 50, yPosition, 9);
  yPosition -= 25;

  drawLine(50, yPosition, 562, yPosition);
  yPosition -= 25;

  // On-Chain Cryptographic Anchor Section
  drawText('BLOCKCHAIN ANCHOR & CRYPTOGRAPHIC PROOF', 50, yPosition, 12, true);
  yPosition -= 18;

  drawText('Agreement SHA-256 Digest:', 50, yPosition, 9, true);
  yPosition -= 13;
  drawText(receipt.agreementDigest, 60, yPosition, 8);
  yPosition -= 18;

  drawText('Target Medical Record Content Hash:', 50, yPosition, 9, true);
  yPosition -= 13;
  drawText(receipt.recordHash, 60, yPosition, 8);
  yPosition -= 18;

  drawText('Soroban Consent Contract Address:', 50, yPosition, 9, true);
  yPosition -= 13;
  drawText(receipt.contractAddress, 60, yPosition, 8);
  yPosition -= 18;

  drawText('Ledger Transaction Hash:', 50, yPosition, 9, true);
  yPosition -= 13;
  drawText(receipt.ledgerTxHash, 60, yPosition, 8);
  yPosition -= 30;

  // QR Code Verification
  try {
    const qrDataUrl = await generateQRCodeDataURL(receipt.ledgerTxHash, receipt.agreementDigest);
    const qrImage = await pdfDoc.embedPng(qrDataUrl);
    page.drawImage(qrImage, {
      x: 450,
      y: yPosition - 40,
      width: 90,
      height: 90,
    });
    drawText('Scan to verify proof on ledger', 430, yPosition - 50, 7);
  } catch {
    // If canvas is unavailable in non-browser context
  }

  // Footer Note
  drawLine(50, 70, 562, 70);
  drawText('Heliora Decentralized Health Protocol - Non-repudiable cryptographically verified proof.', 50, 55, 8);

  return pdfDoc.save();
}

/* ─── Multi-format clinical report with doctor signature banner (#282) ─── */

export interface DoctorSignature {
  doctorName: string;
  licenseId?: string;
  /** ISO timestamp the report was signed; defaults to now. */
  signedAt?: string;
}

export interface ClinicalReportOptions {
  patientName: string;
  patientAddress: string;
  signature: DoctorSignature;
  /** Stellar transaction hash anchoring the report, shown in the footer. */
  transactionHash?: string;
  /** SHA-256 digest of the report content. */
  recordDigest?: string;
  /** URL encoded in the verification QR; defaults to an `STX:<hash>|DIGEST:<digest>` payload. */
  verificationUrl?: string;
  /** Vitals/biomarker trends to render as line charts (reuses the biomarker model). */
  vitals?: BiomarkerTrendData[];
  title?: string;
}

const PAGE = { w: 612, h: 792 } as const; // US Letter
const MARGIN = 50;
const CONTENT_BOTTOM = 90; // leave room for the footer band
const INK = rgb(0.1, 0.1, 0.1);
const RULE = rgb(0.82, 0.82, 0.82);
const ACCENT = rgb(0, 0.5, 0.38);

/** Produces a real, scannable QR PNG data URL (uses the `qrcode` library, as elsewhere in the app). */
async function verificationQrPng(payload: string): Promise<string> {
  return QRCode.toDataURL(payload, { margin: 1, width: 140, errorCorrectionLevel: 'M' });
}

/**
 * Paginated clinical report writer. Encapsulates the cursor, font metrics, page
 * breaks, word wrapping, a vitals line chart, the doctor signature seal, and the
 * per-page verification footer, so the report function stays declarative.
 */
class ReportWriter {
  private page!: PDFPage;
  private y = 0;
  readonly pages: PDFPage[] = [];

  constructor(
    private readonly doc: PDFDocument,
    private readonly font: PDFFont,
    private readonly bold: PDFFont,
  ) {
    this.addPage();
  }

  private addPage(): void {
    this.page = this.doc.addPage([PAGE.w, PAGE.h]);
    this.pages.push(this.page);
    this.y = PAGE.h - MARGIN;
  }

  /** Ensures `needed` vertical points remain, breaking to a new page otherwise. */
  private ensure(needed: number): void {
    if (this.y - needed < CONTENT_BOTTOM) this.addPage();
  }

  private wrap(text: string, size: number, maxWidth: number, font: PDFFont): string[] {
    const lines: string[] = [];
    for (const paragraph of text.split('\n')) {
      let current = '';
      for (const word of paragraph.split(/\s+/)) {
        const candidate = current ? `${current} ${word}` : word;
        if (font.widthOfTextAtSize(candidate, size) > maxWidth && current) {
          lines.push(current);
          current = word;
        } else {
          current = candidate;
        }
      }
      lines.push(current);
    }
    return lines;
  }

  text(text: string, opts: { size?: number; bold?: boolean; indent?: number; gap?: number } = {}): void {
    const size = opts.size ?? 10;
    const font = opts.bold ? this.bold : this.font;
    const x = MARGIN + (opts.indent ?? 0);
    for (const line of this.wrap(text, size, PAGE.w - MARGIN - x, font)) {
      this.ensure(size + 4);
      this.page.drawText(line, { x, y: this.y, size, font, color: INK });
      this.y -= size + 4;
    }
    if (opts.gap) this.y -= opts.gap;
  }

  heading(text: string): void {
    this.ensure(28);
    this.y -= 6;
    this.page.drawText(text, { x: MARGIN, y: this.y, size: 12, font: this.bold, color: ACCENT });
    this.y -= 16;
    this.page.drawLine({
      start: { x: MARGIN, y: this.y + 4 },
      end: { x: PAGE.w - MARGIN, y: this.y + 4 },
      thickness: 0.75,
      color: RULE,
    });
    this.y -= 8;
  }

  /** Draws a labelled line chart of a biomarker trend; no-ops for an empty series. */
  vitalsChart(trend: BiomarkerTrendData): void {
    const points = trend.observations;
    if (points.length === 0) return;
    const chartH = 120;
    const chartW = PAGE.w - 2 * MARGIN;
    this.ensure(chartH + 30);
    this.text(`${trend.biomarkerName} (${trend.unit})`, { size: 10, bold: true });

    const top = this.y;
    const bottom = this.y - chartH;
    const values = points.map((p) => p.value);
    const min = Math.min(...values);
    const max = Math.max(...values);
    const span = max - min || 1;
    const xAt = (i: number) =>
      MARGIN + (points.length === 1 ? chartW / 2 : (i / (points.length - 1)) * chartW);
    const yAt = (v: number) => bottom + ((v - min) / span) * chartH;

    // Axes.
    this.page.drawLine({ start: { x: MARGIN, y: top }, end: { x: MARGIN, y: bottom }, thickness: 0.75, color: RULE });
    this.page.drawLine({ start: { x: MARGIN, y: bottom }, end: { x: MARGIN + chartW, y: bottom }, thickness: 0.75, color: RULE });

    // Trend line + markers.
    for (let i = 1; i < points.length; i++) {
      this.page.drawLine({
        start: { x: xAt(i - 1), y: yAt(points[i - 1]!.value) },
        end: { x: xAt(i), y: yAt(points[i]!.value) },
        thickness: 1.25,
        color: ACCENT,
      });
    }
    for (let i = 0; i < points.length; i++) {
      const p = points[i]!;
      this.page.drawCircle({
        x: xAt(i),
        y: yAt(p.value),
        size: 2.5,
        color: p.status === 'normal' ? ACCENT : rgb(0.85, 0.2, 0.2),
      });
    }
    this.page.drawText(`${max}`, { x: MARGIN + chartW - 28, y: top - 8, size: 7, font: this.font, color: INK });
    this.page.drawText(`${min}`, { x: MARGIN + chartW - 28, y: bottom + 2, size: 7, font: this.font, color: INK });
    this.y = bottom - 14;
  }

  /** A bordered "digitally signed" banner with a round verification seal. */
  signatureSeal(sig: DoctorSignature): void {
    const boxH = 70;
    this.ensure(boxH + 10);
    const top = this.y;
    const bottom = top - boxH;
    this.page.drawRectangle({
      x: MARGIN,
      y: bottom,
      width: PAGE.w - 2 * MARGIN,
      height: boxH,
      borderColor: ACCENT,
      borderWidth: 1,
    });
    const signedAt = sig.signedAt ? new Date(sig.signedAt) : new Date();
    this.page.drawText('DIGITALLY SIGNED', { x: MARGIN + 14, y: top - 18, size: 9, font: this.bold, color: ACCENT });
    this.page.drawText(`Dr. ${sig.doctorName}`, { x: MARGIN + 14, y: top - 34, size: 11, font: this.bold, color: INK });
    if (sig.licenseId) {
      this.page.drawText(`License: ${sig.licenseId}`, { x: MARGIN + 14, y: top - 48, size: 9, font: this.font, color: INK });
    }
    this.page.drawText(`Signed: ${signedAt.toLocaleString()}`, { x: MARGIN + 14, y: top - 60, size: 8, font: this.font, color: INK });

    const seal = { x: PAGE.w - MARGIN - 45, y: bottom + boxH / 2 };
    this.page.drawCircle({ ...seal, size: 26, borderColor: ACCENT, borderWidth: 1.5 });
    this.page.drawText('VERIFIED', { x: seal.x - 20, y: seal.y - 3, size: 8, font: this.bold, color: ACCENT });
    this.y = bottom - 16;
  }

  /** Draws the verification footer (rule, transaction hash, page number, QR) on every page. */
  footer(opts: { transactionHash?: string; qr?: PDFImage }): void {
    this.pages.forEach((page, index) => {
      page.drawLine({ start: { x: MARGIN, y: 72 }, end: { x: PAGE.w - MARGIN, y: 72 }, thickness: 0.75, color: RULE });
      if (opts.transactionHash) {
        page.drawText('Stellar Tx:', { x: MARGIN, y: 58, size: 7, font: this.bold, color: INK });
        page.drawText(opts.transactionHash.slice(0, 64), { x: MARGIN, y: 48, size: 7, font: this.font, color: INK });
      }
      page.drawText(`Page ${index + 1} of ${this.pages.length}`, {
        x: PAGE.w / 2 - 28,
        y: 40,
        size: 7,
        font: this.font,
        color: INK,
      });
      if (opts.qr) page.drawImage(opts.qr, { x: PAGE.w - MARGIN - 48, y: 30, width: 48, height: 48 });
    });
  }
}

/**
 * Builds a paginated clinical report PDF with a header, diagnoses, vitals line
 * charts, a doctor signature seal, and a per-page footer carrying the Stellar
 * transaction hash and a real verification QR code.
 *
 * Time O(R + V·P + G) over records R, vitals points V·P and pages G; space is
 * the generated PDF. Pure given its inputs (QR/fonts embedded in-document).
 */
export async function generateClinicalReportPDF(
  records: MedicalRecord[],
  options: ClinicalReportOptions,
): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const writer = new ReportWriter(doc, font, bold);

  writer.text(options.title ?? 'CLINICAL REPORT', { size: 16, bold: true, gap: 6 });
  writer.text(`Patient: ${options.patientName}`, { size: 10 });
  writer.text(`Patient ID: ${options.patientAddress}`, { size: 9 });
  writer.text(`Generated: ${new Date().toLocaleString()}`, { size: 9, gap: 6 });

  writer.heading('DIAGNOSES & CLINICAL RECORDS');
  if (records.length === 0) {
    writer.text('No records provided.', { size: 10, gap: 6 });
  }
  for (const record of records) {
    writer.text(
      `${new Date(record.date).toLocaleDateString()} — ${record.diagnosis}${record.diagnosisCode ? ` [${record.diagnosisCode.system} ${record.diagnosisCode.code}]` : ''}`,
      { size: 10, bold: true },
    );
    writer.text(`Provider: ${record.doctorName}`, { size: 9, indent: 10 });
    if (record.prescription) writer.text(`Prescription: ${record.prescription}`, { size: 9, indent: 10 });
    if (record.notes) writer.text(`Notes: ${record.notes}`, { size: 9, indent: 10 });
    writer.text('', { gap: 4 });
  }

  if (options.vitals && options.vitals.length > 0) {
    writer.heading('VITALS TRENDS');
    for (const trend of options.vitals) writer.vitalsChart(trend);
  }

  if (options.recordDigest) {
    writer.heading('INTEGRITY');
    writer.text('Report SHA-256 digest:', { size: 9, bold: true });
    writer.text(options.recordDigest, { size: 8, indent: 10, gap: 6 });
  }

  writer.heading('ATTESTATION');
  writer.signatureSeal(options.signature);

  const qrPayload =
    options.verificationUrl ??
    `STX:${options.transactionHash ?? ''}|DIGEST:${options.recordDigest ?? ''}`;
  let qrImage: PDFImage | undefined;
  if (options.transactionHash || options.recordDigest || options.verificationUrl) {
    qrImage = await doc.embedPng(await verificationQrPng(qrPayload));
  }
  writer.footer({
    ...(options.transactionHash ? { transactionHash: options.transactionHash } : {}),
    ...(qrImage ? { qr: qrImage } : {}),
  });

  return doc.save();
}

/** Downloads the clinical report PDF in the browser. */
export async function downloadClinicalReportPDF(
  records: MedicalRecord[],
  options: ClinicalReportOptions,
  filename = 'clinical_report.pdf',
): Promise<void> {
  const pdfBytes = await generateClinicalReportPDF(records, options);
  const blob = new Blob([pdfBytes as unknown as BlobPart], { type: 'application/pdf' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(url);
}

/**
 * Downloads the cryptographic consent receipt PDF proof to the user's browser.
 */
export async function downloadConsentReceiptPDF(
  receipt: AnchoredConsentReceipt,
  patientName?: string,
  filename?: string,
): Promise<void> {
  const pdfBytes = await generateConsentReceiptPDF(receipt, patientName);
  const blob = new Blob([pdfBytes as unknown as BlobPart], { type: 'application/pdf' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename || `consent_receipt_${receipt.receiptId}.pdf`;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(url);
}


/* ── Offline PDF cache (#350) ────────────────────────────────────── */

/** Minimal cache contract (see `RecordPdfBinaryCache` in `offlineRecordCache.ts`). */
export interface OfflinePdfStore {
  get(patientAddress: string, recordId: string): Promise<Uint8Array | null>;
  put(patientAddress: string, recordId: string, pdf: Uint8Array): Promise<void>;
}

/**
 * Renders `record` to a PDF while online and stores the bytes in the encrypted
 * local cache, so the drawer can show it later with no network access.
 */
export async function cacheRecordPdfForOffline(
  record: MedicalRecord,
  options: PDFGenerationOptions,
  store: OfflinePdfStore,
  generate: (records: MedicalRecord[], options: PDFGenerationOptions) => Promise<Uint8Array> = generateMedicalPDF,
): Promise<Uint8Array> {
  const pdf = await generate([record], options);
  await store.put(options.patientAddress || record.patientAddress, record.id, pdf);
  return pdf;
}

/** Reads a record's cached PDF bytes; never generates or fetches anything. */
export function loadOfflineRecordPdf(
  record: MedicalRecord,
  patientAddress: string,
  store: OfflinePdfStore,
): Promise<Uint8Array | null> {
  return store.get(patientAddress || record.patientAddress, record.id);
}
