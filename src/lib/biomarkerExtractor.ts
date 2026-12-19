import type { MedicalRecord } from '@/types';

export interface BiomarkerObservation {
  date: string;
  value: number;
  unit: string;
  referenceMin?: number;
  referenceMax?: number;
  status: 'normal' | 'abnormal' | 'critical';
}

export interface BiomarkerTrendData {
  biomarkerName: string;
  code: string;
  unit: string;
  observations: BiomarkerObservation[];
}

export const BIOMARKER_DEFINITIONS = {
  HbA1c: {
    code: '4548-4',
    unit: '%',
    referenceMin: 4.0,
    referenceMax: 5.7,
    abnormalThreshold: 6.5,
  },
  Cholesterol: {
    code: '2093-3',
    unit: 'mg/dL',
    referenceMin: 0,
    referenceMax: 200,
    abnormalThreshold: 240,
  },
  'Blood Pressure Systolic': {
    code: '8480-6',
    unit: 'mmHg',
    referenceMin: 0,
    referenceMax: 120,
    abnormalThreshold: 140,
  },
  'Blood Pressure Diastolic': {
    code: '8462-4',
    unit: 'mmHg',
    referenceMin: 0,
    referenceMax: 80,
    abnormalThreshold: 90,
  },
  Glucose: {
    code: '2345-7',
    unit: 'mg/dL',
    referenceMin: 70,
    referenceMax: 100,
    abnormalThreshold: 126,
  },
  'LDL Cholesterol': {
    code: '2089-1',
    unit: 'mg/dL',
    referenceMin: 0,
    referenceMax: 100,
    abnormalThreshold: 160,
  },
  'HDL Cholesterol': {
    code: '2085-9',
    unit: 'mg/dL',
    referenceMin: 40,
    referenceMax: 500,
    abnormalThreshold: 40,
  },
  Triglycerides: {
    code: '2571-8',
    unit: 'mg/dL',
    referenceMin: 0,
    referenceMax: 150,
    abnormalThreshold: 200,
  },
} as const;

export type BiomarkerName = keyof typeof BIOMARKER_DEFINITIONS;

function extractNumericValue(diagnosis: string): number | null {
  const match = diagnosis.match(/(\d+(?:\.\d+)?)/);
  return match?.[1] ? parseFloat(match[1]) : null;
}

function determineBiomarkerStatus(
  value: number,
  referenceMin: number,
  referenceMax: number,
  abnormalThreshold?: number,
): 'normal' | 'abnormal' | 'critical' {
  if (abnormalThreshold && Math.abs(value - referenceMax) > abnormalThreshold - referenceMax) {
    return 'critical';
  }
  if (value < referenceMin || value > referenceMax) {
    return 'abnormal';
  }
  return 'normal';
}

export function extractBiomarkerFromRecords(
  records: MedicalRecord[],
  biomarkerName: BiomarkerName,
): BiomarkerTrendData | null {
  const definition = BIOMARKER_DEFINITIONS[biomarkerName];
  if (!definition) return null;

  const relevantRecords = records.filter((r) => r.diagnosis.toLowerCase().includes(biomarkerName.toLowerCase()));

  if (relevantRecords.length === 0) return null;

  const observations: BiomarkerObservation[] = relevantRecords
    .map((record): BiomarkerObservation | null => {
      const value = extractNumericValue(record.diagnosis);
      if (value === null) return null;

      return {
        date: record.date,
        value,
        unit: definition.unit,
        referenceMin: definition.referenceMin,
        referenceMax: definition.referenceMax,
        status: determineBiomarkerStatus(value, definition.referenceMin, definition.referenceMax, definition.abnormalThreshold),
      };
    })
    .filter((obs): obs is BiomarkerObservation => obs !== null)
    .sort((a, b) => new Date(a.date).getTime() - new Date(b.date).getTime());

  return {
    biomarkerName,
    code: definition.code,
    unit: definition.unit,
    observations,
  };
}

export function extractMultipleBiomarkers(
  records: MedicalRecord[],
  biomarkerNames: Array<keyof typeof BIOMARKER_DEFINITIONS>,
): BiomarkerTrendData[] {
  return biomarkerNames
    .map((name) => extractBiomarkerFromRecords(records, name))
    .filter((trend): trend is BiomarkerTrendData => trend !== null);
}

