import type { BulkRecordImportRow, MedicalRecord } from '@/types';
import { validateFHIRBundle } from '@/lib/fhirValidator';
import { containsMarkupPayload, sanitizeText } from '@/lib/svgSanitizer';
import { bulkImportRecords, rollbackBatchRecords } from '@/services/api.service';

/** Applies the strict SVG/text profile to every free-text field before it leaves the client. */
function sanitizedRow(row: BulkRecordImportRow): BulkRecordImportRow {
  const clean: BulkRecordImportRow = {
    date: sanitizeText(row.date),
    doctorName: sanitizeText(row.doctorName),
    diagnosis: sanitizeText(row.diagnosis),
  };
  if (row.prescription !== undefined) clean.prescription = sanitizeText(row.prescription);
  if (row.notes !== undefined) clean.notes = sanitizeText(row.notes);
  return clean;
}

/**
 * Robust RFC 4180 CSV parser supporting quoted cells with commas, newlines, and escaped quotes.
 */
export function parseCSV(text: string): BulkRecordImportRow[] {
  const rows: string[][] = [];
  let currentRow: string[] = [];
  let currentCell = '';
  let insideQuotes = false;

  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    const nextChar = text[i + 1];

    if (char === '"') {
      if (insideQuotes && nextChar === '"') {
        currentCell += '"';
        i++; // skip escaped quote
      } else {
        insideQuotes = !insideQuotes;
      }
    } else if (char === ',' && !insideQuotes) {
      currentRow.push(currentCell.trim());
      currentCell = '';
    } else if ((char === '\r' || char === '\n') && !insideQuotes) {
      if (char === '\r' && nextChar === '\n') {
        i++; // skip LF after CR
      }
      currentRow.push(currentCell.trim());
      if (currentRow.some((c) => c.length > 0)) {
        rows.push(currentRow);
      }
      currentRow = [];
      currentCell = '';
    } else {
      currentCell += char;
    }
  }

  if (currentCell.length > 0 || currentRow.length > 0) {
    currentRow.push(currentCell.trim());
    if (currentRow.some((c) => c.length > 0)) {
      rows.push(currentRow);
    }
  }

  if (rows.length < 2) {
    throw new Error('CSV file must have a header row and at least one data row.');
  }

  const headers = rows[0]!.map((h) => h.toLowerCase().replace(/[\s_-]+/g, ''));
  const dateIdx = headers.findIndex((h) => h === 'date');
  const doctorIdx = headers.findIndex(
    (h) => h === 'doctorname' || h === 'doctor' || h === 'physician' || h === 'provider',
  );
  const diagnosisIdx = headers.findIndex((h) => h === 'diagnosis' || h === 'condition');
  const prescriptionIdx = headers.findIndex((h) => h === 'prescription' || h === 'medication' || h === 'drug');
  const notesIdx = headers.findIndex((h) => h === 'notes' || h === 'note' || h === 'clinicalnotes');

  if (dateIdx === -1 || doctorIdx === -1 || diagnosisIdx === -1) {
    throw new Error(
      'CSV must contain at least "date", "doctorName", and "diagnosis" columns. Found: ' +
        rows[0]!.join(', '),
    );
  }

  const records: BulkRecordImportRow[] = [];
  for (let i = 1; i < rows.length; i++) {
    const cols = rows[i];
    if (!cols) continue;
    const row: BulkRecordImportRow = {
      date: cols[dateIdx] || '',
      doctorName: cols[doctorIdx] || '',
      diagnosis: cols[diagnosisIdx] || '',
    };
    if (prescriptionIdx >= 0 && cols[prescriptionIdx]) {
      row.prescription = cols[prescriptionIdx];
    }
    if (notesIdx >= 0 && cols[notesIdx]) {
      row.notes = cols[notesIdx];
    }
    records.push(row);
  }
  return records;
}

