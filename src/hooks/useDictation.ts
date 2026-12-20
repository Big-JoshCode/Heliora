'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import {
  DEFAULT_WAVEFORM_BAR_COUNT,
  MEDICAL_VOCABULARY,
  computeAudioLevel,
  computeWaveformLevels,
  parseDictation,
} from '@/lib/dictation';

// Minimal Web Speech API typings (not in TypeScript's DOM lib).
interface SpeechResult {
  isFinal: boolean;
  0: { transcript: string };
}
interface SpeechEvent {
  resultIndex: number;
  results: ArrayLike<SpeechResult>;
}
interface Recognition {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  grammars?: unknown;
  onresult: ((e: SpeechEvent) => void) | null;
  onerror: ((e: { error: string }) => void) | null;
  onend: (() => void) | null;
  start: () => void;
  stop: () => void;
}
type RecognitionCtor = new () => Recognition;
type GrammarListCtor = new () => { addFromString: (grammar: string, weight: number) => void };
type AudioContextCtor = new () => AudioContext;

const FATAL_SPEECH_ERRORS = new Set([
  'not-allowed',
  'service-not-allowed',
  'audio-capture',
  'language-not-supported',
  'bad-grammar',
]);
const MAX_CONSECUTIVE_EMPTY_RESTARTS = 10;
const WAVEFORM_FRAME_INTERVAL_MS = 60;

const speechWindow = () =>
  (typeof window === 'undefined' ? {} : window) as {
    SpeechRecognition?: RecognitionCtor;
    webkitSpeechRecognition?: RecognitionCtor;
    SpeechGrammarList?: GrammarListCtor;
    webkitSpeechGrammarList?: GrammarListCtor;
    AudioContext?: AudioContextCtor;
    webkitAudioContext?: AudioContextCtor;
  };

export type DictationStatus = 'idle' | 'listening' | 'paused';

export interface UseDictationOptions {
  /** Recognition BCP-47 locale (defaults to `en-US`). */
  lang?: string;
  /** Number of bars sampled for the live microphone waveform indicator. */
  barCount?: number;
  /** Optional delay in milliseconds before auto-restarting after a browser pause. */
  autoRestartDelayMs?: number;
}

function createZeroBars(barCount: number): number[] {
  return Array.from({ length: Math.max(1, barCount) }, () => 0);
}

/**
 * Browser speech-to-text for clinical notes with automatic pause recovery and
 * live Web Audio API microphone waveform monitoring.
 *
 * Complexity:
 * - Speech result processing: O(W) per event (only iterates from `resultIndex`).
 * - Waveform sampling: O(F) per frame on a pre-allocated buffer (O(1) heap growth).
 */
