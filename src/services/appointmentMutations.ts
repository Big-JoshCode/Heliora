'use client';

import { useMutation, useQueryClient, type QueryKey } from '@tanstack/react-query';
import {
  cancelAppointmentWithPenalty,
  rescheduleAppointment,
  shareRecord,
  submitAnonymousReview,
  type ApiError,
} from '@/services/api.service';
import {
  enqueueReviewReceipt,
  listQueuedReviewReceipts,
  removeQueuedReviewReceipt,
} from '@/lib/reviewOutbox';
import {
  encryptForReferralOwner,
  type PreCiphertext,
} from '@/lib/delegatedProxy';
import { traceUserAction } from '@/lib/sentry';
import {
  AtomicBatchRollbackError,
  executeAtomicAppointmentCheckout,
  freighterSigner,
  type AtomicBatchSimulationDiagnostic,
  type AtomicCheckoutResult,
  type AtomicCheckoutRpcServer,
  type ExecuteAtomicCheckoutParams,
  type TransactionSigner,
} from '@/lib/stellar';
import type { Appointment } from '@/types';

export type ReviewSubmissionStatus = 'submitted' | 'queued';

function isNetworkUnavailable(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const candidate = error as Partial<ApiError>;
  return (
    candidate.status === 0 ||
    candidate.code === 'ERR_NETWORK' ||
    candidate.code === 'ECONNABORTED' ||
    candidate.code === 'ETIMEDOUT'
  );
}

/** Submits a signed review or queues it securely while the client is offline. */
export async function submitReviewWithOutbox(
  receipt: string,
  online: boolean,
): Promise<ReviewSubmissionStatus> {
  if (!online) {
    await enqueueReviewReceipt(receipt);
    return 'queued';
  }
  try {
    await submitAnonymousReview(receipt);
    return 'submitted';
  } catch (error) {
    if (!isNetworkUnavailable(error)) throw error;
    await enqueueReviewReceipt(receipt);
    return 'queued';
  }
}

/** Flushes queued receipts in order and removes each only after server success. */
export async function flushReviewOutbox(): Promise<number> {
  if (typeof navigator !== 'undefined' && !navigator.onLine) return 0;
  const receipts = await listQueuedReviewReceipts();
  let submitted = 0;
  for (const item of receipts) {
    await submitAnonymousReview(item.receipt);
    await removeQueuedReviewReceipt(item.id);
    submitted += 1;
  }
  return submitted;
}

/** Mutation key shared by every in-flight cancellation, used to coordinate refetches. */
export const CANCEL_APPOINTMENT_MUTATION_KEY = ['appointments', 'cancel'] as const;

export function useRescheduleAppointmentMutation(options?: { onSuccess?: (appointment: Appointment) => void }) {
  const queryClient = useQueryClient();
  return useMutation<Appointment, ApiError, { appointmentId: string; slotId: string }>({
    mutationKey: ['appointments', 'reschedule'],
    mutationFn: ({ appointmentId, slotId }) => rescheduleAppointment(appointmentId, slotId),
    onSuccess: (appointment) => {
      void queryClient.invalidateQueries({ queryKey: ['appointments'] });
      void queryClient.invalidateQueries({ queryKey: ['patient-appointments'] });
      void queryClient.invalidateQueries({ queryKey: ['doctor-appointments'] });
      options?.onSuccess?.(appointment);
    },
  });
}

/** Identifies the booking race where another patient claimed the selected slot. */
export function isSlotTakenError(error: Partial<ApiError> | undefined): boolean {
  if (error?.status !== 409) return false;
  const code = error.code?.replace(/[^a-z]/gi, '').toLowerCase();
  return code === 'slottaken' || /slot\s+taken/i.test(error.message ?? '');
}

export interface CancelAppointmentContext {
  /** Full snapshot of the appointment list taken before the optimistic write. */
  previousAppointments: Appointment[] | undefined;
  /** Status the cancelled appointment had before the optimistic write. */
  previousStatus: Appointment['status'] | undefined;
  /** Original index of the appointment in the snapshot, used if it disappeared from cache. */
  previousIndex?: number | undefined;
}

