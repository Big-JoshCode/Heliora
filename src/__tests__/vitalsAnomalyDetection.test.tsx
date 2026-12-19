import React from 'react';
import { render, screen, fireEvent } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  classifyAgeGroup,
  detectRecordVitalAnomalies,
  evaluateVitalSign,
  parseVitalsFromRecord,
} from '@/lib/biomarkerExtractor';
import RecordCard from '@/components/records/RecordCard';
import type { MedicalRecord } from '@/types';

jest.mock('@/services/api.service', () => ({
  shareRecord: jest.fn(),
}));

jest.mock('@/hooks/useToast', () => ({
  useToast: () => ({ toast: jest.fn() }),
}));

describe('Biometric vital signs anomaly detection across adult & pediatric ranges (#292)', () => {
  it('classifies patient ages into PALS/AHA age groups', () => {
    expect(classifyAgeGroup(0.5)).toBe('infant');
    expect(classifyAgeGroup(2)).toBe('toddler');
    expect(classifyAgeGroup(4)).toBe('preschool');
    expect(classifyAgeGroup(9)).toBe('school_age');
    expect(classifyAgeGroup(15)).toBe('adolescent');
    expect(classifyAgeGroup(35)).toBe('adult');
    expect(classifyAgeGroup(undefined)).toBe('adult');
  });

  it('evaluates heart rate accurately across pediatric vs adult ranges', () => {
    // 130 bpm is normal for toddler (98–140), warning for preschool (80–120), warning for adult (60–100)
    expect(evaluateVitalSign('heartRate', 130, 'toddler').severity).toBe('normal');
    expect(evaluateVitalSign('heartRate', 130, 'preschool').severity).toBe('warning');
    expect(evaluateVitalSign('heartRate', 130, 'adult').severity).toBe('warning');

    // 135 bpm is critical tachycardia for adult (>130), still normal for infant (100–190)
    expect(evaluateVitalSign('heartRate', 135, 'adult').severity).toBe('critical');
    expect(evaluateVitalSign('heartRate', 135, 'infant').severity).toBe('normal');

    // 72 bpm is normal for adult, critical bradycardia for infant (<80)
    expect(evaluateVitalSign('heartRate', 72, 'adult').severity).toBe('normal');
    expect(evaluateVitalSign('heartRate', 72, 'infant').severity).toBe('critical');
  });

  it('evaluates blood pressure, SpO2, respiratory rate, and temperature across adult & pediatric ranges', () => {
    // Adult hypertensive crisis (>=180/120) vs elevated/stage-1 warning (138/86) vs normal (116/74)
    expect(evaluateVitalSign('systolicBp', 116, 'adult').severity).toBe('normal');
    expect(evaluateVitalSign('systolicBp', 138, 'adult').severity).toBe('warning');
    expect(evaluateVitalSign('systolicBp', 186, 'adult').severity).toBe('critical');
    expect(evaluateVitalSign('diastolicBp', 122, 'adult').severity).toBe('critical');

    // Pediatric hypotension & normal infant respiratory rate (40/min normal in infant, critical in adult)
    expect(evaluateVitalSign('respiratoryRate', 40, 'infant').severity).toBe('normal');
    expect(evaluateVitalSign('respiratoryRate', 40, 'adult').severity).toBe('critical');

    // Infant febrile critical bound (>38.5°C) vs adult warning (38.8°C)
    expect(evaluateVitalSign('temperatureC', 38.8, 'infant').severity).toBe('critical');
    expect(evaluateVitalSign('temperatureC', 38.8, 'adult').severity).toBe('warning');

    // SpO2 hypoxia (<92% critical, 93% warning, 98% normal)
    expect(evaluateVitalSign('spo2', 98, 'adult').severity).toBe('normal');
    expect(evaluateVitalSign('spo2', 93, 'school_age').severity).toBe('warning');
    expect(evaluateVitalSign('spo2', 88, 'school_age').severity).toBe('critical');
  });

  it('parses vitals including Fahrenheit conversion and embedded pediatric age', () => {
    const parsed = parseVitalsFromRecord({
      diagnosis: 'Acute bronchiolitis (6-month-old)',
      notes: 'HR: 165 bpm, BP 88/48 mmHg, SpO2: 90%, RR: 48/min, Temp 102.2°F',
    });

    expect(parsed.heartRate).toBe(165);
    expect(parsed.systolicBp).toBe(88);
    expect(parsed.diastolicBp).toBe(48);
    expect(parsed.spo2).toBe(90);
    expect(parsed.respiratoryRate).toBe(48);
    expect(parsed.temperatureC).toBe(39);
    expect(parsed.inferredAgeYears).toBeCloseTo(0.5, 2);

    // Unicode subscript SpO₂ is also parsed accurately
    expect(parseVitalsFromRecord({ diagnosis: 'Hypoxia', notes: 'SpO₂: 87%' }).spo2).toBe(87);

    const summary = detectRecordVitalAnomalies({
      diagnosis: 'Acute bronchiolitis (6-month-old)',
      notes: 'HR: 165 bpm, BP 88/48 mmHg, SpO2: 90%, RR: 48/min, Temp 102.2°F',
    });
    expect(summary.ageGroup).toBe('infant');
    expect(summary.highestSeverity).toBe('critical');
    // HR 165 and RR 48 are normal for an infant, while SpO2 90% and Temp 39°C are critical
    expect(summary.anomalies.map((a) => a.metric)).toEqual(['spo2', 'temperatureC']);
  });
});

