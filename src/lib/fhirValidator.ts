import { z } from 'zod';
import type { FHIRPatient, HelioraPatient, MedicalRecord } from '@/types';

export interface FHIRValidationError {
  field: string;
  message: string;
  lineNumber?: number;
}

export interface FHIRResource {
  resourceType: string;
  id?: string;
  [key: string]: unknown;
}

export interface FHIRBundle {
  resourceType: 'Bundle';
  type: 'document';
  timestamp: string;
  entry: Array<{
    fullUrl?: string;
    resource: FHIRResource;
  }>;
}

const FHIR_R4_REQUIRED_FIELDS = {
  DiagnosticReport: ['resourceType', 'status', 'code', 'subject', 'effectiveDateTime'],
  Observation: ['resourceType', 'status', 'code', 'subject', 'effectiveDateTime', 'value'],
  Condition: ['resourceType', 'clinicalStatus', 'verificationStatus', 'code', 'subject'],
};

const VALID_STATUSES = {
  DiagnosticReport: ['registered', 'partial', 'preliminary', 'final', 'amended', 'corrected', 'appended', 'cancelled', 'entered-in-error'],
  Observation: ['registered', 'preliminary', 'final', 'amended', 'corrected', 'cancelled', 'entered-in-error', 'unknown'],
  Condition: ['active', 'recurrence', 'relapse', 'inactive', 'remission', 'resolved'],
};

export function validateFHIRResource(
  resource: Record<string, unknown>,
  resourceType: 'DiagnosticReport' | 'Observation' | 'Condition',
): FHIRValidationError[] {
  const errors: FHIRValidationError[] = [];

  if (resource.resourceType !== resourceType) {
    errors.push({
      field: 'resourceType',
      message: `Expected resourceType "${resourceType}", got "${resource.resourceType}"`,
    });
  }

  const requiredFields = FHIR_R4_REQUIRED_FIELDS[resourceType] || [];
  for (const field of requiredFields) {
    if (!resource[field]) {
      errors.push({
        field,
        message: `Required field "${field}" is missing or empty`,
      });
    }
  }

  if (resource.status) {
    const validStatuses = VALID_STATUSES[resourceType] || [];
    if (!validStatuses.includes(resource.status as string)) {
      errors.push({
        field: 'status',
        message: `Invalid status "${resource.status}". Valid values: ${validStatuses.join(', ')}`,
      });
    }
  }

  if (resourceType === 'Observation' && resource.value) {
    const value = resource.value as Record<string, unknown>;
    if (typeof value === 'object' && !('valueQuantity' in value) && !('valueCodeableConcept' in value)) {
      errors.push({
        field: 'value',
        message: 'Value must be either a Quantity or CodeableConcept',
      });
    }
  }

  return errors;
}

export function validateFHIRBundle(bundle: Record<string, unknown>): FHIRValidationError[] {
  const errors: FHIRValidationError[] = [];

  if (bundle.resourceType !== 'Bundle') {
    errors.push({
      field: 'resourceType',
      message: 'Expected resourceType "Bundle"',
    });
  }

  if (bundle.type !== 'document') {
    errors.push({
      field: 'type',
      message: 'Bundle type must be "document"',
    });
  }

  const entries = (bundle.entry as Array<Record<string, unknown>>) || [];
  if (entries.length === 0) {
    errors.push({
      field: 'entry',
      message: 'Bundle must contain at least one entry',
    });
  }

  entries.forEach((entry, idx) => {
    const resource = (entry.resource as Record<string, unknown>) || {};
    const resourceType = (resource.resourceType as string) || 'Unknown';

    if (!resource.resourceType) {
      errors.push({
        field: `entry[${idx}].resource`,
        message: 'Resource is missing resourceType',
        lineNumber: idx + 1,
      });
      return;
    }

    if (['DiagnosticReport', 'Observation', 'Condition'].includes(resourceType)) {
      const resourceErrors = validateFHIRResource(
        resource,
        resourceType as 'DiagnosticReport' | 'Observation' | 'Condition',
      );
      resourceErrors.forEach((err) => {
        errors.push({
          ...err,
          field: `entry[${idx}].${err.field}`,
          lineNumber: idx + 1,
        });
      });
    }
  });

  return errors;
}

