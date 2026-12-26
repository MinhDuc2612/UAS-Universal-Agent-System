import { fireEvent, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { CommandBar } from './CommandBar';

it('keys that an input method uses itself do not run a command or close the box', () => {
  const run = vi.fn();
  const onClose = vi.fn();
  render(<CommandBar commands={[{ id: 'a', label: 'Settings', run }]} onClose={onClose} />);
  const box = screen.getByRole('combobox');
  fireEvent.keyDown(box, { key: 'Enter', isComposing: true });
  fireEvent.keyDown(box, { key: 'Escape', isComposing: true });
  // The Mac app: the word has ended already, only the key code still says so.
  fireEvent.keyDown(box, { key: 'Enter', keyCode: 229 });
  expect(run).not.toHaveBeenCalled();
  expect(onClose).not.toHaveBeenCalled();
  fireEvent.keyDown(box, { key: 'Enter' });
  expect(run).toHaveBeenCalledOnce();
});