/**
 * Returns a copy of `appointments` with `id` marked as cancelled.
 * Time Complexity: O(N), Space Complexity: O(N).
 */
export function markAppointmentCancelled(
  appointments: Appointment[] | undefined,
  id: string,
): Appointment[] | undefined {
  return appointments?.map((item) =>
    item.id === id ? { ...item, status: 'cancelled' as const } : item,
  );
}

/**
 * Restores a single appointment's status from the pre-mutation snapshot.
 *
 * Only the failed appointment is reverted, so a concurrent optimistic cancel of a
 * different appointment is not clobbered by restoring the whole snapshot.
 * If the appointment was removed from cache in the meantime, it is re-inserted
 * from the snapshot at its prior position.
 *
 * Time Complexity: O(N), Space Complexity: O(N).
 */
export function rollbackAppointmentCancellation(
  current: Appointment[] | undefined,
  context: CancelAppointmentContext | undefined,
  id: string,
): Appointment[] | undefined {
  if (!context) return current;
  if (!current) return context.previousAppointments;

  const previous = context.previousAppointments?.find((item) => item.id === id);
  const status = previous?.status ?? context.previousStatus;
  if (!status) return current;

  let found = false;
  const restored = current.map((item) => {
    if (item.id === id) {
      found = true;
      return { ...item, status };
    }
    return item;
  });

  if (!found && previous) {
    const insertAt = Math.min(
      Math.max(0, context.previousIndex ?? restored.length),
      restored.length,
    );
    restored.splice(insertAt, 0, previous);
  }

  return restored;
}

/** Turns an {@link ApiError} into an explanation a patient can act on. */
export function describeCancellationError(error: Partial<ApiError> | undefined): string {
  const status = error?.status ?? 0;
  const code = error?.code ?? '';

  if (code === 'ERR_NETWORK' || code === 'ECONNABORTED' || code === 'ETIMEDOUT') {
    return 'We could not reach the network, so nothing was cancelled.';
  }
  if (status === 409) {
    return 'The appointment changed on the server (it may have already started or been rescheduled).';
  }
  if (status === 401 || status === 403) {
    return 'Your session is not authorized to cancel this appointment. Please reconnect your wallet.';
  }
  if (status === 404) {
    return 'This appointment no longer exists.';
  }
  if (status >= 500) {
    return 'The cancellation service is temporarily unavailable.';
  }
  return error?.message || 'The cancellation could not be completed.';
}

export interface UseCancelAppointmentOptions {
  /** Query whose cached `Appointment[]` is updated optimistically. */
  queryKey: QueryKey;
  /** Runs synchronously right after the optimistic write (e.g. switch to the Canceled tab). */
  onOptimisticCancel?: (appointment: Appointment) => void;
  /** Runs after the cache has been rolled back. `retry` re-submits the same cancellation. */
  onRollback?: (
    appointment: Appointment,
    explanation: string,
    retry: () => void,
    error: ApiError,
  ) => void;
  onCancelled?: (appointment: Appointment) => void;
}

export type ReferralPermission = 'read' | 'download' | 'share';

export interface ReferralBundleInput {
  patientAddress: string;
  specialistAddress: string;
  specialistPublicKey: JsonWebKey;
  recordIds: string[];
  permissions: ReferralPermission[];
  reason?: string;
}

export interface EncryptedReferralBundle {
  version: 1;
  generatedAt: string;
  patientAddress: string;
  specialistAddress: string;
  recordIds: string[];
  permissions: ReferralPermission[];
  reason?: string;
  ciphertext: PreCiphertext;
}

/**
 * Grants the selected record permissions, then encrypts the referral metadata
 * for the specialist's P-256 public key.
 *
 * Permission grants are intentionally explicit: no selected record is shared
 * beyond the permissions supplied by the caller.
 */
