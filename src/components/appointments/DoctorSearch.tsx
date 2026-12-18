'use client';

import { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import { useQuery } from '@tanstack/react-query';
import {
  fetchDoctors,
  serializeDoctorSearchParams,
  type DoctorFeeCurrency,
  type DoctorSearchFilters,
} from '@/services/api.service';
import type { Doctor } from '@/types';
import { Loader2, RotateCcw, SlidersHorizontal } from 'lucide-react';
import DoctorCard from '@/components/doctor/DoctorCard';

export const SPECIALTIES = [
  'All',
  'General',
  'Cardiology',
  'Dermatology',
  'Neurology',
  'Pediatrics',
  'Internal Medicine',
  'Psychiatry',
] as const;

export const SUPPORTED_LANGUAGES = [
  'English',
  'Spanish',
  'French',
  'Mandarin',
  'Arabic',
  'Hindi',
] as const;

export const FEE_LIMITS: Record<DoctorFeeCurrency, { min: number; max: number; step: number }> = {
  XLM: { min: 0, max: 500, step: 5 },
  USD: { min: 0, max: 500, step: 5 },
};

const DEBOUNCE_MS = 300;

interface Props {
  onSelect: (doctor: Doctor) => void;
}

export default function DoctorSearch({ onSelect }: Props) {
  const [specialty, setSpecialty] = useState('');
  const [selectedLanguages, setSelectedLanguages] = useState<string[]>([]);
  const [currency, setCurrency] = useState<DoctorFeeCurrency>('XLM');
  const [maxFee, setMaxFee] = useState<number | undefined>(undefined);

  const currentFilters = useMemo<DoctorSearchFilters>(
    () => ({
      ...(specialty ? { specialty } : {}),
      ...(selectedLanguages.length > 0 ? { languages: selectedLanguages } : {}),
      ...(maxFee !== undefined ? { maxFee, currency } : {}),
    }),
    [specialty, selectedLanguages, maxFee, currency],
  );

  const [debouncedFilters, setDebouncedFilters] = useState<DoctorSearchFilters>({});
  const [showSpinner, setShowSpinner] = useState(false);
  const debounceTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const spinnerTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const isInitialRender = useRef(true);

  useEffect(() => {
    if (isInitialRender.current) {
      isInitialRender.current = false;
      return;
    }

    setShowSpinner(false);
    clearTimeout(debounceTimer.current);
    clearTimeout(spinnerTimer.current);

    spinnerTimer.current = setTimeout(() => setShowSpinner(true), DEBOUNCE_MS);
    debounceTimer.current = setTimeout(() => {
      setDebouncedFilters(currentFilters);
    }, DEBOUNCE_MS);

    return () => {
      clearTimeout(debounceTimer.current);
      clearTimeout(spinnerTimer.current);
    };
  }, [currentFilters]);

  // O(1) lookup set for rendering language checkboxes
  const languageSet = useMemo(() => new Set(selectedLanguages), [selectedLanguages]);

  const toggleLanguage = useCallback((language: string) => {
    setSelectedLanguages((prev) =>
      prev.includes(language) ? prev.filter((item) => item !== language) : [...prev, language],
    );
  }, []);

  const handleCurrencyChange = useCallback((nextCurrency: DoctorFeeCurrency) => {
    setCurrency(nextCurrency);
    const bounds = FEE_LIMITS[nextCurrency];
    setMaxFee((prev) => (prev !== undefined ? Math.min(bounds.max, Math.max(bounds.min, prev)) : prev));
  }, []);

  const handleFeeSliderChange = useCallback(
    (rawValue: number) => {
      const bounds = FEE_LIMITS[currency];
      setMaxFee(rawValue >= bounds.max ? undefined : rawValue);
    },
    [currency],
  );

  const hasActiveFilters =
    specialty.length > 0 || selectedLanguages.length > 0 || maxFee !== undefined;

  const handleResetFilters = useCallback(() => {
    clearTimeout(debounceTimer.current);
    clearTimeout(spinnerTimer.current);
    setSpecialty('');
    setSelectedLanguages([]);
    setCurrency('XLM');
    setMaxFee(undefined);
    setShowSpinner(false);
    setDebouncedFilters({});
  }, []);

  const serializedKey = useMemo(
    () => serializeDoctorSearchParams(debouncedFilters),
    [debouncedFilters],
  );

  const {
    data: doctors,
    isLoading,
    isFetching,
  } = useQuery<Doctor[]>({
    queryKey: ['doctors', serializedKey],
    queryFn: ({ signal }) => fetchDoctors(debouncedFilters, signal),
  });

  const loading = isLoading || (isFetching && showSpinner);
  const feeBounds = FEE_LIMITS[currency];
  const sliderValue = maxFee ?? feeBounds.max;

  return (
    <div className="space-y-4">
      <section
        aria-label="Doctor search filters"
        className="rounded-xl border border-border bg-surface-card p-4 space-y-4"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2 text-xs font-semibold text-text-1">
            <SlidersHorizontal className="w-3.5 h-3.5 text-primary-400" />
            <span>Filter Doctors</span>
          </div>

          <button
            type="button"
            onClick={handleResetFilters}
            disabled={!hasActiveFilters}
            className="inline-flex items-center gap-1 rounded-md border border-border px-2.5 py-1 text-xs font-medium text-text-2 hover:bg-surface-hover disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
          >
            <RotateCcw className="w-3 h-3" />
            Clear filters
          </button>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          {/* Specialty dropdown */}
          <div>
            <label
              htmlFor="doctor-specialty-filter"
              className="block text-xs font-medium text-text-2 mb-1"
            >
              Specialty
            </label>
            <select
              id="doctor-specialty-filter"
              aria-label="Specialty"
              value={specialty}
              onChange={(e) => setSpecialty(e.target.value)}
              className="w-full rounded-md border border-border bg-surface-inset px-3 py-2 text-xs text-text-1 focus:outline-none focus:ring-2 focus:ring-border-focus"
            >
              {SPECIALTIES.map((spec) => (
                <option key={spec} value={spec === 'All' ? '' : spec}>
                  {spec === 'All' ? 'All Specialties' : spec}
                </option>
              ))}
            </select>
          </div>

          {/* XLM / USD Fee Slider */}
          <div>
            <div className="flex items-center justify-between gap-2 mb-1">
              <label
                htmlFor="doctor-fee-slider"
                className="text-xs font-medium text-text-2"
              >
                Max Consultation Fee:{' '}
                <span className="font-mono font-semibold text-text-1">
                  {maxFee === undefined ? 'Any' : `≤ ${maxFee} ${currency}`}
                </span>
              </label>
              <div
                role="group"
                aria-label="Fee currency"
                className="inline-flex rounded-md border border-border bg-surface-inset p-0.5 text-2xs"
              >
                {(['XLM', 'USD'] as const).map((unit) => (
                  <button
                    key={unit}
                    type="button"
                    aria-pressed={currency === unit}
                    onClick={() => handleCurrencyChange(unit)}
                    className={`rounded px-2 py-0.5 font-mono font-semibold transition-colors ${
                      currency === unit
                        ? 'bg-green text-[#030D09]'
                        : 'text-text-2 hover:text-text-1'
                    }`}
                  >
                    {unit}
                  </button>
                ))}
              </div>
            </div>
            <input
              id="doctor-fee-slider"
              type="range"
              min={feeBounds.min}
              max={feeBounds.max}
              step={feeBounds.step}
              value={sliderValue}
              aria-label={`Maximum fee in ${currency}`}
              onChange={(e) => handleFeeSliderChange(Number(e.target.value))}
              className="w-full accent-emerald-500 cursor-pointer"
            />
            <div className="flex justify-between text-2xs font-mono text-text-3">
              <span>0 {currency}</span>
              <span>Any ({feeBounds.max}+ {currency})</span>
            </div>
          </div>
        </div>

        {/* Language Checkboxes */}
        <fieldset>
          <legend className="text-xs font-medium text-text-2 mb-1.5">Languages Spoken</legend>
          <div className="flex flex-wrap gap-2">
            {SUPPORTED_LANGUAGES.map((lang) => {
              const checked = languageSet.has(lang);
              return (
                <label
                  key={lang}
                  className={`inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-xs cursor-pointer transition-colors ${
                    checked
                      ? 'border-green bg-green/15 text-text-1 font-medium'
                      : 'border-border bg-surface-inset text-text-2 hover:bg-surface-hover'
                  }`}
                >
                  <input
                    type="checkbox"
                    checked={checked}
                    onChange={() => toggleLanguage(lang)}
                    className="rounded border-border accent-emerald-500"
                  />
                  <span>{lang}</span>
                </label>
              );
            })}
          </div>
        </fieldset>
      </section>

      {loading && (
        <div className="grid gap-3 sm:grid-cols-2">
          <div className="col-span-full flex items-center justify-center py-8 gap-2 text-sm text-slate-400">
            <Loader2 className="w-4 h-4 animate-spin" />
            Searching doctors…
          </div>
        </div>
      )}

      {!loading && doctors?.length === 0 && (
        <p className="text-sm text-slate-400 text-center py-8">
          No doctors found matching your selected filters.
        </p>
      )}

      {!loading && doctors && doctors.length > 0 && (
        <div className="grid gap-3 sm:grid-cols-2">
          {doctors.map((doc) => (
            <DoctorCard key={doc.id} doctor={doc} onSelect={onSelect} />
          ))}
        </div>
      )}
    </div>
  );
}
