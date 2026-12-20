'use client';

import React, { useEffect, useRef, useState } from 'react';
import type { TranscriptSegment } from '@/types';
import { Globe, Mic } from 'lucide-react';
import { useWalletStore } from '@/store/useWalletStore';
import {
  SUBTITLE_LANGUAGES,
  SUBTITLE_PREFERENCE_EVENT,
  createSubtitleTranslationStream,
  getSavedDualSubtitlesEnabled,
  getSavedSubtitleLanguage,
  getSubtitleLanguageMeta,
  saveSubtitleLanguage,
  type SubtitleLanguage,
  type SubtitleTranslationProvider,
  type SubtitleTranslationStream,
  type TranslatedTranscriptSegment,
} from '@/lib/clinicalTranslation';

interface Props {
  activeSegment: TranscriptSegment | null;
  history?: TranscriptSegment[];
  isTranscribing: boolean;
  /** Controlled target language override; falls back to persisted patient preference when omitted. */
  targetLanguage?: SubtitleLanguage;
  /** Patient Stellar address used to scope persisted language settings. */
  patientAddress?: string | null;
  /** Whether to display both original and translated subtitles (defaults to persisted setting / true). */
  showDualSubtitles?: boolean;
  /** Optional custom/remote async translation adapter (defaults to client-side clinical translator). */
  translationProvider?: SubtitleTranslationProvider;
  /** Called when the user switches subtitle language directly from the call overlay. */
  onLanguageChange?: (language: SubtitleLanguage) => void;
}

/**
 * Streams real-time subtitles across the lower third of the video container,
 * supporting multi-language live translation and dual original + translated
 * subtitle rendering (Issues #64 & #259).
 *
 * Algorithmic Complexity:
 * - Time: O(1) render + O(N) single-pass clinical phrase translation (O(1) on LRU cache hit).
 * - Space: O(1) constant rendered elements (active segment + latest translated line).
 */