describe('RecordCard vital signs anomaly alert badge & tooltip (#292)', () => {
  const renderCard = (record: MedicalRecord, patientAgeYears?: number) =>
    render(
      <QueryClientProvider client={new QueryClient()}>
        <RecordCard record={record} patientAgeYears={patientAgeYears} />
      </QueryClientProvider>,
    );

  const baseRecord: MedicalRecord = {
    id: 'rec-vital-1',
    date: '2026-08-01T00:00:00.000Z',
    doctorName: 'Elena Rostova',
    diagnosis: 'Routine Checkup',
    patientAddress: 'GPATIENT1',
  };

  it('renders no alert badge when vitals are within normal clinical ranges', () => {
    renderCard({
      ...baseRecord,
      notes: 'BP 118/76 mmHg, HR 72 bpm, SpO2 99%, RR 16/min, Temp 36.8°C',
    });

    expect(screen.queryByText(/Vital Warning|Critical Vital/i)).not.toBeInTheDocument();
  });

  it('renders amber warning badge and shows hover tooltip with normal reference values', () => {
    renderCard({
      ...baseRecord,
      notes: 'BP 136/86 mmHg, HR 108 bpm, SpO2 97%',
    });

    const badge = screen.getByRole('button', { name: /Vital Warning/i });
    expect(badge).toHaveAttribute('data-severity', 'warning');

    fireEvent.mouseEnter(badge);
    const tooltip = screen.getByRole('tooltip');
    expect(tooltip).toHaveTextContent('Heart Rate: 108 bpm (warning)');
    expect(tooltip).toHaveTextContent('Normal range: 60–100 bpm');
    expect(tooltip).toHaveTextContent('Normal range: 90–120 mmHg');

    fireEvent.mouseLeave(badge);
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();
  });

  it('renders red critical badge and adjusts reference ranges for pediatric patients', () => {
    const pediatricRecord: MedicalRecord = {
      ...baseRecord,
      id: 'rec-ped-1',
      diagnosis: 'Pediatric Fever Evaluation',
      notes: 'HR 130 bpm, SpO2 89%',
    };

    // Toddler (2y): HR 130 is NORMAL (98–140), SpO2 89% is CRITICAL (<92%)
    renderCard(pediatricRecord, 2);

    const badge = screen.getByRole('button', { name: /Critical Vital/i });
    expect(badge).toHaveAttribute('data-severity', 'critical');

    fireEvent.focus(badge);
    const tooltip = screen.getByRole('tooltip');
    expect(tooltip).toHaveTextContent('Toddler (1–2y)');
    expect(tooltip).toHaveTextContent('SpO₂: 89 % (critical)');
    expect(tooltip).toHaveTextContent('Normal range: 95–100 %');
    // HR 130 should NOT be listed as an anomaly for a 2-year-old
    expect(tooltip).not.toHaveTextContent('Heart Rate');
  });
});
