'use client';

import { useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { ShieldCheck, X } from 'lucide-react';
import { fetchDoctors, fetchRecords } from '@/services/api.service';
import {
  useCreateReferralBundleMutation,
  type ReferralPermission,
} from '@/services/appointmentMutations';
import type { Doctor, MedicalRecord } from '@/types';

interface Props {
  open: boolean;
  onClose: () => void;
  patientAddress: string;
}

const PERMISSIONS: { value: ReferralPermission; label: string }[] = [
  { value: 'read', label: 'Read' },
  { value: 'download', label: 'Download' },
  { value: 'share', label: 'Re-share' },
];

export default function ReferralModal({ open, onClose, patientAddress }: Props) {
  const [specialistId, setSpecialistId] = useState('');
  const [selectedRecordIds, setSelectedRecordIds] = useState<string[]>([]);
  const [permissions, setPermissions] = useState<ReferralPermission[]>(['read']);
  const [reason, setReason] = useState('');
  const [status, setStatus] = useState<string | null>(null);

  const { data: specialists = [], isLoading: specialistsLoading } = useQuery<Doctor[]>({
    queryKey: ['referral-specialists'],
    queryFn: ({ signal }) => fetchDoctors(undefined, signal),
    enabled: open,
  });
  const { data: records = [], isLoading: recordsLoading } = useQuery<MedicalRecord[]>({
    queryKey: ['referral-records', patientAddress],
    queryFn: () => fetchRecords(patientAddress),
    enabled: open && !!patientAddress,
  });

  const specialist = useMemo(
    () => specialists.find((doctor) => doctor.id === specialistId),
    [specialists, specialistId],
  );

  const mutation = useCreateReferralBundleMutation({
    onSuccess: () => setStatus('Encrypted referral bundle generated and permissions granted.'),
    onError: (error) => setStatus(error.message),
  });

  const toggleRecord = (id: string) =>
    setSelectedRecordIds((current) =>
      current.includes(id) ? current.filter((recordId) => recordId !== id) : [...current, id],
    );
  const togglePermission = (permission: ReferralPermission) =>
    setPermissions((current) =>
      current.includes(permission)
        ? current.filter((item) => item !== permission)
        : [...current, permission],
    );

  const submit = () => {
    setStatus(null);
    if (!specialist?.referralPublicKey) {
      setStatus('This specialist does not expose a referral encryption key.');
      return;
    }
    mutation.mutate({
      patientAddress,
      specialistAddress: specialist.address,
      specialistPublicKey: specialist.referralPublicKey,
      recordIds: selectedRecordIds,
      permissions,
      reason,
    });
  };

  if (!open) return null;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="referral-title"
        className="max-h-[90vh] w-full max-w-2xl overflow-y-auto rounded-xl border border-border bg-surface-card p-6"
      >
        <div className="flex items-start justify-between gap-3">
          <div>
            <h2
              id="referral-title"
              className="flex items-center gap-2 text-lg font-semibold text-text-1"
            >
              <ShieldCheck className="h-5 w-5 text-green" />
              Create Specialist Referral
            </h2>
            <p className="mt-1 text-xs text-text-3">
              Choose the specialist, attach only the records needed, and grant explicit permissions.
            </p>
          </div>
          <button type="button" onClick={onClose} aria-label="Close referral">
            <X className="h-5 w-5 text-text-3" />
          </button>
        </div>

        <label
          htmlFor="specialist-directory"
          className="mt-5 block text-xs font-medium text-text-2"
        >
          Specialist directory
        </label>
        <select
          id="specialist-directory"
          value={specialistId}
          onChange={(event) => setSpecialistId(event.target.value)}
          className="mt-1 w-full rounded-md border border-border bg-surface-inset px-3 py-2 text-sm text-text-1"
        >
          <option value="">Select a specialist</option>
          {specialists.map((doctor) => (
            <option key={doctor.id} value={doctor.id}>
              {doctor.name} — {doctor.specialty}
            </option>
          ))}
        </select>
        {specialistsLoading && <p className="mt-1 text-2xs text-text-3">Loading directory…</p>}

        <fieldset className="mt-5">
          <legend className="text-xs font-medium text-text-2">Historical medical records</legend>
          <div className="mt-2 max-h-44 space-y-2 overflow-y-auto">
            {records.map((record) => (
              <label
                key={record.id}
                className="flex items-start gap-2 rounded-md border border-border p-3 text-xs"
              >
                <input
                  type="checkbox"
                  checked={selectedRecordIds.includes(record.id)}
                  onChange={() => toggleRecord(record.id)}
                />
                <span>
                  <span className="block font-medium text-text-1">{record.diagnosis}</span>
                  <span className="text-text-3">
                    {record.date} · {record.doctorName}
                  </span>
                </span>
              </label>
            ))}
            {recordsLoading && <p className="text-2xs text-text-3">Loading records…</p>}
            {!recordsLoading && records.length === 0 && (
              <p className="text-2xs text-text-3">No historical records available.</p>
            )}
          </div>
        </fieldset>

        <fieldset className="mt-5">
          <legend className="text-xs font-medium text-text-2">Permission grant</legend>
          <div className="mt-2 flex flex-wrap gap-4">
            {PERMISSIONS.map(({ value, label }) => (
              <label key={value} className="flex items-center gap-2 text-xs text-text-2">
                <input
                  type="checkbox"
                  checked={permissions.includes(value)}
                  onChange={() => togglePermission(value)}
                />
                {label}
              </label>
            ))}
          </div>
        </fieldset>

        <label htmlFor="referral-reason" className="mt-5 block text-xs font-medium text-text-2">
          Referral reason
        </label>
        <textarea
          id="referral-reason"
          value={reason}
          onChange={(event) => setReason(event.target.value)}
          rows={3}
          className="mt-1 w-full rounded-md border border-border bg-surface-inset px-3 py-2 text-sm text-text-1"
        />

        {status && (
          <p role="status" className="mt-3 text-xs text-text-2">
            {status}
          </p>
        )}
        <div className="mt-5 flex justify-end gap-2">
          <button
            type="button"
            onClick={onClose}
            className="rounded-md border border-border px-3 py-2 text-xs"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={submit}
            disabled={mutation.isPending}
            className="rounded-md bg-green px-3 py-2 text-xs font-semibold text-[#030D09] disabled:opacity-50"
          >
            {mutation.isPending ? 'Encrypting…' : 'Generate Referral Bundle'}
          </button>
        </div>
      </div>
    </div>
  );
}
