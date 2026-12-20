/**
 * Clinical dictation helpers: turns raw speech-recognition transcripts into
 * formatted notes by applying spoken punctuation/formatting commands.
 */

/** Terms passed to the recogniser as hints so it prefers medical spellings. */
export const MEDICAL_VOCABULARY = [
  'hypertension',
  'tachycardia',
  'bradycardia',
  'dyspnea',
  'edema',
  'auscultation',
  'bilateral',
  'afebrile',
  'normocephalic',
  'erythema',
  'myocardial infarction',
  'atrial fibrillation',
  'COPD',
  'metformin',
  'lisinopril',
  'amoxicillin',
  'ibuprofen',
  'milligrams',
  'PRN',
  'BID',
  'TID',
  'QID',
  'subcutaneous',
  'intravenous',
];

// Precompiled single-pass punctuation command table (multi-word commands ordered before shorter tokens).
const COMMAND_MAP: Readonly<Record<string, string>> = {
  'new paragraph': '\n\n',
  'next line': '\n',
  'new line': '\n',
  'full stop': '.',
  period: '.',
  comma: ',',
  colon: ':',
  semicolon: ';',
  'question mark': '?',
  'exclamation mark': '!',
  'exclamation point': '!',
  hyphen: '-',
  slash: '/',
  'open parenthesis': '(',
  'open paren': '(',
  'close parenthesis': ')',
  'close paren': ')',
};

// Matches spoken commands with surrounding spacing rules in a single O(N) pass.
const COMMAND_PATTERN =
  /(?:\s*\b(new paragraph|next line|new line|hyphen|slash)\b\s*|\s*\b(full stop|period|comma|colon|semicolon|question mark|exclamation mark|exclamation point|close parenthesis|close paren)\b|\b(open parenthesis|open paren)\b\s*)/gi;

/**
 * Applies spoken commands ("period", "new paragraph", "next line", …) and
 * capitalises sentence starts.
 *
 * Time Complexity: O(N) single-pass command replacement + O(N) normalization where N = transcript.length.
 * Space Complexity: O(N) for the formatted output string; O(1) auxiliary command table.
 */
export function parseDictation(transcript: string): string {
  if (!transcript) return '';

  const text = transcript.replace(
    COMMAND_PATTERN,
    (_match, bothSides?: string, leftOnly?: string, rightOnly?: string) => {
      const token = (bothSides ?? leftOnly ?? rightOnly ?? '').toLowerCase();
      return COMMAND_MAP[token] ?? '';
    },
  );

  return text
    .replace(/[ \t]+/g, ' ')
    .replace(/([.?!:;,)])(?=[^\s\n.?!:;,)])/g, '$1 ')
    .replace(/(^|[.?!]\s+|\n)([a-z])/g, (_, lead: string, ch: string) => lead + ch.toUpperCase())
    .replace(/ +\n/g, '\n')
    .replace(/\n +/g, '\n');
}

/** Joins dictated text onto existing notes with a single separating space where needed. */
export function appendDictation(existing: string, dictated: string): string {
  if (!dictated) return existing;
  // Continuing mid-sentence: undo the sentence-start capital ("Bilateral" → "bilateral"), but keep acronyms.
  if (existing && !/[.?!\n]\s*$/.test(existing) && /^[A-Z][a-z]/.test(dictated))
    dictated = dictated[0]!.toLowerCase() + dictated.slice(1);
  if (!existing || /\s$/.test(existing) || dictated.startsWith('\n')) return existing + dictated;
  return `${existing} ${dictated}`;
}

export const DEFAULT_WAVEFORM_BAR_COUNT = 7;

export const EMPTY_WAVEFORM_BARS: readonly number[] = Object.freeze(
  Array.from({ length: DEFAULT_WAVEFORM_BAR_COUNT }, () => 0),
);

/**
 * Computes normalized `[0, 1]` waveform bar amplitudes from Web Audio API
 * `AnalyserNode.getByteTimeDomainData()` samples (0–255 centered at 128).
 *
 * Time Complexity: O(N) single linear scan over `samples`.
 * Space Complexity: O(B) where B = `barCount` (constant, default 7).
 */
export function computeWaveformLevels(
  samples: ArrayLike<number>,
  barCount: number = DEFAULT_WAVEFORM_BAR_COUNT,
): number[] {
  const safeBars = Math.max(1, Math.floor(barCount));
  const length = samples.length;
  if (length === 0) {
    return Array.from({ length: safeBars }, () => 0);
  }

  const bars = new Array<number>(safeBars);
  const bucketSize = Math.max(1, Math.floor(length / safeBars));

  for (let b = 0; b < safeBars; b++) {
    const start = b * bucketSize;
    const end = b === safeBars - 1 ? length : Math.min(length, start + bucketSize);
    if (start >= end) {
      bars[b] = 0;
      continue;
    }

    let sumSquares = 0;
    for (let i = start; i < end; i++) {
      const normalized = ((samples[i] ?? 128) - 128) / 128;
      sumSquares += normalized * normalized;
    }
    const rms = Math.sqrt(sumSquares / (end - start));
    bars[b] = Math.min(1, Number((rms * 2.5).toFixed(3)));
  }

  return bars;
}

/**
 * Computes overall normalized microphone level in `[0, 1]` from waveform bars.
 * Time Complexity: O(B), Space Complexity: O(1).
 */
export function computeAudioLevel(bars: readonly number[]): number {
  if (bars.length === 0) return 0;
  let sum = 0;
  for (let i = 0; i < bars.length; i++) {
    sum += bars[i] ?? 0;
  }
  return Math.min(1, Number((sum / bars.length).toFixed(3)));
}
