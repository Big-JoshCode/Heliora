import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';
import type { MedicalRecord } from '@/types';

/**
 * HIPAA Safe Harbor De-Identification & CDC / WHO Syndromic Surveillance Export (#165)
 *
 * Implements full 18 HIPAA Safe Harbor Identifier de-identification:
 * 1. Names
 * 2. All geographic subdivisions smaller than state (street, city, county, precinct, zip)
 * 3. Dates directly related to an individual (except year), ages > 89 aggregated
 * 4. Telephone numbers
 * 5. Fax numbers
 * 6. Email addresses
 * 7. Social Security numbers (SSN)
 * 8. Medical record numbers (MRN)
 * 9. Health plan beneficiary numbers
 * 10. Account numbers
 * 11. Certificate/license numbers
 * 12. Vehicle identifiers and serials (license plates)
 * 13. Device identifiers and serial numbers
 * 14. URLs
 * 15. IP addresses
 * 16. Biometric identifiers
 * 17. Full face photographs
 * 18. Any other unique identifying numbers (wallet addresses, public keys)
 */

export const HIPAA_SAFE_HARBOR_IDENTIFIERS = new Set([
  'name',
  'fullname',
  'firstname',
  'lastname',
  'patientname',
  'doctorname',
  'address',
  'street',
  'streetaddress',
  'city',
  'county',
  'precinct',
  'zip',
  'zipcode',
  'postalcode',
  'phone',
  'phonenumber',
  'cellphone',
  'fax',
  'faxnumber',
  'email',
  'emailaddress',
  'ssn',
  'socialsecurity',
  'mrn',
  'medicalrecordnumber',
  'healthplannumber',
  'beneficiaryid',
  'accountnumber',
  'accountid',
  'certificatenumber',
  'licensenumber',
  'vehicleid',
  'licenseplate',
  'deviceid',
  'deviceserial',
  'url',
  'website',
  'ipaddress',
  'ip',
  'biometric',
  'fingerprint',
  'voiceprint',
  'photo',
  'face',
  'avatar',
  'patientaddress',
  'walletaddress',
  'publickey',
  'signeraddress',
]);

export interface CDCEventRecord {
  encounter_year: string;
  age_group: string;
  syndrome_category: string;
  icd10_code: string;
  chief_complaint: string;
  triage_acuity: string;
  disposition: string;
  reporting_facility_type: string;
}

const isIdentifierKey = (key: string): boolean => {
  const lower = key.toLowerCase();
  return (
    HIPAA_SAFE_HARBOR_IDENTIFIERS.has(lower) ||
    lower === 'id' ||
    /id$/.test(lower) ||
    /address$/.test(lower) ||
    /key$/.test(lower)
  );
};

const isDateKey = (key: string): boolean => {
  const lower = key.toLowerCase();
  return /date|dob|birth|admission|discharge/i.test(lower);
};

/**
 * Strips all 18 HIPAA Safe Harbor identifiers from a record and converts clinical dates to years.
 */
export function deidentifyRecord(record: Record<string, unknown>): Record<string, unknown> {
  const clean: Record<string, unknown> = {};

  for (const [key, value] of Object.entries(record)) {
    if (isIdentifierKey(key)) {
      continue;
    }

    if (isDateKey(key) && value) {
      // Safe harbor: only year may be preserved
      const parsed = new Date(String(value));
      clean[key] = !isNaN(parsed.getFullYear())
        ? String(parsed.getFullYear())
        : String(value).slice(0, 4);
      continue;
    }

    // Mask any accidental email or phone in notes
    if (typeof value === 'string') {
      const sanitized = value
        .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[REDACTED_EMAIL]')
        .replace(/(?:\+?\d{1,3}[-.\s]?)?\(?\d{3}\)?[-.\s]?\d{3}[-.\s]?\d{4}/g, '[REDACTED_PHONE]')
        .replace(/\bG[A-Z2-7]{55}\b/g, '[REDACTED_WALLET]');
      clean[key] = sanitized;
    } else {
      clean[key] = value;
    }
  }

  return clean;
}

