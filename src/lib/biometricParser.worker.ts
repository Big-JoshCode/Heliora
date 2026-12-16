/**
 * Dedicated Web Worker for continuous wearable biometric data ingestion (#79, #289).
 *
 * Stream-parses:
 *  - Apple Health XML exports (`export.xml`) in bounded memory chunks
 *  - Fitbit CSV exports (daily summary & intraday heart-rate/step/sleep CSV streams)
 *  - Wearable JSON exports (Google Fit Takeout, Fitbit JSON, generic continuous JSON streams)
 *
 * Aggregates daily resting & peak heart-rate trends alongside steps and sleep duration.
 */

export type BiometricMetricCategory =
  | 'resting_heart_rate'
  | 'peak_heart_rate'
  | 'step_count'
  | 'sleep';

export type WearableSource = 'Apple Health' | 'Fitbit' | 'Google Fit' | 'Wearable JSON';

export interface BiometricImportFilter {
  categories?: BiometricMetricCategory[];
  startDate?: string;
  endDate?: string;
}

export interface HelioraObservation {
  id: string;
  category: BiometricMetricCategory;
  code: string;
  display: string;
  date: string;
  value: number;
  unit: string;
  source: WearableSource;
  rawRecordCount: number;
}

export interface DailyBiometricTrend {
  date: string;
  source: WearableSource;
  restingHeartRateBpm?: number;
  peakHeartRateBpm?: number;
  avgHeartRateBpm?: number;
  minHeartRateBpm?: number;
  totalSteps?: number;
  sleepHours?: number;
  sampleCount: number;
}

export interface BiometricImportSummary {
  totalRecordsProcessed: number;
  totalDailyObservations: number;
  byCategory: Record<BiometricMetricCategory, number>;
  dateRange: { start: string | null; end: string | null };
  overallRestingAvgBpm: number | null;
  overallPeakMaxBpm: number | null;
}

export interface BiometricParseResult {
  observations: HelioraObservation[];
  dailyTrends: DailyBiometricTrend[];
  summary: BiometricImportSummary;
}

export interface WorkerParseRequest {
  id: string;
  op: 'parseAppleHealth' | 'parseFitbitCsv' | 'parseGoogleFit' | 'parseWearableJson' | 'auto';
  file?: File | Blob;
  content?: string;
  filename?: string;
  filter?: BiometricImportFilter;
  chunkSize?: number;
}

export type WorkerParseResponse =
  | {
      id: string;
      op: 'progress';
      processedBytes: number;
      totalBytes: number;
      recordsExtracted: number;
    }
  | {
      id: string;
      op: 'success';
      observations: HelioraObservation[];
      dailyTrends: DailyBiometricTrend[];
      summary: BiometricImportSummary;
    }
  | {
      id: string;
      op: 'error';
      message: string;
    };

interface DailyAccumulator {
  date: string;
  restingHeartRate?: { sum: number; count: number; min: number; max: number };
  generalHeartRate?: { sum: number; count: number; min: number; max: number; samples: number[] };
  explicitPeakHeartRate?: { max: number; count: number };
  stepCount?: { sum: number; count: number };
  sleepMinutes?: { sum: number; count: number; inBedMinutes?: number };
  sampleCount: number;
}

async function readBlobText(blob: Blob): Promise<string> {
  if (typeof blob.text === 'function') {
    return blob.text();
  }
  const buffer = await blob.arrayBuffer();
  return new TextDecoder().decode(buffer);
}

function getOrCreateAccumulator(
  map: Map<string, DailyAccumulator>,
  date: string,
): DailyAccumulator {
  let acc = map.get(date);
  if (!acc) {
    acc = { date, sampleCount: 0 };
    map.set(date, acc);
  }
  return acc;
}

function recordGeneralHeartRate(acc: DailyAccumulator, bpm: number): void {
  if (!acc.generalHeartRate) {
    acc.generalHeartRate = { sum: bpm, count: 1, min: bpm, max: bpm, samples: [bpm] };
  } else {
    acc.generalHeartRate.sum += bpm;
    acc.generalHeartRate.count += 1;
    if (bpm < acc.generalHeartRate.min) acc.generalHeartRate.min = bpm;
    if (bpm > acc.generalHeartRate.max) acc.generalHeartRate.max = bpm;
    if (acc.generalHeartRate.samples.length < 2000) {
      acc.generalHeartRate.samples.push(bpm);
    }
  }
  acc.sampleCount += 1;
}

function recordRestingHeartRate(acc: DailyAccumulator, bpm: number): void {
  if (!acc.restingHeartRate) {
    acc.restingHeartRate = { sum: bpm, count: 1, min: bpm, max: bpm };
  } else {
    acc.restingHeartRate.sum += bpm;
    acc.restingHeartRate.count += 1;
    if (bpm < acc.restingHeartRate.min) acc.restingHeartRate.min = bpm;
    if (bpm > acc.restingHeartRate.max) acc.restingHeartRate.max = bpm;
  }
  acc.sampleCount += 1;
}

