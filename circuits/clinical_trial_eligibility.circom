pragma circom 2.1.6;

include "circomlib/circuits/bitify.circom";
include "circomlib/circuits/comparators.circom";
include "circomlib/circuits/poseidon.circom";

// Anonymous Clinical Trial Eligibility Verification Circuit (#206)
//
// Proves that a patient satisfies all clinical trial eligibility criteria:
//   1. Age within [minAge, maxAge]
//   2. Each scaled biomarker value within [biomarkerMins[i], biomarkerMaxs[i]]
//   3. All required condition bits are present in `conditionBitmask`
//   4. No excluded condition bits are present in `conditionBitmask`
//   5. Trial requirement parameters hash to the public `trialRequirementsHash`
//
// Outputs `eligible = 1` and a deterministic `patientNullifier = Poseidon(patientSalt, trialId)`
// without disclosing age, biomarker measurements, or underlying medical conditions.
template ClinicalTrialEligibility(N_BIOMARKERS, N_CONDITION_BITS) {
    // ---------------- Private Inputs (Patient Profile) ----------------
    signal input age;                             // Patient age in years (0..65535)
    signal input biomarkers[N_BIOMARKERS];        // Scaled integer biomarker measurements
    signal input conditionBitmask;                // Bitmask of patient clinical conditions
    signal input patientSalt;                     // Secret salt for anonymous nullifier

    // ---------------- Private Inputs (Trial Criteria, bound to public hash) ----------------
    signal input minAge;
    signal input maxAge;
    signal input biomarkerMins[N_BIOMARKERS];
    signal input biomarkerMaxs[N_BIOMARKERS];
    signal input requiredConditionsMask;          // Bits that MUST be 1 in conditionBitmask
    signal input excludedConditionsMask;          // Bits that MUST be 0 in conditionBitmask

    // ---------------- Public Inputs ----------------
    signal input trialRequirementsHash;           // Poseidon commitment of trial criteria
    signal input trialId;                         // Public clinical trial identifier

    // ---------------- Public Outputs ----------------
    signal output eligible;                       // Always 1 for satisfying witnesses
    signal output patientNullifier;               // Poseidon(patientSalt, trialId)

    // 1. Bind trial criteria to public trialRequirementsHash
    component reqHash = Poseidon(2 + 2 * N_BIOMARKERS + 2);
    reqHash.inputs[0] <== minAge;
    reqHash.inputs[1] <== maxAge;
    for (var i = 0; i < N_BIOMARKERS; i++) {
        reqHash.inputs[2 + i] <== biomarkerMins[i];
        reqHash.inputs[2 + N_BIOMARKERS + i] <== biomarkerMaxs[i];
    }
    reqHash.inputs[2 + 2 * N_BIOMARKERS] <== requiredConditionsMask;
    reqHash.inputs[2 + 2 * N_BIOMARKERS + 1] <== excludedConditionsMask;
    reqHash.out === trialRequirementsHash;

    // 2. Age range verification (16-bit bounded)
    component ageBits = Num2Bits(16);
    ageBits.in <== age;
    component minAgeBits = Num2Bits(16);
    minAgeBits.in <== minAge;
    component maxAgeBits = Num2Bits(16);
    maxAgeBits.in <== maxAge;

    component ageGteMin = GreaterEqThan(16);
    ageGteMin.in[0] <== age;
    ageGteMin.in[1] <== minAge;
    ageGteMin.out === 1;

    component ageLteMax = LessEqThan(16);
    ageLteMax.in[0] <== age;
    ageLteMax.in[1] <== maxAge;
    ageLteMax.out === 1;

    // 3. Biomarker range verification (32-bit bounded)
    component bioBits[N_BIOMARKERS];
    component bioMinBits[N_BIOMARKERS];
    component bioMaxBits[N_BIOMARKERS];
    component bioGteMin[N_BIOMARKERS];
    component bioLteMax[N_BIOMARKERS];

    for (var i = 0; i < N_BIOMARKERS; i++) {
        bioBits[i] = Num2Bits(32);
        bioBits[i].in <== biomarkers[i];
        bioMinBits[i] = Num2Bits(32);
        bioMinBits[i].in <== biomarkerMins[i];
        bioMaxBits[i] = Num2Bits(32);
        bioMaxBits[i].in <== biomarkerMaxs[i];

        bioGteMin[i] = GreaterEqThan(32);
        bioGteMin[i].in[0] <== biomarkers[i];
        bioGteMin[i].in[1] <== biomarkerMins[i];
        bioGteMin[i].out === 1;

        bioLteMax[i] = LessEqThan(32);
        bioLteMax[i].in[0] <== biomarkers[i];
        bioLteMax[i].in[1] <== biomarkerMaxs[i];
        bioLteMax[i].out === 1;
    }

    // 4. Condition bitmask verification (required & excluded conditions)
    component patientCondBits = Num2Bits(N_CONDITION_BITS);
    patientCondBits.in <== conditionBitmask;
    component reqCondBits = Num2Bits(N_CONDITION_BITS);
    reqCondBits.in <== requiredConditionsMask;
    component exclCondBits = Num2Bits(N_CONDITION_BITS);
    exclCondBits.in <== excludedConditionsMask;

    for (var b = 0; b < N_CONDITION_BITS; b++) {
        // If required bit is 1, patient bit must be 1: req * (1 - patient) === 0
        reqCondBits.out[b] * (1 - patientCondBits.out[b]) === 0;
        // If excluded bit is 1, patient bit must be 0: excl * patient === 0
        exclCondBits.out[b] * patientCondBits.out[b] === 0;
    }

    // 5. Anonymous trial-scoped nullifier
    component nullifierHasher = Poseidon(2);
    nullifierHasher.inputs[0] <== patientSalt;
    nullifierHasher.inputs[1] <== trialId;
    patientNullifier <== nullifierHasher.out;

    eligible <== 1;
}

component main {public [trialRequirementsHash, trialId]} = ClinicalTrialEligibility(3, 16);
