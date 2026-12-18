import { useCallback, useMemo, useState } from 'react';
import type { MedicalRecord } from '@/types';
import { createRecordIndex, highlightMatches, type RecordFilters } from '@/lib/recordSearch';

const facet = (records: MedicalRecord[], key: 'providerSpecialty' | 'classification') =>
  [...new Set(records.map((r) => r[key]).filter(Boolean))] as string[];

/** Search state + results over `records`; the index is rebuilt in memory when they change. */
export function useRecordSearch(records: MedicalRecord[]) {
  const [query, setQuery] = useState('');
  const [filters, setFilters] = useState<RecordFilters>({});
  // fuzzy: 1 → match within a single edit (MiniSearch treats ≥1 as absolute edit distance).
  const search = useMemo(() => createRecordIndex(records, { fuzzy: 1, prefix: true }), [records]);
  const results = useMemo(() => search(query, filters), [search, query, filters]);
  const specialties = useMemo(() => facet(records, 'providerSpecialty'), [records]);
  const classifications = useMemo(() => facet(records, 'classification'), [records]);
  /** Highlights the current query within a field value, for result rendering. */
  const highlight = useCallback((text: string) => highlightMatches(text, query), [query]);
  return { query, setQuery, filters, setFilters, results, specialties, classifications, highlight };
}

export type RecordSearchState = ReturnType<typeof useRecordSearch>;
