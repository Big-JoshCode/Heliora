'use client';

import { useMemo, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  BedDouble,
  HeartPulse,
  Minus,
  Plus,
  Siren,
} from 'lucide-react';

export const ICU_CRITICAL_THRESHOLD = 90;
export const WARNING_OCCUPANCY_THRESHOLD = 75;

export type WardUnitId = 'icu' | 'general_ward' | 'emergency_bay';
export type OccupancySeverity = 'normal' | 'warning' | 'critical';

export interface WardCapacityInput {
  id: WardUnitId;
  label: string;
  occupiedBeds: number;
  totalBeds: number;
}

export interface WardCapacityMetrics extends WardCapacityInput {
  availableBeds: number;
  occupancyPercent: number;
  severity: OccupancySeverity;
  isCriticalAlert: boolean;
}

export interface HospitalCapacitySummary {
  units: WardCapacityMetrics[];
  totalOccupied: number;
  totalCapacity: number;
  totalAvailable: number;
  overallOccupancyPercent: number;
  icuOccupancyPercent: number;
  icuAlertActive: boolean;
}

export const DEFAULT_WARD_UNITS: ReadonlyArray<WardCapacityInput> = [
  { id: 'icu', label: 'ICU', occupiedBeds: 17, totalBeds: 20 },
  { id: 'general_ward', label: 'General Ward', occupiedBeds: 72, totalBeds: 100 },
  { id: 'emergency_bay', label: 'Emergency Bay', occupiedBeds: 21, totalBeds: 25 },
];

/**
 * Calculates bed occupancy percentage rounded to 1 decimal place.
 * Clamps occupied beds within `[0, totalBeds]` and returns `0` when `totalBeds <= 0`.
 *
 * Time: O(1). Space: O(1).
 */
export function calculateOccupancyPercent(occupiedBeds: number, totalBeds: number): number {
  if (!Number.isFinite(totalBeds) || totalBeds <= 0) return 0;
  const safeOccupied = Number.isFinite(occupiedBeds)
    ? Math.max(0, Math.min(occupiedBeds, totalBeds))
    : 0;
  return Math.round((safeOccupied / totalBeds) * 1000) / 10;
}

/**
 * Classifies occupancy severity:
 * - `> 90%`  -> `critical`
 * - `>= 75%` -> `warning`
 * - `< 75%`  -> `normal`
 *
 * Time: O(1). Space: O(1).
 */
export function classifyOccupancySeverity(occupancyPercent: number): OccupancySeverity {
  if (occupancyPercent > ICU_CRITICAL_THRESHOLD) return 'critical';
  if (occupancyPercent >= WARNING_OCCUPANCY_THRESHOLD) return 'warning';
  return 'normal';
}

/**
 * Returns `true` strictly when ICU occupancy exceeds 90%.
 *
 * Time: O(1). Space: O(1).
 */
export function shouldTriggerIcuAlert(icuOccupied: number, icuTotal: number): boolean {
  return calculateOccupancyPercent(icuOccupied, icuTotal) > ICU_CRITICAL_THRESHOLD;
}

/**
 * Computes per-unit and hospital-wide bed capacity metrics in a single linear pass.
 *
 * Time: O(U) where U is the number of ward units (U = 3 -> O(1) in practice).
 * Space: O(U).
 */
export function calculateHospitalCapacitySummary(
  units: readonly WardCapacityInput[],
): HospitalCapacitySummary {
  let totalOccupied = 0;
  let totalCapacity = 0;
  let icuOccupancyPercent = 0;
  let icuAlertActive = false;

  const computedUnits: WardCapacityMetrics[] = units.map((unit) => {
    const safeTotal = Number.isFinite(unit.totalBeds) ? Math.max(0, Math.floor(unit.totalBeds)) : 0;
    const safeOccupied = Number.isFinite(unit.occupiedBeds)
      ? Math.max(0, Math.min(Math.floor(unit.occupiedBeds), safeTotal))
      : 0;
    const availableBeds = safeTotal - safeOccupied;
    const occupancyPercent = calculateOccupancyPercent(safeOccupied, safeTotal);
    const severity = classifyOccupancySeverity(occupancyPercent);
    const isCriticalAlert = unit.id === 'icu' && occupancyPercent > ICU_CRITICAL_THRESHOLD;

    totalOccupied += safeOccupied;
    totalCapacity += safeTotal;

    if (unit.id === 'icu') {
      icuOccupancyPercent = occupancyPercent;
      icuAlertActive = isCriticalAlert;
    }

    return {
      id: unit.id,
      label: unit.label,
      occupiedBeds: safeOccupied,
      totalBeds: safeTotal,
      availableBeds,
      occupancyPercent,
      severity,
      isCriticalAlert,
    };
  });

  return {
    units: computedUnits,
    totalOccupied,
    totalCapacity,
    totalAvailable: totalCapacity - totalOccupied,
    overallOccupancyPercent: calculateOccupancyPercent(totalOccupied, totalCapacity),
    icuOccupancyPercent,
    icuAlertActive,
  };
}