export function getAvailableBiomarkers(): Array<keyof typeof BIOMARKER_DEFINITIONS> {
  return Object.keys(BIOMARKER_DEFINITIONS) as Array<keyof typeof BIOMARKER_DEFINITIONS>;
}

export function compareBiomarkers(
  trend1: BiomarkerTrendData,
  trend2: BiomarkerTrendData,
): {
  biomarker1: BiomarkerTrendData;
  biomarker2: BiomarkerTrendData;
  commonDates: string[];
} {
  const dates1 = new Set(trend1.observations.map((o) => o.date));
  const dates2 = new Set(trend2.observations.map((o) => o.date));
  const commonDates = Array.from(dates1).filter((d) => dates2.has(d));

  return {
    biomarker1: trend1,
    biomarker2: trend2,
    commonDates,
  };
}

/* ── In-call vitals from Bluetooth GATT devices (#261) ───────────────── */

export type VitalSignKind = 'heart-rate' | 'spo2';

export interface VitalSample {
  kind: VitalSignKind;
  value: number;
  unit: 'bpm' | '%';
  /** Epoch milliseconds when the sample was received on this device. */
  timestamp: number;
}

const MAX_PLAUSIBLE_HEART_RATE_BPM = 300;
const MAX_PLAUSIBLE_PULSE_RATE_BPM = 300;

/**
 * Decodes an IEEE-11073 16-bit SFLOAT used by pulse oximetry characteristics.
 * The low 12 bits are a signed mantissa and the high 4 bits a signed exponent.
 * Returns `null` for the reserved special values (NaN, NRes, ±INF).
 *
 * Time: O(1). Space: O(1).
 */
export function decodeSfloat(raw: number): number | null {
  const mantissaBits = raw & 0x0fff;
  // 0x07FE (+INF), 0x07FF (NaN), 0x0800 (NRes), 0x0801 (reserved), 0x0802 (-INF)
  if (mantissaBits >= 0x07fe && mantissaBits <= 0x0802) return null;

  const exponentBits = (raw >> 12) & 0x0f;
  const mantissa = mantissaBits >= 0x0800 ? mantissaBits - 0x1000 : mantissaBits;
  const exponent = exponentBits >= 0x08 ? exponentBits - 0x10 : exponentBits;
  return mantissa * 10 ** exponent;
}

/**
 * Parses a Heart Rate Measurement notification (GATT 0x2A37).
 * Byte 0 holds flags; bit 0 set means the heart rate is a little-endian uint16
 * at bytes 1-2, otherwise it is a uint8 at byte 1.
 * Returns the beats per minute, or `null` for a malformed or implausible payload.
 *
 * Time: O(1). Space: O(1).
 */
export function parseHeartRateMeasurement(view: DataView): number | null {
  if (view.byteLength < 2) return null;

  const uses16Bit = (view.getUint8(0) & 0x01) === 0x01;
  if (uses16Bit && view.byteLength < 3) return null;

  const bpm = uses16Bit ? view.getUint16(1, true) : view.getUint8(1);
  return bpm > 0 && bpm <= MAX_PLAUSIBLE_HEART_RATE_BPM ? bpm : null;
}

/**
 * Parses a PLX Continuous Measurement notification (GATT 0x2A5F).
 * Layout: flags (uint8), SpO2 (SFLOAT, percent), pulse rate (SFLOAT, bpm),
 * followed by optional fields that are ignored here.
 * Returns `null` for a malformed payload or one with a reserved SFLOAT value.
 *
 * Time: O(1). Space: O(1).
 */
export function parsePulseOximeterContinuous(
  view: DataView,
): { spo2: number; pulseRate: number } | null {
  if (view.byteLength < 5) return null;

  const spo2 = decodeSfloat(view.getUint16(1, true));
  const pulseRate = decodeSfloat(view.getUint16(3, true));
  if (spo2 === null || pulseRate === null) return null;
  if (spo2 < 0 || spo2 > 100) return null;
  if (pulseRate < 0 || pulseRate > MAX_PLAUSIBLE_PULSE_RATE_BPM) return null;

  return { spo2, pulseRate };
}

/* ── Clinical vital signs anomaly detection across adult & pediatric ranges (#292) ── */