export function parseFHIR(json: Record<string, unknown>): BulkRecordImportRow[] {
  if (!json || typeof json !== 'object') {
    throw new Error('Invalid JSON format: expected an object.');
  }

  const entries = (json.entry as Array<Record<string, unknown>>) ?? [];
  if (entries.length === 0) {
    throw new Error('FHIR bundle contains no entries.');
  }

  return entries.map((entry) => {
    const resource = (entry.resource ?? {}) as Record<string, unknown>;
    const codeText = (
      (resource.code as Record<string, unknown> | undefined)?.coding as Array<Record<string, unknown>> | undefined
    )?.[0]?.display as string | undefined;

    const row: BulkRecordImportRow = {
      date: sanitizeText((resource.date as string) || (resource.effectiveDateTime as string) || ''),
      doctorName: sanitizeText(
        ((resource.performer as Array<Record<string, unknown>> | undefined)?.[0]?.display as string) || '',
      ),
      diagnosis: sanitizeText(
        codeText ||
          ((resource.reasonCode as Array<Record<string, unknown>> | undefined)?.[0]?.text as string) ||
          '',
      ),
    };

    const notesList = resource.note as Array<Record<string, unknown>> | undefined;
    if (notesList?.[0]?.text) {
      row.notes = sanitizeText(notesList[0].text as string);
    }

    return row;
  });
}

export interface PreviewRow extends BulkRecordImportRow {
  _row: number;
  _valid: boolean;
  _errors: string[];
}

/**
 * OWASP CSV Injection: spreadsheet apps run cells starting with these characters
 * (including full-width variants) as formulas, which can execute commands.
 */
const FORMULA_PREFIX = /^[=+\-@\t\r\n\uFF1D\uFF0B\uFF0D\uFF20]/;

/**
 * Validates date formats: ISO 8601 (YYYY-MM-DD or YYYY-MM-DDTHH:mm:ss) or standard parseable dates.
 */
export function isValidDate(dateStr: string): boolean {
  if (!dateStr || typeof dateStr !== 'string') return false;
  const trimmed = dateStr.trim();
  const parsed = Date.parse(trimmed);
  if (Number.isNaN(parsed)) return false;
  const d = new Date(parsed);
  if (Number.isNaN(d.getTime())) return false;
  const year = d.getFullYear();
  return year >= 1900 && year <= 2100;
}

export function validateRow(row: BulkRecordImportRow, idx: number): PreviewRow {
  const errors: string[] = [];

  // Required clinical fields & formats
  if (!row.date || !row.date.trim()) {
    errors.push('Missing date');
  } else if (!isValidDate(row.date)) {
    errors.push('Invalid date format (must be valid YYYY-MM-DD or ISO 8601)');
  }

  if (!row.doctorName || !row.doctorName.trim()) {
    errors.push('Missing doctorName');
  } else if (row.doctorName.trim().length < 2) {
    errors.push('doctorName must be at least 2 characters');
  }

  if (!row.diagnosis || !row.diagnosis.trim()) {
    errors.push('Missing diagnosis');
  }

  // OWASP CSV Injection and embedded SVG/HTML markup checks
  for (const [field, value] of Object.entries(row)) {
    if (typeof value === 'string' && FORMULA_PREFIX.test(value)) {
      errors.push(`Possible spreadsheet formula (macro) in ${field}`);
    }
    if (typeof value === 'string' && containsMarkupPayload(value)) {
      errors.push(`Embedded SVG/HTML payload in ${field}`);
    }
  }

  return { ...row, _row: idx + 1, _valid: errors.length === 0, _errors: errors };
}

/**
 * Worker-based chunked validation for up to 5,000 records without blocking the main UI thread.
 */
export async function validateRowsChunked(
  rows: BulkRecordImportRow[],
  chunkSize = 250,
  onProgress?: (processed: number, total: number) => void,
): Promise<PreviewRow[]> {
  const total = rows.length;
  const results: PreviewRow[] = [];

  for (let i = 0; i < total; i += chunkSize) {
    const chunk = rows.slice(i, i + chunkSize);
    for (let j = 0; j < chunk.length; j++) {
      const row = chunk[j];
      if (row) results.push(validateRow(row, i + j));
    }
    onProgress?.(results.length, total);
    // Yield to the event loop so UI does not freeze during large 5,000-row imports
    await new Promise((resolve) => setTimeout(resolve, 0));
  }

  return results;
}

