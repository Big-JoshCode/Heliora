import { fireEvent, render, screen, within } from '@testing-library/react';
import {
  groupEventsByMonthYear,
  inferTimelineCategory,
  MedicalTimeline,
  type MedicalTimelineEvent,
} from '@/components/patient/MedicalTimeline';

const sampleEvents: MedicalTimelineEvent[] = [
  {
    id: 'ev-1',
    title: 'Comprehensive Metabolic Panel',
    provider: 'Dr. Sarah Smith',
    date: '2025-06-03',
    category: 'Labs',
    summary: 'Fasting glucose and electrolytes within normal reference ranges.',
    status: 'verified',
  },
  {
    id: 'ev-2',
    title: 'Lisinopril 10mg Refill',
    provider: 'Dr. Sarah Smith',
    date: '2025-05-15',
    category: 'Prescriptions',
    summary: '90-day supply sent to Heliora Pharmacy.',
    status: 'pending',
  },
  {
    id: 'ev-3',
    title: 'Annual Physical Examination',
    provider: 'Dr. Emily Chen',
    date: '2025-05-01',
    category: 'Consultations',
    summary: 'Routine wellness exam, vitals stable.',
    status: 'verified',
  },
  {
    id: 'ev-4',
    title: 'Cardiology Follow-up',
    provider: 'Dr. James Wilson',
    date: '2025-04-20',
    category: 'Consultations',
    status: 'verified',
  },
];

describe('MedicalTimeline (#285)', () => {
  it('groups events chronologically by month and year (newest first)', () => {
    const groups = groupEventsByMonthYear(sampleEvents);
    expect(groups.map((g) => g.label)).toEqual(['June 2025', 'May 2025', 'April 2025']);
    expect(groups[1]?.events.map((e) => e.id)).toEqual(['ev-2', 'ev-3']);
  });

  it('infers categories from record metadata', () => {
    expect(inferTimelineCategory({ type: 'Blood Test Results' })).toBe('Labs');
    expect(inferTimelineCategory({ diagnosis: 'MRI Scan Report' })).toBe('Labs');
    expect(inferTimelineCategory({ type: 'Prescription', prescription: 'Amoxicillin' })).toBe('Prescriptions');
    expect(inferTimelineCategory({ type: 'Annual Physical' })).toBe('Consultations');
  });

  it('renders month/year groups and accessible ARIA landmarks', () => {
    render(<MedicalTimeline events={sampleEvents} />);

    const region = screen.getByRole('region', { name: 'Medical Timeline' });
    expect(region).toBeInTheDocument();

    const filterGroup = screen.getByRole('group', { name: 'Filter timeline by category' });
    expect(within(filterGroup).getByRole('button', { name: /All/i })).toHaveAttribute('aria-pressed', 'true');
    expect(within(filterGroup).getByRole('button', { name: /Consultations/i })).toHaveAttribute('aria-pressed', 'false');
    expect(within(filterGroup).getByRole('button', { name: /Labs/i })).toHaveAttribute('aria-pressed', 'false');
    expect(within(filterGroup).getByRole('button', { name: /Prescriptions/i })).toHaveAttribute('aria-pressed', 'false');

    expect(screen.getByRole('heading', { name: 'June 2025' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'May 2025' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'April 2025' })).toBeInTheDocument();
    expect(screen.getByText('Showing 4 of 4 records')).toBeInTheDocument();
  });

  it('filters timeline entries using category pills', () => {
    render(<MedicalTimeline events={sampleEvents} />);

    fireEvent.click(screen.getByRole('button', { name: /Labs/i }));
    expect(screen.getByRole('button', { name: /Labs/i })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByText('Showing 1 of 4 records in Labs')).toBeInTheDocument();
    expect(screen.getByText('Comprehensive Metabolic Panel')).toBeInTheDocument();
    expect(screen.queryByText('Annual Physical Examination')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /Prescriptions/i }));
    expect(screen.getByText('Showing 1 of 4 records in Prescriptions')).toBeInTheDocument();
    expect(screen.getByText('Lisinopril 10mg Refill')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /Consultations/i }));
    expect(screen.getByText('Showing 2 of 4 records in Consultations')).toBeInTheDocument();
    expect(screen.getByText('Annual Physical Examination')).toBeInTheDocument();
    expect(screen.getByText('Cardiology Follow-up')).toBeInTheDocument();
  });

  it('supports keyboard navigation across timeline events and filter pills', () => {
    const onSelect = jest.fn();
    render(<MedicalTimeline events={sampleEvents} onSelectEvent={onSelect} />);

    // Arrow key navigation on filter pills
    const allPill = screen.getByRole('button', { name: /All/i });
    const consultationsPill = screen.getByRole('button', { name: /Consultations/i });
    const prescriptionsPill = screen.getByRole('button', { name: /Prescriptions/i });

    allPill.focus();
    fireEvent.keyDown(allPill, { key: 'ArrowRight' });
    expect(document.activeElement).toBe(consultationsPill);

    fireEvent.keyDown(consultationsPill, { key: 'End' });
    expect(document.activeElement).toBe(prescriptionsPill);

    fireEvent.keyDown(prescriptionsPill, { key: 'Home' });
    expect(document.activeElement).toBe(allPill);

    // ArrowDown / ArrowUp / Home / End navigation across timeline event buttons
    const firstItem = screen.getByRole('button', { name: /Comprehensive Metabolic Panel/i });
    const secondItem = screen.getByRole('button', { name: /Lisinopril 10mg Refill/i });
    const lastItem = screen.getByRole('button', { name: /Cardiology Follow-up/i });

    firstItem.focus();
    fireEvent.keyDown(firstItem, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(secondItem);

    fireEvent.keyDown(secondItem, { key: 'End' });
    expect(document.activeElement).toBe(lastItem);

    fireEvent.keyDown(lastItem, { key: 'Home' });
    expect(document.activeElement).toBe(firstItem);

    // Clicking/activating toggles aria-expanded and reveals summary
    expect(firstItem).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(firstItem);
    expect(firstItem).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByText(/Fasting glucose and electrolytes/)).toBeInTheDocument();
    expect(onSelect).toHaveBeenCalledWith(sampleEvents[0]);
  });

  it('renders an empty filter state with a reset action when a category has no events', () => {
    render(<MedicalTimeline events={[sampleEvents[0]!]} initialCategory="Prescriptions" />);
    expect(screen.getByRole('status')).toHaveTextContent('No prescriptions events found.');
    fireEvent.click(screen.getByRole('button', { name: 'Show all categories' }));
    expect(screen.getByText('Comprehensive Metabolic Panel')).toBeInTheDocument();
  });
});
