import type { MedicationCheckResult, MedicationConflict } from '@/types';

/**
 * Standard clinical drug-drug interaction pairs and severity.
 */
interface DrugInteractionRule {
  drugA: string[];
  drugB: string[];
  severity: 'severe' | 'moderate' | 'minor';
  title: string;
  description: string;
  recommendation: string;
}

export interface PediatricDoseAssessment {
  doseMgPerKg: number;
  minimumDoseMg: number;
  maximumDoseMg: number;
  minimumMgPerKg: number;
  maximumMgPerKg: number;
  status: 'below' | 'within' | 'above';
}

/** Compares a per-administration dose against a clinician-verified mg/kg window. */
export function assessPediatricDose(params: {
  doseMg: number;
  weightKg: number;
  minimumMgPerKg: number;
  maximumMgPerKg: number;
}): PediatricDoseAssessment | null {
  const { doseMg, weightKg, minimumMgPerKg, maximumMgPerKg } = params;
  if (
    !Number.isFinite(doseMg) ||
    doseMg <= 0 ||
    !Number.isFinite(weightKg) ||
    weightKg <= 0 ||
    !Number.isFinite(minimumMgPerKg) ||
    minimumMgPerKg < 0 ||
    !Number.isFinite(maximumMgPerKg) ||
    maximumMgPerKg <= minimumMgPerKg
  ) {
    return null;
  }

  const doseMgPerKg = doseMg / weightKg;
  return {
    doseMgPerKg,
    minimumDoseMg: minimumMgPerKg * weightKg,
    maximumDoseMg: maximumMgPerKg * weightKg,
    minimumMgPerKg,
    maximumMgPerKg,
    status:
      doseMgPerKg < minimumMgPerKg
        ? 'below'
        : doseMgPerKg > maximumMgPerKg
          ? 'above'
          : 'within',
  };
}