export function convertRecordToFHIRObservation(record: MedicalRecord): FHIRResource {
  return {
    resourceType: 'Observation',
    id: record.id,
    status: 'final',
    code: {
      coding: [
        {
          system: 'http://loinc.org',
          code: '11557-6',
          display: 'Fasting glucose [Mass/volume] in blood',
        },
      ],
      text: record.diagnosis,
    },
    subject: {
      reference: `Patient/${record.patientAddress}`,
    },
    effectiveDateTime: record.date,
    performer: [
      {
        reference: `Practitioner/${record.doctorName}`,
        display: record.doctorName,
      },
    ],
    note: record.notes
      ? [
          {
            text: record.notes,
          },
        ]
      : [],
  };
}

export function convertRecordsToFHIRBundle(records: MedicalRecord[]): FHIRBundle {
  const entries = records.map((record) => ({
    fullUrl: `urn:uuid:${record.id}`,
    resource: convertRecordToFHIRObservation(record),
  }));

  return {
    resourceType: 'Bundle',
    type: 'document',
    timestamp: new Date().toISOString(),
    entry: entries,
  };
}

export function exportFHIRBundle(bundle: FHIRBundle): string {
  return JSON.stringify(bundle, null, 2);
}

/* ─── HL7 FHIR R4 Patient Schemas & Bidirectional Converters (#274) ─── */

export const HELIORA_STELLAR_SYSTEM = 'urn:heliora:stellar';

const FHIR_DATE_REGEX = /^\d{4}(-(0[1-9]|1[0-2])(-(0[1-9]|[12]\d|3[01]))?)?$/;

export const FHIRCodingSchema = z.object({
  system: z.string().optional(),
  code: z.string().min(1).optional(),
  display: z.string().optional(),
});

export const FHIRCodeableConceptSchema = z.object({
  coding: z.array(FHIRCodingSchema).optional(),
  text: z.string().optional(),
});

export const FHIRIdentifierSchema = z.object({
  use: z.enum(['usual', 'official', 'temp', 'secondary', 'old']).optional(),
  system: z.string().optional(),
  value: z.string().optional(),
  type: FHIRCodeableConceptSchema.optional(),
});

export const FHIRHumanNameSchema = z.object({
  use: z.enum(['usual', 'official', 'temp', 'nickname', 'anonymous', 'old', 'maiden']).optional(),
  text: z.string().optional(),
  family: z.string().optional(),
  given: z.array(z.string()).optional(),
  prefix: z.array(z.string()).optional(),
  suffix: z.array(z.string()).optional(),
});

export const FHIRContactPointSchema = z.object({
  system: z.enum(['phone', 'fax', 'email', 'pager', 'url', 'sms', 'other']).optional(),
  value: z.string().optional(),
  use: z.enum(['home', 'work', 'temp', 'old', 'mobile']).optional(),
  rank: z.number().int().positive().optional(),
});

export const FHIRAddressSchema = z.object({
  use: z.enum(['home', 'work', 'temp', 'old', 'billing']).optional(),
  type: z.enum(['postal', 'physical', 'both']).optional(),
  text: z.string().optional(),
  line: z.array(z.string()).optional(),
  city: z.string().optional(),
  district: z.string().optional(),
  state: z.string().optional(),
  postalCode: z.string().optional(),
  country: z.string().optional(),
});

export const FHIRPatientSchema = z
  .object({
    resourceType: z.literal('Patient'),
    id: z.string().min(1).optional(),
    active: z.boolean().optional(),
    identifier: z.array(FHIRIdentifierSchema).optional(),
    name: z.array(FHIRHumanNameSchema).optional(),
    telecom: z.array(FHIRContactPointSchema).optional(),
    gender: z.enum(['male', 'female', 'other', 'unknown']).optional(),
    birthDate: z
      .string()
      .regex(FHIR_DATE_REGEX, 'birthDate must follow FHIR R4 date format (YYYY, YYYY-MM, or YYYY-MM-DD)')
      .optional(),
    deceasedBoolean: z.boolean().optional(),
    deceasedDateTime: z.string().optional(),
    address: z.array(FHIRAddressSchema).optional(),
    maritalStatus: FHIRCodeableConceptSchema.optional(),
    communication: z
      .array(
        z.object({
          language: FHIRCodeableConceptSchema,
          preferred: z.boolean().optional(),
        }),
      )
      .optional(),
  })
  .passthrough();

