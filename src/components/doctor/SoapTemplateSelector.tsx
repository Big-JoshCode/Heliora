'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import { FileText, Plus, Trash2, Lock } from 'lucide-react';
import {
  createEncryptedLocalStore,
  type EncryptedLocalStore,
} from '@/lib/encryptedLocalStore';
import { serializeSoapNote, SOAP_SECTIONS, type SoapNote } from '@/lib/soapNotes';
import { useWalletStore } from '@/store/useWalletStore';

export interface SoapTemplate {
  id: string;
  name: string;
  category: string;
  sections: SoapNote;
  isCustom?: boolean;
  updatedAt?: string;
}

export type SoapTemplateVariables = Record<string, string | number | null | undefined>;

const PLACEHOLDER_REGEX = /\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g;
const SOAP_TEMPLATES_NAMESPACE = 'heliora-soap-templates';

export const DEFAULT_SOAP_TEMPLATES: readonly SoapTemplate[] = [
  {
    id: 'builtin-general-followup',
    name: 'General Follow-Up',
    category: 'Primary Care',
    sections: {
      subjective:
        '{{patient_age}}-year-old patient presenting for routine follow-up of {{diagnosis}}. Reports stable symptoms and medication adherence.',
      objective:
        'Alert and oriented x3, in no acute distress. Vital signs reviewed and within baseline parameters.',
      assessment: '{{diagnosis}} — clinically stable on current regimen.',
      plan: 'Continue current therapy. Reinforce lifestyle modifications. Follow up in 4 weeks or sooner if symptoms worsen.',
    },
  },
  {
    id: 'builtin-acute-uri',
    name: 'Acute Upper Respiratory Visit',
    category: 'Urgent Care',
    sections: {
      subjective:
        '{{patient_age}}-year-old patient presenting on {{visit_date}} with nasal congestion, sore throat, and cough. Denies dyspnea or chest pain.',
      objective:
        'Tympanic membranes clear. Oropharynx mildly erythematous without exudates. Lungs clear to auscultation bilaterally.',
      assessment: 'Acute viral upper respiratory tract infection ({{diagnosis}}).',
      plan: 'Supportive care with hydration, rest, and symptomatic relief. Return precautions reviewed for fever > 38.5°C or worsening dyspnea.',
    },
  },
  {
    id: 'builtin-hypertension-review',
    name: 'Hypertension Management',
    category: 'Cardiology',
    sections: {
      subjective:
        '{{patient_age}}-year-old patient here for blood pressure management. Home BP log reviewed. Denies headache, visual changes, or chest pain.',
      objective:
        'Seated blood pressure measured after 5 minutes of rest. Cardiovascular exam regular rate and rhythm, no peripheral edema.',
      assessment: 'Essential hypertension ({{diagnosis}}).',
      plan: 'Target BP < 130/80 mmHg. Continue antihypertensive regimen, reinforce DASH diet and sodium < 2g/day, repeat BMP in 4 weeks.',
    },
  },
];

let defaultEncryptedTemplateStore: EncryptedLocalStore<SoapTemplate[]> | null = null;

export function getSoapTemplateStore(): EncryptedLocalStore<SoapTemplate[]> {
  if (!defaultEncryptedTemplateStore) {
    defaultEncryptedTemplateStore = createEncryptedLocalStore<SoapTemplate[]>({
      namespace: SOAP_TEMPLATES_NAMESPACE,
    });
  }
  return defaultEncryptedTemplateStore;
}

/**
 * Extracts unique placeholder variable keys (e.g. `patient_age`) from a SOAP template.
 *
 * Time: O(L) where L is the total character length of all four SOAP sections.
 * Space: O(P) where P is the number of unique placeholders.
 */
export function extractTemplatePlaceholders(template: Pick<SoapTemplate, 'sections'>): string[] {
  const seen = new Set<string>();
  const ordered: string[] = [];

  for (const section of SOAP_SECTIONS) {
    const text = template.sections[section];
    PLACEHOLDER_REGEX.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = PLACEHOLDER_REGEX.exec(text)) !== null) {
      const key = match[1]!;
      if (!seen.has(key)) {
        seen.add(key);
        ordered.push(key);
      }
    }
  }

  return ordered;
}

/**
 * Substitutes `{{variable}}` placeholders in a single linear pass across all SOAP sections
 * and serializes the note into standard markdown SOAP format.
 * Unresolved variables with empty/missing values keep their `{{variable}}` token intact
 * so the clinician never misses an unpopulated field.
 *
 * Time: O(L) where L is total template length (O(1) lookup per placeholder).
 * Space: O(L) for the interpolated output string.
 */
