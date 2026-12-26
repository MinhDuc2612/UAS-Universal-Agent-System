import { render, screen } from '@testing-library/react';
import { it, expect } from 'vitest';
import { Terminal } from './terminal';

it('colours ANSI text and shows markup as plain text', () => {
  const { container } = render(<Terminal output={'\x1b[31mfailed\x1b[0m\n<script>alert(1)</script>'} />);
  expect(screen.getByText('failed')).toHaveStyle({ color: 'rgb(187, 0, 0)' });
  expect(screen.getByText('<script>alert(1)</script>').tagName).toBe('SPAN');
  expect(container.querySelector('script')).toBeNull();
});