export type PatientAgeGroup =
  | 'infant'
  | 'toddler'
  | 'preschool'
  | 'school_age'
  | 'adolescent'
  | 'adult';

export type VitalSignMetric =
  | 'heartRate'
  | 'systolicBp'
  | 'diastolicBp'
  | 'spo2'
  | 'respiratoryRate'
  | 'temperatureC';

export type VitalAnomalySeverity = 'normal' | 'warning' | 'critical';

export interface VitalReferenceRange {
  label: string;
  unit: string;
  normalMin: number;
  normalMax: number;
  /** Values strictly below `criticalLow` are flagged as critical. */
  criticalLow: number | null;
  /** Values strictly above `criticalHigh` are flagged as critical. */
  criticalHigh: number | null;
}

export interface ParsedVitals {
  heartRate?: number;
  systolicBp?: number;
  diastolicBp?: number;
  spo2?: number;
  respiratoryRate?: number;
  temperatureC?: number;
  inferredAgeYears?: number;
}

export interface VitalAnomalyEvaluation {
  metric: VitalSignMetric;
  label: string;
  value: number;
  unit: string;
  severity: VitalAnomalySeverity;
  direction: 'normal' | 'low' | 'high';
  ageGroup: PatientAgeGroup;
  ageGroupLabel: string;
  referenceMin: number;
  referenceMax: number;
  referenceText: string;
}

export interface RecordVitalAnomalySummary {
  highestSeverity: VitalAnomalySeverity;
  ageGroup: PatientAgeGroup;
  ageGroupLabel: string;
  evaluations: VitalAnomalyEvaluation[];
  anomalies: VitalAnomalyEvaluation[];
}

export const AGE_GROUP_LABELS: Record<PatientAgeGroup, string> = {
  infant: 'Infant (<1y)',
  toddler: 'Toddler (1–2y)',
  preschool: 'Preschool (3–5y)',
  school_age: 'School-age (6–11y)',
  adolescent: 'Adolescent (12–17y)',
  adult: 'Adult (18y+)',
};

/**
 * Age-stratified clinical vital sign reference ranges grounded in AHA, PALS, NEWS2, and PEWS.
 * Lookup is O(1) via direct object indexing.
 */
export const CLINICAL_VITAL_RANGES: Record<
  PatientAgeGroup,
  Record<VitalSignMetric, VitalReferenceRange>