export default function LiveSubtitles({
  activeSegment,
  history = [],
  isTranscribing,
  targetLanguage: controlledLanguage,
  patientAddress,
  showDualSubtitles: controlledDualDisplay,
  translationProvider,
  onLanguageChange,
}: Props) {
  const walletPublicKey = useWalletStore((state) => state.publicKey);
  const preferenceScope = patientAddress ?? walletPublicKey;

  const [savedLanguage, setSavedLanguage] = useState<SubtitleLanguage>(() =>
    getSavedSubtitleLanguage(preferenceScope),
  );
  const [savedDualEnabled, setSavedDualEnabled] = useState<boolean>(() =>
    getSavedDualSubtitlesEnabled(preferenceScope),
  );
  const [translated, setTranslated] = useState<TranslatedTranscriptSegment | null>(null);
  const [isTranslating, setIsTranslating] = useState(false);

  const activeLanguage: SubtitleLanguage = controlledLanguage ?? savedLanguage;
  const dualEnabled = controlledDualDisplay ?? savedDualEnabled;
  const languageMeta = getSubtitleLanguageMeta(activeLanguage);

  const streamRef = useRef<SubtitleTranslationStream | null>(null);

  // Sync with persisted patient settings across tabs and settings page updates.
  useEffect(() => {
    setSavedLanguage(getSavedSubtitleLanguage(preferenceScope));
    setSavedDualEnabled(getSavedDualSubtitlesEnabled(preferenceScope));

    const handlePreferenceSync = () => {
      setSavedLanguage(getSavedSubtitleLanguage(preferenceScope));
      setSavedDualEnabled(getSavedDualSubtitlesEnabled(preferenceScope));
    };

    window.addEventListener('storage', handlePreferenceSync);
    window.addEventListener(SUBTITLE_PREFERENCE_EVENT, handlePreferenceSync);
    return () => {
      window.removeEventListener('storage', handlePreferenceSync);
      window.removeEventListener(SUBTITLE_PREFERENCE_EVENT, handlePreferenceSync);
    };
  }, [preferenceScope]);

  // Display the active segment, or fallback to the most recent finalized segment.
  const current = activeSegment || (history.length > 0 ? history[history.length - 1] ?? null : null);

  // Lifecycle of the ordered streaming translation adapter.
  useEffect(() => {
    const stream = createSubtitleTranslationStream({
      targetLanguage: activeLanguage,
      ...(translationProvider ? { provider: translationProvider } : {}),
      onTranslated: (result) => {
        setTranslated(result);
        setIsTranslating(false);
      },
      onError: () => {
        setIsTranslating(false);
      },
    });
    streamRef.current = stream;

    return () => {
      stream.dispose();
      streamRef.current = null;
    };
  }, [activeLanguage, translationProvider]);

  // Stream each updated transcript segment through the translation service.
  useEffect(() => {
    if (!current || !current.text.trim()) {
      setTranslated(null);
      setIsTranslating(false);
      return;
    }

    if (activeLanguage !== 'en') {
      setIsTranslating(true);
    }
    void streamRef.current?.push(current);
  }, [current, activeLanguage]);

  const handleLanguageSelect = (next: SubtitleLanguage) => {
    if (controlledLanguage === undefined) {
      setSavedLanguage(next);
    }
    saveSubtitleLanguage(next, preferenceScope);
    onLanguageChange?.(next);
  };

  if (!isTranscribing && !activeSegment && history.length === 0) {
    return null;
  }

  if (!current && !isTranscribing) {
    return null;
  }

  const isDoctor = current?.speaker === 'doctor';
  const showTranslatedRow = activeLanguage !== 'en' && !!current;
  const translatedTextToShow =
    translated && translated.segmentId === current?.id && translated.targetLanguage === activeLanguage
      ? translated.translatedText
      : null;

  return (
    <div
      aria-live="polite"
      className="absolute bottom-6 inset-x-4 sm:inset-x-8 z-30 flex flex-col items-center justify-end pointer-events-none"
    >
      <div className="w-full max-w-2xl px-4 py-3 rounded-xl bg-black/75 backdrop-blur-md border border-white/10 shadow-2xl space-y-1.5 transition-all">
        {/* Header Indicator & Live Language Selector */}
        <div className="flex items-center justify-between gap-2 text-3xs font-mono uppercase tracking-wider text-slate-300">
          <div className="flex items-center gap-1.5">
            <span className="relative flex h-2 w-2">
              <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-green opacity-75"></span>
              <span className="relative inline-flex rounded-full h-2 w-2 bg-green"></span>
            </span>
            <span className="font-semibold text-slate-200">
              {showTranslatedRow ? 'Live Dual Subtitles' : 'Live Transcription'}
            </span>
          </div>

          <div className="flex items-center gap-2">
            <label className="pointer-events-auto inline-flex items-center gap-1 text-3xs text-slate-200">
              <Globe className="w-3 h-3 text-green shrink-0" aria-hidden="true" />
              <select
                aria-label="Subtitle language"
                value={activeLanguage}
                onChange={(e) => handleLanguageSelect(e.target.value as SubtitleLanguage)}
                className="rounded bg-white/10 border border-white/20 px-1.5 py-0.5 text-3xs text-white focus:outline-none focus:ring-1 focus:ring-green"
              >
                {SUBTITLE_LANGUAGES.map((lang) => (
                  <option key={lang.code} value={lang.code} className="bg-slate-900 text-white">
                    {lang.flag} {lang.nativeName}
                  </option>
                ))}
              </select>
            </label>

            {current && (
              <span
                className={`px-1.5 py-0.5 rounded text-3xs font-bold ${
                  isDoctor
                    ? 'bg-emerald-500/20 text-emerald-300 border border-emerald-500/30'
                    : 'bg-blue-500/20 text-blue-300 border border-blue-500/30'
                }`}
              >
                {isDoctor ? 'Doctor' : 'Patient'}
              </span>
            )}
          </div>
        </div>

        {/* Subtitle Content */}
        {!current ? (
          <p className="text-sm sm:text-base font-medium text-white leading-relaxed tracking-wide drop-shadow-md min-h-[1.5rem]">
            <span className="text-xs text-slate-400 italic flex items-center gap-1">
              <Mic className="w-3.5 h-3.5 text-slate-400 animate-pulse" /> Listening for speech…
            </span>
          </p>
        ) : showTranslatedRow ? (
          <div className="space-y-1.5">
            {dualEnabled && (
              <div data-testid="subtitle-original" className="flex items-baseline gap-2">
                <span className="shrink-0 rounded bg-white/10 px-1.5 py-0.5 text-3xs font-mono uppercase text-slate-300">
                  Original
                </span>
                <p className="text-xs sm:text-sm text-slate-200 leading-relaxed">
                  {current.text}
                  {!current.isFinal && (
                    <span className="inline-block w-1.5 h-3.5 ml-1 bg-green/80 animate-pulse align-middle" />
                  )}
                </p>
              </div>
            )}
            <div
              data-testid="subtitle-translated"
              dir={languageMeta.dir}
              className="flex items-baseline gap-2 pt-1 border-t border-white/10"
            >
              <span className="shrink-0 rounded bg-green/20 border border-green/30 px-1.5 py-0.5 text-3xs font-mono uppercase text-emerald-200">
                {languageMeta.nativeName}
              </span>
              <p className="text-sm sm:text-base font-medium text-white leading-relaxed tracking-wide drop-shadow-md min-h-[1.5rem]">
                {translatedTextToShow ?? (
                  <span className="text-xs text-slate-400 italic">
                    {isTranslating ? 'Translating…' : current.text}
                  </span>
                )}
              </p>
            </div>
          </div>
        ) : (
          <p
            data-testid="subtitle-original"
            className="text-sm sm:text-base font-medium text-white leading-relaxed tracking-wide drop-shadow-md min-h-[1.5rem]"
          >
            <span>
              {current.text}
              {!current.isFinal && (
                <span className="inline-block w-1.5 h-4 ml-1 bg-green animate-pulse align-middle" />
              )}
            </span>
          </p>
        )}
      </div>
    </div>
  );
}
