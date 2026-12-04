import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useState } from 'react';
import { Modal } from './shared';

afterEach(cleanup);

function ModalHarness({ onClose }: { onClose: () => void }) {
  const [open, setOpen] = useState(false);

  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>
        Open dialog
      </button>
      {open && (
        <Modal
          title="Example dialog"
          onClose={() => {
            onClose();
            setOpen(false);
          }}
        >
          <button type="button">Last action</button>
        </Modal>
      )}
    </>
  );
}

describe('Modal', () => {
  it('traps keyboard focus, closes with Escape, and restores focus to the opener', () => {
    const onClose = vi.fn();
    render(<ModalHarness onClose={onClose} />);

    const opener = screen.getByRole('button', { name: 'Open dialog' });
    opener.focus();
    fireEvent.click(opener);

    const dialog = screen.getByRole('dialog', { name: 'Example dialog' });
    const closeButton = screen.getByRole('button', { name: 'Close' });
    const lastAction = screen.getByRole('button', { name: 'Last action' });
    expect(document.activeElement).toBe(closeButton);

    lastAction.focus();
    fireEvent.keyDown(lastAction, { key: 'Tab' });
    expect(document.activeElement).toBe(closeButton);

    fireEvent.keyDown(closeButton, { key: 'Tab', shiftKey: true });
    expect(document.activeElement).toBe(lastAction);

    fireEvent.keyDown(dialog, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledOnce();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.activeElement).toBe(opener);
  });
});
