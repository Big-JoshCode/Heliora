'use client';

import React, { useMemo, useRef, useState } from 'react';
import {
  Calendar,
  CheckCircle2,
  Clock,
  FlaskConical,
  Pill,
  Stethoscope,
} from 'lucide-react';

export type TimelineCategory = 'Consultations' | 'Labs' | 'Prescriptions';

export interface MedicalTimelineEvent {
  id: string;
  title: string;
  provider: string;
  date: string;
  category: TimelineCategory;
  summary?: string | undefined;
  status?: 'verified' | 'pending' | undefined;
}

export interface MedicalTimelineProps {
  events: MedicalTimelineEvent[];
  onSelectEvent?: ((event: MedicalTimelineEvent) => void) | undefined;
  initialCategory?: TimelineCategory | 'All' | undefined;
}

export const TIMELINE_CATEGORIES: ReadonlyArray<'All' | TimelineCategory> = [
  'All',
  'Consultations',
  'Labs',
  'Prescriptions',
];

const CATEGORY_META: Record<
  TimelineCategory,
  { icon: typeof Stethoscope; accent: string; badgeBg: string; label: string }
> = {
  Consultations: {
    icon: Stethoscope,
    accent: '#00C896',
    badgeBg: 'rgba(0, 200, 150, 0.12)',
    label: 'Consultation',
  },
  Labs: {
    icon: FlaskConical,
    accent: '#38BDF8',
    badgeBg: 'rgba(56, 189, 248, 0.12)',
    label: 'Lab Result',
  },
  Prescriptions: {
    icon: Pill,
    accent: '#A78BFA',
    badgeBg: 'rgba(167, 139, 250, 0.12)',
    label: 'Prescription',
  },
};

/** Infers a timeline category from a medical record's classification, diagnosis, or prescription. */
export function inferTimelineCategory(record: {
  type?: string | undefined;
  diagnosis?: string | undefined;
  classification?: string | undefined;
  prescription?: string | undefined;
}): TimelineCategory {
  const haystack = `${record.classification ?? ''} ${record.type ?? ''} ${record.diagnosis ?? ''}`.toLowerCase();
  if (/(prescription|rx|medication|refill|pharmacy)/.test(haystack) || Boolean(record.prescription)) {
    return 'Prescriptions';
  }
  if (/(lab|blood|panel|test|mri|scan|x-ray|imaging|biopsy|pathology|radiology)/.test(haystack)) {
    return 'Labs';
  }
  return 'Consultations';
}

function parseUtcDate(value: string): Date {
  // Normalize date-only strings to UTC midnight so formatting is timezone-deterministic.
  const trimmed = value.trim();
  const isoDateOnly = /^\d{4}-\d{2}-\d{2}$/.test(trimmed) ? `${trimmed}T00:00:00Z` : trimmed;
  const parsed = new Date(isoDateOnly);
  return Number.isNaN(parsed.getTime()) ? new Date(0) : parsed;
}

function formatMonthYear(date: Date): { key: string; label: string } {
  const year = date.getUTCFullYear();
  const month = String(date.getUTCMonth() + 1).padStart(2, '0');
  const label = new Intl.DateTimeFormat('en-US', {
    month: 'long',
    year: 'numeric',
    timeZone: 'UTC',
  }).format(date);
  return { key: `${year}-${month}`, label };
}

function formatShortDate(date: Date): string {
  return new Intl.DateTimeFormat('en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    timeZone: 'UTC',
  }).format(date);
}

export interface TimelineMonthGroup {
  key: string;
  label: string;
  events: MedicalTimelineEvent[];
}

export function groupEventsByMonthYear(events: MedicalTimelineEvent[]): TimelineMonthGroup[] {
  const sorted = [...events].sort(
    (a, b) => parseUtcDate(b.date).getTime() - parseUtcDate(a.date).getTime(),
  );
  const groups = new Map<string, TimelineMonthGroup>();

  for (const event of sorted) {
    const dt = parseUtcDate(event.date);
    const { key, label } = formatMonthYear(dt);
    const existing = groups.get(key);
    if (existing) {
      existing.events.push(event);
    } else {
      groups.set(key, { key, label, events: [event] });
    }
  }

  return Array.from(groups.values());
}

