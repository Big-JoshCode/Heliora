'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { fetchAppointments, fetchEncounterNote, fetchRecords } from '@/services/api.service';
import type { EncounterNote, MedicalRecord } from '@/types';

interface Props { patientAddress: string; patientName?: string; onClose: () => void }

export default function PatientHistoryDrawer({ patientAddress, patientName, onClose }: Props) {
  const closeRef = useRef<HTMLButtonElement>(null);
  const [copied, setCopied] = useState<string | null>(null);
  const { data: records = [], isLoading } = useQuery({
    queryKey: ['patient-records', patientAddress], queryFn: () => fetchRecords(patientAddress),
  });
  const { data: appointments = [] } = useQuery({
    queryKey: ['patient-appointments-history', patientAddress],
    queryFn: () => fetchAppointments(patientAddress, 'patient'),
  });
  const past = appointments.filter((item) => item.status === 'completed');
  const { data: notes = [] } = useQuery({
    queryKey: ['patient-history-notes', past.map((item) => item.id)],
    queryFn: () => Promise.all(past.map(async (item) => {
      try { return await fetchEncounterNote(item.id); } catch { return null; }
    })), enabled: past.length > 0,
  });
  const allergies = useMemo(() => {
    const found = new Set<string>();
    for (const record of records) {
      const text = `${record.notes ?? ''} ${record.diagnosis}`;
      for (const match of text.matchAll(/(?:allergy|allergic to)[:\s]+([^.;\n]+)/gi)) found.add(match[1]!.trim());
    }
    return [...found];
  }, [records]);

  useEffect(() => {
    closeRef.current?.focus();
    const key = (event: KeyboardEvent) => { if (event.key === 'Escape') onClose(); };
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  }, [onClose]);

  const copy = async (record: MedicalRecord) => {
    if (!record.prescription) return;
    await navigator.clipboard.writeText(record.prescription);
    setCopied(record.id);
    window.setTimeout(() => setCopied(null), 1500);
  };
  const labResults = records.filter((record) => record.classification?.toLowerCase() === 'lab').slice(0, 8);

  return <div className="fixed inset-0 z-50 flex justify-end bg-black/40" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
    <section role="dialog" aria-modal="true" aria-labelledby="patient-history-title" className="h-full w-full max-w-xl overflow-y-auto bg-surface-card p-6 shadow-xl">
      <header className="mb-6 flex items-center justify-between">
        <div><h2 id="patient-history-title" className="text-lg font-semibold">Clinical history</h2><p className="text-sm text-text-2">{patientName ?? patientAddress}</p></div>
        <button ref={closeRef} type="button" onClick={onClose} aria-label="Close patient history" className="rounded border px-3 py-2">Close</button>
      </header>
      {isLoading ? <p role="status">Loading patient history…</p> : <div className="space-y-6">
        <section aria-labelledby="history-allergies"><h3 id="history-allergies" className="font-semibold">Allergies</h3>{allergies.length ? <ul className="list-disc pl-5">{allergies.map((allergy) => <li key={allergy}>{allergy}</li>)}</ul> : <p className="text-sm text-text-2">No allergies documented in available notes.</p>}</section>
        <section aria-labelledby="history-labs"><h3 id="history-labs" className="font-semibold">Recent lab results</h3>{labResults.length ? <ul className="divide-y">{labResults.map((record) => <li key={record.id} className="py-2"><span className="font-medium">{record.diagnosis}</span><p className="text-xs text-text-2">{new Date(record.date).toLocaleDateString()} · {record.notes ?? 'No result details'}</p></li>)}</ul> : <p className="text-sm text-text-2">No lab results found.</p>}</section>
        <section aria-labelledby="history-encounters"><h3 id="history-encounters" className="font-semibold">Past encounter notes</h3>{past.length ? <ul className="space-y-3">{past.map((appointment, index) => { const note = (notes as (EncounterNote | null)[])[index]; return <li key={appointment.id} className="rounded border border-border p-3"><p className="text-xs text-text-2">{new Date(appointment.datetime).toLocaleString()}</p><p className="whitespace-pre-wrap text-sm">{note?.content || appointment.notes || 'No note available.'}</p></li>; })}</ul> : <p className="text-sm text-text-2">No completed encounters available.</p>}</section>
        <section aria-labelledby="history-prescriptions"><h3 id="history-prescriptions" className="font-semibold">Prescriptions</h3>{records.filter((record) => record.prescription).slice(0, 10).map((record) => <div key={record.id} className="flex items-center justify-between gap-3 border-b py-2"><span className="text-sm">{record.prescription}</span><button type="button" onClick={() => void copy(record)} className="shrink-0 rounded border px-2 py-1 text-xs" aria-label={`Copy prescription from ${new Date(record.date).toLocaleDateString()}`}>{copied === record.id ? 'Copied' : 'Copy'}</button></div>)}</section>
      </div>}
    </section>
  </div>;
}
