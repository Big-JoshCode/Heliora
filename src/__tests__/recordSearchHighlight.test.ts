/**
 * @jest-environment node
 */
import { createRecordIndex, highlightMatches } from '@/lib/recordSearch';
import type { MedicalRecord } from '@/types';

const rec = (i: number, extra: Partial<MedicalRecord> = {}): MedicalRecord => ({
  id: `r${i}`,
  date: new Date(Date.UTC(2025, i % 12, 1 + (i % 27))).toISOString(),
  doctorName: `Doctor ${i}`,
  diagnosis: `Finding ${i}`,
  patientAddress: 'G…',
  ...extra,
});

describe('highlightMatches (#280)', () => {
  it('flags matching words (prefix) and preserves the original text exactly', () => {
    const segments = highlightMatches('Chronic Hypertension, stage 2', 'hypertens');
    expect(segments.map((s) => s.text).join('')).toBe('Chronic Hypertension, stage 2');
    const matched = segments.filter((s) => s.match).map((s) => s.text.trim());
    expect(matched).toContain('Hypertension,');
  });

  it('highlights within one edit (fuzzy) but not two', () => {
    expect(highlightMatches('Asthma', 'asthna').some((s) => s.match)).toBe(true); // 1 substitution
    expect(highlightMatches('Asthma', 'asxhna').some((s) => s.match)).toBe(false); // 2 edits
  });

  it('returns a single non-matching segment for an empty query', () => {
    expect(highlightMatches('Diabetes', '')).toEqual([{ text: 'Diabetes', match: false }]);
  });
});

describe('createRecordIndex fuzzy ≤ 1 edit distance (#280)', () => {
  const records = [rec(1, { diagnosis: 'Hypertension' })];
  const search = createRecordIndex(records, { fuzzy: 1, prefix: true });

  it('matches a single-edit typo', () => {
    expect(search('hypertensionn').map((r) => r.id)).toEqual(['r1']); // 1 insertion
  });

  it('does not match a two-edit typo', () => {
    expect(search('hypertensionxy')).toEqual([]); // 2 insertions, not a prefix
  });
});

describe('query benchmark < 10ms across 1,000 records (#280)', () => {
  it('answers a fuzzy query in under 10ms', () => {
    const records = Array.from({ length: 1000 }, (_, i) =>
      rec(i, { diagnosis: `Diagnosis ${i} of the patient encounter`, notes: `note body ${i}` }),
    );
    const search = createRecordIndex(records, { fuzzy: 1, prefix: true });

    search('diagnosi 500'); // warm up JIT + caches

    let best = Infinity;
    for (let run = 0; run < 7; run++) {
      const t0 = performance.now();
      const hits = search('diagnosi 500'); // 1-edit typo of "diagnosis"
      best = Math.min(best, performance.now() - t0);
      expect(hits.length).toBeGreaterThan(0);
    }
    expect(best).toBeLessThan(10);
  });
});
