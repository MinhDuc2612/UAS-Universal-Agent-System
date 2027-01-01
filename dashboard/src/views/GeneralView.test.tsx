import '@testing-library/jest-dom/vitest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { GeneralView } from './GeneralView';

describe('GeneralView', () => {
  afterEach(() => vi.unstubAllGlobals());

  /** The settings API with saved bodies in `bodies`. */
  function stubApi(bodies: unknown[]): void {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith('/api/v1/settings') && init?.method === 'POST') {
          bodies.push(JSON.parse(String(init.body)));
          return Response.json({ ok: true });
        }
        if (url.endsWith('/api/v1/settings')) {
          return Response.json({
            providers: [],
            defaultModel: 'model-a',
            spendingLimit: { perTaskUsd: 2 },
            defaultMode: 'ask',
            modes: ['ask', 'auto'],
            absolute: true,
            checks: true,
            compare: true,
            escalateModel: null,
            autoAdd: true,
            autoUse: true,
            autoOn: false,
          });
        }
        if (url.endsWith('/api/v1/models')) {
          return Response.json({
            models: [
              { id: 'model-a', name: 'Model A', capabilities: {} },
              { id: 'model-b', name: 'Model B', capabilities: {} },
            ],
          });
        }
        return new Response('not found', { status: 404 });
      })
    );
  }

  it('has no fox until the user turns it on', async () => {
    const bodies: unknown[] = [];
    stubApi(bodies);
    render(<GeneralView theme="light" onTheme={vi.fn()} />);
    const fox = await screen.findByRole('checkbox', { name: /Show the fox/ });
    expect(fox).not.toBeChecked();
    fireEvent.click(fox);
    await waitFor(() => expect(bodies).toContainEqual({ fox: true }));
    expect(fox).toBeChecked();
  });

  it('saves the default model, the mode and the spending limit', async () => {
    const bodies: unknown[] = [];
    stubApi(bodies);
    const onTheme = vi.fn();
    render(<GeneralView theme="light" onTheme={onTheme} />);
    fireEvent.change(await screen.findByRole('combobox', { name: 'Default model' }), { target: { value: 'model-b' } });
    await waitFor(() => expect(bodies).toContainEqual({ defaultModel: 'model-b' }));
    fireEvent.change(screen.getByRole('textbox', { name: 'Spending limit per task (USD)' }), {
      target: { value: '3.5' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(bodies).toContainEqual({ spendingLimit: 3.5 }));
    fireEvent.change(screen.getByRole('combobox', { name: 'When UAS asks' }), { target: { value: 'auto' } });
    await waitFor(() => expect(bodies).toContainEqual({ defaultMode: 'auto' }));
    expect(screen.getByRole('radio', { name: 'Light' })).toBeChecked();
    fireEvent.click(screen.getByRole('radio', { name: 'Dark' }));
    expect(onTheme).toHaveBeenCalledOnce();
    expect(await screen.findByText('Runs safe actions. Asks for risky ones.')).toBeInTheDocument();
  });

  it('keeps a limit you are typing, and never takes wrong text as "no limit"', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const bodies: unknown[] = [];
    stubApi(bodies);
    render(<GeneralView theme="light" onTheme={vi.fn()} />);
    const box = await screen.findByDisplayValue('2');
    fireEvent.change(box, { target: { value: '12' } });
    await act(() => vi.advanceTimersByTimeAsync(31_000));
    vi.useRealTimers();
    expect(box).toHaveValue('12');
    for (const wrong of ['1e', '-3', '1,000']) {
      fireEvent.change(box, { target: { value: wrong } });
      fireEvent.click(screen.getByRole('button', { name: 'Save' }));
      expect(await screen.findByText('Settings invalid.')).toBeVisible();
    }
    expect(bodies).toEqual([]);
    fireEvent.change(box, { target: { value: '0,50' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(bodies).toEqual([{ spendingLimit: 0.5 }]));
  });

  it('has absolute mode and the work check on by default, and saves each change', async () => {
    const bodies: unknown[] = [];
    stubApi(bodies);
    render(<GeneralView theme="light" onTheme={() => {}} />);
    const absolute = await screen.findByRole('checkbox', { name: /Absolute mode/ });
    expect(absolute).toBeChecked();
    fireEvent.click(absolute);
    await waitFor(() => expect(bodies).toContainEqual({ absolute: false }));
    fireEvent.change(await screen.findByRole('combobox', { name: /checks fail twice/ }), {
      target: { value: 'model-b' },
    });
    await waitFor(() => expect(bodies).toContainEqual({ escalateModel: 'model-b' }));
    fireEvent.click(screen.getByRole('checkbox', { name: /Check the work/ }));
    await waitFor(() => expect(bodies).toContainEqual({ checks: false }));
    fireEvent.click(screen.getByRole('checkbox', { name: /Compare the work with your request/ }));
    await waitFor(() => expect(bodies).toContainEqual({ compare: false }));
    expect(screen.queryByRole('combobox', { name: /checks fail twice/ })).toBeNull();
  });

  it('adds and uses skills by itself by default, turns nothing on, and saves each change', async () => {
    const bodies: unknown[] = [];
    stubApi(bodies);
    render(<GeneralView theme="light" onTheme={() => {}} />);
    const add = await screen.findByRole('checkbox', { name: 'Add skills that would improve my results' });
    const use = screen.getByRole('checkbox', { name: 'Use my skills and agents by itself' });
    const on = screen.getByRole('checkbox', { name: 'Let UAS turn on the hooks and servers it adds' });
    expect(add).toBeChecked();
    expect(use).toBeChecked();
    expect(on).not.toBeChecked();
    fireEvent.click(add);
    await waitFor(() => expect(bodies).toContainEqual({ autoAdd: false }));
    fireEvent.click(use);
    await waitFor(() => expect(bodies).toContainEqual({ autoUse: false }));
    fireEvent.click(on);
    await waitFor(() => expect(bodies).toContainEqual({ autoOn: true }));
  });
});