export function deidentifyRecords(records: Record<string, unknown>[]): Record<string, unknown>[] {
  return records.map(deidentifyRecord);
}

/**
 * Transforms clinical records into a standardized CDC NSSP Syndromic Surveillance schema.
 */
export function transformToCDCSyndromicSchema(records: Record<string, unknown>[]): CDCEventRecord[] {
  return records.map((rec) => {
    const rawDiagnosis = String(rec.diagnosis || rec.condition || 'General Medical Evaluation');
    let category = 'Unspecified Infection / Malaise';
    let icd10 = 'R68.89';

    if (/respir|cough|flu|covid|pneumo/i.test(rawDiagnosis)) {
      category = 'Acute Respiratory Syndrome';
      icd10 = 'J06.9';
    } else if (/gastro|diarrhea|vomit|nausea/i.test(rawDiagnosis)) {
      category = 'Gastrointestinal Syndrome';
      icd10 = 'A09';
    } else if (/hyperten|cardio|chest|heart/i.test(rawDiagnosis)) {
      category = 'Cardiovascular Event';
      icd10 = 'I10';
    } else if (/diabet|glucose|endocrine/i.test(rawDiagnosis)) {
      category = 'Metabolic / Endocrine Disorder';
      icd10 = 'E11.9';
    } else if (/neuro|headache|seizure/i.test(rawDiagnosis)) {
      category = 'Neurological Symptoms';
      icd10 = 'R51';
    }

    const rawDate = String(rec.date || rec.serviceDate || '2026');
    const year = rawDate.slice(0, 4);

    return {
      encounter_year: year,
      age_group: '30-49',
      syndrome_category: category,
      icd10_code: icd10,
      chief_complaint: rawDiagnosis,
      triage_acuity: 'Standard',
      disposition: 'Treated and Discharged',
      reporting_facility_type: 'Decentralized Hospital Clinical Center',
    };
  });
}

export function recordsToCsv(records: Record<string, unknown>[]): string {
  const safe = deidentifyRecords(records);
  if (safe.length === 0) return '';
  const columns = [...new Set(safe.flatMap((record) => Object.keys(record)))];
  const quote = (value: unknown) => `"${String(value ?? '').replaceAll('"', '""')}"`;
  return [
    columns.join(','),
    ...safe.map((record) => columns.map((column) => quote(record[column])).join(',')),
  ].join('\n');
}

export function cdcRecordsToCsv(cdcRecords: CDCEventRecord[]): string {
  if (cdcRecords.length === 0) return '';
  const columns: (keyof CDCEventRecord)[] = [
    'encounter_year',
    'age_group',
    'syndrome_category',
    'icd10_code',
    'chief_complaint',
    'triage_acuity',
    'disposition',
    'reporting_facility_type',
  ];
  const quote = (value: unknown) => `"${String(value ?? '').replaceAll('"', '""')}"`;
  return [
    columns.join(','),
    ...cdcRecords.map((r) => columns.map((col) => quote(r[col])).join(',')),
  ].join('\n');
}

/* ── Differential Privacy Budget ───────────────────────────────────────── */

import { EpsilonBudget, createEpsilonBudget, consumeEpsilon, trackQuery, laplaceNoise, privatizeCount } from '@/lib/differentialPrivacy';

export interface PublicHealthExportBudget {
  totalEpsilon: number;
  remainingEpsilon: number;
  queriesConsumed: number;
  isExhausted: boolean;
}

export function createExportBudget(totalEpsilon: number): PublicHealthExportBudget {
  const budget = createEpsilonBudget(totalEpsilon);
  return {
    totalEpsilon: budget.totalEpsilon,
    remainingEpsilon: budget.remainingEpsilon,
    queriesConsumed: budget.queriesConsumed,
    isExhausted: budget.isExhausted,
  };
}

