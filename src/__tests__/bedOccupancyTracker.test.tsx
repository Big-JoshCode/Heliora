import { fireEvent, render, screen, within } from '@testing-library/react';
import BedOccupancyTracker, {
  calculateHospitalCapacitySummary,
  calculateOccupancyPercent,
  classifyOccupancySeverity,
  ICU_CRITICAL_THRESHOLD,
  shouldTriggerIcuAlert,
  type WardCapacityInput,
} from '@/components/hospital/BedOccupancyTracker';

describe('hospital bed capacity calculation (#324)', () => {
  it('calculates occupancy percentage with 1-decimal precision and boundary clamping', () => {
    expect(calculateOccupancyPercent(18, 20)).toBe(90);
    expect(calculateOccupancyPercent(19, 20)).toBe(95);
    expect(calculateOccupancyPercent(2, 3)).toBe(66.7);
    expect(calculateOccupancyPercent(0, 20)).toBe(0);
    expect(calculateOccupancyPercent(25, 20)).toBe(100); // clamped to max
    expect(calculateOccupancyPercent(-4, 20)).toBe(0); // clamped to min
    expect(calculateOccupancyPercent(5, 0)).toBe(0); // zero capacity safe
    expect(calculateOccupancyPercent(Number.NaN, 20)).toBe(0);
  });

  it('classifies occupancy severity thresholds accurately', () => {
    expect(classifyOccupancySeverity(0)).toBe('normal');
    expect(classifyOccupancySeverity(74.9)).toBe('normal');
    expect(classifyOccupancySeverity(75)).toBe('warning');
    expect(classifyOccupancySeverity(90)).toBe('warning');
    expect(classifyOccupancySeverity(90.1)).toBe('critical');
    expect(classifyOccupancySeverity(100)).toBe('critical');
  });

  it('triggers ICU alert strictly when occupancy exceeds 90%', () => {
    expect(ICU_CRITICAL_THRESHOLD).toBe(90);
    expect(shouldTriggerIcuAlert(18, 20)).toBe(false); // exactly 90.0%
    expect(shouldTriggerIcuAlert(19, 20)).toBe(true); // 95.0%
    expect(shouldTriggerIcuAlert(91, 100)).toBe(true); // 91.0%
    expect(shouldTriggerIcuAlert(90, 100)).toBe(false); // 90.0%
  });

  it('computes hospital-wide summary across ICU, General Ward, and Emergency Bay in one pass', () => {
    const units: WardCapacityInput[] = [
      { id: 'icu', label: 'ICU', occupiedBeds: 19, totalBeds: 20 },
      { id: 'general_ward', label: 'General Ward', occupiedBeds: 60, totalBeds: 100 },
      { id: 'emergency_bay', label: 'Emergency Bay', occupiedBeds: 20, totalBeds: 25 },
    ];

    const summary = calculateHospitalCapacitySummary(units);
    expect(summary.totalOccupied).toBe(99);
    expect(summary.totalCapacity).toBe(145);
    expect(summary.totalAvailable).toBe(46);
    expect(summary.overallOccupancyPercent).toBe(68.3);
    expect(summary.icuOccupancyPercent).toBe(95);
    expect(summary.icuAlertActive).toBe(true);

    const [icu, general, er] = summary.units;
    expect(icu).toMatchObject({ availableBeds: 1, severity: 'critical', isCriticalAlert: true });
    expect(general).toMatchObject({ availableBeds: 40, severity: 'normal', isCriticalAlert: false });
    expect(er).toMatchObject({ availableBeds: 5, severity: 'warning', isCriticalAlert: false });
  });
});

describe('BedOccupancyTracker component', () => {
  const baseUnits: WardCapacityInput[] = [
    { id: 'icu', label: 'ICU', occupiedBeds: 18, totalBeds: 20 }, // 90% (no alert yet)
    { id: 'general_ward', label: 'General Ward', occupiedBeds: 70, totalBeds: 100 },
    { id: 'emergency_bay', label: 'Emergency Bay', occupiedBeds: 20, totalBeds: 25 },
  ];

  it('renders gauge cards for ICU, General Ward, and Emergency Bay', () => {
    render(<BedOccupancyTracker initialUnits={baseUnits} />);

    expect(screen.getByTestId('ward-card-icu')).toBeInTheDocument();
    expect(screen.getByTestId('ward-card-general_ward')).toBeInTheDocument();
    expect(screen.getByTestId('ward-card-emergency_bay')).toBeInTheDocument();

    expect(screen.getByRole('meter', { name: 'ICU bed occupancy' })).toHaveAttribute(
      'aria-valuenow',
      '90',
    );
    expect(screen.getByRole('meter', { name: 'General Ward bed occupancy' })).toHaveAttribute(
      'aria-valuenow',
      '70',
    );
    expect(screen.getByRole('meter', { name: 'Emergency Bay bed occupancy' })).toHaveAttribute(
      'aria-valuenow',
      '80',
    );

    // At exactly 90%, ICU critical alert must NOT be shown
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('triggers critical ICU alert when ICU occupancy crosses above 90%', () => {
    render(<BedOccupancyTracker initialUnits={baseUnits} />);

    const icuCard = screen.getByTestId('ward-card-icu');
    fireEvent.click(within(icuCard).getByRole('button', { name: 'Admit bed in ICU' }));

    const alert = screen.getByRole('alert');
    expect(alert).toHaveTextContent('Critical ICU Capacity Alert: 95% occupied');
    expect(screen.getByRole('meter', { name: 'ICU bed occupancy' })).toHaveAttribute(
      'aria-valuenow',
      '95',
    );

    // Discharging back to 18/20 (90%) clears the alert
    fireEvent.click(within(icuCard).getByRole('button', { name: 'Discharge bed in ICU' }));
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('toggles ambulance diversion status manually and via the ICU alert shortcut', () => {
    const onDiversionChange = jest.fn();
    render(
      <BedOccupancyTracker
        initialUnits={[
          { id: 'icu', label: 'ICU', occupiedBeds: 19, totalBeds: 20 },
          { id: 'general_ward', label: 'General Ward', occupiedBeds: 60, totalBeds: 100 },
          { id: 'emergency_bay', label: 'Emergency Bay', occupiedBeds: 22, totalBeds: 25 },
        ]}
        onDiversionChange={onDiversionChange}
      />,
    );

    const toggle = screen.getByRole('switch', { name: 'Toggle ambulance diversion status' });
    expect(toggle).toHaveAttribute('aria-checked', 'false');
    expect(screen.getByText('Accepting Ambulances')).toBeInTheDocument();

    // Activate directly from the ICU critical alert banner
    fireEvent.click(screen.getByRole('button', { name: 'Activate Diversion' }));
    expect(toggle).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByText('Ambulance Diversion ACTIVE')).toBeInTheDocument();
    expect(onDiversionChange).toHaveBeenCalledWith(true);

    // Toggle back off
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-checked', 'false');
    expect(onDiversionChange).toHaveBeenCalledWith(false);
  });
});
