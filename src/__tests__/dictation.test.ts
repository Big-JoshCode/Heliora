import {
  appendDictation,
  computeAudioLevel,
  computeWaveformLevels,
  parseDictation,
} from '@/lib/dictation';

describe('parseDictation', () => {
  it('applies spoken punctuation and capitalises sentences', () => {
    expect(parseDictation('patient is afebrile period lungs clear comma no wheeze period')).toBe(
      'Patient is afebrile. Lungs clear, no wheeze.',
    );
  });

  it('handles line and paragraph commands', () => {
    expect(
      parseDictation('assessment colon stable next line plan colon follow up new paragraph signed'),
    ).toBe('Assessment: stable\nPlan: follow up\n\nSigned');
  });

  it('handles parentheses, slashes and question marks', () => {
    expect(
      parseDictation('BP 120 slash 80 open paren seated close paren any pain question mark'),
    ).toBe('BP 120/80 (seated) any pain?');
  });

  it('handles exclamation mark and empty input safely', () => {
    expect(parseDictation('urgent follow up exclamation mark')).toBe('Urgent follow up!');
    expect(parseDictation('')).toBe('');
  });
});

describe('appendDictation', () => {
  it('starts empty notes with the dictated text', () => {
    expect(appendDictation('', 'Stable.')).toBe('Stable.');
  });

  it('continues mid-sentence in lower case but keeps acronyms', () => {
    expect(appendDictation('History of', 'Hypertension.')).toBe('History of hypertension.');
    expect(appendDictation('History of', 'COPD.')).toBe('History of COPD.');
  });

  it('keeps the capital after a finished sentence', () => {
    expect(appendDictation('Stable.', 'Plan to discharge.')).toBe('Stable. Plan to discharge.');
  });
});

describe('waveform computation helpers', () => {
  it('returns zeroed bars for silence (128 centered) or empty input', () => {
    const silence = new Uint8Array(64).fill(128);
    expect(computeWaveformLevels(silence, 5)).toEqual([0, 0, 0, 0, 0]);
    expect(computeWaveformLevels(new Uint8Array(0), 4)).toEqual([0, 0, 0, 0]);
    expect(computeAudioLevel([0, 0, 0])).toBe(0);
  });

  it('produces normalized non-zero bar amplitudes in [0, 1] for active audio', () => {
    const samples = new Uint8Array(70);
    for (let i = 0; i < samples.length; i++) {
      samples[i] = i % 2 === 0 ? 180 : 76;
    }
    const bars = computeWaveformLevels(samples, 7);
    expect(bars).toHaveLength(7);
    for (const bar of bars) {
      expect(bar).toBeGreaterThan(0.5);
      expect(bar).toBeLessThanOrEqual(1);
    }
    expect(computeAudioLevel(bars)).toBeGreaterThan(0.5);
  });
});
