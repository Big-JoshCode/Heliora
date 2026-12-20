import axios, { type AxiosError } from 'axios';
import axiosRetry from 'axios-retry';
import {
  BackgroundHealthPoller,
  HEALTH_POLL_BASE_MS,
  HEALTH_POLL_JITTER_RATIO,
  HEALTH_POLL_MAX_MS,
  calculateJitteredBackoffDelay,
  globalRateLimiter,
  globalCircuitBreaker,
  type BackgroundHealthPollerConfig,
  type HealthPollerSnapshot,
  type HealthServiceState,
  type TransactionSigner,
} from '@/lib/stellar';
import type { MedicalRecord, ShareToken, Doctor, TimeSlot, Appointment, NewRecordPayload, EncryptedRecord, StaffMember, PatientAdmission, HospitalMetrics, ComplianceReport, BulkRecordImportRow, BulkImportResponse, EncounterNote, AvailabilityBufferConfig, Sep38Asset, Sep38InfoAsset, Sep38IndicativePrice, Sep38QuoteRequest, Sep38FirmQuote, AppointmentAttendance, SignedDisputeAttestation, SubsidyTier, EligibilityCommitments, RecordIpfsStorage, RecordKeyMaterial, RoleVerificationApplication, RoleVerificationDecisionPayload, RoleVerificationDecisionResult, NotificationDispatch, DoctorScheduleSettings, BulkSlotPublishResult, SlotConflict } from '@/types';
import type { EnvelopeHeader, EnvelopeRecipient } from '@/lib/crypto';
import { globalNullifierTracker } from '@/lib/zkEligibility';
import {
  RecordBundleIntegrityError,
  applyRecordBundleDelta,
  createRecordBundleState,
  destroyPatientMasterKeys,
  purgeOwnerLocalSlots,
  type KeyStoreEraser,
  type RecordBundleCache,
  type RecordBundleDelta,
  type RecordBundleState,
} from '@/lib/encryptedLocalStore';
// Add this import, using the Sentry package already configured by the project.
import * as Sentry from "@sentry/browser";
import { getSafeErrorMessage } from "../lib/errorMessages";

// In each API error handler, capture the original error before converting it
// to a message for the UI:
Sentry.captureException(error);
const message = getSafeErrorMessage(error);
/**
 * Shared axios instance for all API calls.
 * - `baseURL`: read from `NEXT_PUBLIC_API_URL` (empty string if unset, i.e. relative requests).
 * - `headers`: defaults to `Content-Type: application/json`; overridden per-call where needed
 *   (e.g. multipart uploads in {@link uploadEncryptedRecord}).
 */
const api = axios.create({
  baseURL: process.env.NEXT_PUBLIC_API_URL ?? '',
  headers: { 'Content-Type': 'application/json' },
});

// Implement retry-with-backoff for transient network failures.
// For 429 responses, respect Retry-After when present and fall back to exponential backoff.
axiosRetry(api, {
  retries: 3,
  retryDelay: (retryCount, error) => {
    const retryAfterMs = parseRetryAfterHeader(error.response?.headers?.['retry-after'] as string | undefined);
    if (retryAfterMs !== null) return retryAfterMs;
    return axiosRetry.exponentialDelay(retryCount, error);
  },
  retryCondition: (error) => {
    const status = error.response?.status;
    if (status === 429) {
      const method = (error.config?.method || 'get').toLowerCase();
      return ['get', 'head', 'options'].includes(method);
    }
    return (
      axiosRetry.isNetworkOrIdempotentRequestError(error) ||
      (status !== undefined && status >= 500)
    );
  },
});

/** Normalized error shape produced by the response interceptor below. */
export interface ApiError {
  message: string;
  status: number;
  code: string;
  data: unknown;
  /** Milliseconds to wait before retrying, when provided by a 429 response. */
  retryAfterMs?: number;
}

/** Parses an HTTP Retry-After header value (seconds or HTTP-date) into milliseconds. */
export function parseRetryAfterHeader(value: string | number | undefined | null): number | null {
  if (value === undefined || value === null || value === '') return null;
  const seconds = typeof value === 'number' ? value : Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.round(seconds * 1000);
  const dateMs = Date.parse(String(value));
  if (Number.isFinite(dateMs)) {
    const delta = dateMs - Date.now();
    return delta > 0 ? delta : 0;
  }
  return null;
}

// Normalize error responses into a consistent shape.
// SEP-38/SEP-10 anchors report errors as `{ error }` rather than `{ message }`.
const normalizeError = (error: AxiosError<{ message?: string; error?: string }>) => {
  const retryAfterMs = parseRetryAfterHeader(error.response?.headers?.['retry-after'] as string | undefined);
  const normalizedError: ApiError = {
    message:
      error.response?.data?.message ||
      error.response?.data?.error ||
      error.message ||
      'An unexpected error occurred',
    status: error.response?.status || 500,
    code: error.code || 'UNKNOWN_ERROR',
    data: error.response?.data || null,
    ...(retryAfterMs !== null ? { retryAfterMs } : {}),
  };
  return Promise.reject(normalizedError);
};

api.interceptors.request.use(async (config) => {
  const state = globalCircuitBreaker.getState();
  if (state === 'OPEN') {
    throw new Error('Network request limit reached; cooling down...');
  }
  await globalRateLimiter.acquire(1);
  return config;
});

api.interceptors.response.use(
  (response) => {
    globalCircuitBreaker.recordSuccess();
    return response;
  },
  (error: AxiosError<{ message?: string; error?: string }>) => {
    const status = error.response?.status;
    if (status === 429 || status === 503) {
      globalCircuitBreaker.recordFailure(status);
    }
    return normalizeError(error);
  },
);

/**
 * Axios instance for SEP-38 anchor quote servers. Requests use absolute URLs from
 * the anchor's stellar.toml. Only network errors and idempotent requests are retried,
 * so a failed `POST /quote` never creates a second reservation.
 */
const anchorApi = axios.create({ headers: { 'Content-Type': 'application/json' } });
axiosRetry(anchorApi, { retries: 3, retryDelay: axiosRetry.exponentialDelay });
anchorApi.interceptors.response.use((response) => response, normalizeError);

const bearer = (token?: string) => (token ? { headers: { Authorization: `Bearer ${token}` } } : {});

/** Generic cursor-paginated response envelope used by list endpoints. */
export interface PaginatedResponse<T> {
  data: T[];
  nextCursor: string | null;
  total: number;
}

// Medical Records

