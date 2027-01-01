import '@testing-library/jest-dom/vitest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { api } from '../api/client';
import { ProvidersView } from './ProvidersView';
import type { SettingsInfo } from '../api/types';

const BASE: SettingsInfo = {
  defaultModel: null,
  spendingLimit: {},
  defaultMode: 'ask',
  modes: ['ask'],
  notch: {
    enabled: false,
    show: [],
    hotkey: '',
    screen: 'primary' as const,
    bar: 'both' as const,
    at: null,
    metrics: [],
  },
  maxParallel: 3,
  absolute: true,
  checks: true,
  compare: true,
  escalateModel: null,
  autoAdd: true,
  autoUse: true,
  autoOn: false,
  providers: [
    {
      id: 'ollama',
      name: 'Ollama (local)',
      group: 'ollama',
      way: 'local',
      kind: 'local',
      enabled: false,
      locked: false,
      credential: 'not-needed',
    },
    {
      id: 'claude',
      name: 'Claude plan (Pro/Max)',
      group: 'anthropic',
      way: 'plan',
      kind: 'plan',
      enabled: false,
      locked: true,
      credential: 'none',
      note: "Anthropic's terms do not allow other apps to use Claude plan sign-in. Use an Anthropic API key instead.",
    },
    {
      id: 'testplan',
      name: 'Test plan',
      group: 'custom',
      way: 'plan',
      kind: 'plan',
      enabled: false,
      locked: false,
      credential: 'none',
    },
  ],
};

function mockApi(info: SettingsInfo, onCall?: (method: string, url: string) => void): void {
  let planSignedIn = false;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      onCall?.(method, url);
      if (url.endsWith('/api/v1/settings')) {
        return Response.json({
          ...info,
          providers: info.providers.map((row) =>
            row.id === 'testplan' && planSignedIn ? { ...row, credential: 'login' } : row
          ),
        });
      }
      if (url.endsWith('/api/v1/models/ollama/pull') && method === 'POST') {
        return Response.json({ state: 'downloading', received: 50, total: 100 });
      }
      if (url.includes('/api/v1/models/ollama/pull?'))
        return Response.json({ state: 'done', received: 100, total: 100 });
      if (url.endsWith('/sign-in') && method === 'POST') {
        return Response.json({
          state: 'pending',
          userCode: 'CODE-1',
          verificationUrl: 'https://auth.example/activate',
        });
      }
      if (url.endsWith('/sign-in') && method === 'GET') {
        planSignedIn = true;
        return new Promise((resolve) => setTimeout(() => resolve(Response.json({ state: 'signed-in' })), 1500));
      }
      if (url.endsWith('/sign-in') && method === 'DELETE') {
        return Response.json({ state: 'signed-out', note: 'To cancel it, go to https://openrouter.ai/keys' });
      }
      return Response.json({ ok: true });
    })
  );
}