const DRUG_INTERACTION_RULES: DrugInteractionRule[] = [
  {
    drugA: ['warfarin', 'coumadin', 'jantoven'],
    drugB: ['aspirin', 'ibuprofen', 'advil', 'motrin', 'naproxen', 'aleve', 'ketorolac', 'diclofenac'],
    severity: 'severe',
    title: 'High Hemorrhage & Bleeding Risk',
    description: 'Concurrent use of anticoagulants (Warfarin) and NSAIDs/Aspirin significantly increases major GI and systemic bleeding risk.',
    recommendation: 'Avoid combination or use acetaminophen for pain relief under strict INR monitoring.',
  },
  {
    drugA: ['lisinopril', 'enalapril', 'ramipril', 'losartan', 'valsartan'],
    drugB: ['spironolactone', 'eplerenone', 'potassium', 'k-dur'],
    severity: 'severe',
    title: 'Severe Hyperkalemia Risk',
    description: 'Combining ACE inhibitors/ARBs with potassium-sparing diuretics or potassium supplements can lead to life-threatening cardiac arrhythmias.',
    recommendation: 'Check serum potassium and creatinine before initiating; monitor electrolytes closely.',
  },
  {
    drugA: ['methotrexate'],
    drugB: ['ibuprofen', 'naproxen', 'ketorolac', 'amoxicillin'],
    severity: 'severe',
    title: 'Severe Methotrexate Toxicity',
    description: 'NSAIDs or penicillins decrease renal clearance of methotrexate, resulting in severe pancytopenia and toxic accumulation.',
    recommendation: 'Do not co-administer high-dose methotrexate with NSAIDs.',
  },
  {
    drugA: ['sildenafil', 'viagra', 'tadalafil', 'cialis'],
    drugB: ['nitroglycerin', 'nitro', 'isosorbide', 'nitrate'],
    severity: 'severe',
    title: 'Fatal Hypotension Contraindication',
    description: 'PDE5 inhibitors potently amplify nitric oxide hypotensive effects; concurrent nitrate use is strictly contraindicated.',
    recommendation: 'Absolute contraindication. Withhold nitrates for at least 24-48 hours after PDE5 inhibitor use.',
  },
  {
    drugA: ['fluoxetine', 'prozac', 'sertraline', 'zoloft', 'paroxetine', 'citalopram', 'escitalopram'],
    drugB: ['phenelzine', 'tranylcypromine', 'selegiline', 'tramadol', 'linezolid'],
    severity: 'severe',
    title: 'Serotonin Syndrome Warning',
    description: 'Concomitant administration can cause severe serotonin syndrome (hyperthermia, rigidity, autonomic instability).',
    recommendation: 'Observe a 14-day washout period between serotonergic agents and MAOIs.',
  },
  {
    drugA: ['simvastatin', 'zocor', 'lovastatin'],
    drugB: ['clarithromycin', 'erythromycin', 'itraconazole', 'ketoconazole'],
    severity: 'severe',
    title: 'Rhabdomyolysis and Myopathy Risk',
    description: 'Strong CYP3A4 inhibitors dramatically increase statin plasma levels, causing acute rhabdomyolysis and renal failure.',
    recommendation: 'Temporarily suspend statin therapy during macrolide antibiotic course.',
  },
  {
    drugA: ['ciprofloxacin', 'cipro', 'levofloxacin', 'levaquin'],
    drugB: ['antacids', 'calcium', 'magnesium', 'aluminum', 'iron', 'ferrous'],
    severity: 'moderate',
    title: 'Antibiotic Chelation / Absorption Failure',
    description: 'Divalent and trivalent cations bind fluoroquinolones in the GI tract, preventing therapeutic absorption.',
    recommendation: 'Administer fluoroquinolone 2 hours before or 6 hours after cation-containing antacids/supplements.',
  },
  {
    drugA: ['clopidogrel', 'plavix'],
    drugB: ['omeprazole', 'prilosec'],
    severity: 'moderate',
    title: 'Reduced Antiplatelet Activation',
    description: 'Omeprazole inhibits CYP2C19, significantly reducing conversion of clopidogrel to its active antiplatelet metabolite.',
    recommendation: 'Consider pantoprazole or H2-receptor antagonists if acid suppression is needed.',
  },
];

interface AllergyRule {
  allergen: string[];
  conflictingDrugs: string[];
  severity: 'severe' | 'moderate';
  title: string;
  description: string;
}