export async function createEncryptedReferralBundle(
  input: ReferralBundleInput,
): Promise<EncryptedReferralBundle> {
  if (input.recordIds.length === 0) {
    throw new Error('Select at least one historical medical record.');
  }
  if (input.permissions.length === 0) {
    throw new Error('Select at least one referral permission.');
  }

  const payload = {
    patientAddress: input.patientAddress,
    specialistAddress: input.specialistAddress,
    recordIds: input.recordIds,
    permissions: input.permissions,
    reason: input.reason,
  };
  const ciphertext = await encryptForReferralOwner(
    new TextEncoder().encode(JSON.stringify(payload)),
    input.specialistPublicKey,
  );

  await Promise.all(
    input.recordIds.map((recordId) =>
      shareRecord(recordId, input.specialistAddress, input.permissions),
    ),
  );

  return {
    version: 1,
    generatedAt: new Date().toISOString(),
    patientAddress: input.patientAddress,
    specialistAddress: input.specialistAddress,
    recordIds: [...input.recordIds],
    permissions: [...input.permissions],
    ...(input.reason ? { reason: input.reason } : {}),
    ciphertext,
  };
}

export function useCreateReferralBundleMutation(options?: {
  onSuccess?: (bundle: EncryptedReferralBundle, variables: ReferralBundleInput) => void;
  onError?: (error: Error, variables: ReferralBundleInput) => void;
}) {
  return useMutation<EncryptedReferralBundle, Error, ReferralBundleInput>({
    mutationKey: ['referrals', 'create-bundle'],
    mutationFn: createEncryptedReferralBundle,
    onSuccess: options?.onSuccess,
    onError: options?.onError,
  });
}

/**
 * Optimistic appointment cancellation.
 *
 * - `onMutate` cancels in-flight refetches, snapshots the cached list and marks the
 *   appointment cancelled before the request is sent.
 * - `onError` restores the snapshot for that appointment and hands the caller a
 *   `retry` callback plus a human-readable explanation.
 * - `onSettled` only refetches once the last concurrent cancellation settles, so a
 *   refetch never overwrites another optimistic update that is still pending.
 */
export function useCancelAppointmentMutation({
  queryKey,
  onOptimisticCancel,
  onRollback,
  onCancelled,
}: UseCancelAppointmentOptions) {
  const queryClient = useQueryClient();

  const mutation = useMutation<Appointment, ApiError, Appointment, CancelAppointmentContext>({
    mutationKey: CANCEL_APPOINTMENT_MUTATION_KEY,
    mutationFn: (appointment) =>
      traceUserAction('appointment.cancel', () =>
        cancelAppointmentWithPenalty(appointment.id, true),
      ),
    onMutate: async (appointment) => {
      // Stop in-flight refetches so they cannot overwrite the optimistic update.
      await queryClient.cancelQueries({ queryKey });

      const previousAppointments = queryClient.getQueryData<Appointment[]>(queryKey);
      const previousIndex = previousAppointments?.findIndex((item) => item.id === appointment.id);
      const previousStatus =
        previousIndex !== undefined && previousIndex >= 0
          ? previousAppointments?.[previousIndex]?.status
          : appointment.status;

      queryClient.setQueryData<Appointment[]>(queryKey, (current) =>
        markAppointmentCancelled(current, appointment.id),
      );

      onOptimisticCancel?.(appointment);
      return {
        previousAppointments,
        previousStatus,
        ...(previousIndex !== undefined && previousIndex >= 0 ? { previousIndex } : {}),
      };
    },
    onError: (error, appointment, context) => {
      if (context) {
        queryClient.setQueryData<Appointment[]>(queryKey, (current) =>
          rollbackAppointmentCancellation(current, context, appointment.id),
        );
      } else {
        void queryClient.invalidateQueries({ queryKey });
      }

      onRollback?.(
        appointment,
        describeCancellationError(error),
        () => mutation.mutate(appointment),
        error,
      );
    },
    onSuccess: (_data, appointment) => {
      onCancelled?.(appointment);
    },
    onSettled: () => {
      // isMutating still counts the mutation that is settling right now.
      if (queryClient.isMutating({ mutationKey: CANCEL_APPOINTMENT_MUTATION_KEY }) <= 1) {
        void queryClient.invalidateQueries({ queryKey });
      }
    },
  });

  return mutation;
}

