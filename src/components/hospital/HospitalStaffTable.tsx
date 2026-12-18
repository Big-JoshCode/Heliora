'use client';

import { useEffect, useMemo, useState } from 'react';
import { StrKey } from '@stellar/stellar-sdk';
import {
  Search,
  UserPlus,
  UserMinus,
  ShieldAlert,
  CheckCircle2,
  Clock,
  AlertTriangle,
} from 'lucide-react';
import {
  bulkInviteStaff,
  revokeStaffAffiliation,
  type HospitalStaffMember,
  type StaffInviteEntry,
} from '@/services/api.service';
import type { StaffMember } from '@/types';

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const LICENSE_EXPIRING_SOON_DAYS = 30;
const MS_PER_DAY = 86_400_000;

export type LicenseStatus = 'valid' | 'expiring_soon' | 'expired' | 'unknown';

export interface ParsedBatchInviteResult {
  valid: StaffInviteEntry[];
  invalid: Array<{ identifier: string; reason: string }>;
}

/**
 * Evaluates a staff member's medical license expiry relative to `referenceDate`.
 *
 * Time: O(1). Space: O(1).
 */
export function getLicenseExpiryStatus(
  licenseExpiry?: string,
  referenceDate: Date = new Date(),
): { status: LicenseStatus; daysRemaining: number | null; formattedDate: string } {
  if (!licenseExpiry) {
    return { status: 'unknown', daysRemaining: null, formattedDate: 'Not on file' };
  }
  const expiryTime = Date.parse(licenseExpiry);
  if (Number.isNaN(expiryTime)) {
    return { status: 'unknown', daysRemaining: null, formattedDate: 'Invalid date' };
  }
  const daysRemaining = Math.ceil((expiryTime - referenceDate.getTime()) / MS_PER_DAY);
  const formattedDate = new Date(expiryTime).toLocaleDateString();

  if (daysRemaining < 0) {
    return { status: 'expired', daysRemaining, formattedDate };
  }
  if (daysRemaining <= LICENSE_EXPIRING_SOON_DAYS) {
    return { status: 'expiring_soon', daysRemaining, formattedDate };
  }
  return { status: 'valid', daysRemaining, formattedDate };
}

/**
 * Classifies a single invite token as a valid email or valid Stellar Ed25519 public key (SEP-23).
 * Uses `@stellar/stellar-sdk` `StrKey.isValidEd25519PublicKey` to verify version byte (`G`),
 * base32 length, and CRC16-XMODEM checksum.
 *
 * Time: O(1) (bounded identifier length). Space: O(1).
 */
export function classifyStaffIdentifier(
  raw: string,
): { identifierType: 'email' | 'stellar_key'; normalized: string } | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  if (StrKey.isValidEd25519PublicKey(trimmed)) {
    return { identifierType: 'stellar_key', normalized: trimmed };
  }

  if (EMAIL_REGEX.test(trimmed)) {
    return { identifierType: 'email', normalized: trimmed.toLowerCase() };
  }

  return null;
}

/**
 * Parses comma-, semicolon-, or newline-delimited emails and Stellar public keys for batch provisioning,
 * deduplicating entries in a single linear pass.
 *
 * Time: O(M) where M is the number of raw tokens.
 * Space: O(M) for the deduplication set and result arrays.
 */
export function parseBatchInviteInput(
  rawInput: string,
  role: StaffMember['role'],
  department: string,
): ParsedBatchInviteResult {
  const tokens = rawInput
    .split(/[\n,;]+/)
    .map((t) => t.trim())
    .filter(Boolean);

  const seen = new Set<string>();
  const valid: StaffInviteEntry[] = [];
  const invalid: Array<{ identifier: string; reason: string }> = [];
  const cleanDepartment = department.trim() || 'General';

  for (const token of tokens) {
    const classified = classifyStaffIdentifier(token);
    if (!classified) {
      let reason = 'Must be a valid email address or Stellar public key (G…)';
      if (StrKey.isValidEd25519SecretSeed(token)) {
        reason = 'Secret seed (S…) rejected — never share secret keys; use the public key (G…)';
      } else if (token.length === 56 && /^[A-Z2-7]+$/.test(token)) {
        reason = 'Invalid Stellar Ed25519 public key checksum or version byte';
      }
      invalid.push({ identifier: token, reason });
      continue;
    }

    if (seen.has(classified.normalized)) continue;
    seen.add(classified.normalized);

    valid.push({
      identifier: classified.normalized,
      identifierType: classified.identifierType,
      role,
      department: cleanDepartment,
    });
  }

  return { valid, invalid };
}