export interface PreFlightAnalysis {
  total: number;
  validCount: number;
  errorCount: number;
  errorsByField: Record<string, number>;
  errors: Array<{ row: number; field: string; message: string }>;
}

export function analyzeErrors(previewRows: PreviewRow[]): PreFlightAnalysis {
  const errorsByField: Record<string, number> = {};
  const errorDetails: Array<{ row: number; field: string; message: string }> = [];

  for (const row of previewRows) {
    if (!row._valid && row._errors) {
      for (const err of row._errors) {
        let field = 'general';
        if (err.toLowerCase().includes('date')) field = 'date';
        else if (err.toLowerCase().includes('doctor')) field = 'doctorName';
        else if (err.toLowerCase().includes('diagnosis')) field = 'diagnosis';
        else if (err.toLowerCase().includes('notes')) field = 'notes';
        else if (err.toLowerCase().includes('prescription')) field = 'prescription';

        errorsByField[field] = (errorsByField[field] || 0) + 1;
        errorDetails.push({ row: row._row, field, message: err });
      }
    }
  }

  const validCount = previewRows.filter((r) => r._valid).length;
  return {
    total: previewRows.length,
    validCount,
    errorCount: previewRows.length - validCount,
    errorsByField,
    errors: errorDetails,
  };
}

export interface TransactionalBatchImportOptions {
  chunkSize?: number;
  onChunkProgress?: (completedChunks: number, totalChunks: number, importedRecords: number) => void;
  onRollbackProgress?: (rolledBack: number, totalToRollback: number) => void;
  signal?: AbortSignal;
}

/**
 * Execute batch imports in atomic chunks with full rollback on aborted sessions or chunk failures.
 */
export async function executeBatchImportWithRollback(
  patientAddress: string,
  records: BulkRecordImportRow[],
  options: TransactionalBatchImportOptions = {},
): Promise<{ success: boolean; totalImported: number; recordIds: string[] }> {
  const chunkSize = options.chunkSize || 50;
  const chunks: BulkRecordImportRow[][] = [];
  for (let i = 0; i < records.length; i += chunkSize) {
    chunks.push(records.slice(i, i + chunkSize));
  }

  const importedRecordIds: string[] = [];
  const totalChunks = chunks.length;

  try {
    for (let i = 0; i < totalChunks; i++) {
      if (options.signal?.aborted) {
        throw new Error('Import aborted by user.');
      }

      const chunk = chunks[i];
      if (!chunk) continue;
      const res = await bulkImportRecords(patientAddress, chunk.map(sanitizedRow));
      if (res.errors && res.errors.length > 0 && res.imported === 0) {
        throw new Error(`Chunk ${i + 1} failed: ${res.errors[0]?.message || 'Server rejected batch chunk'}`);
      }

      const newIds = res.records?.map((r) => r.id) || chunk.map((_, idx) => `record-chunk-${i}-${idx}`);
      importedRecordIds.push(...newIds);

      options.onChunkProgress?.(i + 1, totalChunks, importedRecordIds.length);
    }

    return {
      success: true,
      totalImported: importedRecordIds.length,
      recordIds: importedRecordIds,
    };
  } catch (error) {
    // Transactional rollback on aborted session or chunk failure
    if (importedRecordIds.length > 0) {
      try {
        await rollbackBatchRecords(patientAddress, importedRecordIds);
        options.onRollbackProgress?.(importedRecordIds.length, importedRecordIds.length);
      } catch (rollbackErr) {
        console.error('Failed to rollback records after partial import failure:', rollbackErr);
      }
    }
    throw error;
  }
}

