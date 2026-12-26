import '@testing-library/jest-dom/vitest';
import { expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { SharePictures } from './SharePictures';

it('shares with a code, or uses the code of another computer', () => {
  const onSave = vi.fn();
  const code = 'http://100.64.1.2:8791/#secret';
  const { rerender } = render(
    <SharePictures pictures={{ on: true, folder: '/c', share: true, code }} onSave={onSave} />
  );
  expect(screen.getByText(code)).toBeVisible();
  fireEvent.click(screen.getByRole('checkbox'));
  expect(onSave).toHaveBeenLastCalledWith({ share: false });
  rerender(<SharePictures pictures={{ on: true, folder: '/c', share: true, code: null }} onSave={onSave} />);
  expect(screen.getByText(/Turn on Tailscale/)).toBeVisible();

  expect(screen.queryByText(/They need only UAS/)).toBeNull();
  const far = 'https://mac.tail1234.ts.net/#secret';
  rerender(<SharePictures pictures={{ on: true, folder: '/c', share: true, code: far }} onSave={onSave} />);
  expect(screen.getByText(/They need only UAS/)).toBeVisible();

  // No ComfyUI here: there is nothing to share.
  rerender(<SharePictures pictures={{ on: false, folder: null, share: false, code: null }} onSave={onSave} />);
  expect(screen.queryByRole('checkbox')).toBeNull();
  fireEvent.change(screen.getByRole('textbox'), { target: { value: ` ${code} ` } });
  fireEvent.click(screen.getByRole('button', { name: 'Use it' }));
  expect(onSave).toHaveBeenLastCalledWith({ there: code, on: true });
});