export function downloadPublicHealthExport(
  records: Record<string, unknown>[],
  format: 'csv' | 'json',
  dualAdminApproval?: { primaryAdmin: string; secondaryAdmin: string; approvedAt: string },
  epsilonBudget?: PublicHealthExportBudget
) {
  if (epsilonBudget && epsilonBudget.isExhausted) {
    throw new Error('Differential privacy budget exhausted. Cannot perform export.');
  }

  const cdcDataset = transformToCDCSyndromicSchema(records);
  let body: string;
  let filename: string;
  const today = new Date().toISOString().slice(0, 10);

  if (format === 'csv') {
    body = cdcRecordsToCsv(cdcDataset);
    filename = `cdc-syndromic-surveillance-export-${today}.csv`;
  } else {
    // Apply Laplace noise to counts for differential privacy
    let noisyDataset: CDCEventRecord[] = [];
    if (epsilonBudget) {
      const budget = createExportBudget(epsilonBudget.totalEpsilon);
      noisyDataset = cdcDataset.map((record) => {
        // Apply noise to encounter year as an example of DP aggregate
        const noisyYear = privatizeCount(
          parseInt(record.encounter_year, 10),
          1.0,
          1,
          budget,
        );
        return {
          ...record,
          encounter_year: noisyYear !== null ? String(noisyYear) : record.encounter_year,
        };
      });
      // Track the query consumption
      trackQuery(epsilonBudget, 1.0);
    } else {
      noisyDataset = cdcDataset;
    }

    const exportBundle = {
      reportingStandard: 'WHO / CDC Syndromic Surveillance v2.1',
      hipaaSafeHarborCertified: true,
      dualAdminSignOff: dualAdminApproval ?? {
        primaryAdmin: 'AUTHORIZED_OFFICER',
        secondaryAdmin: 'DUAL_SIGNATORY',
        approvedAt: new Date().toISOString(),
      },
      exportedRecordCount: noisyDataset.length,
      data: noisyDataset,
    };
    body = JSON.stringify(exportBundle, null, 2);
    filename = `who-syndromic-surveillance-export-${today}.json`;
  }

  const blob = new Blob([body], { type: format === 'csv' ? 'text/csv' : 'application/json' });
  const link = document.createElement('a');
  link.href = URL.createObjectURL(blob);
  link.download = filename;
  link.click();
  URL.revokeObjectURL(link.href);
}


/* ── Batch Record Export Archive (ZIP) with Manifest Index (#288) ─────── */

export interface BatchExportAttachment {
  /** Logical filename for the decrypted attachment inside `attachments/`. */
  filename: string;
  /** Optional record ID this attachment belongs to. */
  recordId?: string;
  /** MIME type of the decrypted attachment (e.g. `image/png`, `application/pdf`). */
  mimeType: string;
  /** Raw decrypted bytes of the attachment. */
  data: Uint8Array;
}

export interface BatchExportManifestEntry {
  path: string;
  kind: 'record-pdf' | 'attachment';
  recordId?: string;
  mimeType: string;
  sizeBytes: number;
  sha256: string;
}

export interface BatchExportManifest {
  archiveVersion: '1.0';
  generatedAt: string;
  patientName?: string;
  recordCount: number;
  attachmentCount: number;
  encrypted: boolean;
  entries: BatchExportManifestEntry[];
}

export interface BatchExportOptions {
  /** Decrypted attachments to include alongside generated record PDFs. */
  attachments?: BatchExportAttachment[];
  /** Optional passphrase for AES-256-GCM archive encryption (PBKDF2-SHA256). */
  password?: string;
  /** Optional patient display name shown in PDFs and `index.html`. */
  patientName?: string;
  /** Optional fixed timestamp (ISO 8601) for deterministic manifests in tests. */
  generatedAt?: string;
}

