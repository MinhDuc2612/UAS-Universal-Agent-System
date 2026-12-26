import { render, screen } from '@testing-library/react';
import { it, expect } from 'vitest';
import RunCheck from './RunCheck';

it.each([
  ['queued', 'Queued'],
  ['running', 'Running'],
  ['done', 'Done'],
  ['error', 'Failed'],
] as const)('names and draws %s', (status, name) => {
  render(<RunCheck status={status} />);
  const mark = screen.getByRole('img', { name });
  const [pen, bar] = mark.querySelectorAll('path');
  if (status === 'done' || status === 'error') {
    expect(pen).toHaveStyle({ opacity: '1' });
    expect(pen?.getAttribute('d')).toContain(status === 'error' ? 'L15.25 15.25' : 'L16.5 8.75');
    expect(bar).toHaveStyle({ opacity: status === 'error' ? '1' : '0' });
  } else expect(mark.querySelector('circle')).toHaveStyle({ opacity: '1' });
});