const ALLERGY_RULES: AllergyRule[] = [
  {
    allergen: ['penicillin', 'penicillins', 'amoxicillin', 'ampicillin'],
    conflictingDrugs: [
      'penicillin',
      'amoxicillin',
      'amoxil',
      'augmentin',
      'ampicillin',
      'piperacillin',
      'zosyn',
      'cephalexin',
      'keflex',
    ],
    severity: 'severe',
    title: 'Anaphylaxis / Severe Allergen Cross-Reactivity',
    description: 'Patient has a documented Penicillin allergy. Proposed prescription contains a beta-lactam antibiotic which may trigger severe anaphylactic reaction.',
  },
  {
    allergen: ['sulfa', 'sulfonamide', 'sulfonamides'],
    conflictingDrugs: ['bactrim', 'septra', 'sulfamethoxazole', 'sulfadiazine', 'celecoxib', 'celebrex'],
    severity: 'severe',
    title: 'Severe Sulfonamide Hypersensitivity',
    description: 'Patient has a documented Sulfa allergy. Risk of severe cutaneous adverse reactions (Stevens-Johnson syndrome / toxic epidermal necrolysis).',
  },
  {
    allergen: ['aspirin', 'nsaid', 'nsaids', 'ibuprofen'],
    conflictingDrugs: ['aspirin', 'ibuprofen', 'advil', 'motrin', 'naproxen', 'aleve', 'ketorolac', 'toradol', 'meloxicam'],
    severity: 'severe',
    title: 'Severe NSAID / Aspirin Hypersensitivity',
    description: 'Patient has documented Aspirin/NSAID allergy. Can induce severe bronchospasm, urticaria, or anaphylaxis.',
  },
  {
    allergen: ['codeine', 'morphine', 'opioids', 'opioid'],
    conflictingDrugs: ['codeine', 'morphine', 'oxycodone', 'percocet', 'hydrocodone', 'vicodin', 'fentanyl', 'tramadol'],
    severity: 'severe',
    title: 'Severe Opioid Reaction Risk',
    description: 'Patient has documented Opioid hypersensitivity. High risk of severe respiratory depression or allergic shock.',
  },
  {
    allergen: ['cephalosporin', 'cephalosporins', 'cephalexin', 'ceftriaxone', 'cefuroxime', 'cefdinir'],
    conflictingDrugs: ['cephalexin', 'keflex', 'ceftriaxone', 'rocephin', 'cefuroxime', 'cefdinir', 'cefazolin', 'cefadroxil', 'ceftazidime'],
    severity: 'severe',
    title: 'Severe Cephalosporin Hypersensitivity',
    description: 'Patient has a documented Cephalosporin allergy. Proposed beta-lactam antibiotic carries high risk of IgE-mediated hypersensitivity or anaphylaxis.',
  },
  {
    allergen: ['macrolide', 'macrolides', 'erythromycin', 'azithromycin', 'clarithromycin'],
    conflictingDrugs: ['erythromycin', 'azithromycin', 'zithromax', 'zpak', 'clarithromycin', 'biaxin'],
    severity: 'severe',
    title: 'Severe Macrolide Antibiotic Allergy',
    description: 'Patient has a documented Macrolide allergy. Proposed macrolide antibiotic may trigger severe allergic reaction.',
  },
  {
    allergen: ['tetracycline', 'tetracyclines', 'doxycycline', 'minocycline'],
    conflictingDrugs: ['tetracycline', 'doxycycline', 'minocycline', 'vibramycin'],
    severity: 'severe',
    title: 'Severe Tetracycline Class Allergy',
    description: 'Patient has a documented Tetracycline class allergy. Proposed agent shares class-wide cross-reactivity.',
  },
  {
    allergen: ['fluoroquinolone', 'fluoroquinolones', 'ciprofloxacin', 'levofloxacin'],
    conflictingDrugs: ['ciprofloxacin', 'cipro', 'levofloxacin', 'levaquin', 'moxifloxacin', 'ofloxacin'],
    severity: 'severe',
    title: 'Severe Fluoroquinolone Hypersensitivity',
    description: 'Patient has a documented Fluoroquinolone allergy. High risk of severe systemic hypersensitivity.',
  },
  {
    allergen: ['ace inhibitor', 'ace inhibitors', 'lisinopril', 'enalapril', 'ramipril'],
    conflictingDrugs: ['lisinopril', 'enalapril', 'ramipril', 'benazepril', 'captopril', 'quinapril'],
    severity: 'severe',
    title: 'Severe ACE Inhibitor Angioedema Risk',
    description: 'Patient has a documented ACE inhibitor allergy/angioedema history. Re-exposure carries life-threatening airway angioedema risk.',
  },
];

/** Minimum number of characters required for a clinical override reason. */
export const MIN_OVERRIDE_REASON_LENGTH = 10;

const MIN_PREFIX_MATCH_LEN = 4;

const CLINICAL_STOP_WORDS = new Set([
  'allergy',
  'allergies',
  'allergic',
  'severe',
  'mild',
  'moderate',
  'reaction',
  'history',
  'intolerance',
  'hypersensitivity',
  'anaphylaxis',
  'drug',
  'drugs',
  'medication',
  'medications',
  'rash',
  'hives',
  'take',
  'oral',
  'orally',
  'daily',
  'twice',
  'once',
  'tablet',
  'tablets',
  'capsule',
  'capsules',
  'with',
  'food',
  'days',
  'hours',
  'every',
  'needed',
  'pain',
  'from',
  'that',
  'this',
]);

function normalizeText(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim();
}