const SEVERITY_COLORS: Record<OccupancySeverity, string> = {
  normal: '#00C896',
  warning: '#EAB308',
  critical: '#F87171',
};

const UNIT_ICONS: Record<WardUnitId, typeof HeartPulse> = {
  icu: HeartPulse,
  general_ward: BedDouble,
  emergency_bay: Activity,
};

function GaugeArc({
  percent,
  color,
  label,
}: {
  percent: number;
  color: string;
  label: string;
}) {
  const radius = 46;
  const circumference = Math.PI * radius; // semi-circle arc length
  const clamped = Math.max(0, Math.min(100, percent));
  const offset = circumference * (1 - clamped / 100);

  return (
    <div
      role="meter"
      aria-label={`${label} bed occupancy`}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={clamped}
      className="relative flex flex-col items-center justify-center pt-1"
    >
      <svg width="124" height="72" viewBox="0 0 124 72" className="overflow-visible">
        <path
          d="M 16 62 A 46 46 0 0 1 108 62"
          fill="none"
          stroke="rgba(255,255,255,0.08)"
          strokeWidth="10"
          strokeLinecap="round"
        />
        <path
          d="M 16 62 A 46 46 0 0 1 108 62"
          fill="none"
          stroke={color}
          strokeWidth="10"
          strokeLinecap="round"
          strokeDasharray={circumference}
          strokeDashoffset={offset}
          style={{ transition: 'stroke-dashoffset 250ms ease, stroke 250ms ease' }}
        />
      </svg>
      <span className="-mt-7 text-xl font-bold tracking-tight text-text-1">
        {clamped}%
      </span>
    </div>
  );
}

export interface BedOccupancyTrackerProps {
  initialUnits?: readonly WardCapacityInput[];
  initialDiversionActive?: boolean;
  onDiversionChange?: (active: boolean) => void;
  onCapacityChange?: (summary: HospitalCapacitySummary) => void;
}

/**
 * Hospital bed occupancy and emergency room capacity tracker (#324).
 *
 * Displays radial gauge cards for ICU, General Ward, and Emergency Bay,
 * provides an Ambulance Diversion status toggle, and raises an immediate
 * critical alert whenever ICU occupancy exceeds 90%.
 */
