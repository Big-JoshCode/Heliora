'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Bell,
  CheckCircle2,
  Clock,
  Mail,
  RefreshCw,
  Search,
  ShieldAlert,
} from 'lucide-react';
import {
  DEFAULT_CRON_INTERVAL_MS,
  LICENSE_RENEWAL_WINDOW_DAYS,
  LicenseRenewalVerificationCron,
  createDefaultRenewalNoticeDispatcher,
  type CredentialRegistrySource,
  type ExpiringLicenseRecord,
  type ExpiringSeverity,
  type LicenseRenewalCronReport,
  type RegisteredClinicianCredential,
  type RenewalNoticeDispatcher,
  type RenewalNoticeRecord,
} from '@/lib/clinicianCredentialAttestation';

export interface ExpiringLicensesTableProps {
  /** Registry source queried by the cron runner. */
  registry?: CredentialRegistrySource;
  /** Optional static credentials list (convenient when registry data is already loaded). */
  credentials?: readonly RegisteredClinicianCredential[];
  /** Custom email/in-app renewal notice dispatcher. */
  dispatcher?: RenewalNoticeDispatcher;
  /** Renewal alert threshold in days (defaults to 30). */
  thresholdDays?: number;
  /** Cron polling interval in ms (defaults to 1 hour). */
  cronIntervalMs?: number;
  /** Start the automated cron schedule on mount (defaults to true). */
  autoStartCron?: boolean;
  /** Optional fixed Unix timestamp in seconds (deterministic tests). */
  nowSeconds?: number;
  /** Callback notified whenever a cron verification scan finishes. */
  onReport?: (report: LicenseRenewalCronReport) => void;
}

const SEVERITY_BADGE: Record<
  ExpiringSeverity,
  { label: string; className: string }
> = {
  expired: { label: 'Expired', className: 'badge-red' },
  critical: { label: 'Critical (≤7d)', className: 'badge-red' },
  warning: { label: 'Expiring (<30d)', className: 'badge-yellow' },
};

function formatCountdown(record: ExpiringLicenseRecord): string {
  if (record.severity === 'expired') {
    const overdue = Math.abs(record.daysRemaining);
    return overdue === 0 ? 'Expired today' : `Expired ${overdue}d ago`;
  }
  if (record.daysRemaining === 0) return '< 1d remaining';
  return `${record.daysRemaining}d remaining`;
}

/**
 * Admin table displaying clinician medical licenses expiring in < 30 days
 * with warning badges and automated email + in-app renewal notices (#338).
 */