export const HelioraPatientSchema = z.object({
  id: z.string().min(1),
  walletAddress: z.string().min(1).optional(),
  firstName: z.string(),
  lastName: z.string(),
  fullName: z.string().optional(),
  birthDate: z.string().regex(FHIR_DATE_REGEX).optional(),
  gender: z.enum(['male', 'female', 'other', 'unknown']).optional(),
  active: z.boolean().optional(),
  phone: z.string().optional(),
  email: z.string().email().optional(),
  address: z
    .object({
      line: z.array(z.string()).optional(),
      city: z.string().optional(),
      state: z.string().optional(),
      postalCode: z.string().optional(),
      country: z.string().optional(),
    })
    .optional(),
  maritalStatus: z.string().optional(),
  preferredLanguage: z.string().optional(),
});

export interface FHIRPatientValidationResult {
  valid: boolean;
  data?: FHIRPatient;
  errors: FHIRValidationError[];
}

/** Validates an unknown object against the HL7 FHIR R4 Patient schema. */
export function validateFHIRPatient(resource: unknown): FHIRPatientValidationResult {
  const result = FHIRPatientSchema.safeParse(resource);
  if (result.success) {
    return { valid: true, data: result.data as FHIRPatient, errors: [] };
  }
  const errors: FHIRValidationError[] = result.error.issues.map((issue) => ({
    field: issue.path.length > 0 ? issue.path.join('.') : 'root',
    message: issue.message,
  }));
  return { valid: false, errors };
}

/** Parses a JSON string or object into a validated HL7 FHIR R4 Patient resource. */
export function parseFHIRPatient(input: string | Record<string, unknown>): FHIRPatient {
  const raw = typeof input === 'string' ? JSON.parse(input) : input;
  const validation = validateFHIRPatient(raw);
  if (!validation.valid || !validation.data) {
    const summary = validation.errors.map((e) => `${e.field}: ${e.message}`).join('; ');
    throw new Error(`Invalid HL7 FHIR R4 Patient resource: ${summary}`);
  }
  return validation.data;
}

/** Converts an HL7 FHIR R4 Patient resource into a HelioraPatient model. */
export function fhirPatientToHeliora(fhirPatient: FHIRPatient): HelioraPatient {
  const parsed = parseFHIRPatient(fhirPatient);

  const preferredName =
    parsed.name?.find((n) => n.use === 'official') ??
    parsed.name?.find((n) => n.use === 'usual') ??
    parsed.name?.[0];

  const firstName = preferredName?.given?.[0] ?? '';
  const lastName = preferredName?.family ?? '';
  const fullName =
    preferredName?.text ?? ([...((preferredName?.given ?? [])), lastName].filter(Boolean).join(' ') || undefined);

  const stellarIdentifier = parsed.identifier?.find((id) => id.system === HELIORA_STELLAR_SYSTEM);
  const fallbackIdentifier = parsed.identifier?.[0];
  const walletAddress = stellarIdentifier?.value ?? fallbackIdentifier?.value;

  const phone = parsed.telecom?.find((t) => t.system === 'phone')?.value;
  const email = parsed.telecom?.find((t) => t.system === 'email')?.value;

  const primaryAddr = parsed.address?.find((a) => a.use === 'home') ?? parsed.address?.[0];
  const address = primaryAddr
    ? {
        ...(primaryAddr.line ? { line: primaryAddr.line } : {}),
        ...(primaryAddr.city ? { city: primaryAddr.city } : {}),
        ...(primaryAddr.state ? { state: primaryAddr.state } : {}),
        ...(primaryAddr.postalCode ? { postalCode: primaryAddr.postalCode } : {}),
        ...(primaryAddr.country ? { country: primaryAddr.country } : {}),
      }
    : undefined;

  const maritalStatus =
    parsed.maritalStatus?.text ??
    parsed.maritalStatus?.coding?.[0]?.display ??
    parsed.maritalStatus?.coding?.[0]?.code;

  const preferredComm =
    parsed.communication?.find((c) => c.preferred) ?? parsed.communication?.[0];
  const preferredLanguage =
    preferredComm?.language.text ??
    preferredComm?.language.coding?.[0]?.display ??
    preferredComm?.language.coding?.[0]?.code;

  return {
    id: parsed.id ?? walletAddress ?? 'unknown',
    ...(walletAddress ? { walletAddress } : {}),
    firstName,
    lastName,
    ...(fullName ? { fullName } : {}),
    ...(parsed.birthDate ? { birthDate: parsed.birthDate } : {}),
    ...(parsed.gender ? { gender: parsed.gender } : {}),
    ...(parsed.active !== undefined ? { active: parsed.active } : {}),
    ...(phone ? { phone } : {}),
    ...(email ? { email } : {}),
    ...(address && Object.keys(address).length > 0 ? { address } : {}),
    ...(maritalStatus ? { maritalStatus } : {}),
    ...(preferredLanguage ? { preferredLanguage } : {}),
  };
}