export function interpolateSoapTemplate(
  template: Pick<SoapTemplate, 'sections'>,
  variables: SoapTemplateVariables = {},
): string {
  const replaceInText = (text: string): string =>
    text.replace(PLACEHOLDER_REGEX, (fullMatch, rawKey: string) => {
      if (!Object.prototype.hasOwnProperty.call(variables, rawKey)) {
        return fullMatch;
      }
      const value = variables[rawKey];
      if (value === null || value === undefined) return fullMatch;
      const str = String(value).trim();
      return str.length > 0 ? str : fullMatch;
    });

  const resolved: SoapNote = {
    subjective: replaceInText(template.sections.subjective),
    objective: replaceInText(template.sections.objective),
    assessment: replaceInText(template.sections.assessment),
    plan: replaceInText(template.sections.plan),
  };

  return serializeSoapNote(resolved);
}

function formatPlaceholderLabel(key: string): string {
  return key
    .split('_')
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ');
}

function createTemplateId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `soap-${crypto.randomUUID()}`;
  }
  return `soap-${Date.now()}`;
}

export interface SoapTemplateSelectorProps {
  onInsert: (renderedSoap: string, template: SoapTemplate) => void;
  variables?: SoapTemplateVariables;
  ownerKey?: string | null;
  store?: EncryptedLocalStore<SoapTemplate[]>;
}

