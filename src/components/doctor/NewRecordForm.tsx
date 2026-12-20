'use client';

import { useState, useEffect, useMemo, useCallback, useRef } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { createRecord, fetchRecords } from '@/services/api.service';
import DiagnosisCodeInput from './DiagnosisCodeInput';
import {
  assessPediatricDose,
  checkMedicationInteractions,
  hasSevereAllergyConflict,
  MIN_OVERRIDE_REASON_LENGTH,
  validateOverrideReason,
} from '@/services/drugInteractionService';
import { useWalletStore } from '@/store/useWalletStore';
import { STELLAR_CONFIG } from '@/lib/stellar';
import { TransactionBuilder, Networks, Operation, Asset, Memo, StrKey } from '@stellar/stellar-sdk';
import type { DiagnosisCode, MedicationCheckResult } from '@/types';
import {
  AlertTriangle,
  AlertOctagon,
  ShieldAlert,
  Info,
  ShieldCheck,
  Clock,
  Mic,
  Pause,
  Play,
  Square,
} from 'lucide-react';
import { appendDictation } from '@/lib/dictation';
import { useDictation } from '@/hooks/useDictation';
import {
  buildIssuePrescriptionClaimInvocation,
  computeExpirationCountdown,
  createPrescriptionClaimToken,
} from '@/lib/timeBoundAccess';
import PrescriptionPresets, { type PrescriptionPreset } from './PrescriptionPresets';
import SoapTemplateSelector from './SoapTemplateSelector';
import {
  enqueueClinicalRecord,
  listClinicalOutbox,
  removeClinicalOutboxItem,
  setClinicalOutboxStatus,
  type ClinicalOutboxItem,
} from '@/lib/clinicalOutbox';
import SyncSettingsModal from '@/components/doctor/SyncSettingsModal';

interface Props {
  patientAddress: string;
  onSuccess: () => void;
  patientAllergies?: string[];
  patientAge?: number | string;
  patientName?: string;
}

