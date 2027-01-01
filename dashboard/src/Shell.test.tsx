import '@testing-library/jest-dom/vitest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { App } from './App';

/** CC-020: the v3 shell. Sidebar with 12 views, header title = view, clock, Live state, mode. */

/**
 * A server that answers /health; /api/v1/providers reports `remote`; `routes` adds
 * answers by path end; the rest 404. `up: false` = unreachable.
 */
function server({ up = true, remote = [] as string[], routes = {} as Record<string, unknown> } = {}): void {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      if (!up) throw new TypeError('Failed to fetch');
      const url = String(input);
      const route = Object.keys(routes).find((r) => url.endsWith(r));
      const body =
        route !== undefined
          ? routes[route]
          : url.endsWith('/health')
            ? { ok: true }
            : url.endsWith('/api/v1/settings')
              ? {
                  providers: [
                    {
                      id: 'ollama',
                      name: 'Ollama (local)',
                      kind: 'local',
                      enabled: false,
                      locked: false,
                      credential: 'not-needed',
                    },
                  ],
                  defaultModel: null,
                  spendingLimit: {},
                }
              : url.endsWith('/api/v1/providers')
                ? { providers: remote, remote, details: [] }
                : null;
      return new Response(JSON.stringify(body ?? { error: 'not found' }), {
        status: body === null ? 404 : 200,
        headers: { 'content-type': 'application/json' },
      });
    })
  );
}

async function settle(): Promise<void> {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 20));
  });
}