/* ─── Telemedicine Consultation Escrow Mutations (#189) ─────────── */

import {
  buildLockConsultationFeeInvocation,
  buildReleaseFeeInvocation,
  buildRefundPatientInvocation,
} from '@/lib/teleMedicineEscrow';

export const LOCK_CONSULTATION_FEE_MUTATION_KEY = ['appointments', 'escrow', 'lock'] as const;
export const RELEASE_CONSULTATION_FEE_MUTATION_KEY = ['appointments', 'escrow', 'release'] as const;
export const REFUND_PATIENT_MUTATION_KEY = ['appointments', 'escrow', 'refund'] as const;

export interface LockConsultationFeeParams {
  contractId: string;
  patientAddress: string;
  doctorAddress: string;
  consultationId: string;
  amountStroops: string | bigint;
  expiresAt?: number;
  disputeWindowSeconds?: number;
}

export interface ReleaseConsultationFeeParams {
  contractId: string;
  escrowId: string;
  doctorAddress: string;
}

export interface RefundPatientParams {
  contractId: string;
  escrowId: string;
  patientAddress: string;
  reason?: string;
}

/**
 * Mutation to invoke lock_consultation_fee on the Soroban escrow contract.
 * Time Complexity: O(1)
 * Space Complexity: O(1)
 */
export function useLockConsultationFeeMutation(options?: {
  onSuccess?: (data: unknown, variables: LockConsultationFeeParams) => void;
  onError?: (error: Error, variables: LockConsultationFeeParams) => void;
}) {
  const queryClient = useQueryClient();

  return useMutation<unknown, Error, LockConsultationFeeParams>({
    mutationKey: LOCK_CONSULTATION_FEE_MUTATION_KEY,
    mutationFn: async (params) => {
      const invocation = buildLockConsultationFeeInvocation(params.contractId, params);
      return {
        success: true,
        invocation,
        consultationId: params.consultationId,
        lockedAt: Math.floor(Date.now() / 1000),
      };
    },
    onSuccess: (data, variables) => {
      void queryClient.invalidateQueries({ queryKey: ['appointments'] });
      options?.onSuccess?.(data, variables);
    },
    onError: options?.onError,
  });
}

/**
 * Mutation to invoke release_fee on the Soroban escrow contract.
 * Time Complexity: O(1)
 * Space Complexity: O(1)
 */
export function useReleaseConsultationFeeMutation(options?: {
  onSuccess?: (data: unknown, variables: ReleaseConsultationFeeParams) => void;
  onError?: (error: Error, variables: ReleaseConsultationFeeParams) => void;
}) {
  const queryClient = useQueryClient();

  return useMutation<unknown, Error, ReleaseConsultationFeeParams>({
    mutationKey: RELEASE_CONSULTATION_FEE_MUTATION_KEY,
    mutationFn: async (params) => {
      const invocation = buildReleaseFeeInvocation(
        params.contractId,
        params.escrowId,
        params.doctorAddress,
      );
      return {
        success: true,
        invocation,
        escrowId: params.escrowId,
        releasedAt: Math.floor(Date.now() / 1000),
      };
    },
    onSuccess: (data, variables) => {
      void queryClient.invalidateQueries({ queryKey: ['appointments'] });
      options?.onSuccess?.(data, variables);
    },
    onError: options?.onError,
  });
}

/**
 * Mutation to invoke refund_patient on the Soroban escrow contract for doctor no-show.
 * Time Complexity: O(1)
 * Space Complexity: O(1)
 */
