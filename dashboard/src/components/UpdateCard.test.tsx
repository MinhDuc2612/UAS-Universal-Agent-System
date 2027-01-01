import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { UpdateState } from '../../../src/control/chat/contract';
import { api } from '../api/client';
import { UPDATED, UpdateCard } from './UpdateCard';

const idle: UpdateState = { kind: 'git', version: '0.1.0 (abc1234)', pid: 1, phase: 'idle' };
const found = { changes: 2, commit: 'def', notes: ['feat: schedules'] };
const settle = (ms = 0) => act(() => vi.advanceTimersByTimeAsync(ms));

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  sessionStorage.clear();
});

it('finds a version, installs it, and opens the page of the new UAS', async () => {
  const info = vi.spyOn(api, 'update').mockResolvedValue(idle);
  vi.spyOn(api, 'updateCheck').mockResolvedValue({ ...idle, found });
  vi.spyOn(api, 'updateStart').mockResolvedValue({ ...idle, phase: 'working', found });
  render(<UpdateCard disabled={false} />);
  await settle();
  fireEvent.click(screen.getByRole('button', { name: 'Check for updates' }));
  await settle();
  expect(screen.getByText('feat: schedules')).toBeInTheDocument();
  info.mockResolvedValue({ ...idle, phase: 'working', found });
  fireEvent.click(screen.getByRole('button', { name: 'Update now' }));
  await settle();
  expect(screen.getByRole('status')).toHaveTextContent('You can keep working.');
  expect(screen.queryByRole('button')).toBeNull();

  info.mockRejectedValue(new Error('Failed to fetch')); // UAS starts again
  await settle(2000);
  expect(sessionStorage.getItem(UPDATED)).toBeNull();
  info.mockResolvedValue({ ...idle, pid: 2 });
  await settle(2000);
  expect(sessionStorage.getItem(UPDATED)).toBe('1');
});

it('the new page says that it is new, once', async () => {
  sessionStorage.setItem(UPDATED, '1');
  Element.prototype.scrollIntoView = vi.fn();
  vi.spyOn(api, 'update').mockResolvedValue({ ...idle, pid: 2 });
  render(<UpdateCard disabled={false} />);
  await settle();
  expect(screen.getByText('You have the newest version.')).toBeInTheDocument();
  expect(sessionStorage.getItem(UPDATED)).toBeNull();
  vi.spyOn(api, 'updateCheck').mockResolvedValue({ ...idle, pid: 2, found });
  fireEvent.click(screen.getByRole('button', { name: 'Check for updates' }));
  await settle();
  expect(screen.queryByText('You have the newest version.')).toBeNull();
});

it.each([
  ['own changes', { ...idle, found: { ...found, blocked: 'update.changed' as const } }, /changes of your own/],
  ['a build that failed', { ...idle, error: { key: 'update.failed' as const, details: 'TS1005' } }, /UAS is as before/],
])('%s: no button that installs', async (_, state, text) => {
  vi.spyOn(api, 'update').mockResolvedValue(state);
  render(<UpdateCard disabled={false} />);
  await settle();
  expect(screen.getByText(text)).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Update now' })).toBeNull();
  expect(screen.getByRole('button', { name: 'Check for updates' })).toBeEnabled();
});

it('the Mac app gets a link to the installer; a company server gets nothing', async () => {
  const url = 'https://github.com/x/UAS-mac-arm64.dmg';
  const info = vi.spyOn(api, 'update').mockResolvedValue({ ...idle, kind: 'app', found: { changes: 1, url } });
  const { unmount } = render(<UpdateCard disabled={false} />);
  await settle();
  expect(screen.getByRole('link', { name: 'Download' })).toHaveAttribute('href', url);
  unmount();
  info.mockResolvedValue({ ...idle, kind: 'none' });
  const { container } = render(<UpdateCard disabled={false} />);
  await settle();
  expect(container).toBeEmptyDOMElement();
});

it('the app that can get its new version itself has the button', async () => {
  const state: UpdateState = { ...idle, kind: 'app', found: { changes: 1, notes: ['UAS 9.0.0'] } };
  vi.spyOn(api, 'update').mockResolvedValue(state);
  const start = vi.spyOn(api, 'updateStart').mockResolvedValue({ ...state, phase: 'working' });
  render(<UpdateCard disabled={false} />);
  await settle();
  expect(screen.getByText('UAS 9.0.0')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Update now' }));
  await settle();
  expect(start).toHaveBeenCalledOnce();
});