> = {
  infant: {
    heartRate: { label: 'Heart Rate', unit: 'bpm', normalMin: 100, normalMax: 190, criticalLow: 80, criticalHigh: 210 },
    systolicBp: { label: 'Systolic BP', unit: 'mmHg', normalMin: 72, normalMax: 104, criticalLow: 60, criticalHigh: 120 },
    diastolicBp: { label: 'Diastolic BP', unit: 'mmHg', normalMin: 37, normalMax: 56, criticalLow: 30, criticalHigh: 80 },
    spo2: { label: 'SpO₂', unit: '%', normalMin: 95, normalMax: 100, criticalLow: 92, criticalHigh: null },
    respiratoryRate: { label: 'Respiratory Rate', unit: '/min', normalMin: 30, normalMax: 53, criticalLow: 20, criticalHigh: 65 },
    temperatureC: { label: 'Temperature', unit: '°C', normalMin: 36.1, normalMax: 37.9, criticalLow: 35.5, criticalHigh: 38.5 },
  },
  toddler: {
    heartRate: { label: 'Heart Rate', unit: 'bpm', normalMin: 98, normalMax: 140, criticalLow: 75, criticalHigh: 175 },
    systolicBp: { label: 'Systolic BP', unit: 'mmHg', normalMin: 86, normalMax: 106, criticalLow: 72, criticalHigh: 125 },
    diastolicBp: { label: 'Diastolic BP', unit: 'mmHg', normalMin: 42, normalMax: 63, criticalLow: 35, criticalHigh: 85 },
    spo2: { label: 'SpO₂', unit: '%', normalMin: 95, normalMax: 100, criticalLow: 92, criticalHigh: null },
    respiratoryRate: { label: 'Respiratory Rate', unit: '/min', normalMin: 22, normalMax: 37, criticalLow: 16, criticalHigh: 48 },
    temperatureC: { label: 'Temperature', unit: '°C', normalMin: 36.1, normalMax: 37.9, criticalLow: 35.1, criticalHigh: 39.4 },
  },
  preschool: {
    heartRate: { label: 'Heart Rate', unit: 'bpm', normalMin: 80, normalMax: 120, criticalLow: 65, criticalHigh: 160 },
    systolicBp: { label: 'Systolic BP', unit: 'mmHg', normalMin: 89, normalMax: 112, criticalLow: 76, criticalHigh: 135 },
    diastolicBp: { label: 'Diastolic BP', unit: 'mmHg', normalMin: 46, normalMax: 72, criticalLow: 40, criticalHigh: 90 },
    spo2: { label: 'SpO₂', unit: '%', normalMin: 95, normalMax: 100, criticalLow: 92, criticalHigh: null },
    respiratoryRate: { label: 'Respiratory Rate', unit: '/min', normalMin: 20, normalMax: 28, criticalLow: 14, criticalHigh: 40 },
    temperatureC: { label: 'Temperature', unit: '°C', normalMin: 36.1, normalMax: 37.9, criticalLow: 35.1, criticalHigh: 39.4 },
  },
  school_age: {
    heartRate: { label: 'Heart Rate', unit: 'bpm', normalMin: 75, normalMax: 118, criticalLow: 60, criticalHigh: 150 },
    systolicBp: { label: 'Systolic BP', unit: 'mmHg', normalMin: 97, normalMax: 120, criticalLow: 80, criticalHigh: 145 },
    diastolicBp: { label: 'Diastolic BP', unit: 'mmHg', normalMin: 57, normalMax: 80, criticalLow: 45, criticalHigh: 95 },
    spo2: { label: 'SpO₂', unit: '%', normalMin: 95, normalMax: 100, criticalLow: 92, criticalHigh: null },
    respiratoryRate: { label: 'Respiratory Rate', unit: '/min', normalMin: 18, normalMax: 25, criticalLow: 12, criticalHigh: 35 },
    temperatureC: { label: 'Temperature', unit: '°C', normalMin: 36.1, normalMax: 37.9, criticalLow: 35.1, criticalHigh: 39.4 },
  },
  adolescent: {
    heartRate: { label: 'Heart Rate', unit: 'bpm', normalMin: 60, normalMax: 100, criticalLow: 50, criticalHigh: 130 },
    systolicBp: { label: 'Systolic BP', unit: 'mmHg', normalMin: 110, normalMax: 131, criticalLow: 90, criticalHigh: 159 },
    diastolicBp: { label: 'Diastolic BP', unit: 'mmHg', normalMin: 64, normalMax: 83, criticalLow: 50, criticalHigh: 104 },
    spo2: { label: 'SpO₂', unit: '%', normalMin: 95, normalMax: 100, criticalLow: 92, criticalHigh: null },
    respiratoryRate: { label: 'Respiratory Rate', unit: '/min', normalMin: 12, normalMax: 20, criticalLow: 10, criticalHigh: 28 },
    temperatureC: { label: 'Temperature', unit: '°C', normalMin: 36.1, normalMax: 37.9, criticalLow: 35.1, criticalHigh: 39.4 },
  },
  adult: {
    heartRate: { label: 'Heart Rate', unit: 'bpm', normalMin: 60, normalMax: 100, criticalLow: 41, criticalHigh: 130 },
    systolicBp: { label: 'Systolic BP', unit: 'mmHg', normalMin: 90, normalMax: 120, criticalLow: 90, criticalHigh: 179 },
    diastolicBp: { label: 'Diastolic BP', unit: 'mmHg', normalMin: 60, normalMax: 80, criticalLow: 50, criticalHigh: 119 },
    spo2: { label: 'SpO₂', unit: '%', normalMin: 95, normalMax: 100, criticalLow: 92, criticalHigh: null },
    respiratoryRate: { label: 'Respiratory Rate', unit: '/min', normalMin: 12, normalMax: 20, criticalLow: 9, criticalHigh: 24 },
    temperatureC: { label: 'Temperature', unit: '°C', normalMin: 36.1, normalMax: 37.9, criticalLow: 35.1, criticalHigh: 39.4 },
  },
};

const VITAL_METRIC_ORDER: readonly VitalSignMetric[] = [
  'heartRate',
  'systolicBp',
  'diastolicBp',
  'spo2',
  'respiratoryRate',
  'temperatureC',
];