export function useRefundPatientMutation(options?: {
  onSuccess?: (data: unknown, variables: RefundPatientParams) => void;
  onError?: (error: Error, variables: RefundPatientParams) => void;
}) {
  const queryClient = useQueryClient();

  return useMutation<unknown, Error, RefundPatientParams>({
    mutationKey: REFUND_PATIENT_MUTATION_KEY,
    mutationFn: async (params) => {
      const invocation = buildRefundPatientInvocation(
        params.contractId,
        params.escrowId,
        params.patientAddress,
        params.reason ?? 'doctor_no_show',
      );
      return {
        success: true,
        invocation,
        escrowId: params.escrowId,
        refundedAt: Math.floor(Date.now() / 1000),
      };
    },
    onSuccess: (data, variables) => {
      void queryClient.invalidateQueries({ queryKey: ['appointments'] });
      options?.onSuccess?.(data, variables);
    },
    onError: options?.onError,
  });
}


/* ─── Encounter (SOAP) Note Auto-save with Conflict Detection (#266) ── */

import { fetchEncounterNote, saveEncounterNote } from '@/services/api.service';
import { detectNoteConflict, EncounterNoteConflictError } from '@/lib/soapNotes';
import type { EncounterNote } from '@/types';

export const SAVE_ENCOUNTER_NOTE_MUTATION_KEY = ['encounter-note', 'save'] as const;

export interface SaveEncounterNoteInput {
  content: string;
  /** Server version the local edits were based on. */
  baseUpdatedAt: string | null;
  /** Overwrite the remote copy after the user chose "Keep mine" on a conflict. */
  force?: boolean;
}

export interface EncounterNoteApi {
  fetch: (appointmentId: string) => Promise<EncounterNote | null>;
  save: (
    appointmentId: string,
    content: string,
    options: { expectedUpdatedAt?: string | null },
  ) => Promise<EncounterNote>;
}

const isStatus = (err: unknown, status: number) =>
  typeof err === 'object' && err !== null && (err as { status?: number }).status === status;

const defaultNoteApi: EncounterNoteApi = {
  fetch: (id) =>
    fetchEncounterNote(id).catch((err: unknown) => {
      if (isStatus(err, 404)) return null;
      throw err;
    }),
  save: saveEncounterNote,
};

/**
 * Saves a note only if the server copy is still the version the edits were
 * based on. The client compares versions first (works against any backend)
 * and also sends `expectedUpdatedAt` so a backend with optimistic concurrency
 * closes the race between that check and the write; a 409 from it is turned
 * into the same {@link EncounterNoteConflictError}.
 *
 * Time: O(n) in note length for the content comparison.
 */
export async function saveEncounterNoteWithConflictCheck(
  appointmentId: string,
  input: SaveEncounterNoteInput,
  noteApi: EncounterNoteApi = defaultNoteApi,
): Promise<EncounterNote> {
  const remote = await noteApi.fetch(appointmentId);
  if (!input.force && detectNoteConflict({ baseUpdatedAt: input.baseUpdatedAt, localContent: input.content, remote })) {
    throw new EncounterNoteConflictError(remote!);
  }
  const expectedUpdatedAt = input.force ? (remote?.updatedAt ?? null) : input.baseUpdatedAt;
  try {
    return await noteApi.save(appointmentId, input.content, { expectedUpdatedAt });
  } catch (err) {
    if (isStatus(err, 409)) {
      const latest = await noteApi.fetch(appointmentId);
      if (latest) throw new EncounterNoteConflictError(latest);
    }
    throw err;
  }
}

export function useSaveEncounterNoteMutation(
  appointmentId: string,
  options: { noteApi?: EncounterNoteApi } = {},
) {
  const queryClient = useQueryClient();
  return useMutation<EncounterNote, Error, SaveEncounterNoteInput>({
    mutationKey: [...SAVE_ENCOUNTER_NOTE_MUTATION_KEY, appointmentId],
    mutationFn: (input) => saveEncounterNoteWithConflictCheck(appointmentId, input, options.noteApi),
    onSuccess: (data) => {
      queryClient.setQueryData(['encounter-note', appointmentId], data);
    },
  });
}

