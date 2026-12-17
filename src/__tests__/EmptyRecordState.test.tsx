import { fireEvent, render, screen } from '@testing-library/react';
import { EmptyRecordState } from '@/components/records/EmptyRecordState';

describe('EmptyRecordState (#287)', () => {
  it('renders a theme-aware SVG illustration and onboarding copy', () => {
    render(<EmptyRecordState />);

    const illustration = screen.getByRole('img', {
      name: 'Encrypted medical ledger illustration',
    });
    expect(illustration).toBeInTheDocument();
    expect(illustration.tagName.toLowerCase()).toBe('svg');
    expect(screen.getByText('No Medical Records Yet')).toBeInTheDocument();
  });

  it('renders the 3 actionable onboarding cards with light and dark contrast classes', () => {
    const { container } = render(<EmptyRecordState />);

    const section = container.querySelector('section');
    expect(section?.className).toContain('bg-white');
    expect(section?.className).toContain('dark:bg-[var(--bg-card)]');
    expect(section?.className).toContain('text-slate-900');
    expect(section?.className).toContain('dark:text-text-1');

    const bookCard = screen.getByRole('link', { name: /Book Appointment/i });
    const uploadCard = screen.getByRole('link', { name: /Upload Records/i });
    const ehrCard = screen.getByRole('link', { name: /Connect EHR/i });

    expect(bookCard).toHaveAttribute('href', '/dashboard/patient/appointments');
    expect(uploadCard).toHaveAttribute('href', '/dashboard/patient/records?action=upload');
    expect(ehrCard).toHaveAttribute('href', '/dashboard/patient/records?action=ehr');
  });

  it('invokes action callbacks when provided for each onboarding card', () => {
    const onBookAppointment = jest.fn();
    const onUploadRecords = jest.fn();
    const onConnectEhr = jest.fn();

    render(
      <EmptyRecordState
        onBookAppointment={onBookAppointment}
        onUploadRecords={onUploadRecords}
        onConnectEhr={onConnectEhr}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /Book Appointment/i }));
    fireEvent.click(screen.getByRole('button', { name: /Upload Records/i }));
    fireEvent.click(screen.getByRole('button', { name: /Connect EHR/i }));

    expect(onBookAppointment).toHaveBeenCalledTimes(1);
    expect(onUploadRecords).toHaveBeenCalledTimes(1);
    expect(onConnectEhr).toHaveBeenCalledTimes(1);
  });

  it('supports optional secondary action buttons when handlers are passed', () => {
    const onAddRecord = jest.fn();
    const onManageAccess = jest.fn();

    render(
      <EmptyRecordState
        onAddRecord={onAddRecord}
        onManageAccess={onManageAccess}
        showActions
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Add Record' }));
    fireEvent.click(screen.getByRole('button', { name: 'Manage Access Grants' }));

    expect(onAddRecord).toHaveBeenCalledTimes(1);
    expect(onManageAccess).toHaveBeenCalledTimes(1);
  });
});