describe('ProvidersView', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('keeps locked plans locked, toggles Ollama, and downloads a model with progress', async () => {
    const calls: string[] = [];
    mockApi(BASE, (method, url) => calls.push(`${method} ${url}`));
    render(<ProvidersView />);
    expect(await screen.findByText(/Anthropic's terms do not allow/)).toBeInTheDocument();
    expect(screen.getByRole('switch', { name: 'Turn on Claude plan (Pro/Max)' })).toBeDisabled();

    fireEvent.click(screen.getByRole('switch', { name: 'Turn on Ollama (local)' }));
    await waitFor(() => expect(calls).toContain('POST /api/v1/settings/providers/ollama'));
    fireEvent.click(screen.getByRole('button', { name: 'Download' }));
    expect(
      await screen.findByText('Downloaded qwen3:8b. It is ready in Ollama.', {}, { timeout: 2500 })
    ).toBeInTheDocument();
  });

  it('shows an official plan sign-in code and completes without exposing tokens', async () => {
    mockApi(BASE);
    render(<ProvidersView />);
    fireEvent.click(await screen.findByRole('button', { name: 'Sign in' }));
    expect(await screen.findByText(/CODE-1/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Open the sign-in page' })).toHaveAttribute(
      'href',
      'https://auth.example/activate'
    );
    expect(await screen.findByText('Signed in', {}, { timeout: 2500 })).toBeInTheDocument();
  });

  const openrouter = (credential: 'none' | 'keychain' | 'shell'): SettingsInfo => ({
    ...BASE,
    providers: [
      BASE.providers[1]!, // Claude (anthropic)
      {
        id: 'openrouter',
        name: 'OpenRouter',
        group: 'openrouter',
        way: 'key-sign-in',
        kind: 'api',
        enabled: false,
        locked: false,
        credential,
        keyEnv: 'OPENROUTER_API_KEY',
      },
      BASE.providers[0]!, // Ollama
      BASE.providers[2]!, // Test plan (custom)
    ],
  });
  const row = (name: string): HTMLElement =>
    screen.getByText(name, { selector: 'b' }).closest('.provider-setting') as HTMLElement;

  it('groups rows by company; OpenRouter without a key offers both a key and sign-in', async () => {
    mockApi(openrouter('none'));
    render(<ProvidersView />);
    expect(await screen.findByRole('heading', { name: 'OpenRouter' })).toBeInTheDocument();
    expect(screen.getAllByRole('heading', { level: 3 }).map((h) => h.textContent)).toEqual([
      'Anthropic',
      'OpenRouter',
      'Ollama',
      'Custom endpoints',
    ]);
    expect(within(row('OpenRouter')).getByRole('button', { name: 'Set key' })).toBeInTheDocument();
    expect(within(row('OpenRouter')).getByRole('button', { name: 'Sign in' })).toBeInTheDocument();
  });

  it('a key typed for one company is not in the box of the next one', async () => {
    const info = openrouter('none');
    const other = info.providers.find((p) => p.id === 'openrouter')!;
    mockApi({
      ...info,
      providers: info.providers.flatMap((p) => (p === other ? [p, { ...p, id: 'second', name: 'Second' }] : [p])),
    });
    render(<ProvidersView />);
    await screen.findByRole('heading', { name: 'OpenRouter' });
    fireEvent.click(within(row('OpenRouter')).getByRole('button', { name: 'Set key' }));
    fireEvent.change(screen.getByLabelText('API key for OpenRouter'), { target: { value: 'first-key' } });
    fireEvent.click(within(row('Second')).getByRole('button', { name: 'Set key' }));
    expect(screen.getByLabelText('API key for Second')).toHaveValue('');
  });

  it('says that an old key from the shell still wins, after Save and after Remove key', async () => {
    mockApi(openrouter('shell'));
    vi.spyOn(api, 'setProviderKey').mockResolvedValue({ works: true, shell: 'OPENROUTER_API_KEY' });
    vi.spyOn(api, 'deleteProviderKey').mockResolvedValue({ ok: true, shell: 'OPENROUTER_API_KEY' });
    render(<ProvidersView />);
    await screen.findByRole('heading', { name: 'OpenRouter' });
    const text = 'UAS still uses OPENROUTER_API_KEY from your shell. Change or remove it there.';
    fireEvent.click(within(row('OpenRouter')).getByRole('button', { name: 'Remove key' }));
    expect(await screen.findByText(text)).toBeVisible();
    fireEvent.click(within(row('OpenRouter')).getByRole('button', { name: 'Set key' }));
    fireEvent.change(screen.getByLabelText('API key for OpenRouter'), { target: { value: 'new-key' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save key' }));
    await waitFor(() => expect(screen.getAllByText(text)).toHaveLength(2));
    expect(screen.queryByText('Key works.')).toBeNull();
  });

  it('OpenRouter with a key from sign-in: shows the keychain, signs out, shows where to cancel the key', async () => {
    mockApi(openrouter('keychain'));
    render(<ProvidersView />);
    expect(await screen.findByText('Key from sign-in (keychain)')).toBeInTheDocument();
    expect(within(row('OpenRouter')).queryByRole('button', { name: 'Set key' })).toBeNull();
    fireEvent.click(within(row('OpenRouter')).getByRole('button', { name: 'Sign out' }));
    expect(await screen.findByText(/openrouter\.ai\/keys/)).toBeInTheDocument();
  });
  it.each(['login', 'none'] as const)('keeps external Copilot status read-only (%s)', async (credential) => {
    mockApi({
      ...BASE,
      providers: [
        {
          id: 'copilot',
          group: 'github',
          kind: 'plan',
          way: 'plan',
          external: true,
          name: 'GitHub Copilot plan',
          locked: false,
          enabled: true,
          credential,
        },
      ],
    });
    render(<ProvidersView />);
    await screen.findByText('GitHub Copilot plan');
    const controls = within(row('GitHub Copilot plan'));
    expect(controls.queryByRole('button', { name: /Sign in|Sign out/ })).toBeNull();
    expect(controls.getByRole('switch')).toBeEnabled();
  });
  const hfRows = (signInLocked?: string): SettingsInfo => ({
    ...BASE,
    providers: [
      {
        id: 'hf',
        name: 'Hugging Face',
        group: 'huggingface',
        way: 'key-sign-in',
        kind: 'api',
        enabled: false,
        locked: false,
        credential: 'none',
        keyEnv: 'HF_TOKEN',
        ...(signInLocked !== undefined ? { signInLocked } : {}),
      },
      {
        id: 'xai',
        name: 'xAI (Grok)',
        group: 'xai',
        way: 'key',
        kind: 'api',
        enabled: false,
        locked: false,
        credential: 'none',
        keyEnv: 'XAI_API_KEY',
      },
    ],
  });

  it('Hugging Face: a locked sign-in shows the note and no Sign in button; the key way stays', async () => {
    mockApi(hfRows('Sign-in is not set up in this UAS build: it needs a Hugging Face app ID.'));
    render(<ProvidersView />);
    expect(await screen.findByRole('heading', { name: 'Hugging Face' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'xAI' })).toBeInTheDocument();
    expect(within(row('Hugging Face')).queryByRole('button', { name: 'Sign in' })).toBeNull();
    expect(within(row('Hugging Face')).getByText(/^Sign-in locked: .*needs a Hugging Face app ID/)).toBeInTheDocument();
    expect(within(row('Hugging Face')).getByRole('button', { name: 'Set key' })).toBeInTheDocument();
    expect(within(row('xAI (Grok)')).getByRole('button', { name: 'Set key' })).toBeInTheDocument();
  });

  it('Hugging Face with an app ID offers Sign in', async () => {
    mockApi(hfRows());
    render(<ProvidersView />);
    expect(await screen.findByRole('heading', { name: 'Hugging Face' })).toBeInTheDocument();
    expect(within(row('Hugging Face')).getByRole('button', { name: 'Sign in' })).toBeInTheDocument();
  });

  it('edits cloud fields and checks a sign-in without launching a login', async () => {
    const calls: string[] = [];
    mockApi(
      {
        ...BASE,
        providers: [
          {
            id: 'azure',
            name: 'Azure',
            group: 'openai',
            kind: 'cloud',
            way: 'cloud',
            credential: 'cloud-cli',
            enabled: false,
            locked: false,
            settings: {},
            signIn: { command: 'az login', check: true },
          },
        ],
      },
      (method, url) => calls.push(method + ' ' + url)
    );
    render(<ProvidersView />);
    expect(await screen.findByText('az login')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Copy' })).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('endpoint'), { target: { value: 'https://r.openai.azure.com' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(calls).toContain('PUT /api/v1/settings/providers/azure/cloud'));
    fireEvent.click(screen.getByRole('button', { name: 'Check sign-in' }));
    await waitFor(() => expect(calls).toContain('POST /api/v1/settings/providers/azure/check'));
    expect(calls.some((c) => c.endsWith('/sign-in'))).toBe(false);
  });
});
