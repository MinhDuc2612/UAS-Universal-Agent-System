import { expect, it } from 'vitest';
import { version as react } from 'react';
import { version as dom } from 'react-dom';
import { render } from '@testing-library/react';
it('renders with the same pinned React and DOM runtime', () => {
  expect(react).toBe('19.3.1');
  expect(dom).toBe(react);
  const { getByRole, unmount } = render(<button>Start</button>);
  expect(getByRole('button').textContent).toBe('Start');
  unmount();
});
