import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import {
  clearTranslationCache,
  createSubtitleTranslationStream,
  getSavedDualSubtitlesEnabled,
  getSavedSubtitleLanguage,
  saveDualSubtitlesEnabled,
  saveSubtitleLanguage,
  translateClinicalText,
  translateTranscriptSegment,
} from '@/lib/clinicalTranslation';
import LiveSubtitles from '@/components/consultation/LiveSubtitles';
import SettingsPage from '@/app/dashboard/settings/page';
import { useWalletStore } from '@/store/useWalletStore';
import type { TranscriptSegment } from '@/types';

jest.mock('@/components/auth/SecuritySettingsModal', () => {
  return function MockSecuritySettingsModal() {
    return null;
  };
});

const sampleSegment: TranscriptSegment = {
  id: 'seg-1',
  speaker: 'doctor',
  text: 'How are you feeling today? Take a deep breath.',
  isFinal: true,
  timestamp: 1700000000000,
};

describe('clinicalTranslation live subtitle pipeline (#259)', () => {
  beforeEach(() => {
    window.localStorage.clear();
    clearTranslationCache();
    useWalletStore.setState({ publicKey: 'GPATIENT259', role: 'PATIENT' });
  });

  it('translates clinical consultation phrases deterministically and sanitizes sensitive numbers', () => {
    const es = translateClinicalText('Check blood pressure and take 1 tablet daily', 'es');
    expect(es).toContain('presión arterial');
    expect(es).toContain('Tomar 1 comprimido al día');

    const sanitized = translateClinicalText('Patient ID 123-45-6789 has fever', 'fr');
    expect(sanitized).toContain('[REDACTED_ID]');
    expect(sanitized).toContain('Fièvre');
  });

  it('streams transcript segments in strict sequence order and ignores stale out-of-order async responses', async () => {
    const delivered: string[] = [];
    let resolveFirst!: (val: string) => void;
    let resolveSecond!: (val: string) => void;

    const provider = jest
      .fn()
      .mockImplementationOnce(() => new Promise<string>((r) => (resolveFirst = r)))
      .mockImplementationOnce(() => new Promise<string>((r) => (resolveSecond = r)));

    const stream = createSubtitleTranslationStream({
      targetLanguage: 'es',
      provider,
      onTranslated: (res) => delivered.push(`${res.segmentId}:${res.translatedText}`),
    });

    const p1 = stream.push({ ...sampleSegment, id: 'seg-1', text: 'First phrase' });
    const p2 = stream.push({ ...sampleSegment, id: 'seg-2', text: 'Second phrase' });

    // Resolve newer segment first, then older segment later
    resolveSecond('Segunda frase');
    await p2;
    resolveFirst('Primera frase');
    await p1;

    expect(delivered).toEqual(['seg-2:Segunda frase']);
    stream.dispose();
  });

  it('falls back to client-side clinical translator when an external provider fails', async () => {
    const failingProvider = jest.fn().mockRejectedValue(new Error('Service offline'));
    const result = await translateTranscriptSegment(sampleSegment, 'es', {
      provider: failingProvider,
    });

    expect(result.isTranslated).toBe(true);
    expect(result.translatedText).toContain('¿Cómo se siente hoy?');
    expect(result.translatedText).toContain('Respire profundamente');
  });

  it('persists and validates patient subtitle language preferences in localStorage', () => {
    expect(getSavedSubtitleLanguage('GPATIENT259')).toBe('en');

    saveSubtitleLanguage('ar', 'GPATIENT259');
    expect(getSavedSubtitleLanguage('GPATIENT259')).toBe('ar');

    saveDualSubtitlesEnabled(false, 'GPATIENT259');
    expect(getSavedDualSubtitlesEnabled('GPATIENT259')).toBe(false);

    // Corrupt values safely default to English
    window.localStorage.setItem('heliora:patient-subtitle-language:GPATIENT259', 'invalid-xx');
    window.localStorage.setItem('heliora:patient-subtitle-language', 'invalid-xx');
    expect(getSavedSubtitleLanguage('GPATIENT259')).toBe('en');
  });
});

describe('LiveSubtitles dual subtitle display (#259)', () => {
  beforeEach(() => {
    window.localStorage.clear();
    clearTranslationCache();
    useWalletStore.setState({ publicKey: 'GPATIENT259', role: 'PATIENT' });
  });

  it('renders both original and translated subtitles using the persisted patient language', async () => {
    saveSubtitleLanguage('es', 'GPATIENT259');

    render(
      <LiveSubtitles
        activeSegment={sampleSegment}
        isTranscribing={true}
        patientAddress="GPATIENT259"
      />,
    );

    expect(screen.getByTestId('subtitle-original')).toHaveTextContent(
      'How are you feeling today? Take a deep breath.',
    );

    await waitFor(() => {
      const translatedEl = screen.getByTestId('subtitle-translated');
      expect(translatedEl).toHaveTextContent('¿Cómo se siente hoy?');
      expect(translatedEl).toHaveTextContent('Respire profundamente');
    });
  });

  it('sets dir="rtl" for Arabic translations and persists mid-call language changes', async () => {
    render(
      <LiveSubtitles
        activeSegment={sampleSegment}
        isTranscribing={true}
        patientAddress="GPATIENT259"
      />,
    );

    const select = screen.getByLabelText(/subtitle language/i);
    await act(async () => {
      fireEvent.change(select, { target: { value: 'ar' } });
    });

    await waitFor(() => {
      const translatedEl = screen.getByTestId('subtitle-translated');
      expect(translatedEl).toHaveAttribute('dir', 'rtl');
      expect(translatedEl).toHaveTextContent('كيف تشعر اليوم؟');
    });

    expect(getSavedSubtitleLanguage('GPATIENT259')).toBe('ar');
  });

  it('streams segments to an injected translation provider', async () => {
    const provider = jest.fn().mockResolvedValue('Comment allez-vous ?');

    render(
      <LiveSubtitles
        activeSegment={sampleSegment}
        isTranscribing={true}
        targetLanguage="fr"
        translationProvider={provider}
      />,
    );

    await waitFor(() => {
      expect(provider).toHaveBeenCalledWith(
        'How are you feeling today? Take a deep breath.',
        'fr',
        expect.anything(),
      );
      expect(screen.getByTestId('subtitle-translated')).toHaveTextContent('Comment allez-vous ?');
    });
  });
});

describe('SettingsPage language preference persistence (#259)', () => {
  beforeEach(() => {
    window.localStorage.clear();
    useWalletStore.setState({ publicKey: 'GPATIENT259', role: 'PATIENT' });
  });

  it('persists chosen live subtitle language and dual-subtitle preference in patient settings', () => {
    render(<SettingsPage />);

    const languageSelect = screen.getByLabelText(/preferred live subtitle language/i);
    fireEvent.change(languageSelect, { target: { value: 'fr' } });

    expect(getSavedSubtitleLanguage('GPATIENT259')).toBe('fr');
    expect(screen.getByText(/preferences saved/i)).toBeInTheDocument();

    const dualToggle = screen.getByRole('checkbox', { name: /display dual subtitles/i });
    fireEvent.click(dualToggle);
    expect(getSavedDualSubtitlesEnabled('GPATIENT259')).toBe(false);
  });
});
