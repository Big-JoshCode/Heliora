'use client';

import { useEffect, useRef, useCallback, useState } from 'react';
import type { QueueStatusStage, StepAwayContact } from '@/types';
import {
  eventManager,
  EventType,
  type ConnectionStatus,
  type ContractEvent,
} from '@/lib/contractEventListener';
import {
  buildAppointmentReminderSchedule,
  onAppEvent,
  type AppointmentReminderScheduleItem,
} from '@/lib/appEvents';

export type NotificationEventType =
  | 'access_request'
  | 'appointment_confirmed'
  | 'record_shared'
  | 'queue_position_update'
  | 'doctor_ready'
  | 'appointment_reminder';

export interface NotificationEvent {
  id: string;
  type: NotificationEventType;
  message: string;
  timestamp: number;
}

const EVENT_LABELS: Record<NotificationEventType, string> = {
  access_request: 'New access request received',
  appointment_confirmed: 'Appointment confirmed',
  record_shared: 'A medical record was shared with you',
  queue_position_update: 'Waiting room queue updated',
  doctor_ready: 'Your doctor is ready to begin consultation',
  appointment_reminder: 'Upcoming appointment reminder',
};

function reminderStorageKey(address: string) {
  return `heliora:appointment-reminders:${address}`;
}

function readStoredReminders(address: string): AppointmentReminderScheduleItem[] {
  try {
    const stored = localStorage.getItem(reminderStorageKey(address));
    return stored ? (JSON.parse(stored) as AppointmentReminderScheduleItem[]) : [];
  } catch {
    return [];
  }
}

interface UseNotificationsOptions {
  address: string | null;
  onNotification?: (event: NotificationEvent) => void;
  /** Optional auth token sent via first-message WSS auth on connect. */
  authToken?: string | null;
  /** Optional WSS event-stream URL override (defaults to NEXT_PUBLIC_EVENT_STREAM_URL). */
  wsUrl?: string;
}