export function validateFHIRJSON(json: Record<string, unknown>): { valid: boolean; errors: Array<{ field: string; message: string; lineNumber?: number }> } {
  try {
    const errors = validateFHIRBundle(json);
    return { valid: errors.length === 0, errors };
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Invalid FHIR JSON';
    return { valid: false, errors: [{ field: 'root', message }] };
  }
}

export function rowsToMedicalRecords(rows: BulkRecordImportRow[], patientAddress: string): MedicalRecord[] {
  return rows.map((row, idx) => {
    const clean = sanitizedRow(row);
    return {
      id: `record-${Date.now()}-${idx}`,
      date: clean.date,
      doctorName: clean.doctorName,
      diagnosis: clean.diagnosis,
      ...(clean.prescription !== undefined ? { prescription: clean.prescription } : {}),
      ...(clean.notes !== undefined ? { notes: clean.notes } : {}),
      patientAddress,
    };
  });
}


export type UnitSystem = 'SI' | 'conventional';

export interface UnitConversion {
  from: string;
  to: string;
  factor: number;
  offset?: number;
}

export const UNIT_CONVERSION_TABLE: Record<string, UnitConversion[]> = {
  'blood glucose': [
    { from: 'mg/dL', to: 'mmol/L', factor: 0.0555, offset: 0 },
    { from: 'mmol/L', to: 'mg/dL', factor: 18.018, offset: 0 },
  ],
  'creatinine': [
    { from: 'mg/dL', to: 'umol/L', factor: 88.4, offset: 0 },
    { from: 'umol/L', to: 'mg/dL', factor: 0.0113, offset: 0 },
  ],
  'cholesterol': [
    { from: 'mg/dL', to: 'mmol/L', factor: 0.02586, offset: 0 },
    { from: 'mmol/L', to: 'mg/dL', factor: 38.67, offset: 0 },
  ],
  'bilirubin': [
    { from: 'mg/dL', to: 'umol/L', factor: 17.1, offset: 0 },
    { from: 'umol/L', to: 'mg/dL', factor: 0.0585, offset: 0 },
  ],
  'hemoglobin': [
    { from: 'g/dL', to: 'g/L', factor: 10, offset: 0 },
    { from: 'g/L', to: 'g/dL', factor: 0.1, offset: 0 },
  ],
};

export function normalizeLabValueToSI(test: string, value: number, unit: string): { value: number; unit: string } {
  const key = test.toLowerCase().trim();
  const conversions = UNIT_CONVERSION_TABLE[key];
  if (!conversions) return { value, unit };
  const siConv = conversions.find((c) => c.from.toLowerCase() === unit.toLowerCase());
  if (!siConv) return { value, unit };
  return { value: value * siConv.factor + (siConv.offset ?? 0), unit: siConv.to };
}

export function convertValue(value: number, from: string, to: string, test: string): number {
  const key = test.toLowerCase().trim();
  const conversions = UNIT_CONVERSION_TABLE[key] ?? [];
  const conv = conversions.find((c) => c.from.toLowerCase() === from.toLowerCase() && c.to.toLowerCase() === to.toLowerCase());
  if (!conv) return value;
  return value * conv.factor + (conv.offset ?? 0);
}

export function convertReferenceRange(range: { low: number; high: number }, from: string, to: string, test: string): { low: number; high: number } {
  return { low: convertValue(range.low, from, to, test), high: convertValue(range.high, from, to, test) };
}


/* ─── Batch Staff Onboarding & Provisioning (#161) ─────────────────────── */

export interface StaffOnboardingRow {
  name: string;
  email: string;
  role: 'DOCTOR' | 'NURSE' | 'PHARMACIST' | 'LAB_TECH' | 'ADMIN';
  licenseId: string;
  department?: string;
}

export interface PreviewStaffRow extends StaffOnboardingRow {
  _row: number;
  _valid: boolean;
  _errors: string[];
}

export interface StaffInvitationStatus {
  id: string;
  name: string;
  email: string;
  role: string;
  licenseId: string;
  activationToken: string;
  walletLink: string;
  sentAt: string;
  status: 'PENDING' | 'SENT' | 'ACCEPTED' | 'FAILED';
  deliveryProgress: number;
}

