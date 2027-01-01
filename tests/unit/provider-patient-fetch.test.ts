import { afterEach, expect, it, vi } from 'vitest';
import { defaultFetch } from '../../src/intelligence/providers/http.js';

afterEach(() => vi.unstubAllGlobals());

it('gives model calls their own pool, so Node does not stop a slow answer after 5 minutes', async () => {
  const seen = vi.fn(async (_url: string, _init?: RequestInit) => new Response('ok'));
  vi.stubGlobal('fetch', seen);
  await defaultFetch('http://localhost/', { method: 'POST' });
  const init = seen.mock.calls[0]![1] as RequestInit & { dispatcher?: object };
  expect(init.method).toBe('POST');
  const shared = (globalThis as Record<symbol, unknown>)[Symbol.for('undici.globalDispatcher.1')];
  expect(init.dispatcher?.constructor.name).toBe('Agent');
  expect(init.dispatcher).not.toBe(shared);
});
