import { formatInTimezone } from '@/lib/calendarLinks';

describe('timezone formatting', () => {
  const instant = '2026-01-15T15:00:00.000Z';

  it.each([
    ['UTC', '15:00'],
    ['America/New_York', '10:00'],
    ['Europe/Paris', '16:00'],
  ])('formats %s in its local time', (timeZone, expected) => {
    expect(
      formatInTimezone(instant, timeZone, {
        hour: '2-digit',
        minute: '2-digit',
        hour12: false,
      }),
    ).toBe(expected);
  });
});