/**
 * Maps a patient age in years to a PALS/AHA clinical age group.
 * Defaults to `'adult'` when age is omitted or invalid.
 *
 * Time: O(1). Space: O(1).
 */
export function classifyAgeGroup(ageYears?: number): PatientAgeGroup {
  if (ageYears === undefined || !Number.isFinite(ageYears) || ageYears < 0) return 'adult';
  if (ageYears < 1) return 'infant';
  if (ageYears < 3) return 'toddler';
  if (ageYears < 6) return 'preschool';
  if (ageYears < 12) return 'school_age';
  if (ageYears < 18) return 'adolescent';
  return 'adult';
}

/**
 * Evaluates a single vital sign value against clinical normal and critical thresholds.
 *
 * Time: O(1). Space: O(1).
 */
export function evaluateVitalSign(
  metric: VitalSignMetric,
  value: number,
  ageOrGroup?: number | PatientAgeGroup,
): VitalAnomalyEvaluation {
  const ageGroup: PatientAgeGroup =
    typeof ageOrGroup === 'string' ? ageOrGroup : classifyAgeGroup(ageOrGroup);
  const range = CLINICAL_VITAL_RANGES[ageGroup][metric];

  let severity: VitalAnomalySeverity = 'normal';
  let direction: 'normal' | 'low' | 'high' = 'normal';

  if (
    (range.criticalLow !== null && value < range.criticalLow) ||
    (range.criticalHigh !== null && value > range.criticalHigh)
  ) {
    severity = 'critical';
    direction = range.criticalLow !== null && value < range.criticalLow ? 'low' : 'high';
  } else if (value < range.normalMin) {
    severity = 'warning';
    direction = 'low';
  } else if (value > range.normalMax) {
    severity = 'warning';
    direction = 'high';
  }

  return {
    metric,
    label: range.label,
    value,
    unit: range.unit,
    severity,
    direction,
    ageGroup,
    ageGroupLabel: AGE_GROUP_LABELS[ageGroup],
    referenceMin: range.normalMin,
    referenceMax: range.normalMax,
    referenceText: `${range.normalMin}–${range.normalMax} ${range.unit}`,
  };
}

const BP_REGEX =
  /(?:\b(?:bp|blood\s*pressure)\s*[:=]?\s*(\d{2,3})\s*\/\s*(\d{2,3})(?:\s*mmhg)?|\b(\d{2,3})\s*\/\s*(\d{2,3})\s*mmhg\b)/i;
const HR_REGEX =
  /(?:\b(?:hr|heart\s*rate|pulse)\s*[:=]?\s*(\d{2,3})(?:\s*bpm)?|\b(\d{2,3})\s*bpm\b)/i;
const SPO2_REGEX =
  /\b(?:spo[2₂]|o[2₂]\s*sat(?:uration)?|oxygen\s*sat(?:uration)?)\s*[:=]?\s*(\d{2,3})\s*%?/i;
const RR_REGEX =
  /\b(?:rr|resp(?:iratory)?\s*rate)\s*[:=]?\s*(\d{1,3})(?:\s*(?:breaths?\/min|\/min|bpm))?/i;
const TEMP_REGEX =
  /\b(?:temp(?:erature)?|t)\s*[:=]?\s*(\d{2,3}(?:\.\d+)?)\s*°?\s*([cf])\b/i;
const AGE_MONTHS_REGEX = /\b(?:age\s*[:=]?\s*(\d{1,2})\s*(?:months?|mos?)|(\d{1,2})[-\s]month[-\s]old)\b/i;
const AGE_YEARS_REGEX = /\b(?:age\s*[:=]?\s*(\d{1,3})\s*(?:years?|yrs?|y)?\b|(\d{1,3})[-\s]?(?:year[-\s]?old|yo)\b)/i;

/**
 * Extracts structured vital signs and optional patient age from a medical record's text fields.
 *
 * Time: O(L) where L is the combined character length of `diagnosis` and `notes` (fixed 6 regex scans).
 * Space: O(1) (at most 6 numeric vital fields).
 */