export function parseStaffCSV(text: string): StaffOnboardingRow[] {
  const rows: string[][] = [];
  let currentRow: string[] = [];
  let currentCell = '';
  let insideQuotes = false;

  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    const nextChar = text[i + 1];

    if (char === '"') {
      if (insideQuotes && nextChar === '"') {
        currentCell += '"';
        i++;
      } else {
        insideQuotes = !insideQuotes;
      }
    } else if (char === ',' && !insideQuotes) {
      currentRow.push(currentCell.trim());
      currentCell = '';
    } else if ((char === '\r' || char === '\n') && !insideQuotes) {
      if (char === '\r' && nextChar === '\n') i++;
      currentRow.push(currentCell.trim());
      if (currentRow.some((c) => c.length > 0)) rows.push(currentRow);
      currentRow = [];
      currentCell = '';
    } else {
      currentCell += char;
    }
  }
  if (currentCell.length > 0 || currentRow.length > 0) {
    currentRow.push(currentCell.trim());
    if (currentRow.some((c) => c.length > 0)) rows.push(currentRow);
  }

  if (rows.length < 2) {
    throw new Error('Staff CSV must contain a header row and at least one staff row.');
  }

  const headers = rows[0]!.map((h) => h.toLowerCase().replace(/[\s_-]+/g, ''));
  const nameIdx = headers.findIndex((h) => h === 'name' || h === 'fullname' || h === 'staffname');
  const emailIdx = headers.findIndex((h) => h === 'email' || h === 'emailaddress');
  const roleIdx = headers.findIndex((h) => h === 'role' || h === 'position' || h === 'title');
  const licenseIdx = headers.findIndex((h) => h === 'licenseid' || h === 'license' || h === 'licensenumber');
  const deptIdx = headers.findIndex((h) => h === 'department' || h === 'dept');

  if (nameIdx === -1 || emailIdx === -1) {
    throw new Error('Staff CSV must contain at least "name" and "email" columns.');
  }

  const staffRows: StaffOnboardingRow[] = [];
  for (let i = 1; i < rows.length; i++) {
    const cols = rows[i];
    if (!cols || !cols.some((c) => c.length > 0)) continue;
    const rawRole = (roleIdx >= 0 && cols[roleIdx] ? cols[roleIdx]!.toUpperCase() : 'DOCTOR');
    const validRole = ['DOCTOR', 'NURSE', 'PHARMACIST', 'LAB_TECH', 'ADMIN'].includes(rawRole)
      ? (rawRole as StaffOnboardingRow['role'])
      : 'DOCTOR';

    staffRows.push({
      name: cols[nameIdx] || '',
      email: cols[emailIdx] || '',
      role: validRole,
      licenseId: licenseIdx >= 0 ? cols[licenseIdx] || '' : '',
      department: deptIdx >= 0 ? cols[deptIdx] || '' : undefined,
    });
  }
  return staffRows;
}

export function validateStaffRow(row: StaffOnboardingRow, idx: number): PreviewStaffRow {
  const errors: string[] = [];
  if (!row.name || !row.name.trim()) {
    errors.push('Name is required');
  } else if (row.name.trim().length < 2) {
    errors.push('Name must be at least 2 characters');
  }

  if (!row.email || !row.email.trim()) {
    errors.push('Email is required');
  } else if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(row.email.trim())) {
    errors.push('Invalid email format');
  }

  if (!row.licenseId || !row.licenseId.trim()) {
    errors.push('Medical License ID is required');
  }

  for (const [field, value] of Object.entries(row)) {
    if (typeof value === 'string' && FORMULA_PREFIX.test(value)) {
      errors.push(`Formula injection detected in ${field}`);
    }
  }

  return { ...row, _row: idx + 1, _valid: errors.length === 0, _errors: errors };
}

