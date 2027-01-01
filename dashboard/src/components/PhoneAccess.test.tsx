import '@testing-library/jest-dom/vitest';
import { afterEach, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { copyText } from '../copy';
import { PhoneAccess } from './PhoneAccess';

afterEach(() => vi.unstubAllGlobals());

it('shows a code to scan only when the phone can come in', () => {
  const onSave = vi.fn();
  const { rerender } = render(
    <PhoneAccess phone={{ on: false, relay: null, link: null }} disabled={false} onSave={onSave} />
  );
  expect(screen.queryByRole('img')).toBeNull();
  fireEvent.click(screen.getByRole('checkbox'));
  expect(onSave).toHaveBeenLastCalledWith(true);
  // On, but no door is ready yet.
  rerender(<PhoneAccess phone={{ on: true, relay: null, link: null }} disabled={false} onSave={onSave} />);
  expect(screen.queryByRole('img')).toBeNull();
  expect(screen.getByText(/The phone door opens/)).toBeVisible();
  // The way through the site: works with nothing but the browser.
  const relay = 'https://uas-duxora1.vercel.app/r/1234567890abcdefgh/#phone=' + 'a'.repeat(32);
  rerender(<PhoneAccess phone={{ on: true, relay, link: null }} disabled={false} onSave={onSave} />);
  expect(screen.getAllByRole('img', { name: 'Phone' })).toHaveLength(1);
  expect(screen.getByText(/Scan this code with the camera of the phone/)).toBeVisible();
  expect(screen.getByText(/Do not show this code/)).toBeVisible();
  // With Tailscale there is a second way in.
  const link = 'http://100.64.1.2:8792/#phone=' + 'b'.repeat(32);
  rerender(<PhoneAccess phone={{ on: true, relay, link }} disabled={false} onSave={onSave} />);
  expect(screen.getAllByRole('img', { name: 'Phone' })).toHaveLength(2);
  expect(screen.getByText(/Or over Tailscale/)).toBeVisible();
  expect(screen.getByText(/Scan this code with the camera of the phone/)).toBeVisible();
});

it('copies on a phone, where the browser has no clipboard', async () => {
  vi.stubGlobal('navigator', { clipboard: undefined });
  let copied = '';
  document.execCommand = vi.fn(() => {
    copied = (document.activeElement as HTMLTextAreaElement).value;
    return true;
  });
  await copyText('hello');
  expect(copied).toBe('hello');
  expect(document.querySelector('textarea')).toBeNull();
});