export function MedicalTimeline({
  events,
  onSelectEvent,
  initialCategory = 'All',
}: MedicalTimelineProps) {
  const [activeCategory, setActiveCategory] = useState<'All' | TimelineCategory>(initialCategory);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const itemRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const filterRefs = useRef<Array<HTMLButtonElement | null>>([]);

  const counts = useMemo(() => {
    const tally: Record<'All' | TimelineCategory, number> = {
      All: events.length,
      Consultations: 0,
      Labs: 0,
      Prescriptions: 0,
    };
    for (const ev of events) {
      tally[ev.category] += 1;
    }
    return tally;
  }, [events]);

  const filteredEvents = useMemo(() => {
    if (activeCategory === 'All') return events;
    return events.filter((ev) => ev.category === activeCategory);
  }, [events, activeCategory]);

  const groups = useMemo(() => groupEventsByMonthYear(filteredEvents), [filteredEvents]);

  const flatOrderedEvents = useMemo(
    () => groups.flatMap((g) => g.events),
    [groups],
  );

  function handleSelect(event: MedicalTimelineEvent) {
    setSelectedId((prev) => (prev === event.id ? null : event.id));
    onSelectEvent?.(event);
  }

  function handleFilterKeyDown(e: React.KeyboardEvent<HTMLButtonElement>, index: number) {
    if (e.key === 'ArrowRight') {
      e.preventDefault();
      const next = (index + 1) % TIMELINE_CATEGORIES.length;
      filterRefs.current[next]?.focus();
    } else if (e.key === 'ArrowLeft') {
      e.preventDefault();
      const prev = (index - 1 + TIMELINE_CATEGORIES.length) % TIMELINE_CATEGORIES.length;
      filterRefs.current[prev]?.focus();
    } else if (e.key === 'Home') {
      e.preventDefault();
      filterRefs.current[0]?.focus();
    } else if (e.key === 'End') {
      e.preventDefault();
      filterRefs.current[TIMELINE_CATEGORIES.length - 1]?.focus();
    }
  }

  function handleItemKeyDown(e: React.KeyboardEvent<HTMLButtonElement>, flatIndex: number) {
    const total = flatOrderedEvents.length;
    if (total === 0) return;

    if (e.key === 'ArrowDown') {
      e.preventDefault();
      const next = Math.min(flatIndex + 1, total - 1);
      itemRefs.current[next]?.focus();
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      const prev = Math.max(flatIndex - 1, 0);
      itemRefs.current[prev]?.focus();
    } else if (e.key === 'Home') {
      e.preventDefault();
      itemRefs.current[0]?.focus();
    } else if (e.key === 'End') {
      e.preventDefault();
      itemRefs.current[total - 1]?.focus();
    }
  }

  let runningIndex = 0;

  return (
    <section
      aria-label="Medical Timeline"
      className="rounded-[14px] overflow-hidden"
      style={{ background: 'var(--bg-card)', border: '1px solid rgba(255,255,255,0.07)' }}
    >
      {/* Header & Category Filter Pills */}
      <div
        className="px-5 py-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3"
        style={{ borderBottom: '1px solid rgba(255,255,255,0.06)' }}
      >
        <div>
          <h2 className="text-sm font-semibold text-text-1">Medical Timeline</h2>
          <p className="text-xs text-text-3 mt-0.5" aria-live="polite">
            Showing {filteredEvents.length} of {events.length}{' '}
            {events.length === 1 ? 'record' : 'records'}
            {activeCategory !== 'All' ? ` in ${activeCategory}` : ''}
          </p>
        </div>

        <div
          role="group"
          aria-label="Filter timeline by category"
          className="flex flex-wrap items-center gap-1.5"
        >
          {TIMELINE_CATEGORIES.map((category, idx) => {
            const active = activeCategory === category;
            return (
              <button
                key={category}
                ref={(el) => {
                  filterRefs.current[idx] = el;
                }}
                type="button"
                aria-pressed={active}
                onClick={() => setActiveCategory(category)}
                onKeyDown={(e) => handleFilterKeyDown(e, idx)}
                className={`inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-xs font-medium transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-[#00C896] ${
                  active
                    ? 'bg-[#00C896] text-[#030D09]'
                    : 'bg-[var(--bg-inset)] text-text-2 hover:text-text-1'
                }`}
              >
                <span>{category}</span>
                <span
                  className={`rounded-full px-1.5 py-0.5 text-[10px] font-semibold ${
                    active ? 'bg-black/15 text-[#030D09]' : 'bg-white/5 text-text-3'
                  }`}
                >
                  {counts[category]}
                </span>
              </button>
            );
          })}
        </div>
      </div>

      {/* Timeline Body */}
      <div className="p-5">
        {groups.length === 0 ? (
          <div className="py-8 text-center" role="status">
            <p className="text-sm font-medium text-text-2">
              No {activeCategory === 'All' ? 'medical' : activeCategory.toLowerCase()} events found.
            </p>
            {activeCategory !== 'All' && (
              <button
                type="button"
                onClick={() => setActiveCategory('All')}
                className="mt-3 text-xs font-medium underline underline-offset-4"
                style={{ color: '#00C896' }}
              >
                Show all categories
              </button>
            )}
          </div>
        ) : (
          <div className="space-y-6">
            {groups.map((group) => {
              const headingId = `timeline-group-${group.key}`;
              return (
                <div key={group.key} role="group" aria-labelledby={headingId}>
                  <div className="flex items-center gap-2 mb-3">
                    <Calendar className="w-3.5 h-3.5 text-text-3" aria-hidden="true" />
                    <h3
                      id={headingId}
                      className="text-xs font-semibold uppercase tracking-wider text-text-2"
                    >
                      {group.label}
                    </h3>
                    <span className="text-2xs text-text-3">({group.events.length})</span>
                  </div>

                  <ol
                    role="list"
                    aria-label={`${group.label} events`}
                    className="relative border-l border-white/10 ml-2 pl-5 space-y-3"
                  >
                    {group.events.map((event) => {
                      const flatIdx = runningIndex;
                      runningIndex += 1;
                      const meta = CATEGORY_META[event.category];
                      const Icon = meta.icon;
                      const expanded = selectedId === event.id;
                      const formattedDate = formatShortDate(parseUtcDate(event.date));

                      return (
                        <li key={event.id} role="listitem" className="relative">
                          <span
                            aria-hidden="true"
                            className="absolute -left-[25px] top-3.5 w-2.5 h-2.5 rounded-full ring-4 ring-[var(--bg-card)]"
                            style={{ backgroundColor: meta.accent }}
                          />
                          <button
                            ref={(el) => {
                              itemRefs.current[flatIdx] = el;
                            }}
                            type="button"
                            aria-expanded={expanded}
                            aria-label={`${event.title}, ${meta.label} with ${event.provider} on ${formattedDate}`}
                            onClick={() => handleSelect(event)}
                            onKeyDown={(e) => handleItemKeyDown(e, flatIdx)}
                            className="w-full text-left rounded-[10px] p-3.5 transition-colors hover:bg-[var(--bg-hover)] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#00C896]"
                            style={{
                              background: 'var(--bg-inset)',
                              border: expanded
                                ? `1px solid ${meta.accent}`
                                : '1px solid rgba(255,255,255,0.06)',
                            }}
                          >
                            <div className="flex items-start justify-between gap-3">
                              <div className="flex items-start gap-3 min-w-0">
                                <div
                                  className="w-8 h-8 rounded-lg flex items-center justify-center shrink-0 mt-0.5"
                                  style={{ background: meta.badgeBg }}
                                >
                                  <Icon
                                    className="w-4 h-4"
                                    style={{ color: meta.accent }}
                                    aria-hidden="true"
                                  />
                                </div>
                                <div className="min-w-0">
                                  <p className="text-xs font-semibold text-text-1 truncate">
                                    {event.title}
                                  </p>
                                  <p className="text-2xs text-text-2 mt-0.5">{event.provider}</p>
                                </div>
                              </div>

                              <div className="flex flex-col items-end gap-1 shrink-0">
                                <time
                                  dateTime={event.date}
                                  className="text-2xs font-medium text-text-2 whitespace-nowrap"
                                >
                                  {formattedDate}
                                </time>
                                <div className="flex items-center gap-1.5">
                                  <span
                                    className="inline-flex items-center rounded-full px-2 py-0.5 text-[10px] font-medium"
                                    style={{ background: meta.badgeBg, color: meta.accent }}
                                  >
                                    {event.category}
                                  </span>
                                  {event.status === 'verified' && (
                                    <CheckCircle2
                                      className="w-3 h-3 text-[#00C896]"
                                      aria-label="Verified on-chain"
                                    />
                                  )}
                                  {event.status === 'pending' && (
                                    <Clock
                                      className="w-3 h-3 text-amber-400"
                                      aria-label="Pending verification"
                                    />
                                  )}
                                </div>
                              </div>
                            </div>

                            {expanded && event.summary && (
                              <p className="mt-2.5 pt-2.5 border-t border-white/10 text-xs text-text-2 leading-relaxed">
                                {event.summary}
                              </p>
                            )}
                          </button>
                        </li>
                      );
                    })}
                  </ol>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </section>
  );
}

export default MedicalTimeline;
