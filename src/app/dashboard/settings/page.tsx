'use client';

export const dynamic = 'force-dynamic';

import { useEffect, useState } from 'react';
import SecuritySettingsModal from '@/components/auth/SecuritySettingsModal';
import { useWalletStore } from '@/store/useWalletStore';
import {
  SUBTITLE_LANGUAGES,
  getSavedDualSubtitlesEnabled,
  getSavedSubtitleLanguage,
  getSubtitleLanguageMeta,
  saveDualSubtitlesEnabled,
  saveSubtitleLanguage,
  translateClinicalText,
  type SubtitleLanguage,
} from '@/lib/clinicalTranslation';

const PREVIEW_SAMPLE_PHRASE = 'How are you feeling today? Take a deep breath.';

export default function SettingsPage() {
  const { publicKey } = useWalletStore();
  const [open, setOpen] = useState(true);
  const [subtitleLanguage, setSubtitleLanguage] = useState<SubtitleLanguage>('en');
  const [dualSubtitles, setDualSubtitles] = useState(true);
  const [savedNotice, setSavedNotice] = useState(false);

  useEffect(() => {
    setSubtitleLanguage(getSavedSubtitleLanguage(publicKey));
    setDualSubtitles(getSavedDualSubtitlesEnabled(publicKey));
  }, [publicKey]);

  const handleLanguageChange = (next: SubtitleLanguage) => {
    setSubtitleLanguage(next);
    saveSubtitleLanguage(next, publicKey);
    setSavedNotice(true);
  };

  const handleDualToggle = (enabled: boolean) => {
    setDualSubtitles(enabled);
    saveDualSubtitlesEnabled(enabled, publicKey);
    setSavedNotice(true);
  };

  const selectedMeta = getSubtitleLanguageMeta(subtitleLanguage);
  const translatedPreview =
    subtitleLanguage === 'en'
      ? PREVIEW_SAMPLE_PHRASE
      : translateClinicalText(PREVIEW_SAMPLE_PHRASE, subtitleLanguage);

  return (
    <div className="p-6 max-w-4xl mx-auto space-y-5">
      <div>
        <h1 className="text-lg font-semibold text-text-1 mb-1">Settings</h1>
        <p className="text-xs text-text-3">Manage account, telemedicine language, and security preferences.</p>
      </div>

      {/* Hardware Security Keys (existing) */}
      <div
        className="rounded-[14px] p-5"
        style={{ background: 'var(--bg-card)', border: '1px solid rgba(255,255,255,0.07)' }}
      >
        <div className="flex items-center justify-between gap-4">
          <div>
            <h2 className="text-sm font-semibold text-text-1">Hardware security keys</h2>
            <p className="text-xs text-text-3 mt-0.5">
              Verify FIDO2 hardware authenticators with direct attestation.
            </p>
          </div>
          <button
            type="button"
            onClick={() => setOpen(true)}
            className="btn-primary rounded-[9px] text-xs py-2 px-3.5"
          >
            Manage keys
          </button>
        </div>
      </div>

      {/* Telemedicine Live Subtitle Translation Preferences (#259) */}
      <section
        aria-labelledby="subtitle-language-heading"
        className="rounded-[14px] p-5 space-y-4"
        style={{ background: 'var(--bg-card)', border: '1px solid rgba(255,255,255,0.07)' }}
      >
        <div className="flex items-start justify-between gap-4">
          <div>
            <h2 id="subtitle-language-heading" className="text-sm font-semibold text-text-1">
              Telemedicine live subtitle language
            </h2>
            <p className="text-xs text-text-3 mt-0.5">
              Choose your preferred translation language for live consultation subtitles.
            </p>
          </div>
          {savedNotice && (
            <span
              role="status"
              className="rounded-full bg-green/15 px-2.5 py-0.5 text-2xs font-medium text-green"
            >
              Preferences saved
            </span>
          )}
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 items-center">
          <div>
            <label
              htmlFor="patient-subtitle-language"
              className="block text-xs font-medium text-text-2 mb-1"
            >
              Preferred live subtitle language
            </label>
            <select
              id="patient-subtitle-language"
              value={subtitleLanguage}
              onChange={(e) => handleLanguageChange(e.target.value as SubtitleLanguage)}
              className="w-full rounded-md border border-border bg-surface-inset px-3 py-2 text-xs text-text-1 focus:outline-none focus:ring-2 focus:ring-border-focus"
            >
              {SUBTITLE_LANGUAGES.map((lang) => (
                <option key={lang.code} value={lang.code}>
                  {lang.flag} {lang.name} — {lang.nativeName}
                </option>
              ))}
            </select>
          </div>

          <label className="flex items-start gap-2 text-xs text-text-2 cursor-pointer pt-4 sm:pt-5">
            <input
              type="checkbox"
              checked={dualSubtitles}
              onChange={(e) => handleDualToggle(e.target.checked)}
              className="mt-0.5 rounded border-border"
            />
            <span>Display dual subtitles (original speech alongside translation)</span>
          </label>
        </div>

        {subtitleLanguage !== 'en' && (
          <div className="rounded-lg border border-border bg-surface-inset p-3 space-y-1 text-xs">
            <p className="text-2xs uppercase tracking-wider text-text-3 font-mono">
              Live subtitle preview
            </p>
            {dualSubtitles && (
              <p className="text-text-2">Original: {PREVIEW_SAMPLE_PHRASE}</p>
            )}
            <p dir={selectedMeta.dir} className="font-medium text-text-1">
              {selectedMeta.nativeName}: {translatedPreview}
            </p>
          </div>
        )}
      </section>

      <SecuritySettingsModal
        open={open}
        onClose={() => setOpen(false)}
        userId={publicKey || 'heliora-user'}
        userName={publicKey ? `${publicKey.slice(0, 8)}@heliora.local` : 'patient@heliora.local'}
        userDisplayName="Heliora User"
      />
    </div>
  );
}