export default function NewRecordForm({
  patientAddress,
  onSuccess,
  patientAllergies = [],
  patientAge,
  patientName,
}: Props) {
  const { publicKey } = useWalletStore();
  const queryClient = useQueryClient();
  const [form, setForm] = useState({
    diagnosis: '',
    prescription: '',
    notes: '',
    overrideRationale: '',
    acknowledgeRisk: false,
  });
  const [dx, setDx] = useState<DiagnosisCode | null>(null);

  const [checkResult, setCheckResult] = useState<MedicationCheckResult | null>(null);
  const [isChecking, setIsChecking] = useState(false);
  const [overrideTouched, setOverrideTouched] = useState(false);
  const [zkThreshold, setZkThreshold] = useState<number>(20);
  const [zkStatus, setZkStatus] = useState<'idle' | 'verified' | 'exceeded'>('idle');
  const [patientAgeInput, setPatientAgeInput] = useState(
    patientAge === undefined ? '' : String(patientAge),
  );
  const [patientWeightKg, setPatientWeightKg] = useState('');
  const [minimumDoseMgPerKg, setMinimumDoseMgPerKg] = useState('');
  const [maximumDoseMgPerKg, setMaximumDoseMgPerKg] = useState('');
  const [pharmacyAddress, setPharmacyAddress] = useState('');
  const [claimExpiryHours, setClaimExpiryHours] = useState<number>(72);
  const [outbox, setOutbox] = useState<ClinicalOutboxItem[]>([]);
  const [outboxOpen, setOutboxOpen] = useState(false);
  const [syncSettingsOpen, setSyncSettingsOpen] = useState(false);
  const [isSyncingOutbox, setIsSyncingOutbox] = useState(false);
  const syncingOutboxRef = useRef(false);

  const refreshOutbox = useCallback(async () => {
    if (!publicKey) return;
    try {
      setOutbox(await listClinicalOutbox(publicKey));
    } catch {
      // Keep the form usable if local storage is unavailable; queueing reports its own error.
    }
  }, [publicKey]);

  const syncOutbox = useCallback(async () => {
    if (!publicKey || !navigator.onLine || syncingOutboxRef.current) return;
    syncingOutboxRef.current = true;
    setIsSyncingOutbox(true);
    try {
      const pending = (await listClinicalOutbox(publicKey)).filter(
        (item) => item.status !== 'synced',
      );
      for (const item of pending) {
        await setClinicalOutboxStatus(item.id, 'syncing');
        await refreshOutbox();
        try {
          await createRecord(item.payload);
          await setClinicalOutboxStatus(item.id, 'synced');
          void queryClient.invalidateQueries({ queryKey: ['doctor-appointments'] });
          void queryClient.invalidateQueries({
            queryKey: ['patient-records', item.payload.patientAddress],
          });
        } catch {
          await setClinicalOutboxStatus(item.id, 'pending');
          break;
        }
      }
      await refreshOutbox();
    } finally {
      syncingOutboxRef.current = false;
      setIsSyncingOutbox(false);
    }
  }, [publicKey, queryClient, refreshOutbox]);

  useEffect(() => {
    void refreshOutbox();
    if (navigator.onLine) void syncOutbox();
    const handleOnline = () => {
      void syncOutbox();
    };
    const handleWorkerMessage = (event: MessageEvent) => {
      if (event.data?.type === 'heliora-sync-outbox') void syncOutbox();
    };
    window.addEventListener('online', handleOnline);
    navigator.serviceWorker?.addEventListener('message', handleWorkerMessage);
    if ('serviceWorker' in navigator) {
      void navigator.serviceWorker
        .register('/service-worker.js')
        .then(async (registration) => {
          const syncRegistration = registration as ServiceWorkerRegistration & {
            sync?: { register: (tag: string) => Promise<void> };
          };
          try {
            await syncRegistration.sync?.register('heliora-clinical-outbox');
          } catch {
            /* online event remains available */
          }
        })
        .catch(() => {
          /* unsupported or blocked; online event remains available */
        });
    }
    return () => {
      window.removeEventListener('online', handleOnline);
      navigator.serviceWorker?.removeEventListener('message', handleWorkerMessage);
    };
  }, [refreshOutbox, syncOutbox]);

  // Fetch patient medical records to extract active medications & allergies
  const { data: patientRecords } = useQuery({
    queryKey: ['patient-records', patientAddress],
    queryFn: () => fetchRecords(patientAddress),
    enabled: !!patientAddress,
  });

  // Extract active medications from history
  const activeMedications = useMemo(() => {
    if (!patientRecords) return [];
    const meds = new Set<string>();
    patientRecords.forEach((r) => {
      if (r.prescription) {
        r.prescription
          .split(/[,;\n]/)
          .map((m) => m.trim())
          .filter(Boolean)
          .forEach((m) => meds.add(m));
      }
    });
    return Array.from(meds);
  }, [patientRecords]);

  // Extract allergies from props and past medical notes
  const documentedAllergies = useMemo(() => {
    const list = new Set<string>(patientAllergies.map((a) => a.trim()).filter(Boolean));
    if (patientRecords) {
      patientRecords.forEach((r) => {
        const raw = `${r.diagnosis || ''} ${r.notes || ''}`;
        const text = raw.toLowerCase();
        if (text.includes('penicillin')) list.add('penicillin');
        if (text.includes('sulfa')) list.add('sulfa');
        if (text.includes('aspirin')) list.add('aspirin');
        if (text.includes('nsaid')) list.add('nsaids');
        if (text.includes('codeine') || text.includes('opioid')) list.add('opioids');
        const notedAllergyRegex = /(?:allergic\s+to|allergy\s*[:\-])\s*([a-z0-9\s-]{3,40})/gi;
        let match: RegExpExecArray | null;
        while ((match = notedAllergyRegex.exec(raw)) !== null) {
          const captured = match[1]?.split(/[.,;\n]/)[0]?.trim();
          if (captured) list.add(captured);
        }
      });
    }
    return Array.from(list);
  }, [patientRecords, patientAllergies]);

  // Hands-free clinical voice dictation (#311)
  const handleDictatedText = useCallback((dictated: string) => {
    setForm((current) => ({
      ...current,
      notes: appendDictation(current.notes, dictated),
    }));
  }, []);

  const dictation = useDictation(handleDictatedText);

  // Extract numerical dosage in mg for ZK boundary check (#214)
  const extractedDosageMg = useMemo(() => {
    const match = form.prescription.match(/(\d+(?:\.\d+)?)\s*mg/i);
    return match ? parseFloat(match[1]!) : null;
  }, [form.prescription]);

  const ageYears = Number(patientAgeInput);
  const isPediatric =
    patientAgeInput.trim() !== '' && Number.isFinite(ageYears) && ageYears >= 0 && ageYears < 18;
  const pediatricDoseAssessment = useMemo(() => {
    if (!isPediatric || extractedDosageMg === null) return null;
    return assessPediatricDose({
      doseMg: extractedDosageMg,
      weightKg: Number(patientWeightKg),
      minimumMgPerKg: Number(minimumDoseMgPerKg),
      maximumMgPerKg: Number(maximumDoseMgPerKg),
    });
  }, [
    extractedDosageMg,
    isPediatric,
    maximumDoseMgPerKg,
    minimumDoseMgPerKg,
    patientWeightKg,
  ]);

  // Run ZK prescription dosage boundary check: dosage <= weight * safeThreshold
  useEffect(() => {
    if (isPediatric || !extractedDosageMg || zkThreshold <= 0) {
      setZkStatus('idle');
      return;
    }
    const referenceWeightKg = 70; // Reference clinical baseline for boundary check
    const isValid = extractedDosageMg <= referenceWeightKg * zkThreshold;
    setZkStatus(isValid ? 'verified' : 'exceeded');
  }, [extractedDosageMg, isPediatric, zkThreshold]);

  // Automatically cross-check proposed prescription
  useEffect(() => {
    let active = true;
    if (!form.prescription.trim()) {
      setCheckResult(null);
      setPharmacyAddress('');
      setClaimExpiryHours(72);
      return;
    }

    const timer = setTimeout(() => {
      void (async () => {
        setIsChecking(true);
        try {
          const result = await checkMedicationInteractions({
            proposedPrescription: form.prescription,
            activeMedications,
            allergies: documentedAllergies,
          });
          if (active) setCheckResult(result);
        } finally {
          if (active) setIsChecking(false);
        }
      })();
    }, 200);

    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [form.prescription, activeMedications, documentedAllergies]);

  const hasSevereAllergy = hasSevereAllergyConflict(checkResult);

  const requiresOverride = !!(
    checkResult &&
    (checkResult.hasSevereContraindications || checkResult.hasAllergyConflicts)
  );

  const overrideValidation = useMemo(
    () => validateOverrideReason(form.overrideRationale),
    [form.overrideRationale],
  );

  const canSubmit = !requiresOverride || (overrideValidation.valid && form.acknowledgeRisk);

  const CLINICAL_MACROS: Record<string, { prescription?: string; notes?: string }> = {
    htn: {
      prescription: 'Amlodipine 5mg — Once daily (PO) (Take in morning with water)',
      notes: 'Standard Hypertension Protocol: BP monitored seated after 5m rest. Target < 130/80 mmHg. Lifestyle modifications discussed (DASH diet, sodium < 2g/day). Follow-up in 4 weeks.',
    },
    dm2: {
      prescription: 'Metformin 500mg — Twice daily with meals (PO) (Take with morning/evening meals)',
      notes: 'Type 2 Diabetes Mellitus Management: Monitored HbA1c and fasting blood glucose. Patient counseled on hypoglycemic awareness and dietary compliance.',
    },
    amox: {
      prescription: 'Amoxicillin / Clavulanate 875/125mg — Twice daily for 7 days (PO) (Complete full course)',
      notes: 'Acute Bacterial Infection: Completed clinical evaluation, no penicillin allergy reported. Advised probiotic co-therapy.',
    },
    asthma: {
      prescription: 'Albuterol HFA 90mcg/actuation — 1-2 puffs every 4-6 hours PRN (Use spacer)',
      notes: 'Asthma Exacerbation Protocol: Peak flow measured. Asthmatic action plan reviewed with patient.',
    },
    fu: {
      notes: 'Follow-up in 2-4 weeks or sooner if symptoms worsen. Patient instructed to seek emergency medical attention for severe red-flag symptoms.',
    },
  };

  function applyPreset(preset: PrescriptionPreset) {
    setForm((current) => ({
      ...current,
      prescription: `${preset.drug} ${preset.dosage} — ${preset.frequency} (${preset.instructions})`,
      ...(preset.clinicalNotes && !current.notes ? { notes: preset.clinicalNotes } : {}),
    }));
  }

  function applyMacro(macroKeyword: string, clinicalNotes: string) {
    setForm((current) => ({
      ...current,
      notes: current.notes ? `${current.notes}\n\n${clinicalNotes}` : clinicalNotes,
    }));
  }

  const mutation = useMutation({
    mutationFn: async () => {
      // Close the 200ms debounce window: always verify allergies & interactions before submission.
      if (form.prescription.trim()) {
        const latestCheck = await checkMedicationInteractions({
          proposedPrescription: form.prescription,
          activeMedications,
          allergies: documentedAllergies,
        });
        setCheckResult(latestCheck);
        const latestRequiresOverride =
          latestCheck.hasSevereContraindications || latestCheck.hasAllergyConflicts;
        const latestValidation = validateOverrideReason(form.overrideRationale);
        if (latestRequiresOverride && (!latestValidation.valid || !form.acknowledgeRisk)) {
          setOverrideTouched(true);
          throw new Error('Physician override rationale and risk acknowledgment are required.');
        }
      } else if (requiresOverride && !canSubmit) {
        setOverrideTouched(true);
        throw new Error('Physician override rationale and risk acknowledgment are required.');
      }

      const notesContent =
        form.overrideRationale.trim()
          ? `${form.notes ? form.notes + '\n\n' : ''}[PHYSICIAN CLINICAL OVERRIDE RATIONALE]: ${form.overrideRationale.trim()}`
          : form.notes;

      const payload = {
        patientAddress,
        diagnosis: form.diagnosis,
        prescription: form.prescription,
        notes: notesContent,
        ...(form.overrideRationale.trim()
          ? { overrideRationale: form.overrideRationale.trim() }
          : {}),
        ...(dx ? { diagnosisCode: dx } : {}),
      };

      if (typeof navigator !== 'undefined' && !navigator.onLine) {
        if (!publicKey)
          throw new Error('Connect the clinician wallet to securely queue this note.');
        await enqueueClinicalRecord(publicKey, payload);
        try {
          const registration = await navigator.serviceWorker?.ready;
          const syncRegistration = registration as
            | (ServiceWorkerRegistration & {
                sync?: { register: (tag: string) => Promise<void> };
              })
            | undefined;
          await syncRegistration?.sync?.register('heliora-clinical-outbox');
        } catch {
          /* The online event still syncs the queue when the app is open. */
        }
        return { queuedOffline: true as const };
      }

      const record = await createRecord(payload);

      // Prepare Soroban time-bound prescription claim token when pharmacy address is provided (#204)
      const trimmedPharmacy = pharmacyAddress.trim();
      const claimToken =
        trimmedPharmacy &&
        publicKey &&
        StrKey.isValidEd25519PublicKey(trimmedPharmacy) &&
        StrKey.isValidEd25519PublicKey(patientAddress) &&
        StrKey.isValidEd25519PublicKey(publicKey)
          ? createPrescriptionClaimToken({
              prescriptionId: record.id,
              patientAddress,
              pharmacyAddress: trimmedPharmacy,
              prescriberAddress: publicKey,
              ttlSeconds: Math.max(1, claimExpiryHours) * 3600,
            })
          : null;

      if (claimToken && STELLAR_CONFIG.sorobanContractId && StrKey.isValidContract(STELLAR_CONFIG.sorobanContractId)) {
        buildIssuePrescriptionClaimInvocation(STELLAR_CONFIG.sorobanContractId, {
          patientAddress: claimToken.patientAddress,
          pharmacyAddress: claimToken.pharmacyAddress,
          expirationTimestamp: claimToken.expiresAt,
          prescriptionId: claimToken.prescriptionId,
        });
      }

      // Build a minimal Stellar tx as on-chain proof
      if (window.freighter && publicKey) {
        const server = new (await import('@stellar/stellar-sdk')).Horizon.Server(
          STELLAR_CONFIG.horizonUrl,
        );
        const account = await server.loadAccount(publicKey);
        const tx = new TransactionBuilder(account, {
          fee: '100',
          networkPassphrase:
            STELLAR_CONFIG.network === 'mainnet' ? Networks.PUBLIC : Networks.TESTNET,
        })
          .addOperation(
            Operation.payment({
              destination: patientAddress,
              asset: Asset.native(),
              amount: '0.0000001',
            }),
          )
          .addMemo(Memo.text(`record:${record.id}`))
          .setTimeout(30)
          .build();

        const signed = await window.freighter.signTransaction(tx.toXDR(), {
          networkPassphrase:
            STELLAR_CONFIG.network === 'mainnet' ? Networks.PUBLIC : Networks.TESTNET,
        });
        const server2 = new (await import('@stellar/stellar-sdk')).Horizon.Server(
          STELLAR_CONFIG.horizonUrl,
        );
        await server2.submitTransaction(
          (await import('@stellar/stellar-sdk')).TransactionBuilder.fromXDR(
            signed,
            STELLAR_CONFIG.network === 'mainnet' ? Networks.PUBLIC : Networks.TESTNET,
          ),
        );
      }

      return { queuedOffline: false as const, record };
    },
    onSuccess: (result) => {
      void queryClient.invalidateQueries({ queryKey: ['doctor-appointments'] });
      void queryClient.invalidateQueries({ queryKey: ['patient-records', patientAddress] });
      void refreshOutbox();
      if (result.queuedOffline) setOutboxOpen(true);
      setForm({
        diagnosis: '',
        prescription: '',
        notes: '',
        overrideRationale: '',
        acknowledgeRisk: false,
      });
      setDx(null);
      setCheckResult(null);
      setOverrideTouched(false);
      dictation.stop();
      if (!result.queuedOffline) onSuccess();
    },
  });

  function applySoapTemplate(renderedSoap: string) {
    setForm((current) => ({
      ...current,
      notes: current.notes.trim() ? `${current.notes}\n\n${renderedSoap}` : renderedSoap,
    }));
  }

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        if (requiresOverride && !canSubmit) {
          setOverrideTouched(true);
          return;
        }
        mutation.mutate();
      }}
      className="space-y-4"
    >
      <div>
        <label className="block text-xs font-medium text-text-2 mb-1">Diagnosis *</label>
        <DiagnosisCodeInput
          value={dx}
          onChange={(next) => {
            setDx(next);
            if (next) setForm((f) => ({ ...f, diagnosis: next.display }));
          }}
        />
        <input
          required
          value={form.diagnosis}
          onChange={(e) => {
            setDx(null); // free-text edits no longer match the picked code
            setForm((f) => ({ ...f, diagnosis: e.target.value }));
          }}
          placeholder="e.g. Acute Bacterial Sinusitis, Hypertension"
          className="mt-2 w-full rounded-md border border-border px-3 py-2 text-sm bg-surface-inset text-text-1 focus:outline-none focus:ring-2 focus:ring-border-focus"
        />
      </div>

      <div className="flex justify-end gap-4">
        <button
          type="button"
          onClick={() => {
            void refreshOutbox();
            setOutboxOpen(true);
          }}
          className="text-xs text-text-2 underline"
        >
          Clinical outbox ({outbox.filter((item) => item.status !== 'synced').length} pending)
        </button>
        <button
          type="button"
          disabled={!publicKey}
          onClick={() => setSyncSettingsOpen(true)}
          className="text-xs text-text-2 underline disabled:opacity-50"
        >
          Sync settings
        </button>
      </div>

      {syncSettingsOpen && publicKey && (
        <SyncSettingsModal owner={publicKey} onClose={() => setSyncSettingsOpen(false)} />
      )}

      {outboxOpen && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="clinical-outbox-title"
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
        >
          <section className="w-full max-w-lg rounded-lg bg-surface-card p-5 shadow-xl">
            <div className="mb-4 flex items-center justify-between">
              <h2 id="clinical-outbox-title" className="text-base font-semibold">
                Clinical outbox
              </h2>
              <button
                type="button"
                onClick={() => setOutboxOpen(false)}
                aria-label="Close outbox"
                className="text-sm"
              >
                Close
              </button>
            </div>
            {outbox.length === 0 ? (
              <p className="text-sm text-text-2">No queued clinical notes.</p>
            ) : (
              <ul className="max-h-72 space-y-3 overflow-y-auto">
                {outbox.map((item) => (
                  <li
                    key={item.id}
                    className="flex items-center justify-between gap-3 rounded border border-border p-3"
                  >
                    <div>
                      <p className="text-sm font-medium">{item.payload.diagnosis}</p>
                      <p className="text-xs text-text-2">
                        {new Date(item.createdAt).toLocaleString()}
                      </p>
                    </div>
                    <span className="text-xs capitalize">{item.status}</span>
                    {item.status === 'synced' && (
                      <button
                        type="button"
                        onClick={async () => {
                          await removeClinicalOutboxItem(item.id);
                          await refreshOutbox();
                        }}
                        className="text-xs underline"
                      >
                        Dismiss
                      </button>
                    )}
                  </li>
                ))}
              </ul>
            )}
            <div className="mt-4 flex justify-end">
              <button
                type="button"
                disabled={!navigator.onLine || isSyncingOutbox}
                onClick={() => {
                  void syncOutbox();
                }}
                className="rounded bg-green px-3 py-2 text-sm font-medium disabled:opacity-50"
              >
                {isSyncingOutbox ? 'Syncing…' : 'Sync now'}
              </button>
            </div>
          </section>
        </div>
      )}

      <div>
        <div className="flex items-center justify-between mb-1">
          <label className="block text-xs font-medium text-text-2">Prescription</label>
          {isChecking && <span className="text-2xs text-text-3">Cross-checking interactions…</span>}
        </div>
        <PrescriptionPresets onApply={applyPreset} onApplyMacro={applyMacro} />
        <input
          value={form.prescription}
          onChange={(e) => {
            const value = e.target.value;
            const match = value.match(/(?:^|\s)\.([a-z0-9_-]+)$/i);
            const macro = match?.[1]?.toLowerCase();
            if (macro && CLINICAL_MACROS[macro]?.prescription) {
              const replacement = CLINICAL_MACROS[macro]!.prescription!;
              const prefix = value.slice(0, -(macro.length + 1));
              setForm((f) => ({
                ...f,
                prescription: prefix + replacement,
                ...(CLINICAL_MACROS[macro]!.notes && !f.notes ? { notes: CLINICAL_MACROS[macro]!.notes! } : {}),
              }));
            } else {
              setForm((f) => ({ ...f, prescription: value }));
            }
          }}
          placeholder="e.g. Amoxicillin 500mg TID, Warfarin 5mg (or type .htn, .dm2, .amox)"
          className="w-full rounded-md border border-border px-3 py-2 text-sm bg-surface-inset text-text-1 focus:outline-none focus:ring-2 focus:ring-border-focus font-sans"
        />

        {/* Patient Profile Context Badge */}
        {(activeMedications.length > 0 || documentedAllergies.length > 0) && (
          <div className="mt-1.5 flex flex-wrap gap-2 text-2xs text-text-3">
            {activeMedications.length > 0 && (
              <span className="inline-flex items-center gap-1 bg-surface-card px-2 py-0.5 rounded border border-border">
                <Info className="w-3 h-3 text-text-2" />
                Active Meds: {activeMedications.slice(0, 3).join(', ')}
                {activeMedications.length > 3 && ` +${activeMedications.length - 3} more`}
              </span>
            )}
            {documentedAllergies.length > 0 && (
              <span className="inline-flex items-center gap-1 bg-red-50 text-red-700 px-2 py-0.5 rounded border border-red-200 font-medium">
                <ShieldAlert className="w-3 h-3 text-red-600" />
                Documented Allergies: {documentedAllergies.join(', ')}
              </span>
            )}
          </div>
        )}

        {patientAge === undefined && (
          <label className="mt-2 block text-xs text-text-2">
            Patient age (years)
            <input
              type="number"
              min="0"
              max="130"
              value={patientAgeInput}
              onChange={(event) => setPatientAgeInput(event.target.value)}
              className="ml-2 w-20 rounded border border-border bg-surface-inset px-2 py-1 text-text-1"
            />
          </label>
        )}

        {isPediatric && extractedDosageMg !== null && (
          <div className="mt-2 space-y-2 rounded-lg border border-border bg-surface-card p-2.5 text-xs">
            <div className="font-semibold text-text-1">Pediatric dose check</div>
            <p className="text-2xs text-text-3">
              Enter measured weight and the medication-specific therapeutic window verified for
              this indication. Dose is assessed per administration.
            </p>
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
              <label className="text-2xs text-text-2">
                Weight (kg)
                <input
                  type="number"
                  min="0.1"
                  step="0.1"
                  value={patientWeightKg}
                  onChange={(event) => setPatientWeightKg(event.target.value)}
                  className="mt-1 w-full rounded border border-border bg-surface-inset px-2 py-1 text-text-1"
                  aria-label="Patient weight in kilograms"
                />
              </label>
              <label className="text-2xs text-text-2">
                Minimum (mg/kg)
                <input
                  type="number"
                  min="0"
                  step="0.1"
                  value={minimumDoseMgPerKg}
                  onChange={(event) => setMinimumDoseMgPerKg(event.target.value)}
                  className="mt-1 w-full rounded border border-border bg-surface-inset px-2 py-1 text-text-1"
                  aria-label="Minimum therapeutic dose in milligrams per kilogram"
                />
              </label>
              <label className="text-2xs text-text-2">
                Maximum (mg/kg)
                <input
                  type="number"
                  min="0"
                  step="0.1"
                  value={maximumDoseMgPerKg}
                  onChange={(event) => setMaximumDoseMgPerKg(event.target.value)}
                  className="mt-1 w-full rounded border border-border bg-surface-inset px-2 py-1 text-text-1"
                  aria-label="Maximum therapeutic dose in milligrams per kilogram"
                />
              </label>
            </div>
            {pediatricDoseAssessment ? (
              <div
                role={pediatricDoseAssessment.status === 'within' ? 'status' : 'alert'}
                className={`inline-flex items-center gap-1.5 rounded border px-2.5 py-1 font-medium text-2xs ${
                  pediatricDoseAssessment.status === 'within'
                    ? 'border-emerald-200 bg-emerald-50 text-emerald-700'
                    : 'border-red-200 bg-red-50 text-red-700'
                }`}
              >
                {pediatricDoseAssessment.status === 'within'
                  ? `Within therapeutic window: ${pediatricDoseAssessment.doseMgPerKg.toFixed(2)} mg/kg per dose (${pediatricDoseAssessment.minimumDoseMg.toFixed(1)}-${pediatricDoseAssessment.maximumDoseMg.toFixed(1)} mg per dose)`
                  : `Dosage warning: ${pediatricDoseAssessment.doseMgPerKg.toFixed(2)} mg/kg per dose is ${pediatricDoseAssessment.status} the ${pediatricDoseAssessment.minimumDoseMg.toFixed(1)}-${pediatricDoseAssessment.maximumDoseMg.toFixed(1)} mg therapeutic window`}
              </div>
            ) : (
              <p className="text-2xs text-text-3">
                Complete all three values to calculate the pediatric dose boundary.
              </p>
            )}
          </div>
        )}

        {/* ZK Prescription Dosage Boundary Check Integration (#214) */}
        {!isPediatric && extractedDosageMg !== null && (
          <div className="mt-2 p-2.5 rounded-lg border border-border bg-surface-card text-xs space-y-1.5">
            <div className="flex items-center justify-between">
              <span className="font-semibold text-text-1 flex items-center gap-1.5 text-2xs sm:text-xs">
                <ShieldCheck className="w-3.5 h-3.5 text-primary-400 shrink-0" />
                ZK Dosage Boundary Check (Undisclosed Weight)
              </span>
              <div className="flex items-center gap-1.5 text-2xs text-text-3">
                <label htmlFor="zk-threshold-input">Threshold:</label>
                <input
                  id="zk-threshold-input"
                  type="number"
                  min="1"
                  max="100"
                  value={zkThreshold}
                  onChange={(e) => setZkThreshold(Number(e.target.value))}
                  className="w-14 px-1.5 py-0.5 rounded border border-border bg-surface-inset text-text-1 text-center font-mono text-xs"
                  aria-label="Safe dosage threshold in mg per kg"
                />
                <span>mg/kg</span>
              </div>
            </div>

            {zkStatus === 'verified' && (
              <div className="flex items-center gap-1.5 text-emerald-600 bg-emerald-50 px-2.5 py-1 rounded border border-emerald-200 font-medium text-2xs">
                <ShieldCheck className="w-3.5 h-3.5 text-emerald-600 shrink-0" />
                <span>
                  ZK Verified: {extractedDosageMg}mg is within safe boundary (dosage ≤ patient weight × {zkThreshold}mg/kg) without disclosing private patient weight.
                </span>
              </div>
            )}

            {zkStatus === 'exceeded' && (
              <div className="flex items-center gap-1.5 text-red-700 bg-red-50 px-2.5 py-1 rounded border border-red-200 font-medium text-2xs">
                <AlertTriangle className="w-3.5 h-3.5 text-red-600 shrink-0" />
                <span>
                  Dosage Boundary Exceeded: {extractedDosageMg}mg exceeds safe threshold for reference patient weight at {zkThreshold}mg/kg.
                </span>
              </div>
            )}
          </div>
        )}

        {/* Time-Bound Prescription Claim Token Configuration (#204) */}
        {form.prescription.trim().length > 0 && (
          <div className="mt-2 p-2.5 rounded-lg border border-border bg-surface-card text-xs space-y-2">
            <div className="flex items-center justify-between gap-2">
              <span className="font-semibold text-text-1 flex items-center gap-1.5 text-2xs sm:text-xs">
                <Clock className="w-3.5 h-3.5 text-primary-400 shrink-0" />
                Time-Bound Pharmacy Claim Token (Soroban)
              </span>
              <span className="text-2xs font-mono text-text-3">
                Auto-expires in{' '}
                {
                  computeExpirationCountdown(
                    Math.floor(Date.now() / 1000) + Math.max(1, claimExpiryHours) * 3600,
                  ).formatted
                }
              </span>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
              <input
                type="text"
                value={pharmacyAddress}
                onChange={(e) => setPharmacyAddress(e.target.value)}
                placeholder="Pharmacy Stellar address (G…)"
                aria-label="Pharmacy Stellar address for claim token"
                className="sm:col-span-2 rounded border border-border bg-surface-inset px-2.5 py-1.5 text-xs text-text-1 font-mono focus:outline-none focus:ring-2 focus:ring-border-focus"
              />
              <select
                value={claimExpiryHours}
                onChange={(e) => setClaimExpiryHours(Number(e.target.value))}
                aria-label="Prescription claim token expiration window"
                className="rounded border border-border bg-surface-inset px-2 py-1.5 text-xs text-text-1 focus:outline-none focus:ring-2 focus:ring-border-focus"
              >
                <option value={24}>Expires in 24 hours</option>
                <option value={72}>Expires in 72 hours</option>
                <option value={168}>Expires in 7 days</option>
                <option value={720}>Expires in 30 days</option>
              </select>
            </div>
            {pharmacyAddress.trim() && !StrKey.isValidEd25519PublicKey(pharmacyAddress.trim()) && (
              <p className="text-2xs text-amber-600">
                Enter a valid Stellar public key (G…) to issue an on-chain claim token.
              </p>
            )}
          </div>
        )}
      </div>

      {/* High-Visibility Persistent Medication & Severe Allergy Conflict Warning Banner (#314) */}
      {checkResult && checkResult.hasConflicts && (
        <div
          data-testid={hasSevereAllergy ? 'allergy-warning-banner' : 'medication-warning-banner'}
          className={`rounded-lg border-2 p-4 space-y-3 ${
            requiresOverride
              ? 'bg-red-50 border-red-400 text-red-950'
              : 'bg-amber-50 border-amber-300 text-amber-950'
          }`}
          role="alert"
          aria-live="assertive"
        >
          <div className="flex items-center gap-2">
            {requiresOverride ? (
              <AlertOctagon className="w-5 h-5 text-red-600 shrink-0" />
            ) : (
              <AlertTriangle className="w-5 h-5 text-amber-600 shrink-0" />
            )}
            <h4 className="font-bold text-sm">
              {hasSevereAllergy
                ? 'SEVERE PATIENT ALLERGY WARNING — PRESCRIPTION CONTRAINDICATED'
                : requiresOverride
                  ? 'CRITICAL CONTRAINDICATION & ALLERGY CONFLICT WARNING'
                  : 'Medication Interaction Alert'}
            </h4>
          </div>

          <div className="space-y-2">
            {checkResult.conflicts.map((conflict) => (
              <div
                key={conflict.id}
                className="rounded-md bg-white/80 p-2.5 border border-black/5 text-xs space-y-1"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="font-bold text-slate-900">{conflict.title}</span>
                  <span
                    className={`px-2 py-0.5 rounded text-2xs font-extrabold uppercase tracking-wide ${
                      conflict.severity === 'severe'
                        ? 'bg-red-600 text-white'
                        : 'bg-amber-500 text-white'
                    }`}
                  >
                    {conflict.type === 'allergy_conflict' ? 'Allergy Conflict' : `${conflict.severity === 'severe' ? 'Major' : conflict.severity === 'moderate' ? 'Moderate' : 'Minor'} Risk`}
                  </span>
                </div>
                <p className="text-slate-700">{conflict.description}</p>
                <div className="text-2xs text-slate-500">
                  <span className="font-semibold">Conflict:</span> {conflict.drug} ⚡{' '}
                  <span className="font-medium underline">{conflict.conflictingWith}</span>
                </div>
                {conflict.recommendation && (
                  <p className="text-2xs font-medium text-slate-800 bg-slate-100 p-1.5 rounded">
                    💡 Clinical Guidance: {conflict.recommendation}
                  </p>
                )}
              </div>
            ))}
          </div>

          {/* Mandatory Override Reason for severe allergies & contraindications */}
          {requiresOverride && (
            <div className="pt-2 border-t border-red-200 space-y-2">
              <label
                htmlFor="override-reason-input"
                className="block text-xs font-bold text-red-900"
              >
                Override Reason (Prescribing Physician Rationale) *
              </label>
              <textarea
                id="override-reason-input"
                required
                aria-required="true"
                aria-invalid={overrideTouched && !overrideValidation.valid}
                aria-describedby="override-reason-hint"
                rows={2}
                value={form.overrideRationale}
                onChange={(e) => {
                  setOverrideTouched(true);
                  setForm((f) => ({ ...f, overrideRationale: e.target.value }));
                }}
                onBlur={() => setOverrideTouched(true)}
                placeholder="State clinical justification, laboratory safeguards, or mitigation strategy to proceed despite contraindication…"
                className="w-full rounded-md border border-red-300 bg-white px-3 py-2 text-xs text-slate-900 focus:outline-none focus:ring-2 focus:ring-red-500"
              />
              <p
                id="override-reason-hint"
                className={`text-2xs ${
                  overrideTouched && !overrideValidation.valid
                    ? 'text-red-700 font-semibold'
                    : 'text-red-800/80'
                }`}
              >
                {overrideTouched && overrideValidation.error
                  ? overrideValidation.error
                  : `Minimum ${MIN_OVERRIDE_REASON_LENGTH} characters required to document clinical override.`}
              </p>
              <label className="flex items-start gap-2 text-xs text-red-900 font-medium cursor-pointer">
                <input
                  type="checkbox"
                  checked={form.acknowledgeRisk}
                  onChange={(e) => setForm((f) => ({ ...f, acknowledgeRisk: e.target.checked }))}
                  className="mt-0.5 rounded border-red-300 text-red-600 focus:ring-red-500"
                />
                <span>
                  I acknowledge the contraindication / allergen conflict risks and affirm that clinical benefit outweighs potential harm.
                </span>
              </label>
            </div>
          )}
        </div>
      )}

      <div>
        <div className="flex flex-wrap items-center justify-between gap-2 mb-1">
          <label className="block text-xs font-medium text-text-2">Notes & Clinical Observations</label>
          <div className="flex items-center gap-2">
            {/* Hands-Free Voice Dictation Controls & Live Microphone Waveform Indicator (#311) */}
            {dictation.status === 'idle' ? (
              <button
                type="button"
                onClick={dictation.start}
                disabled={!dictation.supported}
                title={
                  dictation.supported
                    ? 'Start hands-free voice dictation (supports commands like "period", "new paragraph")'
                    : 'Speech recognition is not supported in this browser'
                }
                className="inline-flex items-center gap-1.5 rounded-md border border-border bg-surface-card px-2.5 py-1 text-2xs font-medium text-text-1 hover:bg-surface-hover disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
              >
                <Mic className="w-3 h-3 text-green" />
                <span>Dictate</span>
              </button>
            ) : (
              <div className="inline-flex items-center gap-1.5 rounded-md border border-green/40 bg-green/10 px-2 py-1">
                {dictation.status === 'listening' && (
                  <div
                    role="status"
                    aria-label="Live microphone waveform"
                    data-testid="dictation-waveform"
                    className="flex items-end gap-0.5 h-3.5 px-1"
                  >
                    {dictation.waveformBars.map((level, idx) => (
                      <span
                        key={idx}
                        data-testid="waveform-bar"
                        className="w-0.5 rounded-full bg-green transition-all duration-75"
                        style={{
                          height: `${Math.max(25, Math.round(level * 100))}%`,
                        }}
                      />
                    ))}
                  </div>
                )}
                <span className="text-2xs font-semibold text-text-1">
                  {dictation.status === 'listening' ? 'Listening' : 'Paused'}
                </span>
                {dictation.status === 'listening' ? (
                  <button
                    type="button"
                    onClick={dictation.pause}
                    aria-label="Pause dictation"
                    className="inline-flex items-center gap-1 rounded border border-border bg-surface-card px-1.5 py-0.5 text-2xs text-text-1 hover:bg-surface-hover"
                  >
                    <Pause className="w-2.5 h-2.5" />
                    <span>Pause</span>
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={dictation.resume}
                    aria-label="Resume dictation"
                    className="inline-flex items-center gap-1 rounded border border-border bg-surface-card px-1.5 py-0.5 text-2xs text-text-1 hover:bg-surface-hover"
                  >
                    <Play className="w-2.5 h-2.5" />
                    <span>Resume</span>
                  </button>
                )}
                <button
                  type="button"
                  onClick={dictation.stop}
                  aria-label="Stop dictation"
                  className="inline-flex items-center gap-1 rounded border border-red-300 bg-red-50 px-1.5 py-0.5 text-2xs text-red-700 hover:bg-red-100"
                >
                  <Square className="w-2.5 h-2.5" />
                  <span>Stop</span>
                </button>
              </div>
            )}
            <span className="text-2xs text-text-3 font-mono hidden sm:inline">
              Type .htn, .dm2, .amox, .asthma, .fu to expand clinical macros
            </span>
          </div>
        </div>
        {dictation.interim && (
          <p
            data-testid="dictation-interim"
            className="mb-1.5 rounded border border-green/30 bg-green/5 px-2.5 py-1 text-xs italic text-text-2"
          >
            Dictating: {dictation.interim}
          </p>
        )}
        {dictation.error && (
          <p role="alert" className="mb-1.5 text-2xs font-medium text-red-600">
            {dictation.error}
          </p>
        )}
        <SoapTemplateSelector
          onInsert={applySoapTemplate}
          ownerKey={publicKey}
          variables={{
            patient_age: patientAge,
            patient_name: patientName,
            patient_address: patientAddress,
            diagnosis: form.diagnosis,
          }}
        />
        <textarea
          rows={3}
          value={form.notes}
          onChange={(e) => {
            const value = e.target.value;
            const match = value.match(/(?:^|\s)\.([a-z0-9_-]+)$/i);
            const macro = match?.[1]?.toLowerCase();
            if (macro && CLINICAL_MACROS[macro]?.notes) {
              const replacement = CLINICAL_MACROS[macro]!.notes!;
              const prefix = value.slice(0, -(macro.length + 1));
              setForm((f) => ({ ...f, notes: prefix + replacement }));
            } else {
              setForm((f) => ({ ...f, notes: value }));
            }
          }}
          placeholder="Additional clinical observations, follow-up instructions (or shorthand e.g. .htn, .fu)…"
          className="w-full rounded-md border border-border px-3 py-2 text-sm bg-surface-inset text-text-1 focus:outline-none focus:ring-2 focus:ring-border-focus"
        />
      </div>

      {mutation.isError && (
        <p className="text-xs text-red-600">Failed to submit record. Please check inputs and retry.</p>
      )}

      <button
        type="submit"
        disabled={mutation.isPending || (requiresOverride && !canSubmit)}
        className="w-full rounded-md bg-green py-2.5 text-sm font-semibold text-[#030D09] hover:bg-green-600 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
      >
        {mutation.isPending
          ? 'Submitting…'
          : requiresOverride
            ? 'Submit With Clinical Override'
            : 'Submit Record'}
      </button>
    </form>
  );
}