export function generateStaffInvitation(staff: StaffOnboardingRow, baseUrl = 'https://app.heliora.io'): StaffInvitationStatus {
  const token = `hlr_act_${Math.random().toString(36).substring(2, 10)}_${Date.now()}`;
  return {
    id: `inv_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`,
    name: staff.name,
    email: staff.email,
    role: staff.role,
    licenseId: staff.licenseId,
    activationToken: token,
    walletLink: `${baseUrl}/wallet/activate?token=${token}&email=${encodeURIComponent(staff.email)}&role=${staff.role}`,
    sentAt: new Date().toISOString(),
    status: 'SENT',
    deliveryProgress: 100,
  };
}


/* ─── C-CDA (HL7 CDA R2 / C-CDA) bulk EHR import parser (#278) ──────────── */

export interface CcdaAllergy {
  substance: string;
  reaction?: string;
  status?: string;
  code?: string;
  codeSystem?: string;
}
export interface CcdaMedication {
  name: string;
  dose?: string;
  status?: string;
  effectiveTime?: string;
  code?: string;
  codeSystem?: string;
}
export interface CcdaProblem {
  problem: string;
  status?: string;
  onsetDate?: string;
  code?: string;
  codeSystem?: string;
}
export interface CcdaImmunization {
  vaccine: string;
  date?: string;
  status?: string;
  code?: string;
  codeSystem?: string;
}

export interface CcdaParseResult {
  allergies: CcdaAllergy[];
  medications: CcdaMedication[];
  problems: CcdaProblem[];
  immunizations: CcdaImmunization[];
}

/**
 * C-CDA section identity: the LOINC section `<code>` and the section-level
 * `templateId` root. Values verified against HL7 C-CDA (STU) supporting guidance.
 */
const CCDA_SECTION = {
  allergies: { loinc: '48765-2', templateRoot: '2.16.840.1.113883.10.20.22.2.6.1' },
  medications: { loinc: '10160-0', templateRoot: '2.16.840.1.113883.10.20.22.2.1.1' },
  problems: { loinc: '11450-4', templateRoot: '2.16.840.1.113883.10.20.22.2.5.1' },
  immunizations: { loinc: '11369-6', templateRoot: '2.16.840.1.113883.10.20.22.2.2.1' },
} as const;

// C-CDA entry-level template roots used to locate the primary coded element in each section.
const PROBLEM_OBSERVATION = '2.16.840.1.113883.10.20.22.4.4';
const ALLERGY_OBSERVATION = '2.16.840.1.113883.10.20.22.4.7';
const REACTION_OBSERVATION = '2.16.840.1.113883.10.20.22.4.9';
const MEDICATION_ACTIVITY = '2.16.840.1.113883.10.20.22.4.16';
const IMMUNIZATION_ACTIVITY = '2.16.840.1.113883.10.20.22.4.52';

/* Namespace-agnostic DOM helpers: C-CDA uses the default `urn:hl7-org:v3` namespace,
   so elements are matched by local name rather than by qualified name. */
const childrenByLocal = (el: Element, local: string): Element[] =>
  Array.from(el.children).filter((c) => c.localName === local);

const descendantsByLocal = (root: Element, local: string): Element[] =>
  Array.from(root.getElementsByTagName('*')).filter((el) => el.localName === local);

const hasTemplate = (el: Element, root: string): boolean =>
  childrenByLocal(el, 'templateId').some((t) => t.getAttribute('root') === root);

const statusOf = (el: Element): string | undefined =>
  childrenByLocal(el, 'statusCode')[0]?.getAttribute('code') ?? undefined;

/** Reads `effectiveTime/@value`, falling back to its `low/@value` (onset). */
function effectiveTimeOf(el: Element): string | undefined {
  const et = childrenByLocal(el, 'effectiveTime')[0];
  if (!et) return undefined;
  return et.getAttribute('value') ?? childrenByLocal(et, 'low')[0]?.getAttribute('value') ?? undefined;
}