export function parseVitalsFromRecord(
  record: Pick<MedicalRecord, 'diagnosis' | 'notes'>,
): ParsedVitals {
  const text = `${record.diagnosis ?? ''} ${record.notes ?? ''}`.trim();
  if (!text) return {};

  const vitals: ParsedVitals = {};

  const bpMatch = BP_REGEX.exec(text);
  if (bpMatch) {
    const sys = Number(bpMatch[1] ?? bpMatch[3]);
    const dia = Number(bpMatch[2] ?? bpMatch[4]);
    if (sys >= 30 && sys <= 300 && dia >= 20 && dia <= 200 && sys > dia) {
      vitals.systolicBp = sys;
      vitals.diastolicBp = dia;
    }
  }

  const hrMatch = HR_REGEX.exec(text);
  if (hrMatch) {
    const hr = Number(hrMatch[1] ?? hrMatch[2]);
    if (hr >= 15 && hr <= MAX_PLAUSIBLE_HEART_RATE_BPM) {
      vitals.heartRate = hr;
    }
  }

  const spo2Match = SPO2_REGEX.exec(text);
  if (spo2Match) {
    const spo2 = Number(spo2Match[1]);
    if (spo2 >= 30 && spo2 <= 100) {
      vitals.spo2 = spo2;
    }
  }

  const rrMatch = RR_REGEX.exec(text);
  if (rrMatch) {
    const rr = Number(rrMatch[1]);
    if (rr >= 2 && rr <= 120) {
      vitals.respiratoryRate = rr;
    }
  }

  const tempMatch = TEMP_REGEX.exec(text);
  if (tempMatch) {
    const rawTemp = Number(tempMatch[1]);
    const unit = tempMatch[2]!.toLowerCase();
    const tempC = unit === 'f' ? Math.round(((rawTemp - 32) * (5 / 9)) * 10) / 10 : rawTemp;
    if (tempC >= 25 && tempC <= 45) {
      vitals.temperatureC = tempC;
    }
  }

  const ageMonthsMatch = AGE_MONTHS_REGEX.exec(text);
  if (ageMonthsMatch) {
    const months = Number(ageMonthsMatch[1] ?? ageMonthsMatch[2]);
    if (Number.isFinite(months) && months >= 0) {
      vitals.inferredAgeYears = months / 12;
    }
  } else {
    const ageYearsMatch = AGE_YEARS_REGEX.exec(text);
    if (ageYearsMatch) {
      const years = Number(ageYearsMatch[1] ?? ageYearsMatch[2]);
      if (Number.isFinite(years) && years >= 0 && years <= 130) {
        vitals.inferredAgeYears = years;
      }
    }
  }

  return vitals;
}

/**
 * Parses and evaluates all biometric vitals in a medical record against standard clinical ranges.
 *
 * Time: O(L) where L is the record text length (O(1) range comparison across V <= 6 vitals).
 * Space: O(1) bounded by the 6 clinical vital sign metrics.
 */
export function detectRecordVitalAnomalies(
  record: Pick<MedicalRecord, 'diagnosis' | 'notes'>,
  options: {
    ageYears?: number;
    ageGroup?: PatientAgeGroup;
    vitals?: Partial<ParsedVitals>;
  } = {},
): RecordVitalAnomalySummary {
  const parsed = { ...parseVitalsFromRecord(record), ...(options.vitals ?? {}) };
  const ageGroup: PatientAgeGroup =
    options.ageGroup ?? classifyAgeGroup(options.ageYears ?? parsed.inferredAgeYears);

  const evaluations: VitalAnomalyEvaluation[] = [];
  const anomalies: VitalAnomalyEvaluation[] = [];
  let highestSeverity: VitalAnomalySeverity = 'normal';

  for (const metric of VITAL_METRIC_ORDER) {
    const value = parsed[metric];
    if (typeof value !== 'number' || !Number.isFinite(value)) continue;
    const evaluation = evaluateVitalSign(metric, value, ageGroup);
    evaluations.push(evaluation);
    if (evaluation.severity !== 'normal') {
      anomalies.push(evaluation);
      if (evaluation.severity === 'critical') {
        highestSeverity = 'critical';
      } else if (highestSeverity === 'normal') {
        highestSeverity = 'warning';
      }
    }
  }

  return {
    highestSeverity,
    ageGroup,
    ageGroupLabel: AGE_GROUP_LABELS[ageGroup],
    evaluations,
    anomalies,
  };
}
