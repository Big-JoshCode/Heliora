'use client';

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { xdr } from '@stellar/stellar-sdk';
import { Loader2 } from 'lucide-react';
import { useToast } from '@/hooks/useToast';
import {
  buildDisputeResolutionOperation,
  buildResolveNoShowOperation,
  evaluateAttendance,
  verifyDisputeAttestation,
  type DisputeResolutionAction,
} from '@/lib/disputeOracle';
import { freighterSigner, invokeSorobanContract } from '@/lib/stellar';
import {
  fetchDisputeCases,
  requestDisputeAttestation,
} from '@/services/api.service';
import type { AppointmentAttendance, AttendanceVerdict } from '@/types';

const ACTIONS: { action: DisputeResolutionAction; label: string }[] = [
  { action: 'refund_patient', label: 'Refund Patient' },
  { action: 'release_to_doctor', label: 'Release to Doctor' },
  { action: 'split_50_50', label: 'Split 50/50' },
];

const VERDICT_LABEL: Record<AttendanceVerdict, string> = {
  PENDING: 'In progress',
  ATTENDED: 'Attended',
  PATIENT_NO_SHOW: 'Patient no-show',
  DOCTOR_NO_SHOW: 'Doctor no-show',
};

interface ResolutionVariables {
  attendance: AppointmentAttendance;
  action: DisputeResolutionAction;
}

function formatConnectionTime(seconds: number): string {
  return new Date(seconds * 1000).toLocaleString();
}

export default function DisputeResolutionPanel({ hospitalAddress }: { hospitalAddress: string }) {
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const queryKey = ['disputeCases', hospitalAddress];
  const { data: cases, isLoading, isError, refetch } = useQuery({
    queryKey,
    queryFn: () => fetchDisputeCases(hospitalAddress),
    refetchInterval: 60_000,
  });

  const resolution = useMutation({
    mutationFn: async ({ attendance, action }: ResolutionVariables) => {
      let operation: xdr.Operation;
      if (action === 'refund_patient' && !attendance.escrowId) {
        const evaluation = evaluateAttendance(attendance);
        if (evaluation.verdict !== 'DOCTOR_NO_SHOW') {
          throw new Error(
            'A patient refund without escrow details requires a verified doctor no-show.',
          );
        }
        const signed = await requestDisputeAttestation(attendance.appointmentId);
        verifyDisputeAttestation(signed, attendance, evaluation);
        operation = buildResolveNoShowOperation(signed);
      } else {
        if (!attendance.escrowId) {
          throw new Error('This ticket is missing its escrow ID and cannot be resolved yet.');
        }
        operation = buildDisputeResolutionOperation({
          action,
          escrowId: attendance.escrowId,
          patientAddress: attendance.patientAddress,
          doctorAddress: attendance.doctorAddress,
        });
      }

      const txHash = await invokeSorobanContract(
        hospitalAddress,
        operation,
        freighterSigner,
        `soroban.dispute.${action}`,
      );
      return { attendance, action, txHash };
    },
    onSuccess: ({ attendance, action, txHash }) => {
      queryClient.setQueryData<AppointmentAttendance[]>(queryKey, (previous) =>
        previous?.map((ticket) =>
          ticket.appointmentId === attendance.appointmentId
            ? {
                ...ticket,
                ...(action === 'refund_patient' ? { refundTxHash: txHash } : {}),
                resolutionTxHash: txHash,
              }
            : ticket,
        ),
      );
      const message =
        action === 'refund_patient'
          ? 'Patient refunded.'
          : action === 'release_to_doctor'
            ? 'Escrow released to the doctor.'
            : 'Escrow split 50/50.';
      toast(message, 'success');
    },
    onError: (error: Error) => toast(error.message || 'Dispute resolution failed.', 'error'),
  });

  if (isLoading) {
    return (
      <div className="flex justify-center py-12">
        <Loader2 className="h-5 w-5 animate-spin" />
      </div>
    );
  }
  if (isError) {
    return (
      <div className="py-12 text-center">
        <p className="text-sm text-text-2">Could not load dispute tickets.</p>
        <button
          type="button"
          onClick={() => void refetch()}
          className="btn-secondary mt-2 rounded px-3 py-1 text-xs"
        >
          Retry
        </button>
      </div>
    );
  }
  if (!cases?.length) {
    return <p className="py-12 text-center text-sm text-text-2">No dispute tickets to review.</p>;
  }

  return (
    <div className="space-y-4">
      {cases.map((ticket) => {
        const verdict = evaluateAttendance(ticket).verdict;
        const isPending =
          resolution.isPending &&
          resolution.variables?.attendance.appointmentId === ticket.appointmentId;
        const resolvedHash = ticket.resolutionTxHash ?? ticket.refundTxHash;
        return (
          <article
            key={ticket.appointmentId}
            className="rounded-xl border border-border bg-surface-card p-4"
          >
            <header className="flex flex-wrap items-start justify-between gap-3">
              <div>
                <h3 className="text-sm font-semibold text-text-1">
                  Dispute {ticket.appointmentId}
                </h3>
                <p className="mt-1 text-xs text-text-3">
                  {new Date(ticket.scheduledStart).toLocaleString()} · {VERDICT_LABEL[verdict]}
                </p>
                <p className="mt-1 text-xs text-text-3">
                  Patient {ticket.patientAddress} · Doctor {ticket.doctorAddress}
                </p>
              </div>
              {resolvedHash && (
                <span className="text-xs text-emerald-400" title={resolvedHash}>
                  Resolved · {resolvedHash.slice(0, 10)}…
                </span>
              )}
            </header>

            <details className="mt-3">
              <summary className="cursor-pointer text-xs font-medium text-text-2">
                WebRTC connection logs ({ticket.participants.length})
              </summary>
              {ticket.participants.length ? (
                <ul className="mt-2 space-y-1">
                  {ticket.participants.map((participant) => (
                    <li key={participant.participant_id} className="text-xs text-text-3">
                      {participant.user_name || participant.user_id || 'Unknown participant'} ·{' '}
                      {formatConnectionTime(participant.join_time)} · {participant.duration}s
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="mt-2 text-xs text-text-3">
                  No connection sessions were recorded.
                </p>
              )}
            </details>

            {!resolvedHash && (
              <div className="mt-4 flex flex-wrap gap-2">
                {ACTIONS.map(({ action, label }) => {
                  const canRefundNoShow =
                    action === 'refund_patient' && verdict === 'DOCTOR_NO_SHOW';
                  const enabled = Boolean(ticket.escrowId) || canRefundNoShow;
                  return (
                    <button
                      key={action}
                      type="button"
                      disabled={!enabled || resolution.isPending}
                      title={!enabled ? 'Escrow details are required for this action.' : undefined}
                      onClick={() => resolution.mutate({ attendance: ticket, action })}
                      className="btn-secondary inline-flex items-center gap-1 rounded px-3 py-1.5 text-xs disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      {isPending && resolution.variables?.action === action && (
                        <Loader2 className="h-3 w-3 animate-spin" />
                      )}
                      {label}
                    </button>
                  );
                })}
              </div>
            )}
          </article>
        );
      })}
    </div>
  );
}