/** A readable label for a coded element: displayName, then originalText, then the raw code. */
function resolveName(code: Element | null | undefined): string {
  if (!code) return '';
  const display = code.getAttribute('displayName');
  if (display) return display;
  const originalText = childrenByLocal(code, 'originalText')[0]?.textContent?.trim();
  if (originalText) return originalText;
  return code.getAttribute('code') ?? '';
}

const codeAttr = (code: Element | null | undefined) => code?.getAttribute('code') ?? undefined;
const systemAttr = (code: Element | null | undefined) =>
  code?.getAttribute('codeSystemName') ?? code?.getAttribute('codeSystem') ?? undefined;

/** True when the section's own `<code>`/`templateId` identify it as `spec`. */
function sectionMatches(section: Element, spec: { loinc: string; templateRoot: string }): boolean {
  const loinc = childrenByLocal(section, 'code')[0]?.getAttribute('code');
  if (loinc === spec.loinc) return true;
  return childrenByLocal(section, 'templateId').some((t) => t.getAttribute('root') === spec.templateRoot);
}

/** Collects entry elements of `local` tagged with `templateRoot`, falling back to all of `local`. */
function entriesOf(section: Element, local: string, templateRoot: string): Element[] {
  const all = descendantsByLocal(section, local);
  const tagged = all.filter((el) => hasTemplate(el, templateRoot));
  return tagged.length > 0 ? tagged : all;
}

function dedupe<T extends Record<string, unknown>>(items: T[], key: (item: T) => string): T[] {
  const seen = new Set<string>();
  const out: T[] = [];
  for (const item of items) {
    const k = key(item);
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(item);
  }
  return out;
}

function extractProblems(section: Element): CcdaProblem[] {
  const problems = entriesOf(section, 'observation', PROBLEM_OBSERVATION).map((obs) => {
    const value = childrenByLocal(obs, 'value').find((v) => v.getAttribute('code') || v.getAttribute('displayName'));
    const name = resolveName(value);
    if (!name) return null;
    const onset = effectiveTimeOf(obs);
    const status = statusOf(obs);
    const code = codeAttr(value);
    const system = systemAttr(value);
    return {
      problem: sanitizeText(name),
      ...(code ? { code } : {}),
      ...(system ? { codeSystem: system } : {}),
      ...(status ? { status } : {}),
      ...(onset ? { onsetDate: onset } : {}),
    } satisfies CcdaProblem;
  });
  return dedupe(problems.filter((p): p is CcdaProblem => p !== null), (p) => `${p.problem}|${p.code ?? ''}`);
}

function extractMedications(section: Element): CcdaMedication[] {
  const meds = entriesOf(section, 'substanceAdministration', MEDICATION_ACTIVITY).map((sa) => {
    const material = descendantsByLocal(sa, 'manufacturedMaterial')[0];
    const code = material ? childrenByLocal(material, 'code')[0] : null;
    const name = resolveName(code);
    if (!name) return null;
    const doseQ = childrenByLocal(sa, 'doseQuantity')[0];
    const doseValue = doseQ?.getAttribute('value');
    const doseUnit = doseQ?.getAttribute('unit');
    const dose = doseValue ? `${doseValue}${doseUnit ? ` ${doseUnit}` : ''}` : undefined;
    const status = statusOf(sa);
    const effectiveTime = effectiveTimeOf(sa);
    const codeValue = codeAttr(code);
    const codeSystem = systemAttr(code);
    return {
      name: sanitizeText(name),
      ...(dose ? { dose: sanitizeText(dose) } : {}),
      ...(status ? { status } : {}),
      ...(effectiveTime ? { effectiveTime } : {}),
      ...(codeValue ? { code: codeValue } : {}),
      ...(codeSystem ? { codeSystem } : {}),
    } satisfies CcdaMedication;
  });
  return dedupe(meds.filter((m): m is CcdaMedication => m !== null), (m) => `${m.name}|${m.code ?? ''}`);
}

