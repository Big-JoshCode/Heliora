export type AppEventMap = {
  'appointment:booked': { appointmentId: string; doctorName: string; datetime: string };
};

export interface AppointmentReminderScheduleItem {
  id: string;
  appointmentId: string;
  doctorName: string;
  datetime: string;
  scheduledAt: number;
  hoursBefore: 24 | 1;
}

/** Returns future 24-hour and 1-hour reminders for a booked appointment. */
export function buildAppointmentReminderSchedule(
  appointment: AppEventMap['appointment:booked'],
  now = Date.now(),
): AppointmentReminderScheduleItem[] {
  const appointmentTime = Date.parse(appointment.datetime);
  if (!Number.isFinite(appointmentTime)) return [];

  return ([24, 1] as const)
    .map((hoursBefore) => ({
      id: `${appointment.appointmentId}:${hoursBefore}h`,
      appointmentId: appointment.appointmentId,
      doctorName: appointment.doctorName,
      datetime: appointment.datetime,
      scheduledAt: appointmentTime - hoursBefore * 60 * 60 * 1000,
      hoursBefore,
    }))
    .filter((reminder) => reminder.scheduledAt > now);
}

const bus = typeof window === 'undefined' ? null : new EventTarget();

export function emitAppEvent<K extends keyof AppEventMap>(type: K, detail: AppEventMap[K]) {
  bus?.dispatchEvent(new CustomEvent(type, { detail }));
}

export function onAppEvent<K extends keyof AppEventMap>(type: K, listener: (detail: AppEventMap[K]) => void) {
  if (!bus) return () => undefined;
  const handler = (event: Event) => listener((event as CustomEvent<AppEventMap[K]>).detail);
  bus.addEventListener(type, handler);
  return () => bus.removeEventListener(type, handler);
}