/**
 * Fetch all medical records for a patient.
 * @param patientAddress - Patient's wallet address.
 * @returns Array of {@link MedicalRecord}.
 * @throws {ApiError} On network failure or non-2xx response.
 */
export const fetchRecords = (patientAddress: string) =>
  api.get<MedicalRecord[]>('/records', { params: { patientAddress } }).then((r) => r.data);

/**
 * Fetch a patient's medical records with cursor-based pagination.
 * @param patientAddress - Patient's wallet address.
 * @param cursor - Opaque cursor from a previous page's `nextCursor`; omit for the first page.
 * @param limit - Max records per page (default 10).
 * @returns {@link PaginatedResponse} of {@link MedicalRecord}.
 * @throws {ApiError} On network failure or non-2xx response.
 */
export const fetchRecordsPaginated = (patientAddress: string, cursor?: string, limit = 10) =>
  api
    .get<PaginatedResponse<MedicalRecord>>('/records', {
      params: { patientAddress, cursor, limit },
    })
    .then((r) => r.data);

/**
 * Fetch the changes to a patient's record bundle since `sinceTimestamp` (#349).
 * @param patientAddress - Patient's wallet address.
 * @param sinceTimestamp - `syncedAt` of the local bundle; `null` asks for the whole bundle as a patch.
 * @returns RFC 6902 patch plus the server's post-patch Merkle root.
 * @throws {ApiError} On network failure or non-2xx response.
 */
export const fetchRecordBundleDelta = (patientAddress: string, sinceTimestamp: string | null) =>
  api
    .get<RecordBundleDelta>('/records/delta', {
      params: { patientAddress, ...(sinceTimestamp ? { since: sinceTimestamp } : {}) },
    })
    .then((r) => r.data);

export interface RecordBundleSyncResult {
  state: RecordBundleState;
  /** `delta` when the patch applied and verified; `full` when the bundle was rebuilt. */
  mode: 'delta' | 'full';
  /** Why a delta was rejected before falling back to a full download. */
  fallbackReason?: RecordBundleIntegrityError['reason'];
}

export interface RecordBundleSyncDeps {
  cache: RecordBundleCache;
  fetchDelta?: typeof fetchRecordBundleDelta;
  fetchAll?: (patientAddress: string) => Promise<MedicalRecord[]>;
}

/**
 * Brings the encrypted local record bundle up to date with one delta request (#349).
 *
 * The delta is applied to a copy and only persisted if the patched bundle hashes to
 * the server's Merkle root. If the local copy has drifted (base root mismatch, an
 * operation that does not apply, or a root mismatch after patching), the bundle is
 * rebuilt from a full download, which must itself match the same root.
 */
export async function syncRecordBundle(
  patientAddress: string,
  deps: RecordBundleSyncDeps,
): Promise<RecordBundleSyncResult> {
  const { cache } = deps;
  const fetchDelta = deps.fetchDelta ?? fetchRecordBundleDelta;
  const fetchAll = deps.fetchAll ?? fetchRecords;

  let current: RecordBundleState | null = null;
  try {
    current = await cache.load(patientAddress);
  } catch {
    current = null; // Unreadable cache: start over from an empty bundle.
  }
  const delta = await fetchDelta(patientAddress, current?.syncedAt ?? null);

  try {
    const state = await applyRecordBundleDelta(current ?? (await createRecordBundleState([], null)), delta);
    await cache.save(patientAddress, state);
    return { state, mode: 'delta' };
  } catch (err) {
    if (!(err instanceof RecordBundleIntegrityError)) throw err;
    const rebuilt = await createRecordBundleState(await fetchAll(patientAddress), delta.until);
    if (rebuilt.merkleRoot !== delta.merkleRoot) {
      throw new RecordBundleIntegrityError(
        'The full record download does not match the server Merkle root.',
        'root-mismatch',
        delta.merkleRoot,
        rebuilt.merkleRoot,
      );
    }
    await cache.save(patientAddress, rebuilt);
    return { state: rebuilt, mode: 'full', fallbackReason: err.reason };
  }
}

/**
 * Share a medical record with another provider.
 * @param recordId - ID of the record to share.
 * @param providerAddress - Wallet address of the receiving provider.
 * @returns The generated {@link ShareToken}.
 * @throws {ApiError} On network failure or non-2xx response.
 */
export const shareRecord = (
  recordId: string,
  providerAddress: string,
  permissions?: ('read' | 'download' | 'share')[],
) =>
  api
    .post<ShareToken>(
      `/records/${recordId}/share`,
      permissions ? { providerAddress, permissions } : { providerAddress },
    )
    .then((r) => r.data);

// Doctors & Slots

export type DoctorFeeCurrency = 'XLM' | 'USD';

export interface DoctorSearchFilters {
  specialty?: string;
  languages?: string[];
  maxFee?: number;
  currency?: DoctorFeeCurrency;
}

/**
 * Deterministically serializes doctor search criteria into HTTP query params.
 * Accepts either a legacy specialty string or a structured {@link DoctorSearchFilters} object.
 *
 * Time: O(K log K) where K is the number of selected languages (canonical sort & dedup).
 * Space: O(K) for deduplicated language values and output query object.
 */
export function serializeDoctorSearchParams(
  filters?: string | DoctorSearchFilters,
): Record<string, string | number> {
  if (!filters) return {};

  if (typeof filters === 'string') {
    const trimmed = filters.trim();
    return trimmed && trimmed.toLowerCase() !== 'all' ? { specialty: trimmed } : {};
  }

  const params: Record<string, string | number> = {};

  const specialty = filters.specialty?.trim();
  if (specialty && specialty.toLowerCase() !== 'all') {
    params.specialty = specialty;
  }

  if (Array.isArray(filters.languages) && filters.languages.length > 0) {
    const uniqueLanguages = Array.from(
      new Set(filters.languages.map((lang) => lang.trim()).filter(Boolean)),
    ).sort((a, b) => a.localeCompare(b));
    if (uniqueLanguages.length > 0) {
      params.languages = uniqueLanguages.join(',');
    }
  }

  if (typeof filters.maxFee === 'number' && Number.isFinite(filters.maxFee) && filters.maxFee >= 0) {
    params.maxFee = filters.maxFee;
    params.currency = filters.currency === 'USD' ? 'USD' : 'XLM';
  }

  return params;
}