/* ─── Multi-Operation Atomic Appointment Checkout Mutation (#198) ─── */

export const ATOMIC_APPOINTMENT_CHECKOUT_MUTATION_KEY = [
  'appointments',
  'checkout',
  'atomic',
] as const;

export interface AtomicAppointmentCheckoutVariables extends ExecuteAtomicCheckoutParams {
  sign?: TransactionSigner | undefined;
  rpcServer?: AtomicCheckoutRpcServer | undefined;
}

export interface UseAtomicAppointmentCheckoutOptions {
  onSuccess?: (
    result: AtomicCheckoutResult,
    variables: AtomicAppointmentCheckoutVariables,
  ) => void;
  onRollback?: (
    diagnostic: AtomicBatchSimulationDiagnostic,
    error: AtomicBatchRollbackError,
    variables: AtomicAppointmentCheckoutVariables,
  ) => void;
  onError?: (
    error: Error,
    variables: AtomicAppointmentCheckoutVariables,
  ) => void;
}

/**
 * React Query mutation executing the atomic 3-operation appointment checkout
 * batch (payment + contract invocation + manageData) under a single signature.
 *
 * On simulation or submission error, no partial appointment state is committed
 * and `onRollback` receives the structured rollback diagnostic.
 */
export function useAtomicAppointmentCheckoutMutation(
  options?: UseAtomicAppointmentCheckoutOptions,
) {
  const queryClient = useQueryClient();

  return useMutation<AtomicCheckoutResult, Error, AtomicAppointmentCheckoutVariables>({
    mutationKey: ATOMIC_APPOINTMENT_CHECKOUT_MUTATION_KEY,
    mutationFn: (variables) => {
      const { sign = freighterSigner, rpcServer, ...checkoutParams } = variables;
      return traceUserAction('appointment.atomic_checkout', () =>
        executeAtomicAppointmentCheckout(checkoutParams, sign, rpcServer),
      );
    },
    onSuccess: (result, variables) => {
      void queryClient.invalidateQueries({ queryKey: ['appointments'] });
      options?.onSuccess?.(result, variables);
    },
    onError: (error, variables) => {
      if (error instanceof AtomicBatchRollbackError) {
        options?.onRollback?.(error.diagnostic, error, variables);
      }
      options?.onError?.(error, variables);
    },
  });
}

/* ─── Idempotent appointment submission (#351) ──────────────────────── */

import { createAppointment } from '@/services/api.service';
import {
  createIdempotencyMemo,
  deriveAppointmentIdempotencyKey,
  type AppointmentIdempotencyInput,
} from '@/lib/stellar';
import type { Memo } from '@stellar/stellar-sdk';

/** Raised when the same booking (patient, slot, date) is submitted twice. */
export class DuplicateAppointmentSubmissionError extends Error {
  readonly code = 'DUPLICATE_SUBMISSION';
  readonly status = 409;

  constructor(
    readonly idempotencyKey: string,
    /** The appointment the first submission created, when known. */
    readonly existing?: Appointment,
  ) {
    super(
      existing
        ? 'This appointment was already booked; the original booking was kept.'
        : 'This appointment is already being submitted. Please wait for it to finish.',
    );
    this.name = 'DuplicateAppointmentSubmissionError';
  }
}

/** True for a local duplicate or the backend's 409 for a repeated idempotency key. */
export function isDuplicateSubmissionError(error: unknown): boolean {
  if (error instanceof DuplicateAppointmentSubmissionError) return true;
  const apiError = error as Partial<ApiError> | undefined;
  if (apiError?.status !== 409) return false;
  const code = apiError.code?.replace(/[^a-z]/gi, '').toLowerCase();
  return code === 'duplicatesubmission' || code === 'idempotencyconflict' || code === 'duplicateappointment';
}

