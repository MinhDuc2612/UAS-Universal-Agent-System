import '@testing-library/jest-dom/vitest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import { BenchmarksCard } from './BenchmarksCard';

const reply = (body: unknown): void => {
  vi.stubGlobal(
    'fetch',
    vi.fn(
      async () => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })
    )
  );
};

const row = (model: string, extra: Record<string, unknown> = {}) => ({
  model,
  calls: 2,
  errors: 0,
  passed: 2,
  scored: 2,
  avgMs: 1234,
  tokensPerSec: 40,
  inputTokens: 1000,
  outputTokens: 200,
  costUsd: 0,
  evalRun: `run-${model}`,
  ...extra,
});

describe('BenchmarksCard (EV-002)', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('shows the newest benchmark: one row per model, best first', async () => {
    reply({
      runs: [
        {
          id: 'bench-2',
          models: ['gpt-5.5-mini', 'qwen3:8b'],
          scenarios: ['fix-sum', 'answer'],
          startedAt: '2026-12-24T10:00:00.000Z',
          status: 'done',
          rows: [
            row('qwen3:8b'),
            row('gpt-5.5-mini', { passed: 0, errors: 1, costUsd: 0.0123, firstError: 'over budget' }),
          ],
        },
        { id: 'bench-1', models: ['old'], scenarios: [], startedAt: '', status: 'done', rows: [row('old')] },
      ],
    });
    render(<BenchmarksCard />);
    const card = await screen.findByRole('region', { name: 'Benchmarks' });
    const rows = within(card).getAllByRole('row');
    expect(rows.map((r) => r.textContent)).toEqual([
      'ModelPassedAvg timeTokensCostErrors',
      'qwen3:8b2/21.2 s1,200$0.00000',
      'gpt-5.5-mini0/21.2 s1,200$0.01231 (over budget)',
    ]);
    expect(within(card).getByText(/Scenarios: 2/)).toBeInTheDocument();
    expect(within(card).queryByText('old')).toBeNull();
  });

  it('says how to start one when there is none', async () => {
    reply({ runs: [] });
    render(<BenchmarksCard />);
    const card = await screen.findByRole('region', { name: 'Benchmarks' });
    expect(within(card).getByText('uas eval bench model-a,model-b')).toBeInTheDocument();
    expect(within(card).queryByRole('table')).toBeNull();
  });

  it('marks a benchmark that still runs', async () => {
    reply({
      runs: [{ id: 'b', models: ['a', 'b'], scenarios: ['x'], startedAt: '', status: 'running', rows: [row('a')] }],
    });
    render(<BenchmarksCard />);
    expect(await screen.findByText('Running: 1 of 2 models done.')).toBeInTheDocument();
  });
});