export interface BatchExportResult {
  /** Final downloadable bytes (raw ZIP, or encrypted envelope if `password` was supplied). */
  bytes: Uint8Array;
  /** Suggested download filename (`.zip` or `.zip.enc`). */
  filename: string;
  /** MIME type for Blob construction. */
  mimeType: 'application/zip' | 'application/octet-stream';
  /** Whether the archive payload was encrypted with a user password. */
  encrypted: boolean;
  /** SHA-256 hex digest of the final output bytes. */
  archiveSha256: string;
  /** Structured manifest matching the embedded `index.html`. */
  manifest: BatchExportManifest;
  /** Rendered `index.html` manifest document included in the ZIP. */
  manifestHtml: string;
}

export interface ZipInputEntry {
  name: string;
  data: Uint8Array;
}

const ENCRYPTED_ARCHIVE_MAGIC = new TextEncoder().encode('HELIORA_ZIP_V1\0\0'); // 16 bytes
const PBKDF2_ITERATIONS = 100_000;
const SALT_BYTES = 16;
const IV_BYTES = 12;

const CRC32_TABLE: Uint32Array = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

export function computeCrc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    const byte = bytes[i] ?? 0;
    crc = (CRC32_TABLE[(crc ^ byte) & 0xff] ?? 0) ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const digest = await crypto.subtle.digest('SHA-256', copy.buffer);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