function recordExplicitPeakHeartRate(acc: DailyAccumulator, bpm: number): void {
  if (!acc.explicitPeakHeartRate) {
    acc.explicitPeakHeartRate = { max: bpm, count: 1 };
  } else {
    if (bpm > acc.explicitPeakHeartRate.max) acc.explicitPeakHeartRate.max = bpm;
    acc.explicitPeakHeartRate.count += 1;
  }
  acc.sampleCount += 1;
}

function recordSteps(acc: DailyAccumulator, steps: number): void {
  if (!acc.stepCount) {
    acc.stepCount = { sum: steps, count: 1 };
  } else {
    acc.stepCount.sum += steps;
    acc.stepCount.count += 1;
  }
  acc.sampleCount += 1;
}

function recordSleepMinutes(acc: DailyAccumulator, minutes: number, inBedOnly = false): void {
  if (!acc.sleepMinutes) {
    acc.sleepMinutes = inBedOnly
      ? { sum: 0, count: 0, inBedMinutes: minutes }
      : { sum: minutes, count: 1 };
  } else if (inBedOnly) {
    acc.sleepMinutes.inBedMinutes = (acc.sleepMinutes.inBedMinutes ?? 0) + minutes;
  } else {
    acc.sleepMinutes.sum += minutes;
    acc.sleepMinutes.count += 1;
  }
  acc.sampleCount += 1;
}

function parseTimestampMs(raw: unknown): number | null {
  if (typeof raw === 'number') {
    if (raw > 1e16) return Math.floor(raw / 1e6); // nanoseconds
    if (raw > 1e11) return Math.floor(raw); // milliseconds
    if (raw > 1e8) return Math.floor(raw * 1000); // seconds
    return null;
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (/^\d+$/.test(trimmed)) {
      if (trimmed.length >= 16) {
        return parseInt(trimmed.slice(0, 13), 10);
      }
      if (trimmed.length >= 12) {
        return parseInt(trimmed, 10);
      }
      if (trimmed.length >= 9) {
        return parseInt(trimmed, 10) * 1000;
      }
    }
    const parsed = Date.parse(trimmed);
    return Number.isNaN(parsed) ? null : parsed;
  }
  return null;
}

function extractDateOnly(dateStr: string | undefined | null): string | null {
  if (!dateStr) return null;
  const trimmed = dateStr.trim();
  const isoMatch = trimmed.match(/^(\d{4}-\d{2}-\d{2})/);
  if (isoMatch?.[1]) return isoMatch[1];

  // Handle MM/DD/YYYY or MM/DD/YYYY HH:mm:ss (common in Fitbit CSV exports)
  const usMatch = trimmed.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})/);
  if (usMatch?.[1] && usMatch[2] && usMatch[3]) {
    const mm = usMatch[1].padStart(2, '0');
    const dd = usMatch[2].padStart(2, '0');
    return `${usMatch[3]}-${mm}-${dd}`;
  }

  const parsed = Date.parse(trimmed);
  if (!Number.isNaN(parsed)) {
    return new Date(parsed).toISOString().slice(0, 10);
  }
  return null;
}

function matchesDateFilter(date: string, filter?: BiometricImportFilter): boolean {
  if (filter?.startDate && date < filter.startDate) return false;
  if (filter?.endDate && date > filter.endDate) return false;
  return true;
}

function matchesCategoryFilter(
  category: BiometricMetricCategory,
  filter?: BiometricImportFilter,
): boolean {
  if (filter?.categories && filter.categories.length > 0) {
    return filter.categories.includes(category);
  }
  return true;
}

function findNextRecordStart(text: string, fromPos: number): number {
  let pos = fromPos;
  while (pos < text.length) {
    const idx = text.indexOf('<Record', pos);
    if (idx === -1) return -1;
    const nextChar = text[idx + 7];
    if (
      nextChar === ' ' ||
      nextChar === '\n' ||
      nextChar === '\r' ||
      nextChar === '\t' ||
      nextChar === '/' ||
      nextChar === '>'
    ) {
      return idx;
    }
    pos = idx + 7;
  }
  return -1;
}

function findTagClosingIndex(text: string, startIdx: number): number {
  let insideQuote = false;
  let quoteChar = '';
  for (let i = startIdx; i < text.length; i++) {
    const ch = text[i];
    if ((ch === '"' || ch === "'") && (i === 0 || text[i - 1] !== '\\')) {
      if (!insideQuote) {
        insideQuote = true;
        quoteChar = ch;
      } else if (ch === quoteChar) {
        insideQuote = false;
      }
    } else if (ch === '>' && !insideQuote) {
      return i;
    }
  }
  return -1;
}

function computeRestingEstimateFromSamples(samples: number[]): number {
  if (samples.length === 0) return 0;
  const sorted = [...samples].sort((a, b) => a - b);
  const idx = Math.floor((sorted.length - 1) * 0.1);
  return Math.round(sorted[idx] ?? sorted[0] ?? 0);
}

