'use client';

import { useQuery } from '@tanstack/react-query';
import { fetchSlots } from '@/services/api.service';
import { useRescheduleAppointmentMutation } from '@/services/appointmentMutations';
import type { Appointment } from '@/types';
import { useState } from 'react';

export default function RescheduleModal({ appointment, onClose, onRescheduled }: {
  appointment: Appointment; onClose: () => void; onRescheduled?: (appointment: Appointment) => void;
}) {
  const [selectedSlot, setSelectedSlot] = useState('');
  const { data: slots = [], isLoading, error } = useQuery({
    queryKey: ['doctor-slots', appointment.doctorId], queryFn: () => fetchSlots(appointment.doctorId),
  });
  const mutation = useRescheduleAppointmentMutation({ onSuccess: (updated) => { onRescheduled?.(updated); onClose(); } });
  const available = slots.filter((slot) => slot.available && slot.datetime !== appointment.datetime && new Date(slot.datetime) > new Date());

  return <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4" onMouseDown={(event) => { if (event.target === event.currentTarget && !mutation.isPending) onClose(); }}>
    <section role="dialog" aria-modal="true" aria-labelledby="reschedule-title" className="w-full max-w-lg rounded-xl bg-surface-card p-5 shadow-xl">
      <div className="mb-4 flex items-center justify-between"><h2 id="reschedule-title" className="text-lg font-semibold">Reschedule appointment</h2><button type="button" onClick={onClose} disabled={mutation.isPending} aria-label="Close reschedule dialog">Close</button></div>
      <p className="mb-3 text-sm text-text-2">Choose an open time with {appointment.doctorName}. Your current time is released when the new booking is committed.</p>
      {isLoading && <p role="status">Loading open slots…</p>}
      {error && <p role="alert" className="text-sm text-red-600">Could not load this doctor’s open slots.</p>}
      {!isLoading && !error && (available.length ? <div className="max-h-72 space-y-2 overflow-y-auto" role="radiogroup" aria-label="Doctor open slots">{available.map((slot) => <label key={slot.id} className="flex cursor-pointer items-center gap-2 rounded border border-border p-3"><input type="radio" name="reschedule-slot" value={slot.id} checked={selectedSlot === slot.id} onChange={() => setSelectedSlot(slot.id)} /><span>{new Date(slot.datetime).toLocaleString()}</span></label>)}</div> : <p className="text-sm text-text-2">No open slots are available right now.</p>)}
      {mutation.error && <p role="alert" className="mt-3 text-sm text-red-600">{mutation.error.status === 409 ? 'That slot was just booked. Refresh the list and choose another time.' : mutation.error.message || 'Rescheduling failed. Your original slot remains reserved.'}</p>}
      <div className="mt-5 flex justify-end gap-2"><button type="button" onClick={onClose} disabled={mutation.isPending} className="rounded border px-3 py-2">Cancel</button><button type="button" disabled={!selectedSlot || mutation.isPending} onClick={() => mutation.mutate({ appointmentId: appointment.id, slotId: selectedSlot })} className="rounded bg-green px-3 py-2 font-medium disabled:opacity-50">{mutation.isPending ? 'Rescheduling…' : 'Confirm new time'}</button></div>
      <p className="mt-3 text-xs text-text-3">The server processes the release and reservation atomically and notifies both participants.</p>
    </section>
  </div>;
}
