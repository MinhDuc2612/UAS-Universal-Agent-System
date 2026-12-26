import { afterEach, expect, it, vi } from 'vitest';
import { api } from '../api/client';
import { errText } from './usePoll';

afterEach(() => {
  vi.unstubAllGlobals();
  document.documentElement.lang = 'en';
});
const failure = (): Promise<unknown> =>
  api.memory('x'.repeat(600)).then(
    () => undefined,
    (e: unknown) => e
  );

it('says that UAS stopped, not the words of the browser', async () => {
  vi.stubGlobal('fetch', () => Promise.reject(new TypeError('Failed to fetch')));
  document.documentElement.lang = 'vi';
  const text = errText(await failure());
  expect(text).not.toContain('fetch');
  expect(text).toBe('UAS đã dừng.');
});

it('shows what the service says, not the address of the call', async () => {
  vi.stubGlobal('fetch', async () => new Response('{"error":"Too long."}', { status: 500 }));
  expect(errText(await failure())).toBe('Too long.');
});