/** Converts a HelioraPatient model into an HL7 FHIR R4 Patient resource. */
export function helioraToFhirPatient(patient: HelioraPatient): FHIRPatient {
  const validated = HelioraPatientSchema.parse(patient);

  const telecom: FHIRPatient['telecom'] = [];
  if (validated.phone) {
    telecom.push({ system: 'phone', value: validated.phone, use: 'mobile' });
  }
  if (validated.email) {
    telecom.push({ system: 'email', value: validated.email, use: 'home' });
  }

  const fullName =
    validated.fullName ?? ([validated.firstName, validated.lastName].filter(Boolean).join(' ') || undefined);

  const fhir: FHIRPatient = {
    resourceType: 'Patient',
    id: validated.id,
    active: validated.active ?? true,
    ...(validated.walletAddress
      ? {
          identifier: [
            {
              use: 'official',
              system: HELIORA_STELLAR_SYSTEM,
              value: validated.walletAddress,
            },
          ],
        }
      : {}),
    name: [
      {
        use: 'official',
        family: validated.lastName,
        given: validated.firstName ? [validated.firstName] : [],
        ...(fullName ? { text: fullName } : {}),
      },
    ],
    ...(telecom.length > 0 ? { telecom } : {}),
    ...(validated.gender ? { gender: validated.gender } : {}),
    ...(validated.birthDate ? { birthDate: validated.birthDate } : {}),
    ...(validated.address
      ? {
          address: [
            {
              use: 'home',
              ...validated.address,
            },
          ],
        }
      : {}),
    ...(validated.maritalStatus
      ? {
          maritalStatus: {
            text: validated.maritalStatus,
          },
        }
      : {}),
    ...(validated.preferredLanguage
      ? {
          communication: [
            {
              language: { text: validated.preferredLanguage },
              preferred: true,
            },
          ],
        }
      : {}),
  };

  return fhir;
}

/* ─── HL7 FHIR R4 MedicationRequest & AllergyIntolerance validators (#281) ─── */

/** FHIR R4 code-system URIs for medication and allergen substance coding. */
export const RXNORM_SYSTEM = 'http://www.nlm.nih.gov/research/umls/rxnorm';
export const UNII_SYSTEM = 'http://fdasis.nlm.nih.gov';

// FHIR R4 required value sets.
const MEDICATIONREQUEST_STATUS: ReadonlySet<string> = new Set([
  'active',
  'on-hold',
  'cancelled',
  'completed',
  'entered-in-error',
  'stopped',
  'draft',
  'unknown',
]);
const MEDICATIONREQUEST_INTENT: ReadonlySet<string> = new Set([
  'proposal',
  'plan',
  'order',
  'original-order',
  'reflex-order',
  'filler-order',
  'instance-order',
  'option',
]);
const ALLERGY_CLINICAL_STATUS: ReadonlySet<string> = new Set(['active', 'inactive', 'resolved']);
const ALLERGY_VERIFICATION_STATUS: ReadonlySet<string> = new Set([
  'unconfirmed',
  'confirmed',
  'refuted',
  'entered-in-error',
]);
const ALLERGY_TYPE: ReadonlySet<string> = new Set(['allergy', 'intolerance']);
const ALLERGY_CATEGORY: ReadonlySet<string> = new Set(['food', 'medication', 'environment', 'biologic']);
const ALLERGY_CRITICALITY: ReadonlySet<string> = new Set(['low', 'high', 'unable-to-assess']);

export type FHIRIssueSeverity = 'error' | 'warning';