export function useNotifications({
  address,
  onNotification,
  authToken,
  wsUrl,
}: UseNotificationsOptions) {
  const [unreadCount, setUnreadCount] = useState(0);
  const [notifications, setNotifications] = useState<NotificationEvent[]>([]);
  const [appointmentRemindersEnabled, setAppointmentRemindersEnabledState] = useState(false);
  const [pendingReminders, setPendingReminders] = useState<AppointmentReminderScheduleItem[]>([]);
  const [connectionStatus, setConnectionStatus] = useState<ConnectionStatus>(() =>
    eventManager.getConnectionStatus(),
  );
  const esRef = useRef<EventSource | null>(null);

  const clearUnread = useCallback(() => setUnreadCount(0), []);

  const sendRealtimeMessage = useCallback(
    (payload: Record<string, unknown> | string) => eventManager.send(payload),
    [],
  );

  const setAppointmentRemindersEnabled = useCallback(
    async (enabled: boolean) => {
      if (!address) return false;
      if (enabled) {
        if (!('Notification' in window)) return false;
        let permission = Notification.permission;
        if (permission === 'default') permission = await Notification.requestPermission();
        if (permission !== 'granted') return false;
      }

      try {
        localStorage.setItem(`heliora:appointment-reminders-enabled:${address}`, String(enabled));
      } catch {
        return false;
      }
      setAppointmentRemindersEnabledState(enabled);
      return true;
    },
    [address],
  );

  useEffect(() => {
    if (!address) {
      setAppointmentRemindersEnabledState(false);
      setPendingReminders([]);
      return;
    }
    try {
      setAppointmentRemindersEnabledState(
        localStorage.getItem(`heliora:appointment-reminders-enabled:${address}`) === 'true' &&
          'Notification' in window &&
          Notification.permission === 'granted',
      );
    } catch {
      setAppointmentRemindersEnabledState(false);
    }
    setPendingReminders(readStoredReminders(address));
  }, [address]);

  useEffect(() => {
    if (!address) return;
    const unsubscribe = onAppEvent('appointment:booked', (appointment) => {
      const newReminders = buildAppointmentReminderSchedule(appointment);
      setPendingReminders((current) => {
        const ids = new Set(newReminders.map((reminder) => reminder.id));
        return [...current.filter((reminder) => !ids.has(reminder.id)), ...newReminders];
      });
    });
    return unsubscribe;
  }, [address]);

  useEffect(() => {
    if (!address) return;
    try {
      localStorage.setItem(reminderStorageKey(address), JSON.stringify(pendingReminders));
    } catch {
      // In-memory reminders remain available for this page session.
    }
  }, [address, pendingReminders]);

  useEffect(() => {
    if (!address || !appointmentRemindersEnabled) return;
    const now = Date.now();
    const futureReminders = pendingReminders.filter((reminder) => reminder.scheduledAt > now);
    if (futureReminders.length !== pendingReminders.length) {
      setPendingReminders(futureReminders);
    }

    const timers = futureReminders.map((reminder) =>
      setTimeout(() => {
        const event: NotificationEvent = {
          id: reminder.id,
          type: 'appointment_reminder',
          message: `Appointment with Dr. ${reminder.doctorName} in ${reminder.hoursBefore} hour${reminder.hoursBefore === 1 ? '' : 's'}`,
          timestamp: Date.now(),
        };
        setNotifications((current) => [event, ...current]);
        setUnreadCount((count) => count + 1);
        onNotification?.(event);

        const options = {
          body: new Date(reminder.datetime).toLocaleString(),
          tag: reminder.id,
          data: { url: '/dashboard/patient/appointments' },
        };
        if ('serviceWorker' in navigator) {
          void navigator.serviceWorker.ready
            .then((registration) => registration.showNotification('Appointment reminder', options))
            .catch(() => undefined);
        } else if ('Notification' in window && Notification.permission === 'granted') {
          new Notification('Appointment reminder', options);
        }

        setPendingReminders((current) => current.filter((item) => item.id !== reminder.id));
      }, reminder.scheduledAt - now),
    );

    return () => timers.forEach(clearTimeout);
  }, [address, appointmentRemindersEnabled, onNotification, pendingReminders]);

  // 1. Subscribe to backend SSE stream
  useEffect(() => {
    if (!address || !process.env.NEXT_PUBLIC_API_URL) return;

    const url = `${process.env.NEXT_PUBLIC_API_URL}/notifications/stream?address=${encodeURIComponent(address)}`;
    const es = new EventSource(url);
    esRef.current = es;

    const handleEvent = (raw: MessageEvent) => {
      try {
        const data = JSON.parse(raw.data) as { type: NotificationEventType; id?: string };
        const event: NotificationEvent = {
          id: data.id ?? crypto.randomUUID(),
          type: data.type,
          message: EVENT_LABELS[data.type] ?? 'New notification',
          timestamp: Date.now(),
        };
        setNotifications((prev) => [event, ...prev]);
        setUnreadCount((n) => n + 1);
        onNotification?.(event);
      } catch {
        // malformed event - ignore
      }
    };

    (['access_request', 'appointment_confirmed', 'record_shared'] as const).forEach((type) => {
      es.addEventListener(type, handleEvent);
    });

    es.onerror = () => {
      es.close();
    };

    return () => {
      es.close();
      esRef.current = null;
    };
  }, [address]); // eslint-disable-line react-hooks/exhaustive-deps

  // 2. Subscribe to real-time Soroban on-chain contract events (#193) and WSS sync (#354)
  useEffect(() => {
    if (!address) return;

    const unsubscribeStatus = eventManager.subscribeStatus(setConnectionStatus);

    const resolvedWsUrl = wsUrl ?? process.env.NEXT_PUBLIC_EVENT_STREAM_URL;
    if (resolvedWsUrl && typeof WebSocket !== 'undefined') {
      eventManager.setUrl(resolvedWsUrl);
      if (authToken !== undefined) {
        eventManager.setAuthToken(authToken ?? undefined);
      }
      if (eventManager.getConnectionStatus() === 'disconnected') {
        void eventManager.connect().catch(() => {
          // Automatic reconnection and outgoing queue remain active.
        });
      }
    }

    const handleContractEvent = (cEvent: ContractEvent) => {
      let notifType: NotificationEventType;

      switch (cEvent.type) {
        case EventType.AppointmentBooked:
          notifType = 'appointment_confirmed';
          break;
        case EventType.RecordShared:
          notifType = 'record_shared';
          break;
        case EventType.AccessGranted:
          notifType = 'access_request';
          break;
        default:
          return;
      }

      const notif: NotificationEvent = {
        id: cEvent.id || crypto.randomUUID(),
        type: notifType,
        message: EVENT_LABELS[notifType] ?? 'New contract event received',
        timestamp: cEvent.timestamp || Date.now(),
      };

      setNotifications((prev) => {
        // Prevent duplicate notification by event ID
        if (prev.some((p) => p.id === notif.id)) return prev;
        return [notif, ...prev];
      });
      setUnreadCount((n) => n + 1);
      onNotification?.(notif);
    };

    const listenerId = eventManager.registerListener(
      '',
      [EventType.AppointmentBooked, EventType.RecordShared, EventType.AccessGranted],
      handleContractEvent,
    );

    return () => {
      unsubscribeStatus();
      eventManager.unregisterListener(listenerId);
    };
  }, [address, onNotification, authToken, wsUrl]);

  return {
    notifications,
    unreadCount,
    clearUnread,
    appointmentRemindersEnabled,
    setAppointmentRemindersEnabled,
    connectionStatus,
    sendRealtimeMessage,
  };
}