/**
 * Stream-parse Apple Health XML in bounded memory chunks (O(1) space per chunk).
 */
export async function streamParseAppleHealth(
  file: Blob,
  filter?: BiometricImportFilter,
  onProgress?: (processed: number, total: number, extracted: number) => void,
  chunkSize = 256 * 1024,
): Promise<BiometricParseResult> {
  const totalBytes = file.size;
  let offset = 0;
  let remainder = '';
  const dailyMap = new Map<string, DailyAccumulator>();
  let totalRawRecordsProcessed = 0;
  let lastProgressReport = 0;

  while (offset < totalBytes) {
    const sliceEnd = Math.min(offset + chunkSize, totalBytes);
    const blobSlice = file.slice(offset, sliceEnd);
    const chunkText = await readBlobText(blobSlice);
    const text = remainder + chunkText;
    offset = sliceEnd;

    let pos = 0;
    while (true) {
      const startIdx = findNextRecordStart(text, pos);
      if (startIdx === -1) {
        const lastLt = text.lastIndexOf('<');
        if (lastLt >= pos && lastLt > text.length - 15) {
          remainder = text.slice(lastLt);
        } else {
          remainder = '';
        }
        break;
      }

      const endIdx = findTagClosingIndex(text, startIdx);
      if (endIdx === -1) {
        remainder = text.slice(startIdx);
        break;
      }

      const tag = text.slice(startIdx, endIdx + 1);
      pos = endIdx + 1;

      const typeMatch = tag.match(/type="([^"]*)"/);
      if (!typeMatch?.[1]) continue;
      const type = typeMatch[1];

      if (
        type !== 'HKQuantityTypeIdentifierRestingHeartRate' &&
        type !== 'HKQuantityTypeIdentifierHeartRate' &&
        type !== 'HKQuantityTypeIdentifierStepCount' &&
        type !== 'HKCategoryTypeIdentifierSleepAnalysis'
      ) {
        continue;
      }

      totalRawRecordsProcessed++;

      const startDateMatch = tag.match(/startDate="([^"]*)"/);
      const endDateMatch = tag.match(/endDate="([^"]*)"/);
      const valueMatch = tag.match(/value="([^"]*)"/);

      const startDateStr = startDateMatch?.[1] ?? '';
      const endDateStr = endDateMatch?.[1] ?? startDateStr;
      const rawValue = valueMatch?.[1] ?? '';

      if (type === 'HKQuantityTypeIdentifierRestingHeartRate') {
        const date = extractDateOnly(startDateStr);
        if (date && matchesDateFilter(date, filter)) {
          const val = parseFloat(rawValue);
          if (!Number.isNaN(val) && val >= 30 && val <= 220) {
            recordRestingHeartRate(getOrCreateAccumulator(dailyMap, date), val);
          }
        }
      } else if (type === 'HKQuantityTypeIdentifierHeartRate') {
        const date = extractDateOnly(startDateStr);
        if (date && matchesDateFilter(date, filter)) {
          const val = parseFloat(rawValue);
          if (!Number.isNaN(val) && val >= 30 && val <= 240) {
            recordGeneralHeartRate(getOrCreateAccumulator(dailyMap, date), val);
          }
        }
      } else if (type === 'HKQuantityTypeIdentifierStepCount') {
        const date = extractDateOnly(startDateStr);
        if (date && matchesDateFilter(date, filter)) {
          const val = parseFloat(rawValue);
          if (!Number.isNaN(val) && val > 0 && val < 200000) {
            recordSteps(getOrCreateAccumulator(dailyMap, date), val);
          }
        }
      } else if (type === 'HKCategoryTypeIdentifierSleepAnalysis') {
        if (rawValue.includes('Awake')) continue;
        const startMs = parseTimestampMs(startDateStr);
        const endMs = parseTimestampMs(endDateStr);
        const date = extractDateOnly(endDateStr) ?? extractDateOnly(startDateStr);
        if (date && startMs !== null && endMs !== null && endMs > startMs) {
          if (matchesDateFilter(date, filter)) {
            const durationMinutes = (endMs - startMs) / (1000 * 60);
            if (durationMinutes > 0 && durationMinutes <= 24 * 60) {
              const isInBedOnly = rawValue.includes('InBed');
              recordSleepMinutes(
                getOrCreateAccumulator(dailyMap, date),
                durationMinutes,
                isInBedOnly,
              );
            }
          }
        }
      }
    }

    if (onProgress && (offset - lastProgressReport >= 512 * 1024 || offset >= totalBytes)) {
      lastProgressReport = offset;
      onProgress(offset, totalBytes, totalRawRecordsProcessed);
    }
  }

  return finalizeDailyMetrics(dailyMap, 'Apple Health', totalRawRecordsProcessed, filter);
}