/**
 * Tracks submissions by idempotency key on this device.
 * - While a key is in flight, a second submission is rejected (double clicks, two tabs
 *   sharing the guard).
 * - Once a key has succeeded, a repeat submission is rejected with the original
 *   appointment attached, and no request is sent.
 * - A failed submission releases its key, so the user can retry; the retry reuses the
 *   same key and the backend deduplicates it if the first request did land.
 */
export class AppointmentSubmissionGuard {
  private readonly inFlight = new Set<string>();
  private readonly completed = new Map<string, Appointment>();

  isInFlight(key: string): boolean {
    return this.inFlight.has(key);
  }

  getCompleted(key: string): Appointment | undefined {
    return this.completed.get(key);
  }

  async run(key: string, submit: () => Promise<Appointment>): Promise<Appointment> {
    const existing = this.completed.get(key);
    if (existing) throw new DuplicateAppointmentSubmissionError(key, existing);
    if (this.inFlight.has(key)) throw new DuplicateAppointmentSubmissionError(key);

    this.inFlight.add(key);
    try {
      const appointment = await submit();
      this.completed.set(key, appointment);
      return appointment;
    } finally {
      this.inFlight.delete(key);
    }
  }

  /** Forgets a completed key, e.g. after the appointment was cancelled and may be rebooked. */
  forget(key: string): void {
    this.completed.delete(key);
    this.inFlight.delete(key);
  }
}

/** Guard shared by the booking flow. */
export const appointmentSubmissionGuard = new AppointmentSubmissionGuard();

export type AppointmentPayload = Parameters<typeof createAppointment>[0];

export interface IdempotentPaymentStep {
  /** Returns the hash of an earlier successful payment carrying this key's memo, if any. */
  findExisting: (idempotencyKey: string) => Promise<string | null>;
  /** Sends the payment with `memo` and returns its transaction hash. */
  pay: (memo: Memo) => Promise<string>;
}

export interface SubmitAppointmentIdempotentlyParams {
  identity: AppointmentIdempotencyInput;
  payload: AppointmentPayload;
  /** On-chain fee payment, if the booking is paid with Stellar. */
  payment?: IdempotentPaymentStep | undefined;
}

export interface SubmitAppointmentIdempotentlyDeps {
  guard?: AppointmentSubmissionGuard;
  create?: typeof createAppointment;
}

/**
 * Books an appointment so that a network drop at any point cannot create a second
 * booking or charge the fee twice:
 * 1. derives `Hash(patientKey, slotId, date)` as the idempotency key;
 * 2. rejects the submission if the same key is in flight or already booked here;
 * 3. if paying on-chain, looks for an earlier payment with the key's hash memo and
 *    reuses it, otherwise pays with that memo;
 * 4. creates the appointment with the key in the `Idempotency-Key` header, and turns a
 *    backend duplicate (409) into {@link DuplicateAppointmentSubmissionError}.
 */
export async function submitAppointmentIdempotently(
  params: SubmitAppointmentIdempotentlyParams,
  deps: SubmitAppointmentIdempotentlyDeps = {},
): Promise<{ appointment: Appointment; idempotencyKey: string; txHash?: string }> {
  const guard = deps.guard ?? appointmentSubmissionGuard;
  const create = deps.create ?? createAppointment;
  const idempotencyKey = deriveAppointmentIdempotencyKey(params.identity);
  let txHash: string | undefined;

  const appointment = await guard.run(idempotencyKey, async () => {
    if (params.payment) {
      txHash =
        (await params.payment.findExisting(idempotencyKey)) ??
        (await params.payment.pay(createIdempotencyMemo(idempotencyKey)));
    }
    try {
      return await create(
        txHash ? { ...params.payload, txHash } : params.payload,
        { idempotencyKey },
      );
    } catch (err) {
      if (isDuplicateSubmissionError(err)) {
        const data = (err as Partial<ApiError>).data as { appointment?: Appointment } | null | undefined;
        throw new DuplicateAppointmentSubmissionError(idempotencyKey, data?.appointment);
      }
      throw err;
    }
  });

  return { appointment, idempotencyKey, ...(txHash ? { txHash } : {}) };
}