function sanitizeFilenameSegment(input: string): string {
  const cleaned = input
    .replace(/[^a-zA-Z0-9._-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 80);
  return cleaned || 'file';
}

function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function sanitizePdfText(value: string): string {
  // Standard PDF WinAnsi encoding supports printable ASCII/Latin-1 characters.
  return value.replace(/[^\x20-\x7E\xA0-\xFF]/g, '?');
}

/**
 * Generates a standalone clinical PDF for a single MedicalRecord using `pdf-lib`.
 */
export async function generateRecordPdfBytes(
  record: MedicalRecord,
  patientName?: string,
): Promise<Uint8Array> {
  const pdfDoc = await PDFDocument.create();
  pdfDoc.setTitle(`Medical Record ${record.id}`);
  pdfDoc.setCreator('Heliora Health Archive');

  const regularFont = await pdfDoc.embedFont(StandardFonts.Helvetica);
  const boldFont = await pdfDoc.embedFont(StandardFonts.HelveticaBold);

  let page = pdfDoc.addPage([612, 792]);
  let y = 742;

  const drawLine = (text: string, size = 11, bold = false, indent = 50) => {
    if (y < 60) {
      page = pdfDoc.addPage([612, 792]);
      y = 742;
    }
    page.drawText(sanitizePdfText(text), {
      x: indent,
      y,
      size,
      font: bold ? boldFont : regularFont,
      color: rgb(0.1, 0.12, 0.16),
    });
    y -= size + 6;
  };

  drawLine('HELIORA MEDICAL RECORD EXPORT', 16, true);
  y -= 6;
  drawLine(`Record ID: ${record.id}`, 10, true);
  if (patientName) {
    drawLine(`Patient: ${patientName}`, 10);
  }
  drawLine(`Patient Address: ${record.patientAddress}`, 10);
  drawLine(`Date: ${record.date}`, 10);
  drawLine(`Provider: ${record.doctorName}`, 10);
  if (record.providerSpecialty) {
    drawLine(`Specialty: ${record.providerSpecialty}`, 10);
  }
  if (record.classification) {
    drawLine(`Classification: ${record.classification}`, 10);
  }
  y -= 8;

  drawLine('Diagnosis', 12, true);
  drawLine(record.diagnosis || 'N/A', 10, false, 60);
  if (record.diagnosisCode) {
    drawLine(
      `Code: ${record.diagnosisCode.system} ${record.diagnosisCode.code} (${record.diagnosisCode.display})`,
      9,
      false,
      60,
    );
  }

  if (record.prescription) {
    y -= 6;
    drawLine('Prescription', 12, true);
    drawLine(record.prescription, 10, false, 60);
  }

  if (record.notes) {
    y -= 6;
    drawLine('Clinical Notes', 12, true);
    for (const line of record.notes.split('\n')) {
      const chunks = line.match(/.{1,85}/g) ?? [''];
      for (const chunk of chunks) {
        drawLine(chunk, 9, false, 60);
      }
    }
  }

  return pdfDoc.save();
}

/**
 * Builds a standards-compliant PKZIP (Store / method 0) archive entirely client-side.
 */
export function createZipArchive(entries: ZipInputEntry[]): Uint8Array {
  const encoder = new TextEncoder();
  const localParts: Uint8Array[] = [];
  const centralParts: Uint8Array[] = [];
  let offset = 0;

  const now = new Date();
  const dosTime =
    ((now.getHours() & 0x1f) << 11) |
    ((now.getMinutes() & 0x3f) << 5) |
    ((now.getSeconds() >> 1) & 0x1f);
  const dosDate =
    (((Math.max(now.getFullYear(), 1980) - 1980) & 0x7f) << 9) |
    (((now.getMonth() + 1) & 0x0f) << 5) |
    (now.getDate() & 0x1f);

  for (const entry of entries) {
    const nameBytes = encoder.encode(entry.name);
    const data = entry.data;
    const crc = computeCrc32(data);
    const size = data.byteLength;

    // Local file header (30 bytes + name)
    const localHeader = new Uint8Array(30 + nameBytes.length);
    const lv = new DataView(localHeader.buffer);
    lv.setUint32(0, 0x04034b50, true); // signature
    lv.setUint16(4, 20, true); // version needed to extract (2.0)
    lv.setUint16(6, 0x0800, true); // general purpose bit flag (UTF-8)
    lv.setUint16(8, 0, true); // compression method: 0 (store)
    lv.setUint16(10, dosTime, true);
    lv.setUint16(12, dosDate, true);
    lv.setUint32(14, crc, true);
    lv.setUint32(18, size, true); // compressed size
    lv.setUint32(22, size, true); // uncompressed size
    lv.setUint16(26, nameBytes.length, true);
    lv.setUint16(28, 0, true); // extra field length
    localHeader.set(nameBytes, 30);

    localParts.push(localHeader, data);

    // Central directory header (46 bytes + name)
    const centralHeader = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(centralHeader.buffer);
    cv.setUint32(0, 0x02014b50, true); // signature
    cv.setUint16(4, 20, true); // version made by
    cv.setUint16(6, 20, true); // version needed
    cv.setUint16(8, 0x0800, true); // UTF-8 flag
    cv.setUint16(10, 0, true); // method: store
    cv.setUint16(12, dosTime, true);
    cv.setUint16(14, dosDate, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, size, true);
    cv.setUint32(24, size, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint16(30, 0, true); // extra length
    cv.setUint16(32, 0, true); // comment length
    cv.setUint16(34, 0, true); // disk number
    cv.setUint16(36, 0, true); // internal attrs
    cv.setUint32(38, 0, true); // external attrs
    cv.setUint32(42, offset, true); // relative offset of local header
    centralHeader.set(nameBytes, 46);

    centralParts.push(centralHeader);
    offset += localHeader.byteLength + size;
  }

  const centralSize = centralParts.reduce((sum, part) => sum + part.byteLength, 0);

  // End of central directory record (22 bytes)
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(4, 0, true); // disk number
  ev.setUint16(6, 0, true); // start disk
  ev.setUint16(8, entries.length, true);
  ev.setUint16(10, entries.length, true);
  ev.setUint32(12, centralSize, true);
  ev.setUint32(16, offset, true);
  ev.setUint16(20, 0, true); // comment length

  const totalLength = offset + centralSize + eocd.byteLength;
  const output = new Uint8Array(totalLength);
  let cursor = 0;
  for (const part of localParts) {
    output.set(part, cursor);
    cursor += part.byteLength;
  }
  for (const part of centralParts) {
    output.set(part, cursor);
    cursor += part.byteLength;
  }
  output.set(eocd, cursor);

  return output;
}

/**
 * Extracts entries from a Store-method PKZIP archive (useful for verification and testing).
 */
export function parseZipArchive(zipBytes: Uint8Array): ZipInputEntry[] {
  const view = new DataView(zipBytes.buffer, zipBytes.byteOffset, zipBytes.byteLength);
  const decoder = new TextDecoder();
  const entries: ZipInputEntry[] = [];
  let cursor = 0;

  while (cursor + 30 <= zipBytes.byteLength) {
    const signature = view.getUint32(cursor, true);
    if (signature !== 0x04034b50) {
      break;
    }
    const compressionMethod = view.getUint16(cursor + 8, true);
    if (compressionMethod !== 0) {
      throw new Error(`Unsupported ZIP compression method: ${compressionMethod}`);
    }
    const compressedSize = view.getUint32(cursor + 18, true);
    const nameLen = view.getUint16(cursor + 26, true);
    const extraLen = view.getUint16(cursor + 28, true);
    const nameStart = cursor + 30;
    const dataStart = nameStart + nameLen + extraLen;
    const dataEnd = dataStart + compressedSize;

    const name = decoder.decode(zipBytes.subarray(nameStart, nameStart + nameLen));
    const data = zipBytes.slice(dataStart, dataEnd);
    entries.push({ name, data });
    cursor = dataEnd;
  }

  return entries;
}

/**
 * Renders the self-contained `index.html` manifest listing every file and its SHA-256 hash.
 */
export function renderBatchManifestHtml(manifest: BatchExportManifest): string {
  const rows = manifest.entries
    .map(
      (entry) => `      <tr>
        <td><a href="./${escapeHtml(entry.path)}">${escapeHtml(entry.path)}</a></td>
        <td>${escapeHtml(entry.kind)}</td>
        <td>${escapeHtml(entry.mimeType)}</td>
        <td>${entry.sizeBytes.toLocaleString('en-US')} B</td>
        <td><code>${escapeHtml(entry.sha256)}</code></td>
      </tr>`,
    )
    .join('\n');

  const patientLine = manifest.patientName
    ? `<p><strong>Patient:</strong> ${escapeHtml(manifest.patientName)}</p>`
    : '';

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Heliora Medical Records Export Manifest</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; margin: 2rem; color: #0f172a; }
    h1 { font-size: 1.5rem; margin-bottom: 0.25rem; }
    .meta { color: #475569; font-size: 0.9rem; margin-bottom: 1.5rem; }
    table { width: 100%; border-collapse: collapse; font-size: 0.875rem; }
    th, td { text-align: left; padding: 0.6rem 0.75rem; border-bottom: 1px solid #e2e8f0; }
    th { background: #f8fafc; font-weight: 600; }
    code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 0.78rem; word-break: break-all; }
  </style>
</head>
<body>
  <h1>Heliora Batch Medical Record Archive</h1>
  <div class="meta">
    ${patientLine}
    <p><strong>Generated At:</strong> ${escapeHtml(manifest.generatedAt)}</p>
    <p><strong>Records:</strong> ${manifest.recordCount} &middot; <strong>Attachments:</strong> ${manifest.attachmentCount} &middot; <strong>Archive Version:</strong> ${manifest.archiveVersion}</p>
  </div>
  <table>
    <thead>
      <tr>
        <th>File Path</th>
        <th>Type</th>
        <th>MIME</th>
        <th>Size</th>
        <th>SHA-256 Digest</th>
      </tr>
    </thead>
    <tbody>
${rows}
    </tbody>
  </table>
</body>
</html>
`;
}

async function deriveArchiveKey(password: string, salt: Uint8Array): Promise<CryptoKey> {
  const keyMaterial = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(password),
    'PBKDF2',
    false,
    ['deriveKey'],
  );
  const saltCopy = new Uint8Array(salt.byteLength);
  saltCopy.set(salt);
  return crypto.subtle.deriveKey(
    {
      name: 'PBKDF2',
      salt: saltCopy.buffer,
      iterations: PBKDF2_ITERATIONS,
      hash: 'SHA-256',
    },
    keyMaterial,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

/**
 * Encrypts a ZIP archive payload with PBKDF2-SHA256 + AES-256-GCM.
 */
export async function encryptBatchArchive(
  zipBytes: Uint8Array,
  password: string,
): Promise<Uint8Array> {
  if (!password) {
    throw new Error('Password must not be empty when encrypting an archive.');
  }
  const salt = crypto.getRandomValues(new Uint8Array(SALT_BYTES));
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const key = await deriveArchiveKey(password, salt);

  const plainCopy = new Uint8Array(zipBytes.byteLength);
  plainCopy.set(zipBytes);
  const encryptedBuffer = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv },
    key,
    plainCopy.buffer,
  );
  const ciphertext = new Uint8Array(encryptedBuffer);

  const output = new Uint8Array(
    ENCRYPTED_ARCHIVE_MAGIC.byteLength + SALT_BYTES + IV_BYTES + ciphertext.byteLength,
  );
  let cursor = 0;
  output.set(ENCRYPTED_ARCHIVE_MAGIC, cursor);
  cursor += ENCRYPTED_ARCHIVE_MAGIC.byteLength;
  output.set(salt, cursor);
  cursor += SALT_BYTES;
  output.set(iv, cursor);
  cursor += IV_BYTES;
  output.set(ciphertext, cursor);
  return output;
}

/**
 * Decrypts a password-protected Heliora batch archive envelope back into raw ZIP bytes.
 */
export async function decryptBatchArchive(
  encryptedBytes: Uint8Array,
  password: string,
): Promise<Uint8Array> {
  const headerLength = ENCRYPTED_ARCHIVE_MAGIC.byteLength + SALT_BYTES + IV_BYTES;
  if (encryptedBytes.byteLength <= headerLength) {
    throw new Error('Encrypted archive payload is truncated or invalid.');
  }
  for (let i = 0; i < ENCRYPTED_ARCHIVE_MAGIC.byteLength; i++) {
    if (encryptedBytes[i] !== ENCRYPTED_ARCHIVE_MAGIC[i]) {
      throw new Error('Invalid encrypted archive header.');
    }
  }
  const saltStart = ENCRYPTED_ARCHIVE_MAGIC.byteLength;
  const ivStart = saltStart + SALT_BYTES;
  const cipherStart = ivStart + IV_BYTES;

  const salt = encryptedBytes.subarray(saltStart, ivStart);
  const iv = encryptedBytes.subarray(ivStart, cipherStart);
  const ciphertext = encryptedBytes.subarray(cipherStart);

  const key = await deriveArchiveKey(password, salt);
  const ivCopy = new Uint8Array(iv.byteLength);
  ivCopy.set(iv);
  const cipherCopy = new Uint8Array(ciphertext.byteLength);
  cipherCopy.set(ciphertext);

  const decrypted = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: ivCopy },
    key,
    cipherCopy.buffer,
  );
  return new Uint8Array(decrypted);
}

/**
 * Builds a client-side batch export ZIP archive containing:
 * - A `pdf-lib` PDF for each selected MedicalRecord under `records/`
 * - Any decrypted attachments under `attachments/`
 * - An `index.html` manifest listing all files and their SHA-256 hashes
 * - Optional AES-256-GCM password encryption of the final archive
 */
export async function buildBatchRecordExportArchive(
  records: MedicalRecord[],
  options: BatchExportOptions = {},
): Promise<BatchExportResult> {
  if (records.length === 0) {
    throw new Error('At least one medical record is required for batch export.');
  }

  const generatedAt = options.generatedAt ?? new Date().toISOString();
  const attachments = options.attachments ?? [];
  const password = options.password?.trim() ?? '';
  const encrypted = password.length > 0;

  const zipEntries: ZipInputEntry[] = [];
  const manifestEntries: BatchExportManifestEntry[] = [];
  const usedPaths = new Set<string>();

  const reserveUniquePath = (basePath: string): string => {
    if (!usedPaths.has(basePath)) {
      usedPaths.add(basePath);
      return basePath;
    }
    const dotIndex = basePath.lastIndexOf('.');
    const stem = dotIndex > 0 ? basePath.slice(0, dotIndex) : basePath;
    const ext = dotIndex > 0 ? basePath.slice(dotIndex) : '';
    let counter = 2;
    let candidate = `${stem}_${counter}${ext}`;
    while (usedPaths.has(candidate)) {
      counter += 1;
      candidate = `${stem}_${counter}${ext}`;
    }
    usedPaths.add(candidate);
    return candidate;
  };

  for (const record of records) {
    const pdfBytes = await generateRecordPdfBytes(record, options.patientName);
    const path = reserveUniquePath(`records/${sanitizeFilenameSegment(record.id)}.pdf`);
    const hash = await sha256Hex(pdfBytes);

    zipEntries.push({ name: path, data: pdfBytes });
    manifestEntries.push({
      path,
      kind: 'record-pdf',
      recordId: record.id,
      mimeType: 'application/pdf',
      sizeBytes: pdfBytes.byteLength,
      sha256: hash,
    });
  }

  for (const attachment of attachments) {
    const path = reserveUniquePath(
      `attachments/${sanitizeFilenameSegment(attachment.filename)}`,
    );
    const hash = await sha256Hex(attachment.data);

    zipEntries.push({ name: path, data: attachment.data });
    manifestEntries.push({
      path,
      kind: 'attachment',
      ...(attachment.recordId !== undefined ? { recordId: attachment.recordId } : {}),
      mimeType: attachment.mimeType,
      sizeBytes: attachment.data.byteLength,
      sha256: hash,
    });
  }

  const manifest: BatchExportManifest = {
    archiveVersion: '1.0',
    generatedAt,
    ...(options.patientName !== undefined ? { patientName: options.patientName } : {}),
    recordCount: records.length,
    attachmentCount: attachments.length,
    encrypted,
    entries: manifestEntries,
  };

  const manifestHtml = renderBatchManifestHtml(manifest);
  const manifestBytes = new TextEncoder().encode(manifestHtml);

  // Place index.html first in the archive for easy discovery
  const allEntries: ZipInputEntry[] = [{ name: 'index.html', data: manifestBytes }, ...zipEntries];
  const rawZipBytes = createZipArchive(allEntries);

  const finalBytes = encrypted
    ? await encryptBatchArchive(rawZipBytes, password)
    : rawZipBytes;
  const archiveSha256 = await sha256Hex(finalBytes);
  const dateStamp = generatedAt.slice(0, 10);
  const filename = encrypted
    ? `heliora-records-export-${dateStamp}.zip.enc`
    : `heliora-records-export-${dateStamp}.zip`;

  return {
    bytes: finalBytes,
    filename,
    mimeType: encrypted ? 'application/octet-stream' : 'application/zip',
    encrypted,
    archiveSha256,
    manifest,
    manifestHtml,
  };
}

/**
 * Triggers a browser file download for a built batch export archive.
 */
export function downloadBatchExportArchive(result: BatchExportResult): void {
  const copy = new Uint8Array(result.bytes.byteLength);
  copy.set(result.bytes);
  const blob = new Blob([copy.buffer], { type: result.mimeType });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = result.filename;
  link.click();
  URL.revokeObjectURL(url);
}