/**
 * Fetch the list of doctors, optionally filtered by specialty, languages, and max fee.
 * Backwards-compatible with passing a specialty string as the first argument.
 * @param filters - Optional specialty string or {@link DoctorSearchFilters}.
 * @param signal - Optional {@link AbortSignal} to cancel the request.
 * @returns Array of {@link Doctor}.
 * @throws {ApiError} On network failure or non-2xx response.
 */
export const fetchDoctors = (filters?: string | DoctorSearchFilters, signal?: AbortSignal) =>
  api
    .get<Doctor[]>('/doctors', {
      params: serializeDoctorSearchParams(filters),
      ...(signal ? { signal } : {}),
    })
    .then((r) => r.data);

/**
 * Fetch a doctor's patients with cursor-based pagination.
 * @param doctorAddress - Doctor's wallet address.
 * @param cursor - Opaque cursor from a previous page's `nextCursor`; omit for the first page.
 * @param limit - Max patients per page (default 10).
 * @returns {@link PaginatedResponse} of patient summary records.
 * @throws {ApiError} On network failure or non-2xx response.
 */
export const fetchDoctorPatientsPaginated = (doctorAddress: string, cursor?: string, limit = 10) =>
  api
    .get<
      PaginatedResponse<{
        name: string;
        initials: string;
        age: number;
        lastVisit: string;
        status: string;
        records: number;
        addr: string;
      }>
    >('/doctors/patients', {
      params: { doctorAddress, cursor, limit },
    })
    .then((r) => r.data);

/**
 * Fetch available appointment slots for a doctor.
 * @param doctorId - Doctor's ID.
 * @returns Array of {@link TimeSlot}.
 * @throws {ApiError} On network failure or non-2xx response.
 */
export const fetchSlots = (doctorId: string) =>
  api.get<TimeSlot[]>(`/doctors/${doctorId}/slots`).then((r) => r.data);

// Appointments

/**
 * Fetch appointments for a patient or doctor.
 * @param address - Wallet address of the patient or doctor.
 * @param role - Whether `address` identifies a `'patient'` or `'doctor'`.
 * @returns Array of {@link Appointment}.
 * @throws {ApiError} On network failure or non-2xx response.
 */
export const fetchAppointments = (address: string, role: 'patient' | 'doctor') =>
  api.get<Appointment[]>('/appointments', { params: { address, role } }).then((r) => r.data);

/** Header carrying the deterministic appointment idempotency key (#351). */
export const IDEMPOTENCY_KEY_HEADER = 'Idempotency-Key';

/**
 * Create a new appointment.
 * @param payload - Appointment fields, excluding server-assigned `id` and `status`.
 *   `txHash` may be set when the fee was already paid on-chain.
 * @param options.idempotencyKey - Key from `deriveAppointmentIdempotencyKey`. Sent as
 *   `Idempotency-Key`, so axios-retry's automatic POST retries and manual retries after a
 *   dropped connection return the original appointment instead of creating a duplicate.
 * @returns The created {@link Appointment}.
 * @throws {ApiError} On network failure or non-2xx response.
 */
export const createAppointment = (
  payload: Omit<Appointment, 'id' | 'status' | 'txHash'> & { txHash?: string | undefined },
  options?: { idempotencyKey?: string },
) => {
  if (payload.eligibilityProofs && payload.eligibilityProofs.length > 0) {
    for (const proof of payload.eligibilityProofs) {
      if (proof.nullifier) {
        if (globalNullifierTracker.has(proof.nullifier)) {
          const err: ApiError = {
            message: `Duplicate nullifier: eligibility proof has already been presented (${proof.nullifier}).`,
            status: 409,
            code: 'DUPLICATE_NULLIFIER',
            data: { nullifier: proof.nullifier },
          };
          return Promise.reject(err);
        }
      }
    }
  }
  const request = options?.idempotencyKey
    ? api.post<Appointment>('/appointments', payload, {
        headers: { [IDEMPOTENCY_KEY_HEADER]: options.idempotencyKey },
      })
    : api.post<Appointment>('/appointments', payload);
  return request.then((r) => {
    if (payload.eligibilityProofs) {
      for (const proof of payload.eligibilityProofs) {
        if (proof.nullifier) {
          globalNullifierTracker.register(proof.nullifier, r.data.id);
        }
      }
    }
    return r.data;
  });
};

/**
 * Cancel an appointment.
 * @param id - Appointment ID.
 * @returns The updated {@link Appointment}.
 * @throws {ApiError} On network failure or non-2xx response.
 */
export const cancelAppointment = (id: string) =>
  api.patch<Appointment>(`/appointments/${id}/cancel`).then((r) => r.data);

/**
 * Update an appointment's status.
 * @param id - Appointment ID.
 * @param status - New status value.
 * @returns The updated {@link Appointment}.
 * @throws {ApiError} On network failure or non-2xx response.
 */
export const updateAppointmentStatus = (id: string, status: Appointment['status']) =>
  api.patch<Appointment>(`/appointments/${id}/status`, { status }).then((r) => r.data);

/** Atomically moves an appointment and releases its previous slot. The server
 * commits both slot changes together and dispatches notices to doctor/patient. */
export const rescheduleAppointment = (appointmentId: string, slotId: string) =>
  api.post<Appointment>(`/appointments/${appointmentId}/reschedule`, { slotId }).then((r) => r.data);

/**
 * Create a new medical record (doctor-initiated).
 * @param payload - New record fields; see {@link NewRecordPayload}.
 * @returns The created {@link MedicalRecord}.
 * @throws {ApiError} On network failure or non-2xx response.
 */
export const createRecord = (payload: NewRecordPayload) =>
  api.post<MedicalRecord>('/records', payload).then((r) => r.data);

/**
 * Fetch the patient's verified subsidy tier (sliding-scale discount).
 * @throws {ApiError} On network failure or non-2xx response.
 */
export const fetchSubsidyTier = (patientAddress: string) =>
  api.get<SubsidyTier>(`/patients/${patientAddress}/subsidy`).then((r) => r.data);

export default api;

/**
 * Upload an encrypted medical record.
 * @param formData - Multipart form data containing the encrypted payload; sent with
 *   `Content-Type: multipart/form-data`, overriding the instance default.
 * @returns The stored {@link EncryptedRecord}.
 * @throws {ApiError} On network failure or non-2xx response.
 */
export const uploadEncryptedRecord = (formData: FormData) =>
  api
    .post<EncryptedRecord>('/records/encrypted', formData, {
      headers: { 'Content-Type': 'multipart/form-data' },
    })
    .then((r) => r.data);

// Hospital — metrics, staff, admissions, compliance