export default function SoapTemplateSelector({
  onInsert,
  variables = {},
  ownerKey,
  store,
}: SoapTemplateSelectorProps) {
  const walletPublicKey = useWalletStore((s) => s.publicKey);
  const effectiveOwner = ownerKey ?? walletPublicKey ?? 'local-clinician';
  const activeStore = useMemo(() => store ?? getSoapTemplateStore(), [store]);

  const [personalTemplates, setPersonalTemplates] = useState<SoapTemplate[]>([]);
  const [selectedId, setSelectedId] = useState('');
  const [variableOverrides, setVariableOverrides] = useState<Record<string, string>>({});
  const [showCreateForm, setShowCreateForm] = useState(false);
  const [storageError, setStorageError] = useState<string | null>(null);
  const [isSaving, setIsSaving] = useState(false);

  // Create-template form fields
  const [newName, setNewName] = useState('');
  const [newCategory, setNewCategory] = useState('Personal');
  const [newSubjective, setNewSubjective] = useState('');
  const [newObjective, setNewObjective] = useState('');
  const [newAssessment, setNewAssessment] = useState('');
  const [newPlan, setNewPlan] = useState('');

  useEffect(() => {
    let active = true;
    setStorageError(null);
    setPersonalTemplates([]);
    void activeStore
      .load(effectiveOwner)
      .then((loaded) => {
        if (active && Array.isArray(loaded) && loaded.length > 0) {
          setPersonalTemplates(loaded.map((t) => ({ ...t, isCustom: true })));
        }
      })
      .catch(() => {
        if (active) {
          setStorageError('Encrypted template store unavailable; using built-in templates.');
        }
      });
    return () => {
      active = false;
    };
  }, [activeStore, effectiveOwner]);

  const allTemplates = useMemo(
    () => [...personalTemplates, ...DEFAULT_SOAP_TEMPLATES],
    [personalTemplates],
  );

  // O(1) lookup map by template id
  const templateById = useMemo(() => {
    const map = new Map<string, SoapTemplate>();
    for (const tpl of allTemplates) {
      map.set(tpl.id, tpl);
    }
    return map;
  }, [allTemplates]);

  const selectedTemplate = selectedId ? (templateById.get(selectedId) ?? null) : null;

  const placeholders = useMemo(
    () => (selectedTemplate ? extractTemplatePlaceholders(selectedTemplate) : []),
    [selectedTemplate],
  );

  const mergedVariables = useMemo<SoapTemplateVariables>(() => {
    const merged: SoapTemplateVariables = {
      visit_date: new Date().toISOString().slice(0, 10),
      ...variables,
    };
    for (const [k, v] of Object.entries(variableOverrides)) {
      merged[k] = v;
    }
    return merged;
  }, [variables, variableOverrides]);

  const handleInsertSelected = useCallback(
    (template: SoapTemplate) => {
      const rendered = interpolateSoapTemplate(template, mergedVariables);
      onInsert(rendered, template);
    },
    [mergedVariables, onInsert],
  );

  const handleSelectChange = (nextId: string) => {
    setSelectedId(nextId);
    const tpl = templateById.get(nextId);
    if (!tpl) return;
    // Insert immediately when no unresolved placeholders need user input
    const keys = extractTemplatePlaceholders(tpl);
    const hasMissing = keys.some((k) => {
      const val = mergedVariables[k];
      return val === undefined || val === null || String(val).trim() === '';
    });
    if (!hasMissing) {
      handleInsertSelected(tpl);
    }
  };

  const handleSaveTemplate = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmedName = newName.trim();
    if (!trimmedName) return;

    const created: SoapTemplate = {
      id: createTemplateId(),
      name: trimmedName,
      category: newCategory.trim() || 'Personal',
      sections: {
        subjective: newSubjective.trim(),
        objective: newObjective.trim(),
        assessment: newAssessment.trim(),
        plan: newPlan.trim(),
      },
      isCustom: true,
      updatedAt: new Date().toISOString(),
    };

    const nextList = [created, ...personalTemplates];
    setIsSaving(true);
    setStorageError(null);
    try {
      await activeStore.save(effectiveOwner, nextList);
      setPersonalTemplates(nextList);
      setSelectedId(created.id);
      setShowCreateForm(false);
      setNewName('');
      setNewCategory('Personal');
      setNewSubjective('');
      setNewObjective('');
      setNewAssessment('');
      setNewPlan('');
    } catch {
      setStorageError('Failed to save template to encrypted local store.');
    } finally {
      setIsSaving(false);
    }
  };

  const handleDeleteTemplate = async (id: string) => {
    const nextList = personalTemplates.filter((t) => t.id !== id);
    setStorageError(null);
    try {
      await activeStore.save(effectiveOwner, nextList);
      setPersonalTemplates(nextList);
      if (selectedId === id) {
        setSelectedId('');
      }
    } catch {
      setStorageError('Failed to update encrypted template store.');
    }
  };

  return (
    <div className="rounded-lg border border-border bg-surface-card p-3 mb-2 space-y-2.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 text-xs font-semibold text-text-1">
          <FileText className="w-3.5 h-3.5 text-primary-400 shrink-0" />
          <span>SOAP Note Quick-Insert Templates</span>
          <span
            className="inline-flex items-center gap-0.5 text-2xs font-normal text-text-3"
            title="Personal templates are AES-256-GCM encrypted in your browser"
          >
            <Lock className="w-3 h-3" />
            Encrypted
          </span>
        </div>
        <button
          type="button"
          onClick={() => setShowCreateForm((prev) => !prev)}
          className="inline-flex items-center gap-1 text-2xs font-medium text-primary-400 hover:text-primary-300"
        >
          <Plus className="w-3 h-3" />
          {showCreateForm ? 'Cancel' : 'New Template'}
        </button>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <select
          aria-label="SOAP note templates"
          value={selectedId}
          onChange={(e) => handleSelectChange(e.target.value)}
          className="flex-1 min-w-48 rounded-md border border-border bg-surface-inset px-2.5 py-1.5 text-xs text-text-1 focus:outline-none focus:ring-2 focus:ring-border-focus"
        >
          <option value="">Select a SOAP template to insert…</option>
          {personalTemplates.length > 0 && (
            <optgroup label="My Encrypted Templates">
              {personalTemplates.map((tpl) => (
                <option key={tpl.id} value={tpl.id}>
                  [{tpl.category}] {tpl.name}
                </option>
              ))}
            </optgroup>
          )}
          <optgroup label="Standard Clinical Templates">
            {DEFAULT_SOAP_TEMPLATES.map((tpl) => (
              <option key={tpl.id} value={tpl.id}>
                [{tpl.category}] {tpl.name}
              </option>
            ))}
          </optgroup>
        </select>

        {selectedTemplate && (
          <>
            <button
              type="button"
              onClick={() => handleInsertSelected(selectedTemplate)}
              className="rounded-md bg-green px-3 py-1.5 text-xs font-semibold text-[#030D09] hover:bg-green-600 transition-colors"
            >
              Insert SOAP
            </button>
            {selectedTemplate.isCustom && (
              <button
                type="button"
                onClick={() => void handleDeleteTemplate(selectedTemplate.id)}
                aria-label={`Delete template ${selectedTemplate.name}`}
                className="rounded-md border border-border p-1.5 text-text-3 hover:text-red-500 hover:border-red-400 transition-colors"
              >
                <Trash2 className="w-3.5 h-3.5" />
              </button>
            )}
          </>
        )}
      </div>

      {selectedTemplate && placeholders.length > 0 && (
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 pt-1 border-t border-border/60">
          {placeholders.map((key) => {
            const contextDefault =
              variables[key] !== undefined && variables[key] !== null
                ? String(variables[key])
                : key === 'visit_date'
                  ? String(mergedVariables.visit_date ?? '')
                  : '';
            const currentVal = variableOverrides[key] ?? contextDefault;
            return (
              <label key={key} className="block text-2xs text-text-2">
                <span className="font-medium">
                  {formatPlaceholderLabel(key)}{' '}
                  <code className="font-mono text-text-3">{`{{${key}}}`}</code>
                </span>
                <input
                  type="text"
                  aria-label={`Placeholder ${key}`}
                  value={currentVal}
                  onChange={(e) =>
                    setVariableOverrides((prev) => ({ ...prev, [key]: e.target.value }))
                  }
                  placeholder={`Enter ${formatPlaceholderLabel(key).toLowerCase()}`}
                  className="mt-0.5 w-full rounded border border-border bg-surface-inset px-2 py-1 text-xs text-text-1 focus:outline-none focus:ring-1 focus:ring-border-focus"
                />
              </label>
            );
          })}
        </div>
      )}

      {storageError && (
        <p role="alert" className="text-2xs text-amber-600">
          {storageError}
        </p>
      )}

      {showCreateForm && (
        <div
          role="region"
          aria-label="Create personal SOAP template"
          className="space-y-2 rounded-md border border-border bg-surface-inset p-3 text-xs"
        >
          <p className="text-2xs text-text-3">
            Tip: Use placeholders like <code className="font-mono">{'{{patient_age}}'}</code>,{' '}
            <code className="font-mono">{'{{diagnosis}}'}</code>, or{' '}
            <code className="font-mono">{'{{visit_date}}'}</code>.
          </p>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
            <input
              type="text"
              aria-label="Template name"
              value={newName}
              onChange={(e) => setNewName(e.target.value)}
              placeholder="Template name *"
              className="rounded border border-border bg-surface-card px-2.5 py-1.5 text-xs text-text-1"
            />
            <input
              type="text"
              aria-label="Template category"
              value={newCategory}
              onChange={(e) => setNewCategory(e.target.value)}
              placeholder="Category (e.g. Cardiology)"
              className="rounded border border-border bg-surface-card px-2.5 py-1.5 text-xs text-text-1"
            />
          </div>
          <textarea
            rows={2}
            aria-label="Subjective section"
            value={newSubjective}
            onChange={(e) => setNewSubjective(e.target.value)}
            placeholder="Subjective (e.g. {{patient_age}}yo patient presents with…)"
            className="w-full rounded border border-border bg-surface-card px-2.5 py-1.5 text-xs text-text-1"
          />
          <textarea
            rows={2}
            aria-label="Objective section"
            value={newObjective}
            onChange={(e) => setNewObjective(e.target.value)}
            placeholder="Objective (vitals, exam findings…)"
            className="w-full rounded border border-border bg-surface-card px-2.5 py-1.5 text-xs text-text-1"
          />
          <textarea
            rows={2}
            aria-label="Assessment section"
            value={newAssessment}
            onChange={(e) => setNewAssessment(e.target.value)}
            placeholder="Assessment ({{diagnosis}}…)"
            className="w-full rounded border border-border bg-surface-card px-2.5 py-1.5 text-xs text-text-1"
          />
          <textarea
            rows={2}
            aria-label="Plan section"
            value={newPlan}
            onChange={(e) => setNewPlan(e.target.value)}
            placeholder="Plan (treatment, follow-up…)"
            className="w-full rounded border border-border bg-surface-card px-2.5 py-1.5 text-xs text-text-1"
          />
          <div className="flex justify-end gap-2">
            <button
              type="button"
              onClick={() => setShowCreateForm(false)}
              className="rounded border border-border px-2.5 py-1 text-xs text-text-2"
            >
              Cancel
            </button>
            <button
              type="button"
              disabled={!newName.trim() || isSaving}
              onClick={(e) => void handleSaveTemplate(e)}
              className="rounded bg-green px-3 py-1 text-xs font-semibold text-[#030D09] disabled:opacity-50"
            >
              {isSaving ? 'Encrypting…' : 'Save Template'}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
