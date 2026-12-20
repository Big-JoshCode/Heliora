import {
  assessPediatricDose,
  checkMedicationInteractions,
  hasSevereAllergyConflict,
  validateOverrideReason,
} from '@/services/drugInteractionService';

describe('assessPediatricDose', () => {
  const window = { weightKg: 20, minimumMgPerKg: 5, maximumMgPerKg: 10 };

  it.each([
    [100, 'within'],
    [200, 'within'],
    [99.99, 'below'],
    [200.01, 'above'],
  ])('classifies dose boundary at %s mg', (doseMg, status) => {
    expect(assessPediatricDose({ doseMg, ...window })?.status).toBe(status);
  });

  it('calculates the dose per kilogram', () => {
    expect(assessPediatricDose({ doseMg: 150, ...window })?.doseMgPerKg).toBe(7.5);
  });

  it.each([
    { doseMg: 0, ...window },
    { doseMg: 100, weightKg: 0, minimumMgPerKg: 5, maximumMgPerKg: 10 },
    { doseMg: 100, weightKg: 20, minimumMgPerKg: 10, maximumMgPerKg: 5 },
    { doseMg: Number.NaN, ...window },
  ])('rejects invalid measurements and ranges: %p', (params) => {
    expect(assessPediatricDose(params)).toBeNull();
  });
});

describe('checkMedicationInteractions — allergy cross-referencing (#314)', () => {
  it('flags severe beta-lactam cross-reactivity for Penicillin allergy', async () => {
    const result = await checkMedicationInteractions({
      proposedPrescription: 'Amoxicillin 500mg PO TID',
      activeMedications: [],
      allergies: ['Penicillin'],
    });

    expect(result.hasConflicts).toBe(true);
    expect(result.hasAllergyConflicts).toBe(true);
    expect(hasSevereAllergyConflict(result)).toBe(true);
    expect(result.conflicts[0]?.type).toBe('allergy_conflict');
    expect(result.conflicts[0]?.severity).toBe('severe');
  });

  it('cross-references direct patient allergies outside hardcoded drug classes', async () => {
    const result = await checkMedicationInteractions({
      proposedPrescription: 'Vancomycin 1000mg IV q12h',
      activeMedications: [],
      allergies: ['Vancomycin (red man syndrome)'],
    });

    expect(result.hasConflicts).toBe(true);
    expect(result.hasAllergyConflicts).toBe(true);
    expect(hasSevereAllergyConflict(result)).toBe(true);
    expect(result.conflicts[0]?.title).toMatch(/direct patient allergy/i);
  });

  it('does not trigger false positives on short filler words like "a" or "in"', async () => {
    const result = await checkMedicationInteractions({
      proposedPrescription: 'Metformin 500mg once a day in the morning',
      activeMedications: [],
      allergies: ['Penicillin', 'Aspirin', 'Sulfa'],
    });

    expect(result.hasConflicts).toBe(false);
    expect(result.hasAllergyConflicts).toBe(false);
    expect(result.conflicts).toHaveLength(0);
  });

  it('deduplicates overlapping allergy entries targeting the same class', async () => {
    const result = await checkMedicationInteractions({
      proposedPrescription: 'Amoxicillin 500mg',
      activeMedications: [],
      allergies: ['Penicillin', 'Amoxicillin'],
    });

    expect(result.conflicts).toHaveLength(1);
  });

  it('validates mandatory override reasons cleanly', () => {
    expect(validateOverrideReason('').valid).toBe(false);
    expect(validateOverrideReason('short').valid).toBe(false);
    expect(validateOverrideReason('Patient tolerated after allergy desensitization protocol').valid).toBe(
      true,
    );
  });
});
