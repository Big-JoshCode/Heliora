/**
 * @jest-environment node
 */
import {
  RXNORM_SYSTEM,
  UNII_SYSTEM,
  validateMedicationRequest,
  validateAllergyIntolerance,
  extractRxNormCoding,
  extractUniiCoding,
} from '@/lib/fhirValidator';

const errorCodes = (r: { issues: { severity: string; code: string }[] }) =>
  r.issues.filter((i) => i.severity === 'error').map((i) => i.code);
const warningCodes = (r: { issues: { severity: string; code: string }[] }) =>
  r.issues.filter((i) => i.severity === 'warning').map((i) => i.code);

describe('validateMedicationRequest (#281)', () => {
  const valid = {
    resourceType: 'MedicationRequest',
    status: 'active',
    intent: 'order',
    medicationCodeableConcept: {
      coding: [{ system: RXNORM_SYSTEM, code: '860975', display: 'Metformin' }],
    },
    subject: { reference: 'Patient/GABC' },
  };

  it('accepts a valid RxNorm-coded order', () => {
    const r = validateMedicationRequest(valid);
    expect(r.valid).toBe(true);
    expect(r.issues).toEqual([]);
  });

  it('errors on missing/invalid status, intent, medication[x] and subject', () => {
    const r = validateMedicationRequest({ resourceType: 'MedicationRequest', status: 'bogus' });
    expect(errorCodes(r)).toEqual(
      expect.arrayContaining(['status.invalid', 'intent.missing', 'medication.missing', 'subject.missing']),
    );
    expect(r.valid).toBe(false);
  });

  it('accepts medicationReference as the medication[x] choice', () => {
    const r = validateMedicationRequest({ ...valid, medicationCodeableConcept: undefined, medicationReference: { reference: 'Medication/m1' } });
    expect(r.valid).toBe(true);
  });

  it('warns (without failing) when a coded medication lacks an RxNorm coding', () => {
    const r = validateMedicationRequest({
      ...valid,
      medicationCodeableConcept: { coding: [{ system: 'http://snomed.info/sct', code: '1' }] },
    });
    expect(r.valid).toBe(true);
    expect(warningCodes(r)).toContain('medication.non-rxnorm');
  });

  it('maps the RxNorm coding', () => {
    expect(extractRxNormCoding(valid)).toEqual({ system: RXNORM_SYSTEM, code: '860975', display: 'Metformin' });
  });
});

describe('validateAllergyIntolerance (#281)', () => {
  const valid = {
    resourceType: 'AllergyIntolerance',
    clinicalStatus: { coding: [{ code: 'active' }] },
    verificationStatus: { coding: [{ code: 'confirmed' }] },
    type: 'allergy',
    category: ['medication'],
    criticality: 'high',
    code: { coding: [{ system: UNII_SYSTEM, code: 'Q42T66VG0C', display: 'Penicillin G' }] },
    patient: { reference: 'Patient/GABC' },
  };

  it('uses the correct UNII system URI (http://fdasis.nlm.nih.gov, no /srs)', () => {
    expect(UNII_SYSTEM).toBe('http://fdasis.nlm.nih.gov');
  });

  it('accepts a valid UNII-coded allergy', () => {
    const r = validateAllergyIntolerance(valid);
    expect(r.valid).toBe(true);
    expect(r.issues).toEqual([]);
    expect(extractUniiCoding(valid)?.code).toBe('Q42T66VG0C');
  });

  it('requires patient (1..1)', () => {
    const r = validateAllergyIntolerance({ ...valid, patient: undefined });
    expect(errorCodes(r)).toContain('patient.missing');
  });

  it('enforces the clinicalStatus/verificationStatus invariant', () => {
    // entered-in-error → clinicalStatus SHALL NOT be present
    const forbidden = validateAllergyIntolerance({
      ...valid,
      verificationStatus: { coding: [{ code: 'entered-in-error' }] },
    });
    expect(errorCodes(forbidden)).toContain('clinicalStatus.forbidden');

    // otherwise clinicalStatus SHALL be present
    const required = validateAllergyIntolerance({ ...valid, clinicalStatus: undefined });
    expect(errorCodes(required)).toContain('clinicalStatus.required');
  });

  it('rejects out-of-value-set status, type, category and criticality', () => {
    const r = validateAllergyIntolerance({
      ...valid,
      clinicalStatus: { coding: [{ code: 'sleeping' }] },
      type: 'reaction',
      category: ['beverage'],
      criticality: 'extreme',
    });
    expect(errorCodes(r)).toEqual(
      expect.arrayContaining(['clinicalStatus.invalid', 'type.invalid', 'category.invalid', 'criticality.invalid']),
    );
  });

  it('warns when a coded substance uses neither UNII nor RxNorm', () => {
    const r = validateAllergyIntolerance({
      ...valid,
      code: { coding: [{ system: 'http://snomed.info/sct', code: '373270004' }] },
    });
    expect(r.valid).toBe(true);
    expect(warningCodes(r)).toContain('code.non-standard-system');
  });
});