/** A typed finding; `severity: 'warning'` never fails the resource. */
export interface FHIRResourceIssue extends FHIRValidationError {
  severity: FHIRIssueSeverity;
  /** Stable machine-readable issue slug (e.g. `status.invalid`). */
  code: string;
}

export interface FHIRResourceValidation {
  resourceType: 'MedicationRequest' | 'AllergyIntolerance';
  /** True when no `error`-severity issue was found. */
  valid: boolean;
  issues: FHIRResourceIssue[];
}

interface FHIRCoding {
  system?: string;
  code?: string;
  display?: string;
}

function toRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/** CodeableConcept → codings. Time O(k) in coding count. */
function conceptCodings(codeableConcept: unknown): FHIRCoding[] {
  const cc = toRecord(codeableConcept);
  const raw = cc && Array.isArray(cc.coding) ? cc.coding : [];
  const out: FHIRCoding[] = [];
  for (const entry of raw) {
    const c = toRecord(entry);
    if (!c) continue;
    out.push({
      ...(typeof c.system === 'string' ? { system: c.system } : {}),
      ...(typeof c.code === 'string' ? { code: c.code } : {}),
      ...(typeof c.display === 'string' ? { display: c.display } : {}),
    });
  }
  return out;
}

const statusCode = (codeableConcept: unknown): string | undefined =>
  conceptCodings(codeableConcept).find((c) => c.code)?.code;

const hasReference = (value: unknown): boolean => {
  const ref = toRecord(value);
  return !!ref && typeof ref.reference === 'string' && ref.reference.length > 0;
};

const makeIssue = (
  severity: FHIRIssueSeverity,
  code: string,
  field: string,
  message: string,
): FHIRResourceIssue => ({ severity, code, field, message });

/** Returns the first RxNorm coding of a MedicationRequest's `medicationCodeableConcept`, if any. */
export function extractRxNormCoding(resource: Record<string, unknown>): FHIRCoding | undefined {
  return conceptCodings(resource.medicationCodeableConcept).find((c) => c.system === RXNORM_SYSTEM && c.code);
}

/** Returns the first UNII coding of an AllergyIntolerance's `code`, if any. */
export function extractUniiCoding(resource: Record<string, unknown>): FHIRCoding | undefined {
  return conceptCodings(resource.code).find((c) => c.system === UNII_SYSTEM && c.code);
}

/**
 * Validates an HL7 FHIR R4 MedicationRequest: the required `status`, `intent`,
 * `medication[x]`, and `subject`, and that a coded medication maps to RxNorm.
 * Time O(k) in codings; space O(1).
 */
export function validateMedicationRequest(resource: Record<string, unknown>): FHIRResourceValidation {
  const issues: FHIRResourceIssue[] = [];

  if (resource.resourceType !== 'MedicationRequest') {
    issues.push(
      makeIssue('error', 'resourceType.mismatch', 'resourceType',
        `Expected resourceType "MedicationRequest", got "${String(resource.resourceType)}"`),
    );
  }

  const status = resource.status;
  if (typeof status !== 'string') {
    issues.push(makeIssue('error', 'status.missing', 'status', 'MedicationRequest.status is required (1..1)'));
  } else if (!MEDICATIONREQUEST_STATUS.has(status)) {
    issues.push(makeIssue('error', 'status.invalid', 'status', `Invalid status "${status}"`));
  }

  const intent = resource.intent;
  if (typeof intent !== 'string') {
    issues.push(makeIssue('error', 'intent.missing', 'intent', 'MedicationRequest.intent is required (1..1)'));
  } else if (!MEDICATIONREQUEST_INTENT.has(intent)) {
    issues.push(makeIssue('error', 'intent.invalid', 'intent', `Invalid intent "${intent}"`));
  }

  const codeableMedication = toRecord(resource.medicationCodeableConcept);
  const referenceMedication = hasReference(resource.medicationReference);
  if (!codeableMedication && !referenceMedication) {
    issues.push(
      makeIssue('error', 'medication.missing', 'medication[x]',
        'MedicationRequest requires medicationCodeableConcept or medicationReference (1..1)'),
    );
  } else if (codeableMedication) {
    const codings = conceptCodings(codeableMedication);
    if (codings.length > 0 && !codings.some((c) => c.system === RXNORM_SYSTEM && c.code)) {
      issues.push(
        makeIssue('warning', 'medication.non-rxnorm', 'medicationCodeableConcept.coding',
          `medicationCodeableConcept has no RxNorm coding (${RXNORM_SYSTEM})`),
      );
    }
  }

  if (!hasReference(resource.subject)) {
    issues.push(makeIssue('error', 'subject.missing', 'subject', 'MedicationRequest.subject.reference is required (1..1)'));
  }

  return { resourceType: 'MedicationRequest', valid: !issues.some((i) => i.severity === 'error'), issues };
}