/**
 * Splits a single RFC 4180 CSV line into trimmed fields.
 */
function parseCsvLine(line: string): string[] {
  const cells: string[] = [];
  let current = '';
  let inQuotes = false;

  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    const next = line[i + 1];
    if (ch === '"') {
      if (inQuotes && next === '"') {
        current += '"';
        i++;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === ',' && !inQuotes) {
      cells.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }
  cells.push(current.trim());
  return cells;
}

function parseNumericCell(raw: string | undefined): number | null {
  if (!raw) return null;
  const cleaned = raw.replace(/,/g, '').trim();
  if (!cleaned) return null;
  const num = parseFloat(cleaned);
  return Number.isNaN(num) ? null : num;
}

/**
 * Parses Fitbit CSV streams (both daily summary exports and continuous intraday HR/steps CSVs)
 * and aggregates daily resting & peak heart-rate trends, steps, and sleep.
 */
export function parseFitbitCsv(
  csvText: string,
  filter?: BiometricImportFilter,
  onProgress?: (processed: number, total: number, extracted: number) => void,
): BiometricParseResult {
  const lines = csvText.split(/\r?\n/);
  const dailyMap = new Map<string, DailyAccumulator>();
  let totalRawRecordsProcessed = 0;

  let headerIdx = -1;
  let normalizedHeaders: string[] = [];

  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i]?.trim() ?? '';
    if (!rawLine) continue;
    const cols = parseCsvLine(rawLine).map((h) => h.toLowerCase().replace(/[^a-z0-9]+/g, ''));
    const hasDateCol = cols.some(
      (c) =>
        c === 'date' ||
        c === 'time' ||
        c === 'timestamp' ||
        c === 'datetime' ||
        c === 'activitydate' ||
        c === 'starttime',
    );
    if (hasDateCol && cols.length >= 2) {
      headerIdx = i;
      normalizedHeaders = cols;
      break;
    }
  }

  if (headerIdx === -1) {
    throw new Error('Fitbit CSV header row not found. Expected a Date/Time column.');
  }

  const findCol = (candidates: string[]): number =>
    normalizedHeaders.findIndex((h) => candidates.includes(h));

  const dateCol = findCol(['date', 'time', 'timestamp', 'datetime', 'activitydate', 'starttime']);
  const restingHrCol = findCol(['restingheartrate', 'restinghr', 'restingbpm', 'rhr']);
  const peakHrCol = findCol(['peakheartrate', 'peakhr', 'maxheartrate', 'maxbpm', 'peakbpm']);
  const hrCol = findCol(['heartrate', 'bpm', 'value', 'heartratebpm', 'hr']);
  const stepsCol = findCol(['steps', 'stepcount', 'totalsteps']);
  const sleepMinCol = findCol(['minutesasleep', 'sleepminutes', 'asleepminutes', 'sleepmin']);
  const sleepHoursCol = findCol(['sleephours', 'hoursasleep']);

  const totalBytes = csvText.length;

  for (let i = headerIdx + 1; i < lines.length; i++) {
    const rawLine = lines[i]?.trim() ?? '';
    if (!rawLine) continue;
    const cells = parseCsvLine(rawLine);
    const rawDate = cells[dateCol];
    const date = extractDateOnly(rawDate);
    if (!date || !matchesDateFilter(date, filter)) continue;

    let rowHasMetric = false;
    const acc = getOrCreateAccumulator(dailyMap, date);

    if (restingHrCol >= 0) {
      const rhr = parseNumericCell(cells[restingHrCol]);
      if (rhr !== null && rhr >= 30 && rhr <= 220) {
        recordRestingHeartRate(acc, rhr);
        rowHasMetric = true;
      }
    }

    if (peakHrCol >= 0) {
      const peak = parseNumericCell(cells[peakHrCol]);
      if (peak !== null && peak >= 40 && peak <= 240) {
        recordExplicitPeakHeartRate(acc, peak);
        rowHasMetric = true;
      }
    }

    if (hrCol >= 0) {
      const hr = parseNumericCell(cells[hrCol]);
      if (hr !== null && hr >= 30 && hr <= 240) {
        recordGeneralHeartRate(acc, hr);
        rowHasMetric = true;
      }
    }

    if (stepsCol >= 0) {
      const steps = parseNumericCell(cells[stepsCol]);
      if (steps !== null && steps > 0 && steps < 200000) {
        recordSteps(acc, steps);
        rowHasMetric = true;
      }
    }

    if (sleepMinCol >= 0) {
      const mins = parseNumericCell(cells[sleepMinCol]);
      if (mins !== null && mins > 0 && mins <= 24 * 60) {
        recordSleepMinutes(acc, mins);
        rowHasMetric = true;
      }
    } else if (sleepHoursCol >= 0) {
      const hrs = parseNumericCell(cells[sleepHoursCol]);
      if (hrs !== null && hrs > 0 && hrs <= 24) {
        recordSleepMinutes(acc, hrs * 60);
        rowHasMetric = true;
      }
    }

    if (rowHasMetric) {
      totalRawRecordsProcessed++;
    }
  }

  onProgress?.(totalBytes, totalBytes, totalRawRecordsProcessed);

  return finalizeDailyMetrics(dailyMap, 'Fitbit', totalRawRecordsProcessed, filter);
}

