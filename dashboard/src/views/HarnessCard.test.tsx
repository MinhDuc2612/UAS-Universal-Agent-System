import '@testing-library/jest-dom/vitest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { HarnessCard } from './HarnessCard';

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const proposal = (id: string, status: string, extra: Record<string, unknown> = {}) => ({
  id,
  at: '2026-12-24T10:00:00.000Z',
  reason: `reason ${id}`,
  source: 'data',
  changes: [{ setting: 'defaultModel', from: 'big', to: 'small' }],
  status,
  ...extra,
});
const result = (regressions: string[] = []) => ({
  at: '',
  before: { model: 'big', passed: 2, total: 2 },
  after: { model: 'small', passed: 2 - regressions.length, total: 2 },
  regressions,
  base: {},
});

/** Answers by method and path; records every call. */
function server(proposals: unknown[], replies: Record<string, Response> = {}) {
  const calls: { method: string; path: string; body?: unknown }[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      const path = new URL(url, 'http://x').pathname;
      const method = init?.method ?? 'GET';
      calls.push({ method, path, ...(init?.body ? { body: JSON.parse(String(init.body)) } : {}) });
      return replies[`${method} ${path}`] ?? json(method === 'GET' ? { proposals } : { proposal: {} });
    })
  );
  return calls;
}

describe('HarnessCard (EV-003)', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('shows each change before and after with its eval result; a failed test has no Approve', async () => {
    const calls = server([
      proposal('p3', 'tested', { test: result() }),
      proposal('p2', 'failed-test', { test: result(['answer']) }),
      proposal('p1', 'proposed'),
    ]);
    render(<HarnessCard />);
    const card = await screen.findByRole('region', { name: 'Suggested changes' });
    const [tested, failed, fresh] = within(card).getAllByRole('article');

    expect(
      within(tested!)
        .getAllByRole('row')
        .map((r) => r.textContent)
    ).toEqual(['SettingNowNew', 'defaultModelbigsmall']);
    expect(within(tested!).getByText('Evals: 2 of 2 now, 2 of 2 with this change.')).toBeInTheDocument();
    expect(within(failed!).getByText('It failed its test: worse on answer.')).toBeInTheDocument();
    expect(within(failed!).queryByRole('button', { name: 'Approve' })).toBeNull();
    expect(within(fresh!).getByRole('button', { name: 'Test' })).toBeInTheDocument();

    fireEvent.click(within(tested!).getByRole('button', { name: 'Approve' }));
    await waitFor(() =>
      expect(calls).toContainEqual({ method: 'POST', path: '/api/v1/eval/harness/proposals/p3/approve', body: {} })
    );
  });

  it('suggests changes from the data, or from the model you name', async () => {
    const calls = server([]);
    render(<HarnessCard />);
    const card = await screen.findByRole('region', { name: 'Suggested changes' });
    expect(within(card).getByText(/No suggestions yet/)).toBeInTheDocument();
    fireEvent.change(within(card).getByLabelText(/Model/), { target: { value: 'gpt-5.5-mini' } });
    fireEvent.click(within(card).getByRole('button', { name: 'Suggest changes' }));
    await waitFor(() =>
      expect(calls).toContainEqual({
        method: 'POST',
        path: '/api/v1/eval/harness/proposals',
        body: { model: 'gpt-5.5-mini' },
      })
    );
  });

  it('shows why the server said no', async () => {
    server([proposal('p1', 'applied', { backup: '/x/config.json.bak-1' })], {
      'POST /api/v1/eval/harness/proposals/p1/rollback': json({ error: 'config.json changed since the apply' }, 409),
    });
    render(<HarnessCard />);
    const card = await screen.findByRole('region', { name: 'Suggested changes' });
    expect(within(card).getByText(/config\.json\.bak-1/)).toBeInTheDocument();
    fireEvent.click(within(card).getByRole('button', { name: 'Roll back' }));
    expect(await within(card).findByRole('alert')).toHaveTextContent('config.json changed since the apply');
  });
});
