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
];

function normalizeText(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9\s]/g, ' ');
}

function containsAnyWord(haystack: string, keywords: string[]): boolean {
  const words = normalizeText(haystack).split(/\s+/).filter(Boolean);
  return keywords.some((kw) => {
    const kwNorm = normalizeText(kw).trim();
    if (words.includes(kwNorm)) return true;
    return words.some((w) => w.startsWith(kwNorm) || kwNorm.startsWith(w));
  });
}

/**
 * Automatically cross-checks proposed prescription against active medications and documented patient allergies.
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

  const conflicts: MedicationConflict[] = [];

  // 1. Check Drug-Allergy conflicts
  for (const allergy of allergies) {
    if (!allergy || !allergy.trim()) continue;
    for (const rule of ALLERGY_RULES) {
      const allergyMatches = containsAnyWord(allergy, rule.allergen);
      if (allergyMatches) {
        const drugMatches = containsAnyWord(proposedPrescription, rule.conflictingDrugs);
        if (drugMatches) {
          conflicts.push({
            id: `allergy-${Date.now()}-${Math.random().toString(36).substring(2, 7)}`,
            type: 'allergy_conflict',
            severity: rule.severity,
            drug: proposedPrescription,
            conflictingWith: allergy,
            title: rule.title,
            description: rule.description,
            recommendation: 'Select an alternative medication class with no cross-reactivity.',
          });
        }
      }
    }
  }

  // 2. Check Drug-Drug interaction conflicts with active medications
  for (const activeMed of activeMedications) {
    if (!activeMed || !activeMed.trim()) continue;

    for (const rule of DRUG_INTERACTION_RULES) {
      const matchA =
        containsAnyWord(proposedPrescription, rule.drugA) &&
        containsAnyWord(activeMed, rule.drugB);
      const matchB =
        containsAnyWord(proposedPrescription, rule.drugB) &&
        containsAnyWord(activeMed, rule.drugA);

      if (matchA || matchB) {
        conflicts.push({
          id: `interaction-${Date.now()}-${Math.random().toString(36).substring(2, 7)}`,
          type: 'drug_interaction',
          severity: rule.severity,
          drug: proposedPrescription,
          conflictingWith: activeMed,
          title: rule.title,
          description: rule.description,
          recommendation: rule.recommendation,
        });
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