export default function BedOccupancyTracker({
  initialUnits = DEFAULT_WARD_UNITS,
  initialDiversionActive = false,
  onDiversionChange,
  onCapacityChange,
}: BedOccupancyTrackerProps) {
  const [units, setUnits] = useState<WardCapacityInput[]>(() =>
    initialUnits.map((u) => ({ ...u })),
  );
  const [diversionActive, setDiversionActive] = useState(initialDiversionActive);
  const [diversionUpdatedAt, setDiversionUpdatedAt] = useState<string | null>(null);

  const summary = useMemo(() => calculateHospitalCapacitySummary(units), [units]);

  function adjustOccupied(unitId: WardUnitId, delta: number) {
    setUnits((prev) => {
      const next = prev.map((u) => {
        if (u.id !== unitId) return u;
        const occupiedBeds = Math.max(0, Math.min(u.totalBeds, u.occupiedBeds + delta));
        return { ...u, occupiedBeds };
      });
      onCapacityChange?.(calculateHospitalCapacitySummary(next));
      return next;
    });
  }

  function toggleDiversion(forcedState?: boolean) {
    setDiversionActive((prev) => {
      const next = forcedState ?? !prev;
      setDiversionUpdatedAt(
        new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
      );
      onDiversionChange?.(next);
      return next;
    });
  }

  return (
    <section
      aria-label="Bed occupancy and emergency room capacity tracker"
      className="rounded-[14px] p-5 mb-6 space-y-4"
      style={{ background: 'var(--bg-card)', border: '1px solid rgba(255,255,255,0.07)' }}
    >
      {/* ── Header & Ambulance Diversion Toggle ──────────────────── */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div>
          <h2 className="text-sm font-semibold text-text-1">
            Bed Occupancy &amp; ER Capacity
          </h2>
          <p className="text-xs text-text-3 mt-0.5">
            {summary.totalOccupied} / {summary.totalCapacity} beds occupied (
            {summary.overallOccupancyPercent}%) · {summary.totalAvailable} available
          </p>
        </div>

        <div
          className="flex items-center gap-3 rounded-[10px] px-3.5 py-2"
          style={{
            background: diversionActive ? 'rgba(239,68,68,0.1)' : 'var(--bg-inset)',
            border: diversionActive
              ? '1px solid rgba(239,68,68,0.35)'
              : '1px solid rgba(255,255,255,0.08)',
          }}
        >
          <Siren
            className="w-4 h-4 shrink-0"
            style={{ color: diversionActive ? '#F87171' : '#00C896' }}
          />
          <div>
            <p className="text-xs font-semibold text-text-1">
              {diversionActive ? 'Ambulance Diversion ACTIVE' : 'Accepting Ambulances'}
            </p>
            <p className="text-2xs text-text-3">
              {diversionUpdatedAt
                ? `Updated at ${diversionUpdatedAt}`
                : 'EMS routing status'}
            </p>
          </div>
          <button
            type="button"
            role="switch"
            aria-label="Toggle ambulance diversion status"
            aria-checked={diversionActive}
            onClick={() => toggleDiversion()}
            className="relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors ml-1"
            style={{
              background: diversionActive ? '#EF4444' : 'rgba(255,255,255,0.16)',
            }}
          >
            <span
              className="inline-block h-3.5 w-3.5 rounded-full bg-white transition-transform"
              style={{
                transform: diversionActive ? 'translateX(18px)' : 'translateX(3px)',
              }}
            />
          </button>
        </div>
      </div>

      {/* ── ICU > 90% Critical Capacity Alert ────────────────────── */}
      {summary.icuAlertActive && (
        <div
          role="alert"
          className="rounded-[12px] px-4 py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-3"
          style={{
            background: 'rgba(239,68,68,0.12)',
            border: '1px solid rgba(239,68,68,0.35)',
          }}
        >
          <div className="flex items-start sm:items-center gap-2.5">
            <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5 sm:mt-0" style={{ color: '#F87171' }} />
            <div>
              <p className="text-xs font-semibold text-text-1">
                Critical ICU Capacity Alert: {summary.icuOccupancyPercent}% occupied (exceeds{' '}
                {ICU_CRITICAL_THRESHOLD}% threshold)
              </p>
              <p className="text-2xs text-text-2 mt-0.5">
                Immediate escalation recommended. Review pending discharges or enable EMS ambulance
                diversion.
              </p>
            </div>
          </div>
          {!diversionActive && (
            <button
              type="button"
              onClick={() => toggleDiversion(true)}
              className="text-2xs font-semibold px-3 py-1.5 rounded-[8px] shrink-0"
              style={{
                background: '#EF4444',
                color: '#FFFFFF',
              }}
            >
              Activate Diversion
            </button>
          )}
        </div>
      )}

      {/* ── Gauge Cards: ICU, General Ward, Emergency Bay ────────── */}
      <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
        {summary.units.map((unit) => {
          const Icon = UNIT_ICONS[unit.id];
          const color = SEVERITY_COLORS[unit.severity];
          const badgeClass =
            unit.severity === 'critical'
              ? 'badge-red'
              : unit.severity === 'warning'
                ? 'badge-yellow'
                : 'badge-green';
          const badgeLabel =
            unit.severity === 'critical'
              ? 'Critical'
              : unit.severity === 'warning'
                ? 'High Load'
                : 'Normal';

          return (
            <div
              key={unit.id}
              data-testid={`ward-card-${unit.id}`}
              className="rounded-[12px] p-4 flex flex-col justify-between gap-3"
              style={{
                background: 'var(--bg-inset)',
                border: unit.isCriticalAlert
                  ? '1px solid rgba(239,68,68,0.45)'
                  : '1px solid rgba(255,255,255,0.06)',
              }}
            >
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-2">
                  <div
                    className="w-7 h-7 rounded-[8px] flex items-center justify-center"
                    style={{
                      background: `${color}1A`,
                      border: `1px solid ${color}33`,
                    }}
                  >
                    <Icon className="w-3.5 h-3.5" style={{ color }} />
                  </div>
                  <h3 className="text-xs font-semibold text-text-1">{unit.label}</h3>
                </div>
                <span className={badgeClass}>{badgeLabel}</span>
              </div>

              <GaugeArc percent={unit.occupancyPercent} color={color} label={unit.label} />

              <div className="flex items-center justify-between pt-1">
                <div className="text-2xs text-text-3">
                  <span className="font-semibold text-text-1">
                    {unit.occupiedBeds} / {unit.totalBeds}
                  </span>{' '}
                  beds · {unit.availableBeds} free
                </div>
                <div className="flex items-center gap-1">
                  <button
                    type="button"
                    aria-label={`Discharge bed in ${unit.label}`}
                    disabled={unit.occupiedBeds <= 0}
                    onClick={() => adjustOccupied(unit.id, -1)}
                    className="btn-icon w-6 h-6 rounded-md disabled:opacity-40"
                  >
                    <Minus className="w-3 h-3" />
                  </button>
                  <button
                    type="button"
                    aria-label={`Admit bed in ${unit.label}`}
                    disabled={unit.occupiedBeds >= unit.totalBeds}
                    onClick={() => adjustOccupied(unit.id, 1)}
                    className="btn-icon w-6 h-6 rounded-md disabled:opacity-40"
                  >
                    <Plus className="w-3 h-3" />
                  </button>
                </div>
              </div>
            </div>
          );
        })}
      </div>
    </section>
  );
}