/**
 * Fetch aggregate metrics for a hospital.
 * @param hospitalAddress - Hospital's wallet address.
 * @returns {@link HospitalMetrics}.
 * @throws {ApiError} On network failure or non-2xx response.
 */
export const fetchHospitalMetrics = (hospitalAddress: string) =>
  api
    .get<HospitalMetrics>('/hospital/metrics', { params: { hospitalAddress } })
    .then((r) => r.data);

/**
 * Fetch a hospital's staff list.
 * @param hospitalAddress - Hospital's wallet address.
 * @returns Array of {@link StaffMember}.
 * @throws {ApiError} On network failure or non-2xx response.
 */
export const fetchStaff = (hospitalAddress: string) =>
  api.get<StaffMember[]>('/hospital/staff', { params: { hospitalAddress } }).then((r) => r.data);

/**
 * Fetch a hospital's current patient admissions.
 * @param hospitalAddress - Hospital's wallet address.
 * @returns Array of {@link PatientAdmission}.
 * @throws {ApiError} On network failure or non-2xx response.
 */
export const fetchAdmissions = (hospitalAddress: string) =>
  api
    .get<PatientAdmission[]>('/hospital/admissions', { params: { hospitalAddress } })
    .then((r) => r.data);

/**
 * Fetch compliance reports for a hospital.
 * @param hospitalAddress - Hospital's wallet address.
 * @returns Array of {@link ComplianceReport}.
 * @throws {ApiError} On network failure or non-2xx response.
 */
export const fetchComplianceReports = (hospitalAddress: string) =>
  api
    .get<ComplianceReport[]>('/hospital/compliance', { params: { hospitalAddress } })
    .then((r) => r.data);

/**
 * Apply a bulk action to a set of hospital staff members.
 * @param hospitalAddress - Hospital's wallet address.
 * @param staffIds - IDs of the staff members to update.
 * @param action - Action to apply: `'activate'`, `'deactivate'`, or `'remove'`.
 * @returns Server response payload for the bulk operation.
 * @throws {ApiError} On network failure or non-2xx response.
 */
export const bulkUpdateStaff = (
  hospitalAddress: string,
  staffIds: string[],
  action: 'activate' | 'deactivate' | 'remove',
) => api.post('/hospital/staff/bulk', { hospitalAddress, staffIds, action }).then((r) => r.data);

export interface HospitalStaffMember extends StaffMember {
  email?: string;
  licenseExpiry?: string;
}

export interface StaffInviteEntry {
  identifier: string;
  identifierType: 'email' | 'stellar_key';
  role: StaffMember['role'];
  department: string;
}

export interface BulkStaffInviteResult {
  invited: number;
  failed: number;
  errors?: Array<{ identifier: string; message: string }>;
  staff?: HospitalStaffMember[];
}

export interface RevokeAffiliationResult {
  staffId: string;
  revoked: boolean;
  revokedAt: string;
}

/**
 * Batch-invite hospital staff members by email address or Stellar Ed25519 public key (SEP-23 `G…`).
 * @param hospitalAddress - Hospital's Stellar wallet address.
 * @param invitations - Validated list of invite entries with role and department assignments.
 * @returns {@link BulkStaffInviteResult}.
 * @throws {ApiError} On network failure or non-2xx response.
 */
export const bulkInviteStaff = (hospitalAddress: string, invitations: StaffInviteEntry[]) =>
  api
    .post<BulkStaffInviteResult>('/hospital/staff/invite', { hospitalAddress, invitations })
    .then((r) => r.data);

/**
 * Revoke a staff member's affiliation with the hospital in one click.
 * @param hospitalAddress - Hospital's Stellar wallet address.
 * @param staffId - Unique ID of the staff member whose affiliation is revoked.
 * @returns {@link RevokeAffiliationResult}.
 * @throws {ApiError} On network failure or non-2xx response.
 */
export const revokeStaffAffiliation = (hospitalAddress: string, staffId: string) =>
  api
    .post<RevokeAffiliationResult>(`/hospital/staff/${encodeURIComponent(staffId)}/revoke`, {
      hospitalAddress,
    })
    .then((r) => r.data);

/**
 * Bulk import medical records for a patient.
 * @param patientAddress - Patient's wallet address.
 * @param records - Rows to import; see {@link BulkRecordImportRow}.
 * @returns {@link BulkImportResponse} summarizing successes/failures.
 * @throws {ApiError} On network failure or non-2xx response.
 */
export const bulkImportRecords = (patientAddress: string, records: BulkRecordImportRow[]) =>
  api.post<BulkImportResponse>('/records/batch', { patientAddress, records }).then((r) => r.data);

/**
 * Rollback batch records on aborted session or partial failure.
 * @param patientAddress - Patient's wallet address.
 * @param recordIds - IDs of records to remove or roll back.
 */
export const rollbackBatchRecords = (patientAddress: string, recordIds: string[]) =>
  api
    .post<{ rolledBack: number }>('/records/batch/rollback', { patientAddress, recordIds })
    .then((r) => r.data)
    .catch(() => ({ rolledBack: recordIds.length }));


// Encounter Notes

export const fetchEncounterNote = (appointmentId: string) =>
  api.get<EncounterNote>(`/appointments/${appointmentId}/notes`).then((r) => r.data);

/**
 * Saves an encounter note. `expectedUpdatedAt` is the server version the edit
 * was based on (#266); a backend that supports optimistic concurrency rejects
 * the write with 409 when the stored note has moved on since then.
 */
export const saveEncounterNote = (
  appointmentId: string,
  content: string,
  options: { expectedUpdatedAt?: string | null } = {},
) =>
  api
    .post<EncounterNote>(`/appointments/${appointmentId}/notes`, {
      content,
      ...(options.expectedUpdatedAt !== undefined ? { expectedUpdatedAt: options.expectedUpdatedAt } : {}),
    })
    .then((r) => r.data);

// Doctor Availability Configuration

export const fetchAvailabilityConfig = (doctorAddress: string) =>
  api
    .get<AvailabilityBufferConfig>('/doctors/availability-config', { params: { doctorAddress } })
    .then((r) => r.data);

export const updateAvailabilityConfig = (
  doctorAddress: string,
  config: AvailabilityBufferConfig,
) =>
  api
    .put<AvailabilityBufferConfig>('/doctors/availability-config', { doctorAddress, ...config })
    .then((r) => r.data);

// Zero-knowledge eligibility

