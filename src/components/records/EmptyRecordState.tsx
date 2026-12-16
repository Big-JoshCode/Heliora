'use client';

import React from 'react';
import Link from 'next/link';
import {
  ArrowRight,
  Calendar,
  Database,
  Plus,
  ShieldCheck,
  UploadCloud,
} from 'lucide-react';

export interface EmptyRecordStateProps {
  onBookAppointment?: (() => void) | undefined;
  onUploadRecords?: (() => void) | undefined;
  onConnectEhr?: (() => void) | undefined;
  onAddRecord?: (() => void) | undefined;
  onManageAccess?: (() => void) | undefined;
  showActions?: boolean | undefined;
}

interface OnboardingCard {
  id: 'book-appointment' | 'upload-records' | 'connect-ehr';
  title: string;
  description: string;
  ctaLabel: string;
  href: string;
  icon: typeof Calendar;
  onClick?: (() => void) | undefined;
}

/** Theme-aware SVG illustration adapting to light and dark surfaces via currentColor and CSS tokens. */
function EmptyLedgerIllustration() {
  return (
    <svg
      role="img"
      aria-label="Encrypted medical ledger illustration"
      viewBox="0 0 180 120"
      className="mx-auto mb-5 h-28 w-44 text-slate-800 dark:text-slate-100"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
    >
      {/* Subtle backdrop halo */}
      <circle
        cx="90"
        cy="60"
        r="48"
        className="fill-emerald-500/10 dark:fill-[#00C896]/10"
      />
      {/* Back document card */}
      <rect
        x="40"
        y="24"
        width="76"
        height="72"
        rx="10"
        className="fill-slate-100 stroke-slate-300 dark:fill-[#1A201E] dark:stroke-white/15"
        strokeWidth="1.5"
      />
      {/* Front clinical chart card */}
      <rect
        x="56"
        y="16"
        width="82"
        height="84"
        rx="12"
        className="fill-white stroke-slate-300 dark:fill-[#161B19] dark:stroke-white/20"
        strokeWidth="1.5"
      />
      {/* Chart pulse line */}
      <path
        d="M70 50H82L88 38L96 62L103 46L108 50H124"
        className="stroke-emerald-600 dark:stroke-[#00C896]"
        strokeWidth="2.2"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      {/* Placeholder clinical text lines */}
      <rect
        x="70"
        y="72"
        width="44"
        height="5"
        rx="2.5"
        className="fill-slate-300 dark:fill-white/20"
      />
      <rect
        x="70"
        y="82"
        width="30"
        height="5"
        rx="2.5"
        className="fill-slate-200 dark:fill-white/10"
      />
      {/* Verified shield badge */}
      <circle
        cx="134"
        cy="86"
        r="16"
        className="fill-emerald-600 dark:fill-[#00C896]"
      />
      <path
        d="M127.5 86.5L132 91L141 81.5"
        className="stroke-white dark:stroke-[#030D09]"
        strokeWidth="2.4"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

export function EmptyRecordState({
  onBookAppointment,
  onUploadRecords,
  onConnectEhr,
  onAddRecord,
  onManageAccess,
  showActions = true,
}: EmptyRecordStateProps) {
  const uploadHandler = onUploadRecords ?? onAddRecord;

  const cards: OnboardingCard[] = [
    {
      id: 'book-appointment',
      title: 'Book Appointment',
      description:
        'Schedule an in-person or telemedicine consultation so your provider can issue signed records directly to your ledger.',
      ctaLabel: 'Schedule visit',
      href: '/dashboard/patient/appointments',
      icon: Calendar,
      onClick: onBookAppointment,
    },
    {
      id: 'upload-records',
      title: 'Upload Records',
      description:
        'Add existing PDFs, lab reports, or DICOM scans. Files are sanitized and encrypted on your device before storage.',
      ctaLabel: 'Upload files',
      href: '/dashboard/patient/records?action=upload',
      icon: UploadCloud,
      onClick: uploadHandler,
    },
    {
      id: 'connect-ehr',
      title: 'Connect EHR',
      description:
        'Import your longitudinal health history from external clinics and hospital portals using HL7 FHIR interoperability.',
      ctaLabel: 'Import history',
      href: '/dashboard/patient/records?action=ehr',
      icon: Database,
      onClick: onConnectEhr,
    },
  ];

  return (
    <section
      aria-label="Empty medical records onboarding"
      className="rounded-[14px] border border-slate-200 bg-white p-8 text-center text-slate-900 dark:border-white/10 dark:bg-[var(--bg-card)] dark:text-text-1 sm:p-10"
    >
      {/* Theme-aware SVG Illustration */}
      <EmptyLedgerIllustration />

      {/* Main Message */}
      <h3 className="mb-2 text-lg font-semibold text-slate-900 dark:text-text-1">
        No Medical Records Yet
      </h3>
      <p className="mx-auto mb-8 max-w-md text-xs leading-relaxed text-slate-600 dark:text-text-2">
        Your Stellar-secured medical ledger is ready. Choose one of the steps below to start
        building your encrypted, verifiable health timeline.
      </p>

      {/* 3 Actionable Onboarding Cards */}
      <div
        role="list"
        aria-label="Getting started actions"
        className="mx-auto mb-8 grid max-w-3xl grid-cols-1 gap-4 text-left md:grid-cols-3"
      >
        {cards.map((card) => {
          const Icon = card.icon;
          const cardClasses =
            'group flex h-full flex-col justify-between rounded-xl border border-slate-200 bg-slate-50 p-4 text-left transition-colors hover:border-emerald-500/50 hover:bg-slate-100 focus:outline-none focus-visible:ring-2 focus-visible:ring-emerald-600 dark:border-white/10 dark:bg-[var(--bg-inset)] dark:hover:border-[#00C896]/50 dark:hover:bg-[var(--bg-hover)] dark:focus-visible:ring-[#00C896]';

          const inner = (
            <>
              <div>
                <div className="mb-3 flex items-center gap-2.5">
                  <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-emerald-600/10 text-emerald-700 dark:bg-[#00C896]/15 dark:text-[#00C896]">
                    <Icon className="h-4 w-4" aria-hidden="true" />
                  </span>
                  <h4 className="text-xs font-semibold text-slate-900 dark:text-text-1">
                    {card.title}
                  </h4>
                </div>
                <p className="text-2xs leading-relaxed text-slate-600 dark:text-text-2">
                  {card.description}
                </p>
              </div>
              <span className="mt-4 inline-flex items-center gap-1 text-2xs font-semibold text-emerald-700 group-hover:underline dark:text-[#00C896]">
                {card.ctaLabel}
                <ArrowRight className="h-3 w-3" aria-hidden="true" />
              </span>
            </>
          );

          return (
            <div key={card.id} role="listitem" className="h-full">
              {card.onClick ? (
                <button
                  type="button"
                  onClick={card.onClick}
                  className={`${cardClasses} w-full`}
                >
                  {inner}
                </button>
              ) : (
                <Link href={card.href} className={cardClasses}>
                  {inner}
                </Link>
              )}
            </div>
          );
        })}
      </div>

      {/* Secondary Action Buttons */}
      {showActions && (onAddRecord || onManageAccess) && (
        <div className="flex flex-wrap items-center justify-center gap-3">
          {onAddRecord && (
            <button
              type="button"
              onClick={onAddRecord}
              className="btn-primary flex items-center gap-2 rounded-[9px] px-4 py-2.5 text-xs"
            >
              <Plus className="h-3.5 w-3.5" aria-hidden="true" />
              Add Record
            </button>
          )}
          {onManageAccess && (
            <button
              type="button"
              onClick={onManageAccess}
              className="btn-secondary flex items-center gap-2 rounded-[9px] px-4 py-2.5 text-xs"
            >
              <ShieldCheck className="h-3.5 w-3.5" aria-hidden="true" />
              Manage Access Grants
            </button>
          )}
        </div>
      )}
    </section>
  );
}

export default EmptyRecordState;
