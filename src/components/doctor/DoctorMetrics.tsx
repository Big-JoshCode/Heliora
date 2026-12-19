'use client';

import { CheckCircle2, Clock, Star, Users, Wallet } from 'lucide-react';
import { EventType, type ContractEvent } from '@/lib/contractEventListener';

export interface DoctorMetricsData {
  patientsSeen: number;
  averageCallDurationMinutes: number;
  earningsXlm: number;
  rating: number;
  consultationsCompleted: number[];
}

interface Props {
  metrics: DoctorMetricsData;
  completionEvents?: ContractEvent[];
}

export function isVerifiedCompletionEvent(event: ContractEvent): boolean {
  return event.type === EventType.ConsultationCompleted && event.transactionHash.trim().length > 0;
}

export default function DoctorMetrics({ metrics, completionEvents = [] }: Props) {
  const verifiedEvents = completionEvents.filter(isVerifiedCompletionEvent);
  const cards = [
    { label: 'Patients Seen', value: metrics.patientsSeen.toString(), icon: Users },
    {
      label: 'Average Call Duration',
      value: `${metrics.averageCallDurationMinutes} min`,
      icon: Clock,
    },
    { label: 'Earnings', value: `${metrics.earningsXlm} XLM`, icon: Wallet },
    { label: 'Rating', value: `${metrics.rating.toFixed(1)} / 5`, icon: Star },
  ];
  const max = Math.max(...metrics.consultationsCompleted, 1);

  return (
    <section aria-label="Doctor metrics" className="space-y-5">
      <div className="grid grid-cols-2 xl:grid-cols-4 gap-4">
        {cards.map(({ label, value, icon: Icon }) => (
          <article
            key={label}
            className="rounded-[14px] p-5"
            style={{ background: 'var(--bg-card)', border: '1px solid rgba(255,255,255,0.07)' }}
          >
            <Icon className="h-4 w-4 text-green" aria-hidden="true" />
            <p className="mt-4 text-2xl font-bold text-text-1">{value}</p>
            <p className="mt-1 text-xs text-text-3">{label}</p>
          </article>
        ))}
      </div>

      <div
        className="rounded-[14px] p-5"
        style={{ background: 'var(--bg-card)', border: '1px solid rgba(255,255,255,0.07)' }}
      >
        <div className="flex items-center justify-between gap-3">
          <div>
            <h2 className="text-sm font-semibold text-text-1">Consultations Completed</h2>
            <p className="text-xs text-text-3">Last 7 days</p>
          </div>
          <span className="inline-flex items-center gap-1 text-2xs text-green">
            <CheckCircle2 className="h-3.5 w-3.5" />
            {verifiedEvents.length} verified on-chain
          </span>
        </div>
        <div
          className="mt-5 flex h-32 items-end gap-3"
          aria-label="Completed consultations bar chart"
        >
          {metrics.consultationsCompleted.map((count, index) => (
            <div key={index} className="flex flex-1 flex-col items-center gap-2">
              <span className="text-2xs text-text-3">{count}</span>
              <div
                className="w-full rounded-t bg-green"
                style={{ height: `${Math.max(8, (count / max) * 96)}px` }}
                aria-label={`Day ${index + 1}: ${count} consultations`}
              />
              <span className="text-2xs text-text-3">D{index + 1}</span>
            </div>
          ))}
        </div>
      </div>
    </section>
  );
}