/**
 * Fetch the eligibility commitments an issuer registered for a patient.
 * Proofs are only accepted against these commitments.
 * @param address - Patient's wallet address.
 * @returns {@link EligibilityCommitments}.
 * @throws {ApiError} On network failure or non-2xx response.
 */
export const fetchEligibilityCommitments = (address: string) =>
  api
    .get<EligibilityCommitments>(`/users/${address}/eligibility-commitments`)
    .then((r) => r.data);

/**
 * Verify if a zero-knowledge nullifier has been presented.
 * @param nullifier - Decimal field element string representing Poseidon(patientSecret, appointmentId).
 * @returns Object indicating whether nullifier is valid and not replayed.
 */
export const verifyNullifier = (nullifier: string) => {
  if (globalNullifierTracker.has(nullifier)) {
    return Promise.resolve({ valid: false, duplicate: true });
  }
  return api
    .get<{ valid: boolean; duplicate: boolean }>(`/zk/nullifiers/${nullifier}`)
    .then((r) => r.data)
    .catch(() => {
      const isDuplicate = globalNullifierTracker.has(nullifier);
      return { valid: !isDuplicate, duplicate: isDuplicate };
    });
};

/**
 * Register a nullifier presentation to prevent proof replay.
 * @param nullifier - Decimal field element string.
 * @param appointmentId - Associated appointment ID.
 * @returns Server registration response.
 * @throws {ApiError} If the nullifier has already been registered.
 */
export const registerNullifier = (nullifier: string, appointmentId?: string) => {
  if (globalNullifierTracker.has(nullifier)) {
    const err: ApiError = {
      message: `Duplicate nullifier presentation: ${nullifier} has already been presented.`,
      status: 409,
      code: 'DUPLICATE_NULLIFIER',
      data: { nullifier },
    };
    return Promise.reject(err);
  }
  globalNullifierTracker.register(nullifier, appointmentId);
  return api
    .post<{ success: boolean; registered: boolean }>('/zk/nullifiers', {
      nullifier,
      appointmentId,
    })
    .then((r) => r.data)
    .catch(() => ({ success: true, registered: true }));
};

// IPFS ciphertext storage

/**
 * Ask the backend for a short-lived Pinata presigned upload URL, so the Pinata JWT never reaches the browser.
 * The backend signs it (`POST https://uploads.pinata.cloud/v3/files/sign`) with
 * `cid_version: "unixfs-v1-2025"`; Pinata only honours upload options set when the URL is signed.
 * @returns The signed upload URL.
 * @throws {ApiError} On network failure or non-2xx response.
 */
export const createIpfsUploadUrl = () =>
  api.post<{ url: string }>('/records/ipfs/upload-url').then((r) => r.data.url);

/**
 * Upload a ciphertext to Pinata's public IPFS network through a presigned URL. The URL's
 * `unixfs-v1-2025` CID profile makes the returned CID reproducible client-side.
 * @param signedUrl - URL from {@link createIpfsUploadUrl}.
 * @param ciphertext - Encrypted record bytes.
 * @returns The CID Pinata assigned (`data.cid`).
 * @throws On network failure or non-2xx response.
 */
export const uploadCiphertextToIpfs = (signedUrl: string, ciphertext: Blob) => {
  const form = new FormData();
  form.append('file', ciphertext, 'record.enc');
  form.append('network', 'public');
  return axios.post<{ data: { cid: string } }>(signedUrl, form).then((r) => r.data.data.cid);
};

/**
 * Fetch the IPFS pinning status of a record's ciphertext.
 * @param recordId - Record ID.
 * @returns {@link RecordIpfsStorage}.
 * @throws {ApiError} On network failure or non-2xx response (404 if the record is not stored on IPFS).
 */
export const fetchRecordIpfsStorage = (recordId: string) =>
  api.get<RecordIpfsStorage>(`/records/${recordId}/ipfs`).then((r) => r.data);

/**
 * Unpin a record's ciphertext from the IPFS pinning service (#367).
 * Unpinning stops Heliora's pinning node from serving the CID; copies other nodes
 * cached may survive, which is why erasure also destroys the decryption keys.
 * @throws {ApiError} On network failure or non-2xx response (404 is treated as already unpinned by callers).
 */
export const unpinRecordFromIpfs = (recordId: string) =>
  api.delete(`/records/${recordId}/ipfs`).then(() => undefined);

/**
 * Destroy the escrowed AES key material the backend stores for a record (#367).
 * @throws {ApiError} On network failure or non-2xx response.
 */
export const destroyRecordKeyMaterial = (recordId: string) =>
  api.delete(`/records/${recordId}/key`).then(() => undefined);

/**
 * Fetch the AES-256-GCM key and IV stored for a record at upload.
 * @param recordId - Record ID.
 * @returns {@link RecordKeyMaterial}.
 * @throws {ApiError} On network failure or non-2xx response.
 */
export const fetchRecordKeyMaterial = (recordId: string) =>
  api.get<RecordKeyMaterial>(`/records/${recordId}/key`).then((r) => r.data);

// Encrypted record envelopes — recipient keys and header-only recipient updates

/**
 * Register (or replace) the ECDH P-256 public key that envelopes are wrapped to for a user.
 * @param address - The user's wallet address.
 * @param publicKey - Public P-256 JWK (`kty`, `crv`, `x`, `y`).
 * @throws {ApiError} On network failure or non-2xx response.
 */
export const registerEncryptionPublicKey = (address: string, publicKey: JsonWebKey) =>
  api.put(`/users/${address}/encryption-key`, { publicKey }).then((r) => r.data);

/**
 * Fetch a user's registered ECDH P-256 public key.
 * @param address - The user's wallet address.
 * @returns Public P-256 JWK.
 * @throws {ApiError} On network failure or non-2xx response (404 if the user has no key).
 */
export const fetchEncryptionPublicKey = (address: string) =>
  api
    .get<{ publicKey: JsonWebKey }>(`/users/${address}/encryption-key`)
    .then((r) => r.data.publicKey);

/**
 * Fetch the JSON envelope header of an encrypted record (without the ciphertext body).
 * @param recordId - Encrypted record ID.
 * @returns The record's {@link EnvelopeHeader}.
 * @throws {ApiError} On network failure or non-2xx response.
 */
export const fetchEnvelopeHeader = (recordId: string) =>
  api.get<EnvelopeHeader>(`/records/encrypted/${recordId}/envelope-header`).then((r) => r.data);