/**
 * Validates an HL7 FHIR R4 AllergyIntolerance: the required `patient`, the
 * status value sets and their inter-dependency (clinicalStatus is forbidden
 * when verificationStatus is `entered-in-error`, otherwise required), the
 * type/category/criticality value sets, and UNII coding on a coded substance.
 * Time O(k); space O(1).
 */
export function validateAllergyIntolerance(resource: Record<string, unknown>): FHIRResourceValidation {
  const issues: FHIRResourceIssue[] = [];

  if (resource.resourceType !== 'AllergyIntolerance') {
    issues.push(
      makeIssue('error', 'resourceType.mismatch', 'resourceType',
        `Expected resourceType "AllergyIntolerance", got "${String(resource.resourceType)}"`),
    );
  }

  if (!hasReference(resource.patient)) {
    issues.push(makeIssue('error', 'patient.missing', 'patient', 'AllergyIntolerance.patient.reference is required (1..1)'));
  }

  const clinical = statusCode(resource.clinicalStatus);
  if (clinical !== undefined && !ALLERGY_CLINICAL_STATUS.has(clinical)) {
    issues.push(makeIssue('error', 'clinicalStatus.invalid', 'clinicalStatus', `Invalid clinicalStatus "${clinical}"`));
  }

  const verification = statusCode(resource.verificationStatus);
  if (verification !== undefined && !ALLERGY_VERIFICATION_STATUS.has(verification)) {
    issues.push(makeIssue('error', 'verificationStatus.invalid', 'verificationStatus', `Invalid verificationStatus "${verification}"`));
  }

  // FHIR R4 invariants ait-1/ait-2 on clinicalStatus vs verificationStatus.
  const hasClinical = toRecord(resource.clinicalStatus) !== null;
  if (verification === 'entered-in-error') {
    if (hasClinical) {
      issues.push(
        makeIssue('error', 'clinicalStatus.forbidden', 'clinicalStatus',
          'clinicalStatus SHALL NOT be present when verificationStatus is "entered-in-error"'),
      );
    }
  } else if (!hasClinical) {
    issues.push(
      makeIssue('error', 'clinicalStatus.required', 'clinicalStatus',
        'clinicalStatus SHALL be present unless verificationStatus is "entered-in-error"'),
    );
  }

  const type = resource.type;
  if (typeof type === 'string' && !ALLERGY_TYPE.has(type)) {
    issues.push(makeIssue('error', 'type.invalid', 'type', `Invalid type "${type}" (expected allergy | intolerance)`));
  }

  const categories = Array.isArray(resource.category) ? resource.category : [];
  for (const category of categories) {
    if (typeof category === 'string' && !ALLERGY_CATEGORY.has(category)) {
      issues.push(makeIssue('error', 'category.invalid', 'category', `Invalid category "${category}"`));
    }
  }

  const criticality = resource.criticality;
  if (typeof criticality === 'string' && !ALLERGY_CRITICALITY.has(criticality)) {
    issues.push(makeIssue('error', 'criticality.invalid', 'criticality', `Invalid criticality "${criticality}"`));
  }

  // code is optional (0..1); when coded, prefer UNII for substances or RxNorm for medications.
  const codeCodings = conceptCodings(resource.code);
  if (
    codeCodings.length > 0 &&
    !codeCodings.some((c) => (c.system === UNII_SYSTEM || c.system === RXNORM_SYSTEM) && c.code)
  ) {
    issues.push(
      makeIssue('warning', 'code.non-standard-system', 'code.coding',
        `AllergyIntolerance.code has no UNII (${UNII_SYSTEM}) or RxNorm coding`),
    );
  }

  return { resourceType: 'AllergyIntolerance', valid: !issues.some((i) => i.severity === 'error'), issues };
}
