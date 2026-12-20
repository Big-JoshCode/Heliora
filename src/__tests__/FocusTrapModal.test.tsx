import React, { useState } from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { useFocusTrap } from '@/hooks/useFocusTrap';

function FocusTrapTestDialog() {
  const [open, setOpen] = useState(true);
  const dialogRef = useFocusTrap<HTMLDivElement>(open, () => setOpen(false));

  if (!open) return null;

  return (
    <div ref={dialogRef} role="dialog" aria-modal="true" aria-labelledby="trap-title">
      <h2 id="trap-title">Test Dialog</h2>
      <button type="button">First</button>
      <button type="button">Last</button>
    </div>
  );
}

describe('useFocusTrap', () => {
  it('cycles Tab and Shift+Tab at dialog boundaries', () => {
    render(<FocusTrapTestDialog />);
    const first = screen.getByRole('button', { name: 'First' });
    const last = screen.getByRole('button', { name: 'Last' });

    expect(first).toHaveFocus();

    last.focus();
    fireEvent.keyDown(window, { key: 'Tab' });
    expect(first).toHaveFocus();

    fireEvent.keyDown(window, { key: 'Tab', shiftKey: true });
    expect(last).toHaveFocus();
  });

  it('closes with Escape and removes the dialog', () => {
    render(<FocusTrapTestDialog />);

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('restores focus to the previously focused element', () => {
    const trigger = document.createElement('button');
    trigger.textContent = 'Open';
    document.body.appendChild(trigger);
    trigger.focus();

    render(<FocusTrapTestDialog />);
    fireEvent.keyDown(window, { key: 'Escape' });

    expect(trigger).toHaveFocus();
    trigger.remove();
  });
});