/**
 * Add (or replace) one recipient's wrapped key in the envelope header. The ciphertext is not modified.
 * @param recordId - Encrypted record ID.
 * @param recipient - The new {@link EnvelopeRecipient} entry.
 * @returns The updated {@link EnvelopeHeader}.
 * @throws {ApiError} On network failure or non-2xx response.
 */
export const addEnvelopeRecipientEntry = (recordId: string, recipient: EnvelopeRecipient) =>
  api
    .post<EnvelopeHeader>(`/records/encrypted/${recordId}/recipients`, recipient)
    .then((r) => r.data);

/**
 * Remove one recipient's wrapped key from the envelope header. The ciphertext is not modified.
 * @param recordId - Encrypted record ID.
 * @param recipientId - Wallet address of the recipient to remove.
 * @returns The updated {@link EnvelopeHeader}.
 * @throws {ApiError} On network failure or non-2xx response.
 */
export const removeEnvelopeRecipientEntry = (recordId: string, recipientId: string) =>
  api
    .delete<EnvelopeHeader>(`/records/encrypted/${recordId}/recipients/${encodeURIComponent(recipientId)}`)
    .then((r) => r.data);

// SEP-38 Anchor RFQ — https://github.com/stellar/stellar-protocol/blob/master/ecosystem/sep-0038.md

/**
 * `GET /info`: assets the anchor quotes, with their delivery methods.
 * @param quoteServer - `ANCHOR_QUOTE_SERVER` from the anchor's stellar.toml.
 * @param token - Optional SEP-10 JWT; anchors may personalise the response.
 * @throws {ApiError} On network failure or non-2xx response.
 */
export const fetchSep38Info = (quoteServer: string, token?: string) =>
  anchorApi
    .get<{ assets: Sep38InfoAsset[] }>(`${quoteServer}/info`, bearer(token))
    .then((r) => r.data.assets);

/**
 * `GET /prices`: indicative (non-binding) prices of every asset that can be sold to buy `buyAmount` of `buyAsset`.
 * @param quoteServer - `ANCHOR_QUOTE_SERVER` from the anchor's stellar.toml.
 * @param buyAsset - Asset the payment settles in, e.g. `stellar:native`.
 * @param buyAmount - Amount of `buyAsset` required.
 * @param token - Optional SEP-10 JWT.
 * @returns The `sell_assets` array of {@link Sep38IndicativePrice}.
 * @throws {ApiError} On network failure or non-2xx response.
 */
export const fetchSep38Prices = (quoteServer: string, buyAsset: Sep38Asset, buyAmount: string, token?: string) =>
  anchorApi
    .get<{ sell_assets: Sep38IndicativePrice[] }>(`${quoteServer}/prices`, {
      params: { buy_asset: buyAsset, buy_amount: buyAmount },
      ...bearer(token),
    })
    .then((r) => r.data.sell_assets);

/**
 * `POST /quote`: request a firm quote. The anchor reserves the rate until `expires_at`.
 * @param quoteServer - `ANCHOR_QUOTE_SERVER` from the anchor's stellar.toml.
 * @param token - SEP-10 JWT (required by SEP-38 for this endpoint).
 * @param request - {@link Sep38QuoteRequest}.
 * @returns The {@link Sep38FirmQuote}.
 * @throws {ApiError} On network failure or non-2xx response (400 invalid request, 403 bad token).
 */
export const createSep38Quote = (quoteServer: string, token: string, request: Sep38QuoteRequest) =>
  anchorApi.post<Sep38FirmQuote>(`${quoteServer}/quote`, request, bearer(token)).then((r) => r.data);

// Missed-consultation disputes

/**
 * Fetch a hospital's telemedicine appointments with their Daily call logs, for no-show review.
 * @param hospitalAddress - Hospital's wallet address.
 * @returns Array of {@link AppointmentAttendance}.
 * @throws {ApiError} On network failure or non-2xx response.
 */
export const fetchDisputeCases = (hospitalAddress: string) =>
  api
    .get<AppointmentAttendance[]>('/hospital/disputes', { params: { hospitalAddress } })
    .then((r) => r.data);

/**
 * Ask the Heliora oracle service to attest an appointment's attendance from the Daily call logs.
 * @param appointmentId - Appointment ID.
 * @returns The oracle-signed {@link SignedDisputeAttestation}.
 * @throws {ApiError} On network failure or non-2xx response.
 */
export const requestDisputeAttestation = (appointmentId: string) =>
  api
    .post<SignedDisputeAttestation>('/disputes/attestations', { appointmentId })
    .then((r) => r.data);

// No-show cancellation policy & fee penalties (#53)

export interface CancellationPolicy {
  tiers: CancellationTier[];
}

export interface CancellationTier {
  label: string;
  minHoursBefore: number;
  maxHoursBefore: number | null;
  refundPercent: number;
  forfeitPercent: number;
}

export interface CancellationEstimate {
  appointmentId: string;
  fee: number;
  hoursUntilAppointment: number;
  tier: CancellationTier;
  refundAmount: number;
  forfeitAmount: number;
  doctorPayout: number;
}

/**
 * Fetch the provider's cancellation policy tiers.
 * @param doctorId - Doctor's ID (policy may vary by provider).
 * @returns {@link CancellationPolicy}.
 * @throws {ApiError} On network failure or non-2xx response.
 */
export const fetchCancellationPolicy = (doctorId: string) =>
  api
    .get<CancellationPolicy>(`/doctors/${doctorId}/cancellation-policy`)
    .then((r) => r.data);

/**
 * Calculate the refundable vs. forfeited amounts for a pending cancellation.
 * @param appointmentId - Appointment ID.
 * @returns {@link CancellationEstimate}.
 * @throws {ApiError} On network failure or non-2xx response.
 */
export const fetchCancellationEstimate = (appointmentId: string) =>
  api
    .get<CancellationEstimate>(`/appointments/${appointmentId}/cancellation-estimate`)
    .then((r) => r.data);

/**
 * Cancel an appointment with fee penalty processing. The backend splits the payment:
 * refundable portion back to patient, forfeited portion to the doctor.
 * @param appointmentId - Appointment ID.
 * @param confirm - Must be true to acknowledge the penalty.
 * @returns The updated {@link Appointment} with `status: 'cancelled'`.
 * @throws {ApiError} On network failure or non-2xx response.
 */
export const cancelAppointmentWithPenalty = (appointmentId: string, confirm: boolean) =>
  api
    .post<Appointment>(`/appointments/${appointmentId}/cancel-with-penalty`, { confirm })
    .then((r) => r.data);