/**
 * Parses Google Fit Takeout JSON, Fitbit JSON exports, or generic continuous wearable JSON arrays.
 */
export function parseWearableJson(
  jsonText: string,
  filter?: BiometricImportFilter,
): BiometricParseResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText);
  } catch {
    throw new Error('Invalid JSON payload for wearable biometric data.');
  }

  const dailyMap = new Map<string, DailyAccumulator>();
  let totalRawRecordsProcessed = 0;
  let source: WearableSource = 'Wearable JSON';

  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
    const obj = parsed as Record<string, unknown>;

    // 1. Google Fit Takeout format (`point` or `bucket`)
    if (Array.isArray(obj.point) || Array.isArray(obj.bucket)) {
      source = 'Google Fit';
      const points: Array<Record<string, unknown>> = [];
      if (Array.isArray(obj.point)) {
        for (const p of obj.point) {
          if (p && typeof p === 'object') points.push(p as Record<string, unknown>);
        }
      }
      if (Array.isArray(obj.bucket)) {
        for (const b of obj.bucket) {
          if (b && typeof b === 'object' && Array.isArray((b as Record<string, unknown>).dataset)) {
            for (const ds of (b as Record<string, unknown>).dataset as Array<Record<string, unknown>>) {
              if (Array.isArray(ds.point)) {
                for (const p of ds.point) {
                  if (p && typeof p === 'object') points.push(p as Record<string, unknown>);
                }
              }
            }
          }
        }
      }

      for (const pt of points) {
        const dataType = String(pt.dataTypeName ?? '');
        const startMs = parseTimestampMs(pt.startTimeNanos ?? pt.startTimeMillis);
        const endMs = parseTimestampMs(pt.endTimeNanos ?? pt.endTimeMillis) ?? startMs;
        if (startMs === null) continue;
        const dateStr = new Date(endMs ?? startMs).toISOString().slice(0, 10);
        if (!matchesDateFilter(dateStr, filter)) continue;

        const values = Array.isArray(pt.value) ? (pt.value as Array<Record<string, unknown>>) : [];
        const firstVal = values[0];
        const numericVal =
          typeof firstVal?.fpVal === 'number'
            ? firstVal.fpVal
            : typeof firstVal?.intVal === 'number'
              ? firstVal.intVal
              : null;

        if (dataType.includes('heart_rate') && numericVal !== null) {
          if (numericVal >= 30 && numericVal <= 240) {
            recordGeneralHeartRate(getOrCreateAccumulator(dailyMap, dateStr), numericVal);
            totalRawRecordsProcessed++;
          }
        } else if (dataType.includes('step_count') && numericVal !== null) {
          if (numericVal > 0 && numericVal < 200000) {
            recordSteps(getOrCreateAccumulator(dailyMap, dateStr), numericVal);
            totalRawRecordsProcessed++;
          }
        } else if (dataType.includes('sleep') && endMs !== null && endMs > startMs) {
          if (numericVal === 1) continue; // Google Fit sleep stage 1 = AWAKE
          const durationMinutes = (endMs - startMs) / (1000 * 60);
          if (durationMinutes > 0 && durationMinutes <= 24 * 60) {
            recordSleepMinutes(getOrCreateAccumulator(dailyMap, dateStr), durationMinutes);
            totalRawRecordsProcessed++;
          }
        }
      }
      return finalizeDailyMetrics(dailyMap, source, totalRawRecordsProcessed, filter);
    }

    // 2. Fitbit JSON format (`activities-heart`, `sleep`, `activities-steps`)
    if (
      Array.isArray(obj['activities-heart']) ||
      Array.isArray(obj.sleep) ||
      Array.isArray(obj['activities-steps'])
    ) {
      source = 'Fitbit';
      const heartDays = Array.isArray(obj['activities-heart'])
        ? (obj['activities-heart'] as Array<Record<string, unknown>>)
        : [];
      for (const day of heartDays) {
        const date = extractDateOnly(String(day.dateTime ?? ''));
        if (!date || !matchesDateFilter(date, filter)) continue;
        const valObj = day.value as Record<string, unknown> | undefined;
        const rhr = typeof valObj?.restingHeartRate === 'number' ? valObj.restingHeartRate : null;
        if (rhr !== null && rhr >= 30 && rhr <= 220) {
          recordRestingHeartRate(getOrCreateAccumulator(dailyMap, date), rhr);
          totalRawRecordsProcessed++;
        }
        const zones = Array.isArray(valObj?.heartRateZones)
          ? (valObj.heartRateZones as Array<Record<string, unknown>>)
          : [];
        for (const z of zones) {
          if (typeof z.max === 'number' && typeof z.minutes === 'number' && z.minutes > 0) {
            recordExplicitPeakHeartRate(getOrCreateAccumulator(dailyMap, date), z.max);
          }
        }
      }

      const intraday = obj['activities-heart-intraday'] as Record<string, unknown> | undefined;
      const intradayDate =
        extractDateOnly(String(heartDays[0]?.dateTime ?? '')) ?? new Date().toISOString().slice(0, 10);
      if (intraday && Array.isArray(intraday.dataset) && matchesDateFilter(intradayDate, filter)) {
        for (const sample of intraday.dataset as Array<Record<string, unknown>>) {
          const bpm = typeof sample.value === 'number' ? sample.value : null;
          if (bpm !== null && bpm >= 30 && bpm <= 240) {
            recordGeneralHeartRate(getOrCreateAccumulator(dailyMap, intradayDate), bpm);
            totalRawRecordsProcessed++;
          }
        }
      }

      const stepsDays = Array.isArray(obj['activities-steps'])
        ? (obj['activities-steps'] as Array<Record<string, unknown>>)
        : [];
      for (const day of stepsDays) {
        const date = extractDateOnly(String(day.dateTime ?? ''));
        const steps = parseNumericCell(String(day.value ?? ''));
        if (date && steps !== null && steps > 0 && matchesDateFilter(date, filter)) {
          recordSteps(getOrCreateAccumulator(dailyMap, date), steps);
          totalRawRecordsProcessed++;
        }
      }

      const sleepEntries = Array.isArray(obj.sleep)
        ? (obj.sleep as Array<Record<string, unknown>>)
        : [];
      for (const entry of sleepEntries) {
        const date = extractDateOnly(String(entry.dateOfSleep ?? entry.endTime ?? ''));
        const mins = typeof entry.minutesAsleep === 'number' ? entry.minutesAsleep : null;
        if (date && mins !== null && mins > 0 && matchesDateFilter(date, filter)) {
          recordSleepMinutes(getOrCreateAccumulator(dailyMap, date), mins);
          totalRawRecordsProcessed++;
        }
      }

      return finalizeDailyMetrics(dailyMap, source, totalRawRecordsProcessed, filter);
    }
  }

  // 3. Generic continuous wearable JSON stream (array or `{ records | samples | data: [...] }`)
  const rows: Array<Record<string, unknown>> = Array.isArray(parsed)
    ? (parsed as Array<Record<string, unknown>>)
    : parsed && typeof parsed === 'object'
      ? ((((parsed as Record<string, unknown>).records ??
          (parsed as Record<string, unknown>).samples ??
          (parsed as Record<string, unknown>).data) as Array<Record<string, unknown>>) ?? [])
      : [];

  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    const rawDate = row.timestamp ?? row.date ?? row.dateTime ?? row.time;
    let date: string | null = null;
    if (typeof rawDate === 'number') {
      const ms = parseTimestampMs(rawDate);
      date = ms !== null ? new Date(ms).toISOString().slice(0, 10) : null;
    } else if (typeof rawDate === 'string') {
      date = extractDateOnly(rawDate);
    }
    if (!date || !matchesDateFilter(date, filter)) continue;

    const acc = getOrCreateAccumulator(dailyMap, date);
    let matched = false;

    const rhr = typeof row.restingHeartRate === 'number' ? row.restingHeartRate : null;
    if (rhr !== null && rhr >= 30 && rhr <= 220) {
      recordRestingHeartRate(acc, rhr);
      matched = true;
    }

    const peakHr = typeof row.peakHeartRate === 'number' ? row.peakHeartRate : null;
    if (peakHr !== null && peakHr >= 40 && peakHr <= 240) {
      recordExplicitPeakHeartRate(acc, peakHr);
      matched = true;
    }

    const hr =
      typeof row.heartRate === 'number'
        ? row.heartRate
        : typeof row.bpm === 'number'
          ? row.bpm
          : null;
    if (hr !== null && hr >= 30 && hr <= 240) {
      recordGeneralHeartRate(acc, hr);
      matched = true;
    }

    const steps = typeof row.steps === 'number' ? row.steps : null;
    if (steps !== null && steps > 0 && steps < 200000) {
      recordSteps(acc, steps);
      matched = true;
    }

    const sleepMins = typeof row.sleepMinutes === 'number' ? row.sleepMinutes : null;
    if (sleepMins !== null && sleepMins > 0 && sleepMins <= 24 * 60) {
      recordSleepMinutes(acc, sleepMins);
      matched = true;
    }

    if (matched) totalRawRecordsProcessed++;
  }

  return finalizeDailyMetrics(dailyMap, source, totalRawRecordsProcessed, filter);
}

