import '@testing-library/jest-dom/vitest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { TraceTotalsCard } from './TraceTotalsCard';

const totals = {
  runs: 2,
  failed: 1,
  failureRate: 0.5,
  costUsd: 0.03,
  tools: [{ tool: 'read', calls: 2, failures: 1, failureRate: 0.5 }],
  models: [
    { model: 'm-a', runs: 1, failed: 1, failureRate: 1, costUsd: 0.03 },
    { model: 'm-b', runs: 1, failed: 0, failureRate: 0, costUsd: 0 },
  ],
  agents: [
    { agent: 'coder', runs: 1, tokens: 4270, costUsd: 0.03 },
    { agent: 'reviewer', runs: 1, tokens: 840, costUsd: 0 },
  ],
};

const urls: string[] = [];
const reply = (body: unknown): void => {
  urls.length = 0;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      urls.push(String(input).replace(/^https?:\/\/[^/]+/, ''));
      return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
    })
  );
};

describe('TraceTotalsCard (EV-004)', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('shows the failure rate per tool and per model, and the cost per agent', async () => {
    reply({ runs: [], totals });
    render(<TraceTotalsCard />);
    const card = await screen.findByRole('region', { name: 'Totals' });
    expect(within(card).getByText('Runs: 2, failed: 1, cost: $0.0300')).toBeInTheDocument();
    const tools = within(card).getByRole('table', { name: 'Tool' });
    expect(within(tools).getByRole('row', { name: /read/ })).toHaveTextContent('read2150%');
    const models = within(card).getByRole('table', { name: 'Model' });
    expect(within(models).getByRole('row', { name: /m-a/ })).toHaveTextContent('m-a11100%$0.0300');
    const agents = within(card).getByRole('table', { name: 'Agent' });
    expect(within(agents).getByRole('row', { name: /coder/ })).toHaveTextContent(
      `coder1${(4270).toLocaleString()}$0.0300`
    );
  });

  it('filters by model, agent and state, and keeps every model it has seen to pick from', async () => {
    reply({ runs: [], totals });
    render(<TraceTotalsCard />);
    const card = await screen.findByRole('region', { name: 'Totals' });
    fireEvent.change(within(card).getByRole('combobox', { name: 'Model' }), { target: { value: 'm-a' } });
    await waitFor(() => expect(urls.at(-1)).toBe('/api/v1/observability?model=m-a'));
    fireEvent.click(within(card).getByRole('button', { name: 'Failed' }));
    await waitFor(() => expect(urls.at(-1)).toBe('/api/v1/observability?model=m-a&state=failed'));
    fireEvent.change(within(card).getByRole('combobox', { name: 'Agent' }), { target: { value: 'coder' } });
    await waitFor(() => expect(urls.at(-1)).toBe('/api/v1/observability?model=m-a&state=failed&agent=coder'));
    expect(
      within(within(card).getByRole('combobox', { name: 'Model' }))
        .getAllByRole('option')
        .map((o) => o.textContent)
    ).toEqual(['All', 'm-a', 'm-b']);
    fireEvent.change(within(card).getByRole('combobox', { name: 'Model' }), { target: { value: '' } });
    fireEvent.click(within(card).getByRole('button', { name: 'All' }));
    fireEvent.change(within(card).getByRole('combobox', { name: 'Agent' }), { target: { value: '' } });
    await waitFor(() => expect(urls.at(-1)).toBe('/api/v1/observability'));
  });

  it('says so when no run matches, and shows nothing for an old server', async () => {
    reply({ runs: [], totals: { ...totals, runs: 0, failed: 0, tools: [], models: [], agents: [] } });
    const { unmount } = render(<TraceTotalsCard />);
    expect(await screen.findByText('No runs match these filters.')).toBeInTheDocument();
    unmount();
    reply({});
    const { container } = render(<TraceTotalsCard />);
    await waitFor(() => expect(urls).toHaveLength(1));
    expect(container).toBeEmptyDOMElement();
  });
});
