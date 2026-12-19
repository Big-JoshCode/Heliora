/**
 * @jest-environment node
 */
import {
  FHIR_SYSTEM,
  validateR4Condition,
  validateR4Observation,
  validateClinicalResource,
  validateClinicalBundle,
} from '@/lib/fhirValidator';

const errorCodes = (issues: { severity: string; code: string }[]) =>
  issues.filter((i) => i.severity === 'error').map((i) => i.code);
const warningCodes = (issues: { severity: string; code: string }[]) =>
  issues.filter((i) => i.severity === 'warning').map((i) => i.code);

const subject = { reference: 'Patient/GABC' };

describe('validateR4Condition — ICD-10 / SNOMED (#276)', () => {
  it('accepts a Condition coded with ICD-10', () => {
    const issues = validateR4Condition({
      resourceType: 'Condition',
      clinicalStatus: { coding: [{ code: 'active' }] },
      code: { coding: [{ system: FHIR_SYSTEM.icd10, code: 'E11.9', display: 'Type 2 diabetes' }] },
      subject,
    });
    expect(issues).toEqual([]);
  });

  it('accepts a Condition coded with SNOMED CT', () => {
    const issues = validateR4Condition({
      resourceType: 'Condition',
      code: { coding: [{ system: FHIR_SYSTEM.snomed, code: '44054006' }] },
      subject,
    });
    expect(errorCodes(issues)).toEqual([]);
  });

  it('errors when code, subject are missing', () => {
    const issues = validateR4Condition({ resourceType: 'Condition' });
    expect(errorCodes(issues)).toEqual(expect.arrayContaining(['code.missing', 'subject.missing']));
  });

  it('warns when the code uses neither ICD-10 nor SNOMED, but stays valid', () => {
    const report = validateClinicalResource({
      resourceType: 'Condition',
      code: { coding: [{ system: FHIR_SYSTEM.loinc, code: '1234-5' }] },
      subject,
    });
    expect(report.valid).toBe(true);
    expect(warningCodes(report.issues)).toContain('code.missing-clinical-system');
  });

  it('errors on an out-of-value-set clinicalStatus and a recognised coding missing its code', () => {
    const issues = validateR4Condition({
      resourceType: 'Condition',
      clinicalStatus: { coding: [{ code: 'bogus' }] },
      code: { coding: [{ system: FHIR_SYSTEM.snomed }] },
      subject,
    });
    expect(errorCodes(issues)).toEqual(
      expect.arrayContaining(['clinicalStatus.invalid', 'code.empty-code']),
    );
  });
});

describe('validateR4Observation — LOINC / valueQuantity (#276)', () => {
  it('accepts a final LOINC Observation with a UCUM valueQuantity', () => {
    const issues = validateR4Observation({
      resourceType: 'Observation',
      status: 'final',
      code: { coding: [{ system: FHIR_SYSTEM.loinc, code: '2339-0', display: 'Glucose' }] },
      valueQuantity: { value: 5.5, unit: 'mmol/L', system: FHIR_SYSTEM.ucum, code: 'mmol/L' },
      subject,
    });
    expect(issues).toEqual([]);
  });

  it('errors on an invalid status', () => {
    const issues = validateR4Observation({
      resourceType: 'Observation',
      status: 'done',
      code: { coding: [{ system: FHIR_SYSTEM.loinc, code: '2339-0' }] },
    });
    expect(errorCodes(issues)).toContain('status.invalid');
  });

  it('warns when the code has no LOINC coding', () => {
    const issues = validateR4Observation({
      resourceType: 'Observation',
      status: 'final',
      code: { coding: [{ system: FHIR_SYSTEM.snomed, code: '123' }] },
      valueQuantity: { value: 1, unit: 'x', system: FHIR_SYSTEM.ucum },
    });
    expect(warningCodes(issues)).toContain('code.missing-loinc');
    expect(errorCodes(issues)).toEqual([]);
  });

  it('enforces qty-3 (unit code requires a system) and a numeric value', () => {
    const issues = validateR4Observation({
      resourceType: 'Observation',
      status: 'final',
      code: { coding: [{ system: FHIR_SYSTEM.loinc, code: '2339-0' }] },
      valueQuantity: { value: 'high', code: 'mg/dL' },
    });
    expect(errorCodes(issues)).toEqual(expect.arrayContaining(['value.non-numeric', 'value.qty-3']));
  });

  it('warns when the quantity system is not UCUM', () => {
    const issues = validateR4Observation({
      resourceType: 'Observation',
      status: 'final',
      code: { coding: [{ system: FHIR_SYSTEM.loinc, code: '2339-0' }] },
      valueQuantity: { value: 5, unit: 'mmol/L', system: 'http://example.org/units', code: 'mmol/L' },
    });
    expect(warningCodes(issues)).toContain('value.non-ucum');
  });
});

describe('validateClinicalResource / validateClinicalBundle (#276)', () => {
  it('rejects unsupported resource types', () => {
    const report = validateClinicalResource({ resourceType: 'Patient' });
    expect(report.valid).toBe(false);
    expect(report.resourceType).toBe('Unknown');
  });

  it('validates each Condition/Observation entry and prefixes issues with the entry index', () => {
    const report = validateClinicalBundle({
      resourceType: 'Bundle',
      entry: [
        { resource: { resourceType: 'Composition' } }, // ignored
        {
          resource: {
            resourceType: 'Observation',
            status: 'final',
            code: { coding: [{ system: FHIR_SYSTEM.loinc, code: '2339-0' }] },
            valueQuantity: { value: 5, system: FHIR_SYSTEM.ucum, code: 'mmol/L' },
            subject,
          },
        },
        { resource: { resourceType: 'Condition' } }, // invalid: no code, no subject
      ],
    });
    expect(report.valid).toBe(false);
    const fields = report.issues.map((i) => i.field);
    expect(fields.every((f) => f.startsWith('entry[2].'))).toBe(true);
  });
});