function finalizeDailyMetrics(
  dailyMap: Map<string, DailyAccumulator>,
  source: WearableSource,
  totalRawRecordsProcessed: number,
  filter?: BiometricImportFilter,
): BiometricParseResult {
  const sortedDates = Array.from(dailyMap.keys()).sort();
  const observations: HelioraObservation[] = [];
  const dailyTrends: DailyBiometricTrend[] = [];

  let restingSum = 0;
  let restingCount = 0;
  let overallPeakMaxBpm: number | null = null;

  for (const date of sortedDates) {
    const acc = dailyMap.get(date);
    if (!acc) continue;

    // Resolve resting HR: explicit resting HR average, or 10th-percentile of intraday HR samples
    let restingBpm: number | undefined;
    let restingSampleCount = 0;
    if (acc.restingHeartRate && acc.restingHeartRate.count > 0) {
      restingBpm = Math.round(acc.restingHeartRate.sum / acc.restingHeartRate.count);
      restingSampleCount = acc.restingHeartRate.count;
    } else if (acc.generalHeartRate && acc.generalHeartRate.count > 0) {
      restingBpm = computeRestingEstimateFromSamples(acc.generalHeartRate.samples);
      restingSampleCount = acc.generalHeartRate.count;
    }

    // Resolve peak HR: max of explicit peak HR and intraday HR max
    const peakCandidates: number[] = [];
    if (acc.explicitPeakHeartRate) peakCandidates.push(acc.explicitPeakHeartRate.max);
    if (acc.generalHeartRate) peakCandidates.push(acc.generalHeartRate.max);
    const peakBpm =
      peakCandidates.length > 0 ? Math.round(Math.max(...peakCandidates)) : undefined;

    const avgBpm =
      acc.generalHeartRate && acc.generalHeartRate.count > 0
        ? Math.round(acc.generalHeartRate.sum / acc.generalHeartRate.count)
        : restingBpm;

    const minBpm =
      acc.generalHeartRate?.min ?? acc.restingHeartRate?.min;

    const totalSteps =
      acc.stepCount && acc.stepCount.count > 0 ? Math.round(acc.stepCount.sum) : undefined;

    let sleepHours: number | undefined;
    if (acc.sleepMinutes) {
      const activeMins =
        acc.sleepMinutes.sum > 0 ? acc.sleepMinutes.sum : (acc.sleepMinutes.inBedMinutes ?? 0);
      if (activeMins > 0) {
        sleepHours = parseFloat((activeMins / 60).toFixed(2));
      }
    }

    if (restingBpm !== undefined) {
      restingSum += restingBpm;
      restingCount += 1;
      if (matchesCategoryFilter('resting_heart_rate', filter)) {
        observations.push({
          id: `obs-rhr-${date}`,
          category: 'resting_heart_rate',
          code: '40443-4',
          display: 'Resting Heart Rate',
          date,
          value: restingBpm,
          unit: 'bpm',
          source,
          rawRecordCount: restingSampleCount,
        });
      }
    }

    if (peakBpm !== undefined) {
      if (overallPeakMaxBpm === null || peakBpm > overallPeakMaxBpm) {
        overallPeakMaxBpm = peakBpm;
      }
      if (matchesCategoryFilter('peak_heart_rate', filter)) {
        observations.push({
          id: `obs-peak-hr-${date}`,
          category: 'peak_heart_rate',
          code: '8867-4',
          display: 'Peak Heart Rate',
          date,
          value: peakBpm,
          unit: 'bpm',
          source,
          rawRecordCount:
            (acc.generalHeartRate?.count ?? 0) + (acc.explicitPeakHeartRate?.count ?? 0),
        });
      }
    }

    if (totalSteps !== undefined && matchesCategoryFilter('step_count', filter)) {
      observations.push({
        id: `obs-steps-${date}`,
        category: 'step_count',
        code: '55423-8',
        display: 'Daily Step Count',
        date,
        value: totalSteps,
        unit: 'steps',
        source,
        rawRecordCount: acc.stepCount?.count ?? 1,
      });
    }

    if (sleepHours !== undefined && matchesCategoryFilter('sleep', filter)) {
      observations.push({
        id: `obs-sleep-${date}`,
        category: 'sleep',
        code: '93832-4',
        display: 'Sleep Duration',
        date,
        value: sleepHours,
        unit: 'hours',
        source,
        rawRecordCount: acc.sleepMinutes?.count || 1,
      });
    }

    dailyTrends.push({
      date,
      source,
      ...(restingBpm !== undefined ? { restingHeartRateBpm: restingBpm } : {}),
      ...(peakBpm !== undefined ? { peakHeartRateBpm: peakBpm } : {}),
      ...(avgBpm !== undefined ? { avgHeartRateBpm: avgBpm } : {}),
      ...(minBpm !== undefined ? { minHeartRateBpm: Math.round(minBpm) } : {}),
      ...(totalSteps !== undefined ? { totalSteps } : {}),
      ...(sleepHours !== undefined ? { sleepHours } : {}),
      sampleCount: acc.sampleCount,
    });
  }

  const byCategory: Record<BiometricMetricCategory, number> = {
    resting_heart_rate: 0,
    peak_heart_rate: 0,
    step_count: 0,
    sleep: 0,
  };

  let earliest: string | null = null;
  let latest: string | null = null;
  for (const obs of observations) {
    byCategory[obs.category] = (byCategory[obs.category] ?? 0) + 1;
    if (!earliest || obs.date < earliest) earliest = obs.date;
    if (!latest || obs.date > latest) latest = obs.date;
  }

  return {
    observations,
    dailyTrends,
    summary: {
      totalRecordsProcessed: totalRawRecordsProcessed,
      totalDailyObservations: observations.length,
      byCategory,
      dateRange: { start: earliest, end: latest },
      overallRestingAvgBpm: restingCount > 0 ? Math.round(restingSum / restingCount) : null,
      overallPeakMaxBpm,
    },
  };
}

