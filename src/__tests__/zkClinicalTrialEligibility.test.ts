import {
  CLINICAL_TRIAL_CIRCUIT,
  buildClinicalTrialWitness,
  computeClinicalTrialNullifier,
  computeTrialRequirementsHash,
  generateClinicalTrialEligibilityProof,
  verifyClinicalTrialEligibilityProof,
  type ClinicalTrialProofToken,
  type ClinicalTrialRequirements,
  type PatientClinicalProfile,
} from '@/lib/zkEligibility';

jest.mock('snarkjs', () => ({
  groth16: {
    fullProve: jest.fn(),
    verify: jest.fn().mockResolvedValue(true),
  },
  plonk: {
    fullProve: jest.fn(),
    verify: jest.fn().mockResolvedValue(true),
  },
}));

describe('Issue #206: Circom circuit & witness helpers for anonymous clinical trial eligibility', () => {
  // Condition bit assignments:
  // bit 0 (1): Type 2 Diabetes (required)
  // bit 1 (2): Hypertension (optional)
  // bit 2 (4): Active Pregnancy (excluded)
  // bit 3 (8): Severe Renal Impairment (excluded)
  const trialRequirements: ClinicalTrialRequirements = {
    trialId: 202601,
    minAge: 21,
    maxAge: 65,
    // Scaled biomarkers: [HbA1c * 10, eGFR, Systolic BP]
    biomarkerMins: [65, 60, 90],
    biomarkerMaxs: [105, 140, 150],
    requiredConditionsMask: 0b0001, // Must have Type 2 Diabetes
    excludedConditionsMask: 0b1100, // Must NOT have Pregnancy or Severe Renal Impairment
  };

  const eligibleProfile: PatientClinicalProfile = {
    age: 42,
    biomarkers: [78, 92, 128],
    conditionBitmask: 0b0011, // Type 2 Diabetes + Hypertension
    patientSalt: '9876543210123456789',
  };

  describe('computeTrialRequirementsHash & computeClinicalTrialNullifier', () => {
    it('computes deterministic Poseidon hashes that change when criteria change', async () => {
      const hashA = await computeTrialRequirementsHash(trialRequirements);
      const hashB = await computeTrialRequirementsHash({ ...trialRequirements });
      const hashDifferent = await computeTrialRequirementsHash({
        ...trialRequirements,
        minAge: 25,
      });

      expect(CLINICAL_TRIAL_CIRCUIT).toBe('clinical_trial_eligibility');
      expect(hashA).toBe(hashB);
      expect(hashA).not.toBe(hashDifferent);

      const nullifierA = await computeClinicalTrialNullifier(
        eligibleProfile.patientSalt,
        trialRequirements.trialId,
      );
      const nullifierOtherTrial = await computeClinicalTrialNullifier(
        eligibleProfile.patientSalt,
        999999,
      );
      expect(nullifierA).not.toBe(nullifierOtherTrial);
    });
  });

  describe('Satisfying witnesses', () => {
    it('produces a satisfying witness when age, biomarkers, and condition bitmask all match', async () => {
      const witness = await buildClinicalTrialWitness(eligibleProfile, trialRequirements);

      expect(witness.satisfied).toBe(true);
      expect(witness.violations).toEqual([]);
      expect(witness.circuitInput.age).toBe('42');
      expect(witness.circuitInput.biomarkers).toEqual(['78', '92', '128']);
      expect(witness.circuitInput.conditionBitmask).toBe(String(0b0011));
      expect(witness.circuitInput.trialRequirementsHash).toBe(witness.trialRequirementsHash);
      expect(witness.patientNullifier).toBeTruthy();
    });

    it('accepts exact boundary values for age and biomarkers', async () => {
      const boundaryProfile: PatientClinicalProfile = {
        age: 21,
        biomarkers: [65, 140, 90],
        conditionBitmask: 0b0001,
        patientSalt: '11111111111',
      };

      const witness = await buildClinicalTrialWitness(boundaryProfile, trialRequirements);
      expect(witness.satisfied).toBe(true);
      expect(witness.violations).toHaveLength(0);
    });
  });

  describe('Non-satisfying witnesses', () => {
    it('rejects patient age below minAge or above maxAge', async () => {
      const tooYoung = await buildClinicalTrialWitness(
        { ...eligibleProfile, age: 20 },
        trialRequirements,
      );
      expect(tooYoung.satisfied).toBe(false);
      expect(tooYoung.violations.some((v) => /age/i.test(v))).toBe(true);

      const tooOld = await buildClinicalTrialWitness(
        { ...eligibleProfile, age: 66 },
        trialRequirements,
      );
      expect(tooOld.satisfied).toBe(false);
      expect(tooOld.violations.some((v) => /age/i.test(v))).toBe(true);
    });

    it('rejects biomarker values outside allowed bounds', async () => {
      const lowHbA1c = await buildClinicalTrialWitness(
        { ...eligibleProfile, biomarkers: [55, 92, 128] },
        trialRequirements,
      );
      expect(lowHbA1c.satisfied).toBe(false);
      expect(lowHbA1c.violations.some((v) => /Biomarker #0/i.test(v))).toBe(true);

      const highBp = await buildClinicalTrialWitness(
        { ...eligibleProfile, biomarkers: [78, 92, 165] },
        trialRequirements,
      );
      expect(highBp.satisfied).toBe(false);
      expect(highBp.violations.some((v) => /Biomarker #2/i.test(v))).toBe(true);
    });

    it('rejects when a required condition bit is missing from conditionBitmask', async () => {
      const missingRequired = await buildClinicalTrialWitness(
        { ...eligibleProfile, conditionBitmask: 0b0010 }, // Missing bit 0 (Type 2 Diabetes)
        trialRequirements,
      );
      expect(missingRequired.satisfied).toBe(false);
      expect(missingRequired.violations.some((v) => /required/i.test(v))).toBe(true);
    });

    it('rejects when an excluded condition bit is set in conditionBitmask', async () => {
      const hasExcluded = await buildClinicalTrialWitness(
        { ...eligibleProfile, conditionBitmask: 0b0101 }, // Has bit 2 (Active Pregnancy)
        trialRequirements,
      );
      expect(hasExcluded.satisfied).toBe(false);
      expect(hasExcluded.violations.some((v) => /excluded/i.test(v))).toBe(true);
    });

    it('rejects when trialRequirementsHash does not match the criteria', async () => {
      const tampered = await buildClinicalTrialWitness(
        eligibleProfile,
        trialRequirements,
        '123456789',
      );
      expect(tampered.satisfied).toBe(false);
      expect(tampered.violations.some((v) => /trialRequirementsHash/i.test(v))).toBe(true);
    });

    it('blocks proof generation for non-satisfying witnesses', async () => {
      await expect(
        generateClinicalTrialEligibilityProof(
          { ...eligibleProfile, age: 18 },
          trialRequirements,
        ),
      ).rejects.toThrow(/does not satisfy circuit constraints/i);
    });
  });

  describe('verifyClinicalTrialEligibilityProof', () => {
    it('verifies a valid proof token and rejects mismatched public signals', async () => {
      const reqHash = await computeTrialRequirementsHash(trialRequirements);
      const nullifier = await computeClinicalTrialNullifier(
        eligibleProfile.patientSalt,
        trialRequirements.trialId,
      );

      const token: ClinicalTrialProofToken = {
        kind: 'clinicalTrialEligibility',
        proof: { pi_a: [], pi_b: [], pi_c: [] },
        publicSignals: ['1', nullifier, reqHash, String(trialRequirements.trialId)],
        trialRequirementsHash: reqHash,
        trialId: String(trialRequirements.trialId),
        patientNullifier: nullifier,
        protocol: 'groth16',
      };

      const valid = await verifyClinicalTrialEligibilityProof(
        token,
        reqHash,
        trialRequirements.trialId,
        { protocol: 'groth16' },
      );
      expect(valid).toBe(true);

      const wrongHash = await verifyClinicalTrialEligibilityProof(
        token,
        '99999999',
        trialRequirements.trialId,
        { protocol: 'groth16' },
      );
      expect(wrongHash).toBe(false);

      const notEligible = await verifyClinicalTrialEligibilityProof(
        { ...token, publicSignals: ['0', nullifier, reqHash, String(trialRequirements.trialId)] },
        reqHash,
        trialRequirements.trialId,
        { protocol: 'groth16' },
      );
      expect(notEligible).toBe(false);
    });
  });
});