export function useDictation(onText: (text: string) => void, options?: UseDictationOptions) {
  const lang = options?.lang ?? 'en-US';
  const barCount = Math.max(1, options?.barCount ?? DEFAULT_WAVEFORM_BAR_COUNT);
  const autoRestartDelayMs = Math.max(0, options?.autoRestartDelayMs ?? 0);

  const [status, setStatus] = useState<DictationStatus>('idle');
  const [interim, setInterim] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [supported, setSupported] = useState(false);
  const [waveformBars, setWaveformBars] = useState<number[]>(() => createZeroBars(barCount));
  const [audioLevel, setAudioLevel] = useState(0);

  const recRef = useRef<Recognition | null>(null);
  const statusRef = useRef<DictationStatus>('idle');
  const onTextRef = useRef(onText);
  const restartTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const consecutiveRestartsRef = useRef(0);

  // Web Audio analyser resources for the live microphone waveform indicator.
  const audioCtxRef = useRef<AudioContext | null>(null);
  const mediaStreamRef = useRef<MediaStream | null>(null);
  const sourceNodeRef = useRef<MediaStreamAudioSourceNode | null>(null);
  const rafRef = useRef<number | null>(null);

  onTextRef.current = onText;

  const setBoth = useCallback((next: DictationStatus) => {
    statusRef.current = next;
    setStatus(next);
  }, []);

  const clearRestartTimer = useCallback(() => {
    if (restartTimerRef.current !== null) {
      clearTimeout(restartTimerRef.current);
      restartTimerRef.current = null;
    }
  }, []);

  const stopWaveformMonitor = useCallback(() => {
    if (rafRef.current !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    try {
      sourceNodeRef.current?.disconnect();
    } catch {
      /* already disconnected */
    }
    sourceNodeRef.current = null;

    if (mediaStreamRef.current) {
      mediaStreamRef.current.getTracks().forEach((track) => track.stop());
      mediaStreamRef.current = null;
    }

    if (audioCtxRef.current) {
      const ctx = audioCtxRef.current;
      audioCtxRef.current = null;
      if (ctx.state !== 'closed') {
        void ctx.close().catch(() => {});
      }
    }

    setWaveformBars(createZeroBars(barCount));
    setAudioLevel(0);
  }, [barCount]);

  const startWaveformMonitor = useCallback(async () => {
    const w = speechWindow();
    const AudioCtx = w.AudioContext ?? w.webkitAudioContext;
    if (!AudioCtx || typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia) {
      return;
    }

    stopWaveformMonitor();

    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
      // Abort if dictation was stopped while awaiting permission.
      if (statusRef.current !== 'listening') {
        stream.getTracks().forEach((track) => track.stop());
        return;
      }

      const audioCtx = new AudioCtx();
      const source = audioCtx.createMediaStreamSource(stream);
      const analyser = audioCtx.createAnalyser();
      analyser.fftSize = 256;
      analyser.smoothingTimeConstant = 0.7;
      // Intentionally do NOT connect analyser to audioCtx.destination to prevent acoustic feedback.
      source.connect(analyser);

      mediaStreamRef.current = stream;
      audioCtxRef.current = audioCtx;
      sourceNodeRef.current = source;

      // Single pre-allocated buffer (O(1) space per animation frame).
      const sampleBuffer = new Uint8Array(analyser.frequencyBinCount);
      let lastRender = 0;

      const tick = (now: number) => {
        if (statusRef.current !== 'listening') return;
        if (now - lastRender >= WAVEFORM_FRAME_INTERVAL_MS) {
          lastRender = now;
          analyser.getByteTimeDomainData(sampleBuffer);
          const nextBars = computeWaveformLevels(sampleBuffer, barCount);
          setWaveformBars(nextBars);
          setAudioLevel(computeAudioLevel(nextBars));
        }
        if (typeof requestAnimationFrame === 'function') {
          rafRef.current = requestAnimationFrame(tick);
        }
      };

      if (typeof requestAnimationFrame === 'function') {
        rafRef.current = requestAnimationFrame(tick);
      }
    } catch {
      // Waveform monitoring is an enhancement; keep speech recognition running if unavailable.
    }
  }, [barCount, stopWaveformMonitor]);

  useEffect(() => {
    const w = speechWindow();
    const Ctor = w.SpeechRecognition ?? w.webkitSpeechRecognition;
    setSupported(!!Ctor);
    if (!Ctor) return;

    const rec = new Ctor();
    rec.lang = lang;
    rec.continuous = true;
    rec.interimResults = true;
    const GrammarList = w.SpeechGrammarList ?? w.webkitSpeechGrammarList;
    if (GrammarList) {
      try {
        const list = new GrammarList();
        list.addFromString(
          `#JSGF V1.0; grammar medical; public <term> = ${MEDICAL_VOCABULARY.join(' | ')} ;`,
          1,
        );
        rec.grammars = list;
      } catch {
        // SpeechGrammarList is non-standard/deprecated in some browsers; continue without hints.
      }
    }

    const safeStart = () => {
      try {
        rec.start();
      } catch {
        // Ignore InvalidStateError when the browser has already restarted recognition.
      }
    };

    rec.onresult = (e) => {
      consecutiveRestartsRef.current = 0;
      let pending = '';
      for (let i = e.resultIndex; i < e.results.length; i++) {
        const r = e.results[i]!;
        if (r.isFinal) {
          const parsed = parseDictation(r[0].transcript.trim());
          if (parsed) onTextRef.current(parsed);
        } else {
          pending += r[0].transcript;
        }
      }
      setInterim(pending);
    };

    rec.onerror = (e) => {
      if (e.error === 'no-speech' || e.error === 'aborted') return;
      clearRestartTimer();
      setError(
        e.error === 'not-allowed' || e.error === 'service-not-allowed'
          ? 'Microphone permission denied.'
          : e.error === 'audio-capture'
            ? 'No microphone detected for voice dictation.'
            : `Dictation error: ${e.error}`,
      );
      if (FATAL_SPEECH_ERRORS.has(e.error) || e.error === 'network') {
        setBoth('idle');
        stopWaveformMonitor();
      }
    };

    // Browsers end continuous sessions after silence; auto-restart until the user pauses or stops.
    rec.onend = () => {
      setInterim('');
      if (statusRef.current !== 'listening') return;
      if (consecutiveRestartsRef.current >= MAX_CONSECUTIVE_EMPTY_RESTARTS) {
        setError('Dictation stopped after repeated pauses. Click Dictate to resume.');
        setBoth('idle');
        stopWaveformMonitor();
        return;
      }
      consecutiveRestartsRef.current += 1;
      if (autoRestartDelayMs > 0) {
        clearRestartTimer();
        restartTimerRef.current = setTimeout(() => {
          restartTimerRef.current = null;
          if (statusRef.current === 'listening') safeStart();
        }, autoRestartDelayMs);
      } else {
        safeStart();
      }
    };

    recRef.current = rec;
    return () => {
      clearRestartTimer();
      statusRef.current = 'idle';
      rec.onend = null;
      try {
        rec.stop();
      } catch {
        /* ignore stop during teardown */
      }
      stopWaveformMonitor();
    };
  }, [lang, autoRestartDelayMs, clearRestartTimer, setBoth, stopWaveformMonitor]);

  const start = useCallback(() => {
    setError(null);
    if (statusRef.current === 'listening') return;
    consecutiveRestartsRef.current = 0;
    clearRestartTimer();
    setBoth('listening');
    try {
      recRef.current?.start();
    } catch {
      /* recognition already active */
    }
    void startWaveformMonitor();
  }, [clearRestartTimer, setBoth, startWaveformMonitor]);

  const halt = useCallback(
    (next: DictationStatus) => {
      clearRestartTimer();
      const wasListening = statusRef.current === 'listening';
      setBoth(next);
      setInterim('');
      stopWaveformMonitor();
      if (wasListening) {
        try {
          recRef.current?.stop();
        } catch {
          /* ignore if already stopped */
        }
      }
    },
    [clearRestartTimer, setBoth, stopWaveformMonitor],
  );

  const pause = useCallback(() => halt('paused'), [halt]);
  const stop = useCallback(() => halt('idle'), [halt]);

  return {
    supported,
    status,
    interim,
    error,
    waveformBars,
    audioLevel,
    start,
    pause,
    resume: start,
    stop,
  };
}