/**
 * Auto-detects Apple Health XML, Fitbit CSV, or Wearable JSON and executes the matching parser.
 */
export async function parseWearableAuto(
  input: { file?: Blob; content?: string; filename?: string },
  filter?: BiometricImportFilter,
  onProgress?: (processed: number, total: number, extracted: number) => void,
  chunkSize?: number,
): Promise<BiometricParseResult> {
  const lowerName = (input.filename ?? '').toLowerCase();
  const sampleText =
    input.content !== undefined
      ? input.content.slice(0, 512).trimStart()
      : input.file
        ? (await readBlobText(input.file.slice(0, 512))).trimStart()
        : '';

  if (lowerName.endsWith('.xml') || sampleText.startsWith('<?xml') || sampleText.startsWith('<HealthData')) {
    const blob = input.file ?? new Blob([input.content ?? ''], { type: 'text/xml' });
    return streamParseAppleHealth(blob, filter, onProgress, chunkSize);
  }

  if (lowerName.endsWith('.json') || sampleText.startsWith('{') || sampleText.startsWith('[')) {
    const text = input.content ?? (input.file ? await readBlobText(input.file) : '');
    return parseWearableJson(text, filter);
  }

  const text = input.content ?? (input.file ? await readBlobText(input.file) : '');
  return parseFitbitCsv(text, filter, onProgress);
}