function tokenizeNormalized(normalized: string): string[] {
  if (!normalized) return [];
  return normalized.split(' ').filter(Boolean);
}

/**
 * Matches a list of normalized clinical keywords against pre-tokenized text.
 * Uses O(1) Set lookup for exact tokens and restricts prefix matching to tokens >= 4 chars
 * to prevent short-word false positives (e.g. "a" matching "amoxicillin").
 */
function matchesKeywords(
  normalizedText: string,
  tokens: readonly string[],
  tokenSet: ReadonlySet<string>,
  keywords: readonly string[],
): boolean {
  for (const kw of keywords) {
    const kwNorm = normalizeText(kw);
    if (!kwNorm) continue;
    if (kwNorm.includes(' ')) {
      if (normalizedText.includes(kwNorm)) return true;
      continue;
    }
    if (tokenSet.has(kwNorm)) return true;
    if (kwNorm.length >= MIN_PREFIX_MATCH_LEN) {
      for (const word of tokens) {
        if (
          word.length >= MIN_PREFIX_MATCH_LEN &&
          (word.startsWith(kwNorm) || kwNorm.startsWith(word))
        ) {
          return true;
        }
      }
    }
  }
  return false;
}

function extractClinicalTokens(normalized: string): string[] {
  return tokenizeNormalized(normalized).filter(
    (token) =>
      token.length >= MIN_PREFIX_MATCH_LEN &&
      !/^\d+(?:mg|mcg|ml|g)?$/.test(token) &&
      !CLINICAL_STOP_WORDS.has(token),
  );
}

/** Returns true if the medication check found at least one severe allergy conflict. */
export function hasSevereAllergyConflict(
  result: MedicationCheckResult | null | undefined,
): boolean {
  if (!result) return false;
  return result.conflicts.some(
    (conflict) => conflict.type === 'allergy_conflict' && conflict.severity === 'severe',
  );
}

/** Validates the mandatory clinician override reason for severe allergies or contraindications. */
export function validateOverrideReason(reason: string): { valid: boolean; error: string | null } {
  const trimmed = reason.trim();
  if (!trimmed) {
    return {
      valid: false,
      error: 'Override Reason is required to prescribe despite a severe allergy or contraindication.',
    };
  }
  if (trimmed.length < MIN_OVERRIDE_REASON_LENGTH) {
    return {
      valid: false,
      error: `Override Reason must be at least ${MIN_OVERRIDE_REASON_LENGTH} characters (currently ${trimmed.length}).`,
    };
  }
  return { valid: true, error: null };
}

/**
 * Cross-references a proposed prescription against active medications and documented patient allergies.
 *
 * Complexity:
 * - Time Complexity: O(P + A * R_a + M * R_d) where P = prescription tokens, A = allergies,
 *   M = active meds, and R_a / R_d are bounded constant rule sets (effectively O(P + A + M)).
 * - Space Complexity: O(P + C) where C is the number of detected unique conflicts.
 */
