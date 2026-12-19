'use client';

import { useEffect, useMemo, useState } from 'react';
import {
  Bell,
  Lock,
  MessageSquare,
  Pencil,
  Phone,
  Plus,
  ShieldAlert,
  Trash2,
  UserCheck,
} from 'lucide-react';
import {
  MAX_EMERGENCY_CONTACTS,
  useAddressBookStore,
  validateEmergencyContactInput,
  type EmergencyContact,
  type EmergencyContactInput,
} from '@/store/addressBookStore';
import { useWalletStore } from '@/store/useWalletStore';

const EMPTY_FORM: EmergencyContactInput = {
  name: '',
  relationship: '',
  phone: '',
  stellarAddress: '',
  notifyOnBreakGlass: { sms: true, push: true },
};

const cardStyle = {
  background: 'var(--bg-card)',
  border: '1px solid rgba(255,255,255,0.07)',
};
const insetStyle = {
  background: 'var(--bg-inset)',
  border: '1px solid rgba(255,255,255,0.08)',
};
const inputClass = 'w-full rounded-[9px] px-3 py-2 text-xs text-text-1';

/**
 * Patient-facing trusted emergency contact address book with automatic
 * SMS and push alert preferences for break-glass emergency access events (#323).
 *
 * All records are encrypted at rest with the patient's AES-256-GCM key bound to
 * their Stellar wallet address.
 */