/**
 * Processes a single WorkerParseRequest and returns the corresponding WorkerParseResponse.
 * Exported for direct unit testing of the worker protocol.
 */
export async function handleBiometricWorkerRequest(
  request: WorkerParseRequest,
  emitProgress?: (msg: Extract<WorkerParseResponse, { op: 'progress' }>) => void,
): Promise<Exclude<WorkerParseResponse, { op: 'progress' }>> {
  const { id, op, file, content, filename, filter, chunkSize } = request;
  const onProgress = (processedBytes: number, totalBytes: number, recordsExtracted: number) => {
    emitProgress?.({ id, op: 'progress', processedBytes, totalBytes, recordsExtracted });
  };

  try {
    let result: BiometricParseResult;
    if (op === 'parseAppleHealth') {
      const blob = file ?? (content !== undefined ? new Blob([content], { type: 'text/xml' }) : null);
      if (!blob) throw new Error('File or content payload missing for Apple Health parsing.');
      result = await streamParseAppleHealth(blob, filter, onProgress, chunkSize);
    } else if (op === 'parseFitbitCsv') {
      const csvText = content ?? (file ? await readBlobText(file) : '');
      if (!csvText) throw new Error('No CSV content provided for Fitbit parsing.');
      result = parseFitbitCsv(csvText, filter, onProgress);
    } else if (op === 'parseGoogleFit' || op === 'parseWearableJson') {
      const jsonText = content ?? (file ? await readBlobText(file) : '');
      if (!jsonText) throw new Error('No JSON content provided for wearable parsing.');
      result = parseWearableJson(jsonText, filter);
    } else if (op === 'auto') {
      result = await parseWearableAuto(
        {
          ...(file !== undefined ? { file } : {}),
          ...(content !== undefined ? { content } : {}),
          ...(filename !== undefined ? { filename } : {}),
        },
        filter,
        onProgress,
        chunkSize,
      );
    } else {
      throw new Error(`Unsupported worker operation: ${String(op)}`);
    }

    return {
      id,
      op: 'success',
      observations: result.observations,
      dailyTrends: result.dailyTrends,
      summary: result.summary,
    };
  } catch (err: unknown) {
    return {
      id,
      op: 'error',
      message: err instanceof Error ? err.message : String(err),
    };
  }
}

// Dedicated Web Worker message listener
if (typeof self !== 'undefined' && typeof self.addEventListener === 'function' && 'postMessage' in self) {
  self.addEventListener('message', (e: MessageEvent<WorkerParseRequest>) => {
    void (async () => {
      const response = await handleBiometricWorkerRequest(e.data, (progressMsg) => {
        self.postMessage(progressMsg);
      });
      self.postMessage(response);
    })();
  });
}