export default function ExpiringLicensesTable({
  registry,
  credentials,
  dispatcher,
  thresholdDays = LICENSE_RENEWAL_WINDOW_DAYS,
  cronIntervalMs = DEFAULT_CRON_INTERVAL_MS,
  autoStartCron = true,
  nowSeconds,
  onReport,
}: ExpiringLicensesTableProps) {
  const [records, setRecords] = useState<ExpiringLicenseRecord[]>([]);
  const [noticesByKey, setNoticesByKey] = useState<Record<string, RenewalNoticeRecord>>({});
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [lastRunAt, setLastRunAt] = useState<number | null>(null);
  const [cronActive, setCronActive] = useState(autoStartCron);
  const [severityFilter, setSeverityFilter] = useState<'all' | ExpiringSeverity>('all');
  const [search, setSearch] = useState('');
  const [sendingKey, setSendingKey] = useState<string | null>(null);

  const effectiveRegistry = useMemo<CredentialRegistrySource>(
    () =>
      registry ?? {
        async listCredentials() {
          return credentials ? [...credentials] : [];
        },
      },
    [registry, credentials],
  );

  const effectiveDispatcher = useMemo<RenewalNoticeDispatcher>(
    () => dispatcher ?? createDefaultRenewalNoticeDispatcher(),
    [dispatcher],
  );

  const cronRef = useRef<LicenseRenewalVerificationCron | null>(null);

  const recordKey = (r: ExpiringLicenseRecord) =>
    `${r.credential.clinicianAddress}:${r.credential.licenseNumber}`;

  const handleReport = useCallback(
    (report: LicenseRenewalCronReport) => {
      setRecords(report.expiringLicenses);
      setLastRunAt(report.runAt);
      if (report.noticesDispatched.length > 0) {
        setNoticesByKey((prev) => {
          const next = { ...prev };
          for (const notice of report.noticesDispatched) {
            next[`${notice.clinicianAddress}:${notice.licenseNumber}`] = notice;
          }
          return next;
        });
      }
      onReport?.(report);
    },
    [onReport],
  );

  useEffect(() => {
    const cron = new LicenseRenewalVerificationCron({
      registry: effectiveRegistry,
      dispatcher: effectiveDispatcher,
      thresholdDays,
      onReport: handleReport,
    });
    cronRef.current = cron;

    let cancelled = false;
    setLoading(true);
    setError(null);

    const runInitial = async () => {
      try {
        await cron.runOnce(nowSeconds);
      } catch (err) {
        if (!cancelled) {
          setError(
            err instanceof Error
              ? err.message
              : 'Failed to query the clinician credential registry.',
          );
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    };

    void runInitial();

    if (autoStartCron) {
      cron.start(cronIntervalMs, false);
      setCronActive(true);
    } else {
      setCronActive(false);
    }

    return () => {
      cancelled = true;
      cron.stop();
      cronRef.current = null;
    };
  }, [
    effectiveRegistry,
    effectiveDispatcher,
    thresholdDays,
    cronIntervalMs,
    autoStartCron,
    nowSeconds,
    handleReport,
  ]);

  async function handleRunNow() {
    if (!cronRef.current) return;
    setLoading(true);
    setError(null);
    try {
      await cronRef.current.runOnce(nowSeconds);
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : 'Failed to query the clinician credential registry.',
      );
    } finally {
      setLoading(false);
    }
  }

  function handleToggleCron() {
    const cron = cronRef.current;
    if (!cron) return;
    if (cron.isRunning()) {
      cron.stop();
      setCronActive(false);
    } else {
      cron.start(cronIntervalMs, false);
      setCronActive(true);
    }
  }

  async function handleSendManualNotice(record: ExpiringLicenseRecord) {
    if (!cronRef.current) return;
    const key = recordKey(record);
    setSendingKey(key);
    try {
      const notice = await cronRef.current.dispatchNoticeFor(record, nowSeconds);
      setNoticesByKey((prev) => ({ ...prev, [key]: notice }));
    } finally {
      setSendingKey(null);
    }
  }

  const counts = useMemo(() => {
    let expired = 0;
    let critical = 0;
    let warning = 0;
    for (const r of records) {
      if (r.severity === 'expired') expired++;
      else if (r.severity === 'critical') critical++;
      else warning++;
    }
    return { expired, critical, warning };
  }, [records]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return records.filter((r) => {
      if (severityFilter !== 'all' && r.severity !== severityFilter) return false;
      if (!q) return true;
      return (
        (r.credential.clinicianName?.toLowerCase().includes(q) ?? false) ||
        r.credential.licenseNumber.toLowerCase().includes(q) ||
        r.credential.clinicianAddress.toLowerCase().includes(q) ||
        (r.credential.metadata?.jurisdiction?.toLowerCase().includes(q) ?? false)
      );
    });
  }, [records, severityFilter, search]);

  return (
    <section
      aria-label="Expiring clinician medical licenses"
      className="rounded-[14px] overflow-hidden"
      style={{ background: 'var(--bg-card)', border: '1px solid rgba(255,255,255,0.07)' }}
    >
      {/* ── Header & Cron Controls ───────────────────────────────── */}
      <div
        className="px-5 py-4 flex flex-col md:flex-row md:items-center justify-between gap-3"
        style={{ borderBottom: '1px solid rgba(255,255,255,0.06)' }}
      >
        <div>
          <div className="flex items-center gap-2">
            <ShieldAlert className="w-4 h-4" style={{ color: '#EAB308' }} />
            <h2 className="text-sm font-semibold text-text-1">
              Expiring Medical Licenses (&lt; {thresholdDays} Days)
            </h2>
          </div>
          <p className="text-xs text-text-3 mt-0.5">
            Automated credential registry verification ·{' '}
            {lastRunAt
              ? `Last checked ${new Date(lastRunAt * 1000).toLocaleTimeString([], {
                  hour: '2-digit',
                  minute: '2-digit',
                })}`
              : 'Pending first scan'}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            role="switch"
            aria-label="Automated renewal verification cron"
            aria-checked={cronActive}
            onClick={handleToggleCron}
            className="text-2xs font-medium px-2.5 py-1.5 rounded-[8px] inline-flex items-center gap-1.5"
            style={{
              background: cronActive ? 'rgba(0,200,150,0.12)' : 'var(--bg-inset)',
              color: cronActive ? '#00C896' : 'var(--text-3)',
              border: cronActive
                ? '1px solid rgba(0,200,150,0.25)'
                : '1px solid rgba(255,255,255,0.08)',
            }}
          >
            <Clock className="w-3 h-3" />
            Cron: {cronActive ? 'Active' : 'Paused'}
          </button>

          <button
            type="button"
            disabled={loading}
            onClick={() => void handleRunNow()}
            className="btn-secondary rounded-[8px] text-xs py-1.5 px-3 inline-flex items-center gap-1.5 disabled:opacity-50"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            Run Verification Now
          </button>
        </div>
      </div>

      {/* ── Severity Summary & Filters ───────────────────────────── */}
      <div
        className="px-5 py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-3"
        style={{ borderBottom: '1px solid rgba(255,255,255,0.06)' }}
      >
        <div className="flex flex-wrap items-center gap-1.5">
          {(
            [
              { id: 'all', label: `All (${records.length})` },
              { id: 'expired', label: `Expired (${counts.expired})` },
              { id: 'critical', label: `Critical ≤7d (${counts.critical})` },
              { id: 'warning', label: `Warning <${thresholdDays}d (${counts.warning})` },
            ] as const
          ).map((f) => (
            <button
              key={f.id}
              type="button"
              onClick={() => setSeverityFilter(f.id)}
              className="text-2xs font-medium px-2.5 py-1 rounded-[7px] transition-colors"
              style={{
                background:
                  severityFilter === f.id ? 'rgba(0,200,150,0.14)' : 'var(--bg-inset)',
                color: severityFilter === f.id ? '#00C896' : 'var(--text-3)',
                border:
                  severityFilter === f.id
                    ? '1px solid rgba(0,200,150,0.25)'
                    : '1px solid rgba(255,255,255,0.06)',
              }}
            >
              {f.label}
            </button>
          ))}
        </div>

        <div className="relative">
          <Search className="w-3.5 h-3.5 text-text-3 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
          <input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Filter clinician or license…"
            aria-label="Filter expiring licenses"
            className="input text-xs py-1.5 pl-8 pr-3 w-56"
          />
        </div>
      </div>

      {/* ── Error State ──────────────────────────────────────────── */}
      {error && (
        <div
          role="alert"
          className="px-5 py-4 flex items-center gap-2.5 text-xs"
          style={{
            background: 'rgba(239,68,68,0.08)',
            color: '#FCA5A5',
          }}
        >
          <AlertTriangle className="w-4 h-4 shrink-0" />
          <span>{error}</span>
        </div>
      )}

      {/* ── Table Body ───────────────────────────────────────────── */}
      {!error && filtered.length === 0 ? (
        <div className="px-5 py-10 text-center space-y-1.5">
          <CheckCircle2 className="w-6 h-6 mx-auto" style={{ color: '#00C896' }} />
          <p className="text-sm font-medium text-text-1">
            {records.length === 0
              ? `No clinician licenses expiring within ${thresholdDays} days.`
              : 'No expiring licenses match your current filter.'}
          </p>
          <p className="text-xs text-text-3">
            Automated renewal checks run continuously against the credential registry.
          </p>
        </div>
      ) : (
        <table className="data-table w-full">
          <thead>
            <tr>
              <th>Clinician</th>
              <th className="hidden sm:table-cell">License</th>
              <th>Expiration</th>
              <th>Status Badge</th>
              <th className="hidden md:table-cell">Renewal Notice</th>
              <th className="text-right">Action</th>
            </tr>
          </thead>
          <tbody>
            {filtered.map((record) => {
              const key = recordKey(record);
              const badge = SEVERITY_BADGE[record.severity];
              const notice = noticesByKey[key];
              const isSending = sendingKey === key;

              return (
                <tr key={key}>
                  <td>
                    <div>
                      <p className="text-xs font-medium text-text-1">
                        {record.credential.clinicianName || 'Registered Clinician'}
                      </p>
                      <p className="text-2xs font-mono text-text-3">
                        {record.credential.clinicianAddress.slice(0, 6)}…
                        {record.credential.clinicianAddress.slice(-4)} ·{' '}
                        {record.credential.credentialType}
                      </p>
                    </div>
                  </td>

                  <td className="hidden sm:table-cell">
                    <p className="text-xs font-mono text-text-1">
                      {record.credential.licenseNumber}
                    </p>
                    <p className="text-2xs text-text-3">
                      {record.credential.metadata?.jurisdiction || record.credential.issuer}
                    </p>
                  </td>

                  <td>
                    <p className="text-xs font-medium text-text-1">
                      {record.expiresAtIso.slice(0, 10)}
                    </p>
                    <p className="text-2xs text-text-3">{formatCountdown(record)}</p>
                  </td>

                  <td>
                    <span className={badge.className}>{badge.label}</span>
                  </td>

                  <td className="hidden md:table-cell">
                    {notice ? (
                      notice.status === 'sent' ? (
                        <div className="flex items-center gap-1.5 text-2xs text-emerald-400">
                          {notice.channels.includes('email') && <Mail className="w-3 h-3" />}
                          <Bell className="w-3 h-3" />
                          <span>
                            {notice.channels.includes('email')
                              ? 'Email + In-App sent'
                              : 'In-App sent'}
                          </span>
                        </div>
                      ) : (
                        <span className="text-2xs text-red-400">
                          Failed: {notice.error || 'Delivery error'}
                        </span>
                      )
                    ) : (
                      <span className="text-2xs text-text-3">Queued</span>
                    )}
                  </td>

                  <td className="text-right">
                    <button
                      type="button"
                      disabled={isSending}
                      onClick={() => void handleSendManualNotice(record)}
                      className="btn-secondary rounded-[7px] text-2xs py-1 px-2.5 inline-flex items-center gap-1 disabled:opacity-50"
                    >
                      <Mail className="w-3 h-3" />
                      {isSending ? 'Sending…' : notice ? 'Resend Notice' : 'Send Notice'}
                    </button>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
    </section>
  );
}