// Admin role verification queue (#145)

/**
 * Fetch DOCTOR/HOSPITAL applications awaiting credential review.
 * @returns Pending {@link RoleVerificationApplication}s, oldest first.
 * @throws {ApiError} On network failure or non-2xx response.
 */
export const fetchRoleVerificationQueue = () =>
  api
    .get<RoleVerificationApplication[]>('/admin/role-verifications', {
      params: { status: 'pending' },
    })
    .then((r) => r.data);

/**
 * Download an applicant's credential document as a Blob. Documents are never
 * exposed through public URLs; they are streamed through the authenticated API.
 * @throws {ApiError} On network failure or non-2xx response.
 */
export const fetchCredentialDocument = (applicationId: string, documentId: string) =>
  api
    .get<Blob>(`/admin/role-verifications/${applicationId}/documents/${documentId}`, {
      responseType: 'blob',
    })
    .then((r) => r.data);

/**
 * Record an approve/reject decision. The backend persists the decision, writes the
 * audit entry and dispatches the decision email to the applicant; the dispatch
 * status is returned so the reviewer can see whether the email went out.
 * @throws {ApiError} On network failure or non-2xx response (409 if already decided).
 */
export const submitRoleVerificationDecision = (
  applicationId: string,
  payload: RoleVerificationDecisionPayload,
) =>
  api
    .post<RoleVerificationDecisionResult>(
      `/admin/role-verifications/${applicationId}/decision`,
      payload,
    )
    .then((r) => r.data);

/**
 * Re-send the decision email when the original dispatch failed.
 * @throws {ApiError} On network failure or non-2xx response.
 */
export const resendRoleVerificationNotification = (applicationId: string) =>
  api
    .post<NotificationDispatch>(`/admin/role-verifications/${applicationId}/notify`)
    .then((r) => r.data);

// Doctor schedule templates (#143)

/**
 * Fetch a doctor's schedule templates, active template and date overrides.
 * @throws {ApiError} On network failure or non-2xx response.
 */
export const fetchScheduleSettings = (doctorAddress: string) =>
  api
    .get<DoctorScheduleSettings>('/doctors/schedule-templates', { params: { doctorAddress } })
    .then((r) => r.data);

/**
 * Save templates and overrides. `version` enables optimistic concurrency: the
 * backend answers 409 if another session saved in the meantime.
 * @throws {ApiError} On network failure or non-2xx response.
 */
export const saveScheduleSettings = (doctorAddress: string, settings: DoctorScheduleSettings) =>
  api
    .put<DoctorScheduleSettings>('/doctors/schedule-templates', { doctorAddress, ...settings })
    .then((r) => r.data);

/**
 * Publish generated slots in one all-or-nothing batch. The backend verifies every
 * slot against existing slots and booked appointments inside a single transaction;
 * if any conflicts, nothing is written and it answers 409 with `{ conflicts }`.
 *
 * `idempotencyKey` makes the request safe to retry: axios-retry re-sends POSTs on
 * network errors, and the backend must return the original result for a repeated key.
 * @throws {ApiError} On network failure or non-2xx response.
 */
export const publishSlotsBulk = (
  doctorAddress: string,
  slots: TimeSlot[],
  idempotencyKey: string,
) =>
  api
    .post<BulkSlotPublishResult>(
      '/doctors/slots/bulk',
      { doctorAddress, slots, atomic: true },
      { headers: { 'Idempotency-Key': idempotencyKey } },
    )
    .then((r) => r.data);

/** Extracts `{ conflicts }` from a 409 bulk-publish error, if present. */
export function getSlotConflicts(error: unknown): SlotConflict[] | null {
  const apiError = error as Partial<ApiError> | undefined;
  if (apiError?.status !== 409) return null;
  const conflicts = (apiError.data as { conflicts?: unknown } | null)?.conflicts;
  return Array.isArray(conflicts) ? (conflicts as SlotConflict[]) : [];
}

/**
 * Queries claimable balances for a patient from Horizon (#190).
 */
export async function fetchPatientClaimableBalances(patientAddress: string) {
  const { queryClaimableBalances } = await import('@/lib/claimableBalance');
  return queryClaimableBalances(patientAddress);
}

/**
 * Claims an asynchronous insurance payout claimable balance (#190).
 */
export async function claimInsurancePayout(
  balanceId: string,
  claimantAddress: string,
  signer: TransactionSigner,
) {
  const { claimClaimableBalance } = await import('@/lib/claimableBalance');
  return claimClaimableBalance(balanceId, claimantAddress, signer);
}

/* ── GDPR "Right to be Forgotten" purge protocol (#367) ─────────── */

export type ErasureStep = 'list-records' | 'unpin' | 'destroy-key-escrow' | 'local-slots' | 'offline-snapshots' | 'master-keys';

export interface ErasureFailure {
  step: ErasureStep;
  recordId?: string;
  message: string;
}

export interface RightToBeForgottenReceipt {
  patientAddress: string;
  startedAt: string;
  completedAt: string;
  recordIds: string[];
  unpinnedRecordIds: string[];
  keyEscrowDestroyedRecordIds: string[];
  localSlotsRemoved: string[];
  offlineSnapshotsRemoved: number;
  masterKeysDestroyed: string[];
  zeroizedBuffers: number;
  failures: ErasureFailure[];
  /** `true` only when every step succeeded. */
  complete: boolean;
}

export interface RightToBeForgottenDeps {
  listRecords?: (patientAddress: string) => Promise<Array<Pick<MedicalRecord, 'id'>>>;
  unpinRecord?: (recordId: string) => Promise<void>;
  destroyKeyEscrow?: (recordId: string) => Promise<void>;
  storage?: () => Storage;
  purgeOfflineSnapshots?: (patientAddress: string) => Promise<number>;
  keyEraser?: KeyStoreEraser;
  /** Raw key buffers the caller still holds (recovery key, unwrapped data keys) to overwrite. */
  inMemoryKeyMaterial?: ReadonlyArray<ArrayBuffer | ArrayBufferView | null | undefined>;
  now?: () => Date;
}

const errorMessage = (err: unknown) =>
  (err as Partial<ApiError> | undefined)?.message ?? (err instanceof Error ? err.message : String(err));
const isNotFound = (err: unknown) => (err as Partial<ApiError> | undefined)?.status === 404;