describe('CC-020 v3 shell', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('sidebar has 6 entries; the header title follows the entry', async () => {
    vi.stubGlobal('matchMedia', undefined);
    server();
    render(<App />);
    await settle();
    const nav = screen.getByRole('navigation', { name: 'Primary' });
    expect(
      within(nav)
        .getAllByRole('button')
        .map((b) => b.textContent)
    ).toEqual(['Chat', 'Store', 'Agents', 'Models', 'Settings', 'Status']);
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Chat');
    fireEvent.click(within(nav).getByRole('button', { name: 'Models' }));
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Models');
    expect(within(nav).getByRole('button', { name: 'Models' })).toHaveAttribute('aria-current', 'page');
    expect(screen.getByRole('status', { name: 'API live' })).toHaveTextContent('Live');
    expect(within(screen.getByRole('complementary')).getByText(/^\d{2}:\d{2}:\d{2}$/)).toBeInTheDocument();
    expect(screen.getByText('Stays on this computer')).toBeInTheDocument();
    expect(screen.getByRole('img', { name: 'UAS' })).toBeInTheDocument();
  });

  it('first run: the no-provider banner opens Settings › Providers', async () => {
    server();
    render(<App />);
    await settle();
    expect(screen.getByText('No provider is on. Open Settings.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Open Settings' }));
    expect(
      within(screen.getByRole('group', { name: 'Settings' })).getByRole('button', { name: 'Providers' })
    ).toHaveAttribute('aria-current', 'page');
    expect(await screen.findByText('Ollama (local)')).toBeInTheDocument();
  });

  it('a provider that was turned on changes the banner and the privacy line without a reload', async () => {
    const remote: string[] = [];
    server({ remote });
    render(<App />);
    await settle();
    expect(screen.getByText('Stays on this computer')).toBeInTheDocument();
    remote.push('openrouter');
    fireEvent.click(
      within(screen.getByRole('navigation', { name: 'Primary' })).getByRole('button', { name: 'Models' })
    );
    await settle();
    expect(screen.queryByText('No provider is on. Open Settings.')).toBeNull();
    expect(screen.queryByText('Stays on this computer')).toBeNull();
  });

  it('an entry with more than one page shows tabs; Settings › Basics has the language picker', async () => {
    server();
    render(<App />);
    await settle();
    const nav = screen.getByRole('navigation', { name: 'Primary' });
    const names = (group: HTMLElement): Array<string | null> =>
      within(group)
        .getAllByRole('button')
        .map((b) => b.textContent)
        .filter((name) => name !== '?'); // the word tip
    expect(screen.queryByRole('group', { name: 'Chat' })).toBeNull(); // one page: no tab row

    fireEvent.click(within(nav).getByRole('button', { name: 'Agents' }));
    const agents = screen.getByRole('group', { name: 'Agents' });
    expect(names(agents)).toEqual(['Agents', 'Scheduled', 'Workflows']);
    expect(within(agents).getByRole('button', { name: 'Agents' })).toHaveAttribute('aria-current', 'page');
    fireEvent.click(within(agents).getByRole('button', { name: 'Workflows' }));
    expect(within(agents).getByRole('button', { name: 'Workflows' })).toHaveAttribute('aria-current', 'page');
    expect(within(nav).getByRole('button', { name: 'Agents' })).toHaveAttribute('aria-current', 'page');
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Agents');

    fireEvent.click(within(nav).getByRole('button', { name: 'Status' }));
    expect(names(screen.getByRole('group', { name: 'Status' }))).toEqual([
      'Status',
      'Resources',
      'Sessions',
      'Monitor',
    ]);

    expect(screen.queryByRole('combobox', { name: 'Language' })).toBeNull();
    fireEvent.click(within(nav).getByRole('button', { name: 'Settings' }));
    expect(names(screen.getByRole('group', { name: 'Settings' }))).toEqual([
      'Basics',
      'Providers',
      'Safety',
      'Advanced ▸',
    ]);
    fireEvent.click(screen.getByRole('button', { name: /^Advanced/ }));
    expect(names(screen.getByRole('group', { name: 'Settings' })).slice(3)).toEqual([
      'Org',
      'Memory',
      'Project',
      'API',
      'Advanced ◂',
    ]);
    expect(screen.getByRole('combobox', { name: 'Language' })).toBeInTheDocument();
  });

  it('names the remote providers in hybrid mode, with what the installers bring as one UAS', async () => {
    server({ remote: ['anthropic', 'nim', 'uas'] });
    render(<App />);
    await settle();
    expect(screen.getByText(/Goes online · anthropic, UAS$/)).toBeInTheDocument();
  });

  it('disconnected: the stale banner offers Reconnect, the mode says disconnected', async () => {
    server({ up: false });
    render(<App />);
    await settle();
    const banner = screen.getByRole('alert');
    expect(banner).toHaveTextContent('Connection lost.');
    expect(within(banner).getByRole('button', { name: 'Reconnect' })).toBeInTheDocument();
    expect(screen.getByRole('status', { name: /API/ })).toHaveTextContent('Disconnected');
    expect(screen.getByText('Not connected')).toBeInTheDocument();
    expect(within(screen.getByRole('complementary')).getByText('—')).toBeInTheDocument();
    expect(document.body).toHaveClass('disconnected');
  });

  it('a page opened while UAS restarts loads by itself when UAS is back', async () => {
    const routes = { '/api/v1/memory': { entries: [] } };
    server({ routes });
    render(<App />);
    await settle();
    const nav = screen.getByRole('navigation', { name: 'Primary' });
    fireEvent.click(within(nav).getByRole('button', { name: 'Settings' }));
    fireEvent.click(screen.getByRole('button', { name: 'Advanced' }));
    server({ up: false });
    fireEvent.click(screen.getByRole('button', { name: 'Memory' }));
    await settle();
    expect(screen.getByText('UAS stopped.')).toBeInTheDocument();
    server({ routes });
    fireEvent.click(screen.getByRole('button', { name: 'Reconnect' }));
    await settle();
    expect(screen.queryByText('UAS stopped.')).toBeNull();
    expect(screen.getByText('No notes yet.')).toBeInTheDocument();
  });

  it('dark mode: the switch changes the page and is remembered', async () => {
    vi.stubGlobal('matchMedia', () => ({ matches: true }));
    localStorage.clear();
    server();
    render(<App />);
    await settle();
    expect(document.documentElement).toHaveAttribute('data-theme', 'light');
    fireEvent.click(screen.getByRole('button', { name: 'Light' }));
    expect(document.documentElement).toHaveAttribute('data-theme', 'dark');
    expect(document.documentElement).toHaveClass('dark');
    expect(localStorage.getItem('uas-theme')).toBe('dark');
    fireEvent.click(screen.getByRole('button', { name: 'Dark' }));
    expect(document.documentElement).toHaveAttribute('data-theme', 'light');
  });

  it('remembers the compact sidebar', async () => {
    server();
    render(<App />);
    await settle();
    const button = screen.getByRole('button', { name: 'Toggle sidebar' });
    fireEvent.click(button);
    expect(button).toHaveAttribute('aria-expanded', 'false');
    expect(localStorage.getItem('uas-sidebar')).toBe('collapsed');
    fireEvent.click(button);
  });

  it('a waiting approval: gate banner and nav badge; Review & decide opens the side panel; Esc closes it (CC-022)', async () => {
    const approval = {
      id: 'ap-1',
      taskId: 'task_1',
      kind: 'file',
      action: 'write',
      target: 'package.json',
      reason: 'protected config',
      impact: 'Changes package.json on disk',
      createdAt: 0,
    };
    server({
      routes: {
        '/api/v1/approvals': { approvals: [approval] },
        '/api/v1/tasks': {
          tasks: [{ id: 'task_1', task: 'edit package.json', state: 'blocked', iteration: 1, startedAt: 0 }],
        },
        '/api/v1/sessions': { sessions: [] },
      },
    });
    render(<App />);
    await settle();
    const banner = screen.getByRole('region', { name: 'Waiting for approval' });
    expect(banner).toHaveTextContent('Waiting for you');
    expect(banner).toHaveTextContent('file write: package.json');
    expect(
      within(screen.getByRole('navigation', { name: 'Primary' })).getByRole('button', { name: 'Status 1 blocked' })
    ).toBeInTheDocument();

    fireEvent.click(within(banner).getByRole('button', { name: 'Review & decide' }));
    const panel = screen.getByRole('complementary', { name: 'Session detail' });
    expect(within(panel).getByText('edit package.json')).toBeInTheDocument();
    expect(within(panel).getByText('Changes package.json on disk')).toBeInTheDocument();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByRole('complementary', { name: 'Session detail' })).not.toBeInTheDocument();
  });

  it('Cmd+K finds a page and a chat; ? shows the keys, but not while typing', async () => {
    const chat = {
      id: 'c9',
      title: 'Fix the login',
      cwd: '/w/app',
      mode: 'ask',
      pinned: false,
      state: 'idle',
      updatedAt: 1,
      costUsd: 0,
      contextPct: 0,
    };
    server({
      routes: { '/api/v1/chats?limit=200&q=': { chats: [chat] }, '/api/v1/store/catalog': { packs: [], entries: [] } },
    });
    render(<App />);
    await settle();
    fireEvent.keyDown(window, { key: 'k', metaKey: true });
    const box = screen.getByRole('combobox', { name: 'Search everything' });
    expect(await screen.findByRole('option', { name: /Fix the login/ })).toBeInTheDocument();
    fireEvent.change(box, { target: { value: 'store' } });
    fireEvent.keyDown(box, { key: 'Enter' });
    expect(screen.queryByRole('combobox', { name: 'Search everything' })).toBeNull();
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Store');
    fireEvent.keyDown(screen.getByRole('searchbox', { name: 'Search' }), { key: '?' });
    expect(screen.queryByRole('dialog', { name: 'Keyboard shortcuts' })).toBeNull();
    fireEvent.keyDown(document.body, { key: '?' });
    expect(screen.getByRole('dialog', { name: 'Keyboard shortcuts' })).toBeInTheDocument();
  });

  it('a company user has no chats: the page starts on Status and has no Chat entry', async () => {
    server();
    const real = globalThis.fetch;
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) =>
      String(input).includes('/api/v1/chats')
        ? new Response(JSON.stringify({ error: 'Only the owner can use chats here.' }), { status: 403 })
        : real(input, init)
    );
    render(<App />);
    await settle();
    expect(await screen.findByRole('heading', { level: 1, name: 'Status' })).toBeInTheDocument();
    expect(within(screen.getByRole('navigation')).queryByRole('button', { name: 'Chat' })).toBeNull();
  });
});
