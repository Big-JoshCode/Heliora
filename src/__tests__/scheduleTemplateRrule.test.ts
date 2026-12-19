import { buildWeeklyRRule, expandRecurringDates } from '@/lib/rrule';
import { generateSlots } from '@/lib/scheduleTemplates';
import type { ScheduleTemplate } from '@/types';

describe('schedule cadence rules', () => {
  it('serializes selected weekdays using RFC 5545 BYDAY', () => {
    expect(buildWeeklyRRule([0, 2, 4], 2, 8)).toBe('RRULE:FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,WE,FR;COUNT=8');
  });

  it('keeps the local wall-clock time across weekly calendar dates', () => {
    const start = new Date(2026, 2, 1, 9, 30);
    const expanded = expandRecurringDates(start.toISOString(), 1, 10).map((value) => new Date(value));
    expect(expanded).toHaveLength(10);
    for (const date of expanded) {
      expect(date.getHours()).toBe(9);
      expect(date.getMinutes()).toBe(30);
    }
  });

  it('omits holiday dates in generated schedule previews', () => {
    const from = new Date(2026, 0, 5, 0, 0);
    const template: ScheduleTemplate = { id: 'weekly', name: 'Weekly', slotMinutes: 60, blocks: [{ id: 'mon', day: 0, startMinute: 540, endMinute: 600 }] };
    const holiday = new Date(2026, 0, 12);
    const slots = generateSlots({ template, overrides: [{ date: `${holiday.getFullYear()}-01-12`, kind: 'holiday', label: 'Holiday' }], from, days: 15, doctorId: 'doctor', notBefore: new Date(2025, 0, 1) });
    expect(slots).toHaveLength(2);
    expect(slots.map((slot) => new Date(slot.datetime).getDate())).not.toContain(12);
  });
});
