import MiniSearch, { type SearchOptions } from 'minisearch';
import type { MedicalRecord } from '@/types';

export interface RecordFilters {
  /** Inclusive ISO dates (YYYY-MM-DD). */
  from?: string;
  to?: string;
  specialty?: string;
  classification?: string;
}

/**
 * In-memory full-text index over decrypted records. It is never serialized, so no
 * plaintext leaves the heap; drop the reference to discard it.
 *
 * `searchOptions` overrides the defaults; e.g. `{ fuzzy: 1 }` caps matching at an
 * absolute edit distance of 1 (MiniSearch treats a number ≥ 1 as an absolute
 * maximum edit distance). Search is O(q) in matched postings per query term.
 */
export function createRecordIndex(records: MedicalRecord[], searchOptions?: SearchOptions) {
  const index = new MiniSearch<MedicalRecord>({
    fields: ['diagnosis', 'prescription', 'notes', 'doctorName'],
    searchOptions: { prefix: true, fuzzy: 0.2, boost: { diagnosis: 2 }, ...searchOptions },
  });
  index.addAll(records);
  const byId = new Map(records.map((r) => [r.id, r]));

  return (query: string, filters: RecordFilters = {}): MedicalRecord[] => {
    const hits = query.trim() ? index.search(query).map((h) => byId.get(h.id)!) : records;
    const to = filters.to ? Date.parse(filters.to) + 86_400_000 : Infinity; // end of day
    const from = filters.from ? Date.parse(filters.from) : -Infinity;
    return hits.filter((r) => {
      const t = Date.parse(r.date);
      return (
        t >= from &&
        t < to &&
        (!filters.specialty || r.providerSpecialty === filters.specialty) &&
        (!filters.classification || r.classification === filters.classification)
      );
    });
  };
}

/* ─── Search-term highlighting (#280) ──────────────────────────────────── */

export interface HighlightSegment {
  text: string;
  /** True when this run of the original text matches a query term. */
  match: boolean;
}

/**
 * Bounded Levenshtein test with early exit: true when `a` and `b` are within
 * `max` edits. Time O(|a|·|b|) worst case (query terms are short); space O(|b|).
 */
function withinEditDistance(a: string, b: string, max: number): boolean {
  if (Math.abs(a.length - b.length) > max) return false;
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const curr = [i];
    let rowMin = i;
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      const v = Math.min(prev[j]! + 1, curr[j - 1]! + 1, prev[j - 1]! + cost);
      curr.push(v);
      if (v < rowMin) rowMin = v;
    }
    if (rowMin > max) return false; // no cell in this row can still reach ≤ max
    prev = curr;
  }
  return prev[b.length]! <= max;
}

/**
 * Splits `text` into segments flagged as matching the query, for UI highlighting.
 * A word matches on prefix or within `maxEditDistance` edits (default 1), mirroring
 * the index's prefix + fuzzy search. Time O(n) in the length of `text`.
 */
export function highlightMatches(text: string, query: string, maxEditDistance = 1): HighlightSegment[] {
  if (!text) return [];
  const terms = query
    .toLowerCase()
    .split(/\s+/)
    .map((t) => t.replace(/[^a-z0-9]+/g, ''))
    .filter(Boolean);
  if (terms.length === 0) return [{ text, match: false }];

  const raw: HighlightSegment[] = [];
  for (const part of text.split(/(\s+)/)) {
    if (!part) continue;
    const normalized = part.toLowerCase().replace(/[^a-z0-9]+/g, '');
    const match =
      normalized.length > 0 &&
      terms.some(
        (t) => normalized.startsWith(t) || (t.length > 2 && withinEditDistance(normalized, t, maxEditDistance)),
      );
    raw.push({ text: part, match });
  }

  // Coalesce adjacent runs with the same flag for cleaner rendering.
  return raw.reduce<HighlightSegment[]>((acc, seg) => {
    const last = acc[acc.length - 1];
    if (last && last.match === seg.match) last.text += seg.text;
    else acc.push({ ...seg });
    return acc;
  }, []);
}