/* Dynamic waiting room queue management hook (#49) */

export interface UseQueueTrackingOptions {
  appointmentId: string;
  initialPosition?: number;
  initialWaitMinutes?: number;
}

export interface QueueTrackingState {
  appointmentId: string;
  position: number;
  estimatedWaitSeconds: number;
  statusStage: QueueStatusStage;
  statusMessage: string;
  isDoctorReady: boolean;
  stepAwayContact: StepAwayContact | null;
  isStepAwayRegistered: boolean;
  registerStepAway: (contact: StepAwayContact) => Promise<boolean>;
}

export function useQueueTracking({
  appointmentId,
  initialPosition = 2,
  initialWaitMinutes = 8,
}: UseQueueTrackingOptions): QueueTrackingState {
  const [position, setPosition] = useState(initialPosition);
  const [estimatedWaitSeconds, setEstimatedWaitSeconds] = useState(initialWaitMinutes * 60);
  const [statusStage, setStatusStage] = useState<QueueStatusStage>(
    initialPosition === 1 ? 'doctor_reviewing_charts' : 'waiting',
  );
  const [statusMessage, setStatusMessage] = useState(
    initialPosition === 1
      ? 'Doctor is reviewing your charts'
      : `Position in queue: #${initialPosition}. Concluding previous consultation.`,
  );
  const [isDoctorReady, setIsDoctorReady] = useState(false);
  const [stepAwayContact, setStepAwayContact] = useState<StepAwayContact | null>(null);
  const [isStepAwayRegistered, setIsStepAwayRegistered] = useState(false);

  // Smooth live countdown timer
  useEffect(() => {
    if (isDoctorReady || estimatedWaitSeconds <= 0) return;

    const timer = setInterval(() => {
      setEstimatedWaitSeconds((prev) => Math.max(0, prev - 1));
    }, 1000);

    return () => clearInterval(timer);
  }, [isDoctorReady, estimatedWaitSeconds]);

  // Connect to SSE or WebSocket stream from backend
  useEffect(() => {
    if (!appointmentId) return;

    const apiUrl = process.env.NEXT_PUBLIC_API_URL;
    let es: EventSource | null = null;

    if (apiUrl) {
      try {
        const streamUrl = `${apiUrl}/appointments/${encodeURIComponent(appointmentId)}/queue/stream`;
        es = new EventSource(streamUrl);

        es.addEventListener('queue_update', (raw: MessageEvent) => {
          try {
            const data = JSON.parse(raw.data);
            if (typeof data.position === 'number') setPosition(data.position);
            if (typeof data.estimatedWaitSeconds === 'number') {
              setEstimatedWaitSeconds(data.estimatedWaitSeconds);
            }
            if (data.statusStage) setStatusStage(data.statusStage);
            if (data.statusMessage) setStatusMessage(data.statusMessage);
            if (data.statusStage === 'ready') setIsDoctorReady(true);
          } catch {
            // ignore malformed frame
          }
        });

        es.addEventListener('doctor_ready', () => {
          setStatusStage('ready');
          setStatusMessage('Doctor has entered the consultation room!');
          setIsDoctorReady(true);
          setPosition(0);
          setEstimatedWaitSeconds(0);
        });

        es.onerror = () => {
          es?.close();
        };
      } catch {
        // fallback
      }
    }

    return () => {
      es?.close();
    };
  }, [appointmentId]);

  // Dynamically update status message if queue position advances
  useEffect(() => {
    if (position === 1 && statusStage === 'waiting') {
      setStatusStage('doctor_reviewing_charts');
      setStatusMessage('Next in line - Doctor is reviewing your charts');
    }
  }, [position, statusStage]);

  const registerStepAway = useCallback(
    async (contact: StepAwayContact): Promise<boolean> => {
      setStepAwayContact(contact);
      setIsStepAwayRegistered(true);

      const apiUrl = process.env.NEXT_PUBLIC_API_URL;
      if (apiUrl) {
        try {
          await fetch(`${apiUrl}/appointments/${encodeURIComponent(appointmentId)}/step-away`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ contact }),
          });
        } catch {
          // local registration succeeded
        }
      }
      return true;
    },
    [appointmentId],
  );

  return {
    appointmentId,
    position,
    estimatedWaitSeconds,
    statusStage,
    statusMessage,
    isDoctorReady,
    stepAwayContact,
    isStepAwayRegistered,
    registerStepAway,
  };
}