export default function EmergencyContactSettings() {
  const publicKey = useWalletStore((s) => s.publicKey);
  const owner = useAddressBookStore((s) => s.owner);
  const emergencyBook = useAddressBookStore((s) => s.emergencyBook);
  const emergencyError = useAddressBookStore((s) => s.emergencyError);
  const hydrate = useAddressBookStore((s) => s.hydrate);
  const reset = useAddressBookStore((s) => s.reset);
  const addEmergencyContact = useAddressBookStore((s) => s.addEmergencyContact);
  const updateEmergencyContact = useAddressBookStore((s) => s.updateEmergencyContact);
  const removeEmergencyContact = useAddressBookStore((s) => s.removeEmergencyContact);
  const setBreakGlassAlertPolicy = useAddressBookStore((s) => s.setBreakGlassAlertPolicy);
  const discardEmergencyStored = useAddressBookStore((s) => s.discardEmergencyStored);

  const [form, setForm] = useState<EmergencyContactInput>(EMPTY_FORM);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  useEffect(() => {
    if (publicKey && owner !== publicKey) {
      void hydrate(publicKey);
    }
    if (!publicKey && owner) {
      reset();
    }
  }, [publicKey, owner, hydrate, reset]);

  const { breakGlassPolicy, contacts } = emergencyBook;

  const channelCounts = useMemo(() => {
    let smsCount = 0;
    let pushCount = 0;
    for (const c of contacts) {
      if (breakGlassPolicy.autoSmsOnBreakGlass && c.notifyOnBreakGlass.sms) smsCount++;
      if (breakGlassPolicy.autoPushOnBreakGlass && c.notifyOnBreakGlass.push) pushCount++;
    }
    return { smsCount, pushCount };
  }, [contacts, breakGlassPolicy]);

  if (!publicKey) {
    return (
      <div className="rounded-[14px] p-5" style={cardStyle}>
        <p className="text-sm text-text-2">
          Connect your patient wallet to configure trusted emergency contacts and break-glass alerts.
        </p>
      </div>
    );
  }

  function startEdit(contact: EmergencyContact) {
    setEditingId(contact.id);
    setErrorMessage(null);
    setStatusMessage(null);
    setForm({
      name: contact.name,
      relationship: contact.relationship,
      phone: contact.phone,
      stellarAddress: contact.stellarAddress ?? '',
      notifyOnBreakGlass: { ...contact.notifyOnBreakGlass },
      priority: contact.priority,
    });
  }

  function resetForm() {
    setEditingId(null);
    setForm(EMPTY_FORM);
  }

  async function handleTogglePolicy(field: 'autoSmsOnBreakGlass' | 'autoPushOnBreakGlass') {
    setBusy(true);
    setErrorMessage(null);
    setStatusMessage(null);
    try {
      const nextVal = !breakGlassPolicy[field];
      await setBreakGlassAlertPolicy({ [field]: nextVal });
      const label = field === 'autoSmsOnBreakGlass' ? 'Automatic SMS alerts' : 'Automatic push alerts';
      setStatusMessage(`${label} ${nextVal ? 'enabled' : 'disabled'} for break-glass events.`);
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Could not update alert preferences.');
    } finally {
      setBusy(false);
    }
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setErrorMessage(null);
    setStatusMessage(null);

    const validationError = validateEmergencyContactInput(form);
    if (validationError) {
      setErrorMessage(validationError);
      return;
    }

    setBusy(true);
    try {
      if (editingId) {
        await updateEmergencyContact(editingId, form);
        setStatusMessage(`Updated emergency contact ${form.name.trim()}.`);
      } else {
        const added = await addEmergencyContact(form);
        setStatusMessage(`Saved ${added.name} encrypted with your patient key.`);
      }
      resetForm();
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Could not save emergency contact.');
    } finally {
      setBusy(false);
    }
  }

  async function handleRemove(contact: EmergencyContact) {
    setBusy(true);
    setErrorMessage(null);
    setStatusMessage(null);
    try {
      await removeEmergencyContact(contact.id);
      if (editingId === contact.id) resetForm();
      setStatusMessage(`Removed ${contact.name} from emergency contacts.`);
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Could not remove emergency contact.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-4">
      {/* ── Break-Glass Automatic Alert Policy ───────────────────── */}
      <section
        aria-label="Break-glass notification preferences"
        className="rounded-[14px] p-5 space-y-4"
        style={cardStyle}
      >
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <ShieldAlert className="w-4 h-4" style={{ color: '#F87171' }} />
            <div>
              <h2 className="text-sm font-semibold text-text-1">
                Break-Glass Emergency Alerts
              </h2>
              <p className="text-xs text-text-3">
                Automatically alert trusted contacts whenever emergency break-glass access is
                triggered on your medical records.
              </p>
            </div>
          </div>
          <span className="inline-flex items-center gap-1.5 text-2xs font-medium px-2.5 py-1 rounded-full w-fit badge-green">
            <Lock className="w-3 h-3" />
            Encrypted with patient key
          </span>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <div
            className="flex items-center justify-between gap-3 rounded-[10px] p-3.5"
            style={insetStyle}
          >
            <div className="flex items-center gap-2.5">
              <MessageSquare className="w-4 h-4 shrink-0" style={{ color: '#00C896' }} />
              <div>
                <p className="text-xs font-medium text-text-1">Automatic SMS Alert</p>
                <p className="text-2xs text-text-3">
                  {channelCounts.smsCount} contact{channelCounts.smsCount === 1 ? '' : 's'} active
                </p>
              </div>
            </div>
            <button
              type="button"
              role="switch"
              aria-label="Automatic SMS alert on break-glass event"
              aria-checked={breakGlassPolicy.autoSmsOnBreakGlass}
              disabled={busy || !!emergencyError}
              onClick={() => void handleTogglePolicy('autoSmsOnBreakGlass')}
              className="relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors disabled:opacity-50"
              style={{
                background: breakGlassPolicy.autoSmsOnBreakGlass
                  ? '#00C896'
                  : 'rgba(255,255,255,0.14)',
              }}
            >
              <span
                className="inline-block h-3.5 w-3.5 transform rounded-full bg-white transition-transform"
                style={{
                  transform: breakGlassPolicy.autoSmsOnBreakGlass
                    ? 'translateX(18px)'
                    : 'translateX(3px)',
                }}
              />
            </button>
          </div>

          <div
            className="flex items-center justify-between gap-3 rounded-[10px] p-3.5"
            style={insetStyle}
          >
            <div className="flex items-center gap-2.5">
              <Bell className="w-4 h-4 shrink-0" style={{ color: '#60A5FA' }} />
              <div>
                <p className="text-xs font-medium text-text-1">Automatic Push Alert</p>
                <p className="text-2xs text-text-3">
                  {channelCounts.pushCount} contact{channelCounts.pushCount === 1 ? '' : 's'} active
                </p>
              </div>
            </div>
            <button
              type="button"
              role="switch"
              aria-label="Automatic push alert on break-glass event"
              aria-checked={breakGlassPolicy.autoPushOnBreakGlass}
              disabled={busy || !!emergencyError}
              onClick={() => void handleTogglePolicy('autoPushOnBreakGlass')}
              className="relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors disabled:opacity-50"
              style={{
                background: breakGlassPolicy.autoPushOnBreakGlass
                  ? '#00C896'
                  : 'rgba(255,255,255,0.14)',
              }}
            >
              <span
                className="inline-block h-3.5 w-3.5 transform rounded-full bg-white transition-transform"
                style={{
                  transform: breakGlassPolicy.autoPushOnBreakGlass
                    ? 'translateX(18px)'
                    : 'translateX(3px)',
                }}
              />
            </button>
          </div>
        </div>
      </section>

      {/* ── Corrupted Store Recovery ─────────────────────────────── */}
      {emergencyError && (
        <div
          role="alert"
          className="rounded-[12px] p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3"
          style={{
            background: 'rgba(239,68,68,0.08)',
            border: '1px solid rgba(239,68,68,0.25)',
          }}
        >
          <p className="text-xs text-text-1">{emergencyError}</p>
          <button
            type="button"
            onClick={discardEmergencyStored}
            className="btn-secondary rounded-[8px] text-xs py-1.5 px-3 shrink-0"
          >
            Reset encrypted emergency book
          </button>
        </div>
      )}

      {/* ── Feedback Banners ─────────────────────────────────────── */}
      {errorMessage && (
        <div
          role="alert"
          className="rounded-[10px] px-3.5 py-2.5 text-xs"
          style={{
            background: 'rgba(239,68,68,0.1)',
            border: '1px solid rgba(239,68,68,0.25)',
            color: '#FCA5A5',
          }}
        >
          {errorMessage}
        </div>
      )}

      {statusMessage && (
        <div
          role="status"
          className="rounded-[10px] px-3.5 py-2.5 text-xs"
          style={{
            background: 'rgba(0,200,150,0.1)',
            border: '1px solid rgba(0,200,150,0.25)',
            color: '#6EE7B7',
          }}
        >
          {statusMessage}
        </div>
      )}

      {/* ── Add / Edit Emergency Contact Form ────────────────────── */}
      <form
        onSubmit={(e) => void handleSubmit(e)}
        className="rounded-[14px] p-5 space-y-4"
        style={cardStyle}
      >
        <div className="flex items-center justify-between">
          <h3 className="text-sm font-semibold text-text-1">
            {editingId ? 'Edit emergency contact' : 'Add emergency contact'}
          </h3>
          <span className="text-2xs text-text-3">
            {contacts.length} / {MAX_EMERGENCY_CONTACTS} saved
          </span>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <div>
            <label htmlFor="emergency-name" className="block text-2xs text-text-3 mb-1">
              Full name
            </label>
            <input
              id="emergency-name"
              type="text"
              value={form.name}
              onChange={(e) => setForm((prev) => ({ ...prev, name: e.target.value }))}
              placeholder="e.g. Ada Okafor"
              className={inputClass}
              style={insetStyle}
            />
          </div>

          <div>
            <label htmlFor="emergency-relationship" className="block text-2xs text-text-3 mb-1">
              Relationship
            </label>
            <input
              id="emergency-relationship"
              type="text"
              value={form.relationship}
              onChange={(e) => setForm((prev) => ({ ...prev, relationship: e.target.value }))}
              placeholder="e.g. Spouse, Parent, Caregiver"
              className={inputClass}
              style={insetStyle}
            />
          </div>

          <div>
            <label htmlFor="emergency-phone" className="block text-2xs text-text-3 mb-1">
              Phone number (SMS)
            </label>
            <input
              id="emergency-phone"
              type="tel"
              value={form.phone}
              onChange={(e) => setForm((prev) => ({ ...prev, phone: e.target.value }))}
              placeholder="+1 555 010 2020"
              className={inputClass}
              style={insetStyle}
            />
          </div>

          <div>
            <label htmlFor="emergency-stellar" className="block text-2xs text-text-3 mb-1">
              Stellar public key (optional)
            </label>
            <input
              id="emergency-stellar"
              type="text"
              value={form.stellarAddress ?? ''}
              onChange={(e) => setForm((prev) => ({ ...prev, stellarAddress: e.target.value }))}
              placeholder="G…"
              className={`${inputClass} font-mono`}
              style={insetStyle}
            />
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-4 pt-1">
          <label className="inline-flex items-center gap-2 text-xs text-text-2 cursor-pointer">
            <input
              type="checkbox"
              checked={form.notifyOnBreakGlass?.sms ?? true}
              onChange={(e) =>
                setForm((prev) => ({
                  ...prev,
                  notifyOnBreakGlass: {
                    sms: e.target.checked,
                    push: prev.notifyOnBreakGlass?.push ?? true,
                  },
                }))
              }
            />
            Send SMS on break-glass
          </label>

          <label className="inline-flex items-center gap-2 text-xs text-text-2 cursor-pointer">
            <input
              type="checkbox"
              checked={form.notifyOnBreakGlass?.push ?? true}
              onChange={(e) =>
                setForm((prev) => ({
                  ...prev,
                  notifyOnBreakGlass: {
                    sms: prev.notifyOnBreakGlass?.sms ?? true,
                    push: e.target.checked,
                  },
                }))
              }
            />
            Send push alert on break-glass
          </label>
        </div>

        <div className="flex items-center gap-2 pt-1">
          <button
            type="submit"
            disabled={busy || !!emergencyError}
            className="btn-primary rounded-[9px] text-xs py-2 px-4 inline-flex items-center gap-1.5 disabled:opacity-50"
          >
            <Plus className="w-3.5 h-3.5" />
            {editingId ? 'Save changes' : 'Add emergency contact'}
          </button>
          {editingId && (
            <button
              type="button"
              onClick={resetForm}
              className="btn-secondary rounded-[9px] text-xs py-2 px-3.5"
            >
              Cancel
            </button>
          )}
        </div>
      </form>

      {/* ── Saved Emergency Contacts List ────────────────────────── */}
      <section
        aria-label="Trusted emergency contacts"
        className="rounded-[14px] overflow-hidden"
        style={cardStyle}
      >
        <div
          className="px-5 py-3.5 flex items-center justify-between"
          style={{ borderBottom: '1px solid rgba(255,255,255,0.06)' }}
        >
          <div className="flex items-center gap-2">
            <UserCheck className="w-4 h-4" style={{ color: '#00C896' }} />
            <h3 className="text-sm font-semibold text-text-1">Trusted Emergency Contacts</h3>
          </div>
          <span className="text-2xs text-text-3">Ordered by alert priority</span>
        </div>

        {contacts.length === 0 ? (
          <div className="px-5 py-8 text-center text-xs text-text-3">
            No emergency contacts saved yet. Add a trusted family member or caregiver above.
          </div>
        ) : (
          <ul className="divide-y" style={{ borderColor: 'rgba(255,255,255,0.05)' }}>
            {contacts.map((contact) => (
              <li
                key={contact.id}
                className="px-5 py-3.5 flex flex-col sm:flex-row sm:items-center justify-between gap-3"
              >
                <div className="space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-2xs font-bold px-1.5 py-0.5 rounded bg-emerald-500/15 text-emerald-400">
                      #{contact.priority}
                    </span>
                    <span className="text-xs font-semibold text-text-1">{contact.name}</span>
                    <span className="text-2xs text-text-3">· {contact.relationship}</span>
                  </div>
                  <div className="flex flex-wrap items-center gap-3 text-2xs text-text-2">
                    <span className="inline-flex items-center gap-1">
                      <Phone className="w-3 h-3 text-text-3" />
                      {contact.phone}
                    </span>
                    {contact.stellarAddress && (
                      <span className="font-mono text-text-3">
                        {contact.stellarAddress.slice(0, 6)}…{contact.stellarAddress.slice(-4)}
                      </span>
                    )}
                  </div>
                  <div className="flex items-center gap-1.5 pt-0.5">
                    <span
                      className={
                        contact.notifyOnBreakGlass.sms && breakGlassPolicy.autoSmsOnBreakGlass
                          ? 'badge-green text-2xs'
                          : 'badge-muted text-2xs'
                      }
                    >
                      SMS {contact.notifyOnBreakGlass.sms ? 'On' : 'Off'}
                    </span>
                    <span
                      className={
                        contact.notifyOnBreakGlass.push && breakGlassPolicy.autoPushOnBreakGlass
                          ? 'badge-green text-2xs'
                          : 'badge-muted text-2xs'
                      }
                    >
                      Push {contact.notifyOnBreakGlass.push ? 'On' : 'Off'}
                    </span>
                  </div>
                </div>

                <div className="flex items-center gap-1.5 shrink-0">
                  <button
                    type="button"
                    aria-label={`Edit ${contact.name}`}
                    onClick={() => startEdit(contact)}
                    className="btn-icon w-7 h-7 rounded-md"
                  >
                    <Pencil className="w-3.5 h-3.5" />
                  </button>
                  <button
                    type="button"
                    aria-label={`Remove ${contact.name}`}
                    disabled={busy}
                    onClick={() => void handleRemove(contact)}
                    className="btn-icon w-7 h-7 rounded-md text-red-400"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                </div>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}