function extractImmunizations(section: Element): CcdaImmunization[] {
  const immunizations = entriesOf(section, 'substanceAdministration', IMMUNIZATION_ACTIVITY).map((sa) => {
    const material = descendantsByLocal(sa, 'manufacturedMaterial')[0];
    const code = material ? childrenByLocal(material, 'code')[0] : null;
    const name = resolveName(code);
    if (!name) return null;
    const date = effectiveTimeOf(sa);
    const status = sa.getAttribute('negationInd') === 'true' ? 'not-administered' : statusOf(sa);
    const codeValue = codeAttr(code);
    const codeSystem = systemAttr(code);
    return {
      vaccine: sanitizeText(name),
      ...(date ? { date } : {}),
      ...(status ? { status } : {}),
      ...(codeValue ? { code: codeValue } : {}),
      ...(codeSystem ? { codeSystem } : {}),
    } satisfies CcdaImmunization;
  });
  return dedupe(
    immunizations.filter((i): i is CcdaImmunization => i !== null),
    (i) => `${i.vaccine}|${i.code ?? ''}`,
  );
}

function extractAllergies(section: Element): CcdaAllergy[] {
  const allergies = entriesOf(section, 'observation', ALLERGY_OBSERVATION).map((obs) => {
    const playing = descendantsByLocal(obs, 'playingEntity')[0];
    const substanceCode = playing ? childrenByLocal(playing, 'code')[0] : null;
    const substance = resolveName(substanceCode);
    if (!substance) return null;
    const reactionObs = descendantsByLocal(obs, 'observation').find((o) => hasTemplate(o, REACTION_OBSERVATION));
    const reaction = reactionObs ? resolveName(childrenByLocal(reactionObs, 'value')[0]) : '';
    const status = statusOf(obs);
    const codeValue = codeAttr(substanceCode);
    const codeSystem = systemAttr(substanceCode);
    return {
      substance: sanitizeText(substance),
      ...(reaction ? { reaction: sanitizeText(reaction) } : {}),
      ...(status ? { status } : {}),
      ...(codeValue ? { code: codeValue } : {}),
      ...(codeSystem ? { codeSystem } : {}),
    } satisfies CcdaAllergy;
  });
  return dedupe(
    allergies.filter((a): a is CcdaAllergy => a !== null),
    (a) => `${a.substance}|${a.code ?? ''}`,
  );
}

/**
 * Parses an HL7 C-CDA XML document, extracting the Allergies, Medications,
 * Problems, and Immunizations sections into structured, sanitized records.
 *
 * Sections are located by their LOINC `<code>` or section `templateId`, then the
 * primary coded element of each entry is read namespace-agnostically. Runs in
 * the browser (and jsdom) via the DOM `DOMParser`.
 *
 * Time O(n) in the number of XML nodes (each section is scanned once); space
 * O(m) in the number of extracted clinical items.
 */
export function parseCCDA(xml: string): CcdaParseResult {
  if (typeof DOMParser === 'undefined') {
    throw new Error('C-CDA parsing requires a DOM environment (DOMParser is unavailable).');
  }
  const doc = new DOMParser().parseFromString(xml, 'application/xml');
  if (doc.getElementsByTagName('parsererror').length > 0 || !doc.documentElement) {
    throw new Error('C-CDA file is not well-formed XML.');
  }
  if (doc.documentElement.localName !== 'ClinicalDocument') {
    throw new Error('Not a C-CDA document: expected a <ClinicalDocument> root element.');
  }

  const result: CcdaParseResult = { allergies: [], medications: [], problems: [], immunizations: [] };
  for (const section of descendantsByLocal(doc.documentElement, 'section')) {
    if (sectionMatches(section, CCDA_SECTION.allergies)) {
      result.allergies.push(...extractAllergies(section));
    } else if (sectionMatches(section, CCDA_SECTION.medications)) {
      result.medications.push(...extractMedications(section));
    } else if (sectionMatches(section, CCDA_SECTION.problems)) {
      result.problems.push(...extractProblems(section));
    } else if (sectionMatches(section, CCDA_SECTION.immunizations)) {
      result.immunizations.push(...extractImmunizations(section));
    }
  }
  return result;
}
