import '@testing-library/jest-dom/vitest';
import { expect, it } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { Tip } from './Tip';

it('shows what a hard word means, and hides it with Esc or when you leave', () => {
  render(<Tip term="worktree" />);
  const button = screen.getByRole('button', { name: 'What does this mean?' });
  const text = 'A separate copy of your project to work in safely.';
  expect(screen.queryByText(text)).toBeNull();
  fireEvent.click(button);
  expect(screen.getByText(text)).toHaveAttribute('aria-live', 'polite'); // read out by a screen reader
  fireEvent.keyDown(button, { key: 'Escape' });
  expect(screen.queryByText(text)).toBeNull();
  fireEvent.click(button);
  fireEvent.blur(button);
  expect(screen.queryByText(text)).toBeNull();
});