const ROLE_BADGE_CLASSES: Record<StaffMember['role'], string> = {
  DOCTOR: 'bg-emerald-500/15 text-emerald-700 border-emerald-300',
  NURSE: 'bg-sky-500/15 text-sky-700 border-sky-300',
  ADMIN: 'bg-amber-500/15 text-amber-800 border-amber-300',
};

const ROLE_LABELS: Record<StaffMember['role'], string> = {
  DOCTOR: 'Doctor',
  NURSE: 'Nurse',
  ADMIN: 'Admin',
};

function truncateStellarKey(address: string): string {
  if (address.length <= 14) return address;
  return `${address.slice(0, 6)}…${address.slice(-4)}`;
}

export interface HospitalStaffTableProps {
  hospitalAddress: string;
  staff: HospitalStaffMember[];
  onStaffChange?: (updatedStaff: HospitalStaffMember[]) => void;
  referenceDate?: Date;
}

export default function HospitalStaffTable({
  hospitalAddress,
  staff,
  onStaffChange,
  referenceDate,
}: HospitalStaffTableProps) {
  const [roster, setRoster] = useState<HospitalStaffMember[]>(staff);
  const [searchQuery, setSearchQuery] = useState('');
  const [roleFilter, setRoleFilter] = useState<'ALL' | StaffMember['role']>('ALL');
  const [statusFilter, setStatusFilter] = useState<
    'ALL' | StaffMember['status'] | 'expiring_soon' | 'expired'
  >('ALL');

  // Batch invite UI state
  const [showInvitePanel, setShowInvitePanel] = useState(false);
  const [inviteInput, setInviteInput] = useState('');
  const [inviteRole, setInviteRole] = useState<StaffMember['role']>('DOCTOR');
  const [inviteDepartment, setInviteDepartment] = useState('General Medicine');
  const [isInviting, setIsInviting] = useState(false);

  // Per-row revocation state
  const [revokingIds, setRevokingIds] = useState<Record<string, boolean>>({});
  const [feedback, setFeedback] = useState<{ type: 'success' | 'error'; message: string } | null>(
    null,
  );

  // Sync external prop updates cleanly when parent supplies async-loaded staff
  useEffect(() => {
    setRoster(staff);
  }, [staff]);

  const effectiveRoster = onStaffChange ? staff : roster;

  const updateRoster = (next: HospitalStaffMember[]) => {
    setRoster(next);
    onStaffChange?.(next);
  };

  const parsedBatch = useMemo(
    () => parseBatchInviteInput(inviteInput, inviteRole, inviteDepartment),
    [inviteInput, inviteRole, inviteDepartment],
  );

  /**
   * Single-pass O(N) filter across search query, role, status, and license expiry.
   */
  const filteredStaff = useMemo(() => {
    const query = searchQuery.trim().toLowerCase();
    const now = referenceDate ?? new Date();

    return effectiveRoster.filter((member) => {
      if (roleFilter !== 'ALL' && member.role !== roleFilter) return false;

      if (statusFilter === 'expiring_soon' || statusFilter === 'expired') {
        const license = getLicenseExpiryStatus(member.licenseExpiry, now);
        if (license.status !== statusFilter) return false;
      } else if (statusFilter !== 'ALL' && member.status !== statusFilter) {
        return false;
      }

      if (!query) return true;
      return (
        member.name.toLowerCase().includes(query) ||
        member.department.toLowerCase().includes(query) ||
        member.address.toLowerCase().includes(query) ||
        (member.email?.toLowerCase().includes(query) ?? false) ||
        (member.specialty?.toLowerCase().includes(query) ?? false)
      );
    });
  }, [effectiveRoster, searchQuery, roleFilter, statusFilter, referenceDate]);

  async function handleBatchInvite(e: React.FormEvent) {
    e.preventDefault();
    if (parsedBatch.valid.length === 0) return;

    setIsInviting(true);
    setFeedback(null);
    try {
      const result = await bulkInviteStaff(hospitalAddress, parsedBatch.valid);
      const newlyProvisioned: HospitalStaffMember[] =
        result.staff ??
        parsedBatch.valid.map((entry, idx) => ({
          id: `invited-${Date.now()}-${idx}`,
          name: entry.identifierType === 'email' ? entry.identifier.split('@')[0]! : 'Invited Clinician',
          role: entry.role,
          department: entry.department,
          address: entry.identifierType === 'stellar_key' ? entry.identifier : '',
          email: entry.identifierType === 'email' ? entry.identifier : undefined,
          status: 'pending',
          joinDate: new Date().toISOString().slice(0, 10),
        }));

      updateRoster([...newlyProvisioned, ...effectiveRoster]);
      setInviteInput('');
      setShowInvitePanel(false);
      setFeedback({
        type: 'success',
        message: `Provisioned ${result.invited} staff invitation${result.invited === 1 ? '' : 's'}${
          result.failed > 0 ? ` (${result.failed} failed)` : ''
        }.`,
      });
    } catch (err) {
      setFeedback({
        type: 'error',
        message: err instanceof Error ? err.message : 'Failed to send batch invitations.',
      });
    } finally {
      setIsInviting(false);
    }
  }

  async function handleRevokeAffiliation(member: HospitalStaffMember) {
    setRevokingIds((prev) => ({ ...prev, [member.id]: true }));
    setFeedback(null);
    try {
      await revokeStaffAffiliation(hospitalAddress, member.id);
      updateRoster(effectiveRoster.filter((s) => s.id !== member.id));
      setFeedback({
        type: 'success',
        message: `Revoked hospital affiliation for ${member.name}.`,
      });
    } catch (err) {
      setFeedback({
        type: 'error',
        message:
          err instanceof Error
            ? err.message
            : `Failed to revoke affiliation for ${member.name}.`,
      });
    } finally {
      setRevokingIds((prev) => {
        const next = { ...prev };
        delete next[member.id];
        return next;
      });
    }
  }

  const now = referenceDate ?? new Date();

  return (
    <section
      aria-label="Hospital Staff Roster"
      className="rounded-xl border border-border bg-surface-card p-5 space-y-4"
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-base font-semibold text-text-1">Hospital Staff Roster</h2>
          <p className="text-xs text-text-3">
            Manage affiliated clinicians, license expiry dates, and bulk RBAC role provisioning.
          </p>
        </div>
        <button
          type="button"
          onClick={() => setShowInvitePanel((open) => !open)}
          aria-expanded={showInvitePanel}
          className="inline-flex items-center gap-1.5 rounded-md bg-green px-3 py-2 text-xs font-semibold text-[#030D09] hover:bg-green-600 transition-colors"
        >
          <UserPlus className="w-3.5 h-3.5" />
          {showInvitePanel ? 'Close Batch Invite' : 'Batch Invite Staff'}
        </button>
      </div>

      {feedback && (
        <div
          role="status"
          className={`flex items-center gap-2 rounded-lg border px-3 py-2 text-xs ${
            feedback.type === 'success'
              ? 'border-emerald-300 bg-emerald-50 text-emerald-800'
              : 'border-red-300 bg-red-50 text-red-800'
          }`}
        >
          {feedback.type === 'success' ? (
            <CheckCircle2 className="w-4 h-4 shrink-0" />
          ) : (
            <ShieldAlert className="w-4 h-4 shrink-0" />
          )}
          <span>{feedback.message}</span>
        </div>
      )}

      {showInvitePanel && (
        <form
          onSubmit={(e) => void handleBatchInvite(e)}
          aria-label="Batch staff role provisioning"
          className="rounded-lg border border-border bg-surface-inset p-4 space-y-3"
        >
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label
                htmlFor="batch-invite-role"
                className="block text-xs font-medium text-text-2 mb-1"
              >
                Role to Provision
              </label>
              <select
                id="batch-invite-role"
                value={inviteRole}
                onChange={(e) => setInviteRole(e.target.value as StaffMember['role'])}
                className="w-full rounded-md border border-border bg-surface-card px-2.5 py-1.5 text-xs text-text-1"
              >
                <option value="DOCTOR">Doctor</option>
                <option value="NURSE">Nurse</option>
                <option value="ADMIN">Admin</option>
              </select>
            </div>
            <div>
              <label
                htmlFor="batch-invite-department"
                className="block text-xs font-medium text-text-2 mb-1"
              >
                Department
              </label>
              <input
                id="batch-invite-department"
                type="text"
                value={inviteDepartment}
                onChange={(e) => setInviteDepartment(e.target.value)}
                placeholder="e.g. Cardiology"
                className="w-full rounded-md border border-border bg-surface-card px-2.5 py-1.5 text-xs text-text-1"
              />
            </div>
          </div>

          <div>
            <label
              htmlFor="batch-invite-identifiers"
              className="block text-xs font-medium text-text-2 mb-1"
            >
              Emails or Stellar Public Keys (comma or newline separated)
            </label>
            <textarea
              id="batch-invite-identifiers"
              rows={3}
              value={inviteInput}
              onChange={(e) => setInviteInput(e.target.value)}
              placeholder={'dr.ada@hospital.org\nGAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWN7'}
              className="w-full rounded-md border border-border bg-surface-card px-3 py-2 text-xs font-mono text-text-1 focus:outline-none focus:ring-2 focus:ring-border-focus"
            />
          </div>

          {inviteInput.trim().length > 0 && (
            <div className="text-2xs space-y-1">
              <p className="text-text-2">
                Ready to invite:{' '}
                <span className="font-semibold text-emerald-600">
                  {parsedBatch.valid.length} valid
                </span>
                {parsedBatch.invalid.length > 0 && (
                  <>
                    {' · '}
                    <span className="font-semibold text-red-600">
                      {parsedBatch.invalid.length} invalid
                    </span>
                  </>
                )}
              </p>
              {parsedBatch.invalid.length > 0 && (
                <ul className="list-disc pl-4 text-red-600">
                  {parsedBatch.invalid.map((bad) => (
                    <li key={bad.identifier}>
                      <code className="font-mono">{bad.identifier}</code> — {bad.reason}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}

          <div className="flex justify-end gap-2">
            <button
              type="button"
              onClick={() => setShowInvitePanel(false)}
              className="rounded-md border border-border px-3 py-1.5 text-xs text-text-2 hover:bg-surface-hover"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={parsedBatch.valid.length === 0 || isInviting}
              className="rounded-md bg-green px-3 py-1.5 text-xs font-semibold text-[#030D09] hover:bg-green-600 disabled:opacity-50"
            >
              {isInviting
                ? 'Provisioning…'
                : `Send ${parsedBatch.valid.length} Invite${parsedBatch.valid.length === 1 ? '' : 's'}`}
            </button>
          </div>
        </form>
      )}

      {/* Filters toolbar */}
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
        <div className="relative">
          <Search className="w-3.5 h-3.5 text-text-3 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
          <input
            type="search"
            aria-label="Search staff"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="Search name, dept, email, or Stellar key…"
            className="w-full rounded-md border border-border bg-surface-inset pl-8 pr-3 py-1.5 text-xs text-text-1 focus:outline-none focus:ring-2 focus:ring-border-focus"
          />
        </div>

        <select
          aria-label="Filter by role"
          value={roleFilter}
          onChange={(e) => setRoleFilter(e.target.value as 'ALL' | StaffMember['role'])}
          className="rounded-md border border-border bg-surface-inset px-2.5 py-1.5 text-xs text-text-1"
        >
          <option value="ALL">All Roles</option>
          <option value="DOCTOR">Doctor</option>
          <option value="NURSE">Nurse</option>
          <option value="ADMIN">Admin</option>
        </select>

        <select
          aria-label="Filter by status or license"
          value={statusFilter}
          onChange={(e) =>
            setStatusFilter(
              e.target.value as 'ALL' | StaffMember['status'] | 'expiring_soon' | 'expired',
            )
          }
          className="rounded-md border border-border bg-surface-inset px-2.5 py-1.5 text-xs text-text-1"
        >
          <option value="ALL">All Statuses</option>
          <option value="active">Active</option>
          <option value="pending">Pending</option>
          <option value="inactive">Inactive</option>
          <option value="expiring_soon">License Expiring Soon (≤30d)</option>
          <option value="expired">License Expired</option>
        </select>
      </div>

      {/* Staff table */}
      <div className="overflow-x-auto rounded-lg border border-border">
        <table className="w-full text-left text-xs">
          <thead className="bg-surface-inset text-text-2 border-b border-border">
            <tr>
              <th className="py-2.5 px-3 font-semibold">Staff Member</th>
              <th className="py-2.5 px-3 font-semibold">Role</th>
              <th className="py-2.5 px-3 font-semibold">Department</th>
              <th className="py-2.5 px-3 font-semibold">License Expiry</th>
              <th className="py-2.5 px-3 font-semibold">Status</th>
              <th className="py-2.5 px-3 font-semibold text-right">Affiliation</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-border">
            {filteredStaff.length === 0 ? (
              <tr>
                <td colSpan={6} className="py-8 text-center text-text-3">
                  No staff members match the selected filters.
                </td>
              </tr>
            ) : (
              filteredStaff.map((member) => {
                const license = getLicenseExpiryStatus(member.licenseExpiry, now);
                const isRevoking = Boolean(revokingIds[member.id]);
                return (
                  <tr key={member.id} className="hover:bg-surface-hover/50 transition-colors">
                    <td className="py-2.5 px-3">
                      <p className="font-medium text-text-1">{member.name}</p>
                      <p className="text-2xs text-text-3 font-mono">
                        {member.email
                          ? member.email
                          : member.address
                            ? truncateStellarKey(member.address)
                            : '—'}
                      </p>
                    </td>
                    <td className="py-2.5 px-3">
                      <span
                        className={`inline-flex items-center rounded-full border px-2 py-0.5 text-2xs font-semibold ${ROLE_BADGE_CLASSES[member.role]}`}
                      >
                        {ROLE_LABELS[member.role]}
                      </span>
                    </td>
                    <td className="py-2.5 px-3 text-text-2">
                      {member.department}
                      {member.specialty && (
                        <span className="block text-2xs text-text-3">{member.specialty}</span>
                      )}
                    </td>
                    <td className="py-2.5 px-3">
                      {license.status === 'expired' && (
                        <span className="inline-flex items-center gap-1 rounded border border-red-300 bg-red-50 px-2 py-0.5 text-2xs font-semibold text-red-700">
                          <AlertTriangle className="w-3 h-3" />
                          Expired ({license.formattedDate})
                        </span>
                      )}
                      {license.status === 'expiring_soon' && (
                        <span className="inline-flex items-center gap-1 rounded border border-amber-300 bg-amber-50 px-2 py-0.5 text-2xs font-semibold text-amber-800">
                          <Clock className="w-3 h-3" />
                          Expires in {license.daysRemaining}d ({license.formattedDate})
                        </span>
                      )}
                      {license.status === 'valid' && (
                        <span className="text-text-2">{license.formattedDate}</span>
                      )}
                      {license.status === 'unknown' && (
                        <span className="text-text-3">{license.formattedDate}</span>
                      )}
                    </td>
                    <td className="py-2.5 px-3">
                      <span className="capitalize text-text-2">{member.status}</span>
                    </td>
                    <td className="py-2.5 px-3 text-right">
                      <button
                        type="button"
                        disabled={isRevoking}
                        onClick={() => void handleRevokeAffiliation(member)}
                        aria-label={`Revoke affiliation for ${member.name}`}
                        className="inline-flex items-center gap-1 rounded-md border border-red-300 bg-red-50 px-2.5 py-1 text-2xs font-semibold text-red-700 hover:bg-red-100 disabled:opacity-50 transition-colors"
                      >
                        <UserMinus className="w-3 h-3" />
                        {isRevoking ? 'Revoking…' : 'Revoke'}
                      </button>
                    </td>
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>
    </section>
  );
}