export async function checkMedicationInteractions(params: {
  proposedPrescription: string;
  activeMedications: string[];
  allergies: string[];
}): Promise<MedicationCheckResult> {
  const { proposedPrescription, activeMedications, allergies } = params;
  if (!proposedPrescription || !proposedPrescription.trim()) {
    return {
      hasConflicts: false,
      hasSevereContraindications: false,
      hasAllergyConflicts: false,
      conflicts: [],
    };
  }

  const rxNorm = normalizeText(proposedPrescription);
  const rxTokens = tokenizeNormalized(rxNorm);
  const rxTokenSet = new Set(rxTokens);
  const rxClinicalTokens = extractClinicalTokens(rxNorm);
  const rxClinicalTokenSet = new Set(rxClinicalTokens);

  const conflicts: MedicationConflict[] = [];
  const seenKeys = new Set<string>();
  let sequence = 0;

  const pushUnique = (conflict: Omit<MedicationConflict, 'id'>, dedupeKey: string) => {
    if (seenKeys.has(dedupeKey)) return;
    seenKeys.add(dedupeKey);
    sequence += 1;
    conflicts.push({
      ...conflict,
      id: `${conflict.type}-${sequence}-${dedupeKey}`,
    });
  };

  // 1. Check Drug-Allergy conflicts (class cross-reactivity rules + direct allergen match)
  for (const allergy of allergies) {
    if (!allergy || !allergy.trim()) continue;
    const allergyNorm = normalizeText(allergy);
    const allergyTokens = tokenizeNormalized(allergyNorm);
    const allergyTokenSet = new Set(allergyTokens);
    let matchedByRule = false;

    for (const rule of ALLERGY_RULES) {
      if (
        matchesKeywords(allergyNorm, allergyTokens, allergyTokenSet, rule.allergen) &&
        matchesKeywords(rxNorm, rxTokens, rxTokenSet, rule.conflictingDrugs)
      ) {
        matchedByRule = true;
        pushUnique(
          {
            type: 'allergy_conflict',
            severity: rule.severity,
            drug: proposedPrescription,
            conflictingWith: allergy,
            title: rule.title,
            description: rule.description,
            recommendation: 'Select an alternative medication class with no cross-reactivity.',
          },
          `allergy-rule:${rule.title}`,
        );
      }
    }

    // Direct token cross-reference catches patient-specific drug allergies outside hardcoded classes.
    if (!matchedByRule) {
      const allergyClinicalTokens = extractClinicalTokens(allergyNorm);
      const directHit = allergyClinicalTokens.some(
        (token) =>
          rxClinicalTokenSet.has(token) ||
          rxClinicalTokens.some((rxTok) => rxTok.startsWith(token) || token.startsWith(rxTok)),
      );
      if (directHit) {
        pushUnique(
          {
            type: 'allergy_conflict',
            severity: 'severe',
            drug: proposedPrescription,
            conflictingWith: allergy,
            title: 'Direct Patient Allergy Contraindication',
            description: `Patient has a documented allergy to ${allergy.trim()}. Proposed prescription directly matches this allergen.`,
            recommendation:
              'Avoid prescribing this agent. Select an alternative medication or document a mandatory clinical override reason.',
          },
          `allergy-direct:${allergyNorm}`,
        );
      }
    }
  }

  // 2. Check Drug-Drug interaction conflicts with active medications
  for (const activeMed of activeMedications) {
    if (!activeMed || !activeMed.trim()) continue;
    const medNorm = normalizeText(activeMed);
    const medTokens = tokenizeNormalized(medNorm);
    const medTokenSet = new Set(medTokens);

    for (const rule of DRUG_INTERACTION_RULES) {
      const matchA =
        matchesKeywords(rxNorm, rxTokens, rxTokenSet, rule.drugA) &&
        matchesKeywords(medNorm, medTokens, medTokenSet, rule.drugB);
      const matchB =
        matchesKeywords(rxNorm, rxTokens, rxTokenSet, rule.drugB) &&
        matchesKeywords(medNorm, medTokens, medTokenSet, rule.drugA);

      if (matchA || matchB) {
        pushUnique(
          {
            type: 'drug_interaction',
            severity: rule.severity,
            drug: proposedPrescription,
            conflictingWith: activeMed,
            title: rule.title,
            description: rule.description,
            recommendation: rule.recommendation,
          },
          `interaction:${rule.title}:${medNorm}`,
        );
      }
    }
  }

  const hasSevereContraindications = conflicts.some(
    (c) => c.severity === 'severe' && c.type === 'drug_interaction',
  );
  const hasAllergyConflicts = conflicts.some((c) => c.type === 'allergy_conflict');

  // Supplement the clinician-reviewed local rules with RxNorm's public
  // interaction API. If it is unavailable, the deterministic local checks above
  // remain usable and the prescribing flow does not silently fail.
  try {
    const proposed = params.proposedPrescription.split(/[,;\n]/).map((item) => item.trim()).filter(Boolean);
    const active = activeMedications.filter(Boolean);
    const terms = [...new Set([...proposed, ...active])];
    const rxCuis = await Promise.all(terms.map(async (term) => {
      const response = await fetch(`https://rxnav.nlm.nih.gov/REST/rxcui.json?name=${encodeURIComponent(term)}&search=2`);
      if (!response.ok) return null;
      const data = await response.json() as { idGroup?: { rxnormId?: string[] } };
      return data.idGroup?.rxnormId?.[0] ?? null;
    }));
    const proposedIds = new Set(rxCuis.slice(0, proposed.length).filter((id): id is string => Boolean(id)));
    const activeIds = rxCuis.slice(proposed.length).filter((id): id is string => Boolean(id));
    for (const proposedId of proposedIds) {
      const response = await fetch(`https://rxnav.nlm.nih.gov/REST/interaction/interaction.json?rxcui=${encodeURIComponent(proposedId)}`);
      if (!response.ok) continue;
      const data = await response.json() as { interactionTypeGroup?: Array<{ interactionType?: Array<{ interactionPair?: Array<{ interactionConcept?: Array<{ minConceptItem?: { rxcui?: string; name?: string } }>; description?: string }> }> }> };
      for (const group of data.interactionTypeGroup ?? []) for (const type of group.interactionType ?? []) for (const pair of type.interactionPair ?? []) {
        const concepts = pair.interactionConcept ?? [];
        const other = concepts.find((concept) => activeIds.includes(concept.minConceptItem?.rxcui ?? ''));
        if (!other) continue;
        const detail = pair.description ?? 'RxNorm reports a potential drug interaction.';
        const severity: MedicationConflict['severity'] = /contraindicat|avoid|life.threaten|serious/i.test(detail) ? 'severe' : /increase|decrease|monitor|risk/i.test(detail) ? 'moderate' : 'minor';
        conflicts.push({ id: `rxnorm-${proposedId}-${other.minConceptItem?.rxcui ?? ''}`, type: 'drug_interaction', severity, drug: concepts[0]?.minConceptItem?.name ?? proposed[0]!, conflictingWith: other.minConceptItem?.name ?? 'current medication', title: `RxNorm interaction (${severity})`, description: detail, recommendation: 'Review the interaction and consult current prescribing guidance.' });
      }
    }

    // openFDA labeling carries clinician-facing interaction text. Use it as a
    // second source when the label names one of the patient's current drugs.
    for (const proposedDrug of proposed) {
      const response = await fetch(`https://api.fda.gov/drug/label.json?search=${encodeURIComponent(`openfda.generic_name:"${proposedDrug.split(/\s+/)[0]}"`)}&limit=1`);
      if (!response.ok) continue;
      const data = await response.json() as { results?: Array<{ drug_interactions?: string[]; boxed_warning?: string[] }> };
      const labelText = [...(data.results?.[0]?.drug_interactions ?? []), ...(data.results?.[0]?.boxed_warning ?? [])].join(' ');
      for (const activeDrug of active) {
        if (!labelText.toLowerCase().includes(active.split(/\s+/)[0]!.toLowerCase())) continue;
        const major = /contraindicat|avoid concomitant|life.threaten/i.test(labelText);
        conflicts.push({ id: `openfda-${proposedDrug}-${activeDrug}`, type: 'drug_interaction', severity: major ? 'severe' : 'moderate', drug: proposedDrug, conflictingWith: activeDrug, title: `FDA label interaction (${major ? 'major' : 'moderate'})`, description: labelText.slice(0, 500), recommendation: 'Review the official product labeling and current prescribing guidance.' });
      }
    }
  } catch {
    // RxNorm is an advisory supplement; local checks above are still returned.
  }

  const hasMajor = conflicts.some((c) => c.severity === 'severe' && c.type === 'drug_interaction');
  return {
    hasConflicts: conflicts.length > 0,
    hasSevereContraindications: hasSevereContraindications || hasMajor,
    hasAllergyConflicts,
    conflicts,
  };
}