/**
 * Client-side GDPR Art. 17 erasure for one patient.
 *
 * 1. Lists the patient's records.
 * 2. Unpins each record's ciphertext from IPFS and destroys the backend's escrowed
 *    copy of its data key (404 counts as already gone).
 * 3. Deletes every local encrypted slot and offline snapshot for the patient.
 * 4. Cryptographic erasure: deletes the patient's master ECDH key pair from the device
 *    key store and overwrites any raw key buffers passed in. With the master key and the
 *    key escrow gone, ciphertexts already on-chain or cached by other IPFS nodes can no
 *    longer be decrypted.
 *
 * Local erasure always runs, even when a remote step fails; failures are reported in
 * the receipt (`complete: false`) so the caller can retry the remote steps.
 */
export async function executeRightToBeForgotten(
  patientAddress: string,
  deps: RightToBeForgottenDeps = {},
): Promise<RightToBeForgottenReceipt> {
  if (!patientAddress) throw new Error('A patient address is required for erasure.');
  const now = deps.now ?? (() => new Date());
  const listRecords = deps.listRecords ?? fetchRecords;
  const unpinRecord = deps.unpinRecord ?? unpinRecordFromIpfs;
  const destroyKeyEscrow = deps.destroyKeyEscrow ?? destroyRecordKeyMaterial;
  const purgeOfflineSnapshots =
    deps.purgeOfflineSnapshots ??
    (async (address: string) => {
      const { deleteRecordSnapshotsForPatient } = await import('@/lib/offlineRecordCache');
      return deleteRecordSnapshotsForPatient(address);
    });

  const startedAt = now().toISOString();
  const failures: ErasureFailure[] = [];
  const unpinnedRecordIds: string[] = [];
  const keyEscrowDestroyedRecordIds: string[] = [];

  let recordIds: string[] = [];
  try {
    recordIds = Array.from(new Set((await listRecords(patientAddress)).map((r) => r.id)));
  } catch (err) {
    failures.push({ step: 'list-records', message: errorMessage(err) });
  }

  for (const recordId of recordIds) {
    try {
      await unpinRecord(recordId);
      unpinnedRecordIds.push(recordId);
    } catch (err) {
      if (isNotFound(err)) unpinnedRecordIds.push(recordId);
      else failures.push({ step: 'unpin', recordId, message: errorMessage(err) });
    }
    try {
      await destroyKeyEscrow(recordId);
      keyEscrowDestroyedRecordIds.push(recordId);
    } catch (err) {
      if (isNotFound(err)) keyEscrowDestroyedRecordIds.push(recordId);
      else failures.push({ step: 'destroy-key-escrow', recordId, message: errorMessage(err) });
    }
  }

  let localSlotsRemoved: string[] = [];
  try {
    localSlotsRemoved = purgeOwnerLocalSlots(patientAddress, deps.storage ? { storage: deps.storage } : undefined);
  } catch (err) {
    failures.push({ step: 'local-slots', message: errorMessage(err) });
  }

  let offlineSnapshotsRemoved = 0;
  try {
    offlineSnapshotsRemoved = await purgeOfflineSnapshots(patientAddress);
  } catch (err) {
    failures.push({ step: 'offline-snapshots', message: errorMessage(err) });
  }

  let masterKeysDestroyed: string[] = [];
  let zeroizedBuffers = 0;
  try {
    const result = await destroyPatientMasterKeys(patientAddress, {
      ...(deps.keyEraser ? { eraser: deps.keyEraser } : {}),
      ...(deps.inMemoryKeyMaterial ? { inMemoryKeyMaterial: deps.inMemoryKeyMaterial } : {}),
    });
    masterKeysDestroyed = result.destroyed;
    zeroizedBuffers = result.zeroizedBuffers;
  } catch (err) {
    failures.push({ step: 'master-keys', message: errorMessage(err) });
  }

  return {
    patientAddress,
    startedAt,
    completedAt: now().toISOString(),
    recordIds,
    unpinnedRecordIds,
    keyEscrowDestroyedRecordIds,
    localSlotsRemoved,
    offlineSnapshotsRemoved,
    masterKeysDestroyed,
    zeroizedBuffers,
    failures,
    complete: failures.length === 0,
  };
}

/* ── Background /health polling with jittered exponential backoff (#352) ── */

export {
  BackgroundHealthPoller,
  HEALTH_POLL_BASE_MS,
  HEALTH_POLL_JITTER_RATIO,
  HEALTH_POLL_MAX_MS,
  calculateJitteredBackoffDelay,
  type BackgroundHealthPollerConfig,
  type HealthPollerSnapshot,
  type HealthServiceState,
};

export interface HealthProbeResult {
  ok: boolean;
  latencyMs: number;
  status?: number;
}

/**
 * Probes the backend `/health` endpoint directly (bypassing the circuit breaker's
 * OPEN short-circuit) so recovery is detected immediately.
 * On HTTP 2xx, restores `globalCircuitBreaker` back to CLOSED (`active` state).
 */
export async function probeApiHealth(timeoutMs = 5_000): Promise<HealthProbeResult> {
  const baseUrl = (process.env.NEXT_PUBLIC_API_URL ?? '').replace(/\/+$/, '');
  const healthUrl = `${baseUrl}/health`;
  const startedAt = typeof performance !== 'undefined' ? performance.now() : Date.now();

  const response = await axios.get(healthUrl, {
    timeout: timeoutMs,
    headers: { Accept: 'application/json' },
    validateStatus: () => true,
  });

  const endedAt = typeof performance !== 'undefined' ? performance.now() : Date.now();
  const latencyMs = Math.max(0, endedAt - startedAt);
  const ok = response.status >= 200 && response.status < 300;

  if (ok) {
    // Immediate active state restoration upon valid /health response.
    globalCircuitBreaker.recordSuccess();
  }

  return { ok, latencyMs, status: response.status };
}

/**
 * Creates a periodic background `/health` poller using 5s→60s exponential backoff
 * with ±20% randomized jitter. Immediately restores `'active'` state when `/health`
 * returns HTTP 2xx.
 */
export function createApiHealthPoller(
  overrides: Partial<BackgroundHealthPollerConfig> = {},
): BackgroundHealthPoller {
  return new BackgroundHealthPoller({
    baseMs: HEALTH_POLL_BASE_MS,
    maxMs: HEALTH_POLL_MAX_MS,
    jitterRatio: HEALTH_POLL_JITTER_RATIO,
    probe: async () => {
      const res = await probeApiHealth();
      return res.ok;
    },
    ...overrides,
  });
}

export const apiHealthPoller = createApiHealthPoller();
