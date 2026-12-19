'use client';

import { Bell, Settings2 } from 'lucide-react';
import { useNotifications } from '@/hooks/useNotifications';
import { useWalletStore } from '@/store/useWalletStore';
import { useToast } from '@/hooks/useToast';
import { type NotificationEvent } from '@/hooks/useNotifications';
import { onAppEvent } from '@/lib/appEvents';
import { useEffect, useState } from 'react';

export default function NotificationBell() {
  const { publicKey, role } = useWalletStore();
  const { toast } = useToast();
  const [showPreferences, setShowPreferences] = useState(false);

  useEffect(() => onAppEvent('appointment:booked', ({ doctorName }) => {
    toast(`Appointment with ${doctorName} confirmed`, 'success');
  }), [toast]);

  const handleNotification = (event: NotificationEvent) => {
    const typeToKind = {
      access_request: 'info',
      appointment_confirmed: 'success',
      record_shared: 'info',
      queue_position_update: 'info',
      doctor_ready: 'success',
    } as const;
    toast(event.message, typeToKind[event.type] ?? 'info');
  };

  const {
    unreadCount,
    clearUnread,
    appointmentRemindersEnabled,
    setAppointmentRemindersEnabled,
  } = useNotifications({
    address: publicKey,
    onNotification: handleNotification,
  });

  return (
    <div className="relative flex items-center gap-1">
      <button
        className="btn-icon rounded-[9px] relative"
        aria-label="Notifications"
        onClick={clearUnread}
      >
        <Bell className="w-4 h-4" />
        {unreadCount > 0 && (
          <span
            className="absolute -top-1 -right-1 min-w-[16px] h-4 flex items-center justify-center rounded-full text-[10px] font-bold text-white px-0.5"
            style={{ background: '#EF4444' }}
          >
            {unreadCount > 9 ? '9+' : unreadCount}
          </span>
        )}
      </button>
      {role === 'PATIENT' && (
        <>
          <button
            type="button"
            className="btn-icon rounded-[9px]"
            aria-label="Appointment notification settings"
            aria-expanded={showPreferences}
            onClick={() => setShowPreferences((open) => !open)}
          >
            <Settings2 className="w-4 h-4" />
          </button>
          {showPreferences && (
            <div
              role="dialog"
              aria-label="Appointment notification settings"
              className="absolute right-0 top-full z-50 mt-2 w-72 rounded-lg border border-border bg-surface-card p-3 shadow-lg"
            >
              <label className="flex items-center justify-between gap-3 text-xs text-text-1">
                <span>Appointment reminders</span>
                <input
                  type="checkbox"
                  checked={appointmentRemindersEnabled}
                  onChange={async (event) => {
                    const saved = await setAppointmentRemindersEnabled(event.target.checked);
                    if (!saved) {
                      toast('Allow browser notifications to enable appointment reminders.', 'info');
                    }
                  }}
                />
              </label>
              <p className="mt-2 text-2xs text-text-3">
                Alerts are scheduled 24 hours and 1 hour before appointments.
              </p>
            </div>
          )}
        </>
      )}
    </div>
  );
}
