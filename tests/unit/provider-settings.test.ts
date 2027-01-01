import { discoverProviderModels } from '../../src/runtime/provider-setup.js';
import { jsonResponse, mockFetch } from './provider-mocks.js';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { UasConfigSchema } from '../../src/infrastructure/config/index.js';
import { loadedFromEnvFile } from '../../src/infrastructure/config/env-file.js';
import { checkKey, moveConfigKeysToEnv, providerRows } from '../../src/runtime/provider-settings.js';

const cfg = (raw: Record<string, unknown>) => UasConfigSchema.parse(raw);
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  for (const name of loadedFromEnvFile) delete process.env[name];
  loadedFromEnvFile.clear();
});

describe('provider settings rows', () => {
  it('Hugging Face: sign-in locked without an app ID (the key way works); unlocked with UAS_HF_CLIENT_ID', async () => {
    const on = cfg({ providers: { hf: { enabled: true } } });
    const locked = (await providerRows(on, { env: {} })).find((row) => row.id === 'hf');
    expect(locked).toMatchObject({ way: 'key-sign-in', keyEnv: 'HF_TOKEN', credential: 'none' });
    expect(locked?.signInLocked).toContain('needs a Hugging Face app ID');
    expect(locked?.note).toBe(
      'Needs a key: set HF_TOKEN or add it in Settings. Get one at https://huggingface.co/settings/tokens'
    );
    const open = (await providerRows(on, { env: { UAS_HF_CLIENT_ID: 'hf-app' } })).find((row) => row.id === 'hf');
    expect(open?.signInLocked).toBeUndefined();
    expect(open?.note).toContain('or sign in: uas auth login hf');
    const signed = (await providerRows(on, { env: {}, signedIn: async (id) => id === 'hf' })).find(
      (row) => row.id === 'hf'
    );
    expect(signed).toMatchObject({ credential: 'keychain' });
  });

  it('presets: "Needs a key" says where to get one; Kimi Code says it uses the membership quota', async () => {
    const rows = await providerRows(cfg({ providers: { xai: { enabled: true }, 'kimi-code': { enabled: true } } }), {
      env: { KIMI_CODE_API_KEY: 'kc-secret' },
    });
    expect(rows.find((row) => row.id === 'xai')?.note).toBe(
      'Needs a key: set XAI_API_KEY or add it in Settings. Get one at https://console.x.ai'
    );
    expect(rows.find((row) => row.id === 'kimi-code')).toMatchObject({
      credential: 'shell',
      note: 'Uses your Kimi membership quota. Not counted as money.',
    });
    expect(JSON.stringify(rows)).not.toContain('kc-secret');
  });

  it('groups every way by company, all off, with locked-plan notes', async () => {
    const rows = await providerRows(cfg({}), { env: {} });
    expect(rows.map((row) => [row.group, row.id, row.way])).toEqual([
      ['anthropic', 'anthropic', 'key'],
      ['anthropic', 'claude', 'plan'],
      ['anthropic', 'bedrock', 'cloud'],
      ['anthropic', 'vertex-claude', 'cloud'],
      ['anthropic', 'foundry-claude', 'cloud'],
      ['anthropic', 'aws-claude', 'cloud'],
      ['anthropic', 'google-claude', 'cloud'],
      ['openai', 'openai', 'key'],
      ['openai', 'chatgpt', 'plan'],
      ['openai', 'azure', 'cloud'],
      ['openai', 'bedrock-openai', 'cloud'],
      ['google', 'gemini', 'key'],
      ['google', 'gemini-plan', 'plan'],
      ['google', 'vertex', 'cloud'],
      ['github', 'copilot', 'plan'],
      ['openrouter', 'openrouter', 'key-sign-in'],
      ['huggingface', 'hf', 'key-sign-in'],
      ['xai', 'xai', 'key'],
      ['xai', 'supergrok', 'plan'],
      ['moonshot', 'moonshot', 'key'],
      ['moonshot', 'kimi-code', 'key'],
      ['mistral', 'mistral', 'key'],
      ['mistral', 'mistral-plan', 'plan'],
      ['deepseek', 'deepseek', 'key'],
      ['minimax', 'minimax', 'key'],
      ['zai', 'zai', 'key'],
      ['zai', 'glm-plan', 'plan'],
      ['alibaba', 'qwen', 'key'],
      ['alibaba', 'qwen-plan', 'plan'],
      ['ollama', 'ollama', 'local'],
    ]);

    expect(rows.every((row) => !row.enabled)).toBe(true);
    expect(rows.find((row) => row.id === 'claude')).toMatchObject({ kind: 'plan', locked: true });
    expect(rows.find((row) => row.id === 'claude')?.note).toContain("Anthropic's terms do not allow");
    expect(rows.find((row) => row.id === 'chatgpt')).toMatchObject({ locked: false });
    expect(rows.find((row) => row.id === 'ollama')).toMatchObject({ kind: 'local', credential: 'not-needed' });
    expect(
      rows.filter((row) => row.way === 'plan' && row.group !== 'anthropic').map((row) => [row.id, row.name])
    ).toEqual(
      expect.arrayContaining([
        ['supergrok', 'SuperGrok plan'],
        ['mistral-plan', 'Mistral plan (Le Chat / Vibe)'],
        ['glm-plan', 'GLM Coding Plan'],
        ['qwen-plan', 'Qwen Code sign-in'],
      ])
    );
    expect(rows.find((row) => row.id === 'supergrok')).toMatchObject({ locked: true });
    expect(rows.find((row) => row.id === 'supergrok')?.note).toContain('Use an xAI API key');
    expect(rows.find((row) => row.id === 'mistral-plan')?.note).toContain('Use a Mistral API key');
    expect(rows.find((row) => row.id === 'glm-plan')?.note).toContain('Use a Z.ai API key');
    expect(rows.find((row) => row.id === 'qwen-plan')?.note).toContain('closed on 2026-04-15');
  });

  it('OpenRouter: a key from sign-in shows as keychain; with no key the note names both ways', async () => {
    const on = cfg({ providers: { openrouter: { enabled: true } } });
    const none = (await providerRows(on, { env: {} })).find((row) => row.id === 'openrouter');
    expect(none).toMatchObject({ credential: 'none', keyEnv: 'OPENROUTER_API_KEY' });
    expect(none?.note).toContain('uas auth login openrouter');

    const keychain = (await providerRows(on, { env: {}, signedIn: async (id) => id === 'openrouter' })).find(
      (row) => row.id === 'openrouter'
    );
    expect(keychain).toMatchObject({ credential: 'keychain' });
    expect(keychain?.note).toBeUndefined();

    const shell = await providerRows(on, { env: { OPENROUTER_API_KEY: 'sk-or-shell' }, signedIn: async () => true });
    expect(shell.find((row) => row.id === 'openrouter')).toMatchObject({ credential: 'shell' });
    expect(JSON.stringify(shell)).not.toContain('sk-or-shell');
  });

  it('reports key source without exposing a key', async () => {
    loadedFromEnvFile.add('OPENAI_API_KEY');
    const rows = await providerRows(
      cfg({
        providers: {
          anthropic: { enabled: true },
          gemini: { enabled: true },
          nim: { name: 'UAS', enabled: true, baseUrl: 'https://example.test/v1' },
        },
      }),
      { env: { ANTHROPIC_API_KEY: 'secret-a', OPENAI_API_KEY: 'secret-o' } }
    );
    expect(rows.find((row) => row.id === 'anthropic')).toMatchObject({ credential: 'shell' });
    expect(rows.find((row) => row.id === 'openai')).toMatchObject({ credential: 'envFile' });
    expect(rows.find((row) => row.id === 'gemini')?.note).toContain('Needs a key');
    expect(rows.find((row) => row.id === 'nim')?.name).toBe('UAS');
    expect(JSON.stringify(rows)).not.toContain('secret-a');
    expect(JSON.stringify(rows)).not.toContain('secret-o');
  });
});

describe('provider key migration and checks', () => {
  it('checks a Hugging Face token with whoami (the model list is public)', async () => {
    const { fetch, calls } = mockFetch([jsonResponse({ name: 'me' })]);
    expect(await checkKey('hf', 'hf_tok', 'https://router.huggingface.co/v1', fetch)).toEqual({ works: true });
    expect(calls[0]?.url).toBe('https://huggingface.co/api/whoami-v2');
    expect(calls[0]?.init?.headers?.authorization).toBe('Bearer hf_tok');
  });

  it('checks a key at <base>/models, keeping a /v<n> path (Z.ai)', async () => {
    const { fetch, calls } = mockFetch([jsonResponse({ data: [] })]);
    expect(await checkKey('zai', 'k', 'https://api.z.ai/api/paas/v4', fetch)).toEqual({ works: true });
    expect(calls[0]?.url).toBe('https://api.z.ai/api/paas/v4/models');
  });

  it('the Add-model wizard lists models under a /v<n> base path', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'uas-provider-setup-'));
    dirs.push(dir);
    const { fetch, calls } = mockFetch([jsonResponse({ data: [{ id: 'glm-5.4' }] })]);
    expect(
      await discoverProviderModels(
        { providerId: 'glm', baseUrl: 'https://api.z.ai/api/paas/v4', apiKey: 'k' },
        { configDir: dir, cwd: dir, fetch }
      )
    ).toEqual(['glm-5.4']);
    expect(calls[0]?.url).toBe('https://api.z.ai/api/paas/v4/models');
  });

  it('the Add-model wizard says which server does not answer, and why', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'uas-provider-setup-'));
    dirs.push(dir);
    const down = async (): Promise<Response> => {
      throw new TypeError('fetch failed', { cause: new Error('connect ECONNREFUSED 127.0.0.1:9') });
    };
    await expect(
      discoverProviderModels(
        { providerId: 'mine', baseUrl: 'http://127.0.0.1:9/v1' },
        { configDir: dir, cwd: dir, fetch: down }
      )
    ).rejects.toThrow('No answer from 127.0.0.1:9. Check the endpoint. (connect ECONNREFUSED 127.0.0.1:9)');
  });

  it('moves legacy keys without overwriting a different env value', () => {
    const dir = mkdtempSync(join(tmpdir(), 'uas-provider-settings-'));
    dirs.push(dir);
    writeFileSync(
      join(dir, 'config.json'),
      JSON.stringify({ providers: { anthropic: { apiKey: 'sk-a', enabled: true }, openai: { apiKey: 'sk-o' } } })
    );
    writeFileSync(join(dir, '.env'), 'OPENAI_API_KEY=sk-other\n', { mode: 0o600 });
    expect(moveConfigKeysToEnv(dir, cfg({}))).toEqual({ moved: ['anthropic'], kept: ['openai'] });
    expect(readFileSync(join(dir, '.env'), 'utf8')).toContain('ANTHROPIC_API_KEY=sk-a');
    const saved = JSON.parse(readFileSync(join(dir, 'config.json'), 'utf8'));
    expect(saved.providers.anthropic).toEqual({ enabled: true, apiKeyEnv: 'ANTHROPIC_API_KEY' });
    expect(saved.providers.openai).toEqual({ apiKey: 'sk-o' });
  });

  it('NVIDIA shows its models with any key, so UAS asks a question that costs nothing', async () => {
    const nvidia = async (url: string, init?: RequestInit) => {
      if (!url.endsWith('/chat/completions')) return Response.json({ data: [] });
      const right = new Headers(init?.headers).get('authorization') === 'Bearer right';
      expect(JSON.parse(String(init?.body))).toMatchObject({ messages: [] });
      return new Response('{}', { status: right ? 400 : 403 });
    };
    const url = 'https://integrate.api.nvidia.com/v1';
    expect(await checkKey('nim', 'right', url, nvidia as never)).toEqual({ works: true });
    expect(await checkKey('nim', 'wrong', url, nvidia as never)).toMatchObject({ works: false });
  });

  it('checks the model endpoint and redacts the key from errors', async () => {
    const good = await checkKey('custom', 'good', 'https://example.test/v1', async () => Response.json({ data: [] }));
    expect(good).toEqual({ works: true });
    const bad = await checkKey('custom', 'secret', 'https://example.test/v1', async () => {
      throw new Error('bad secret');
    });
    expect(bad).toEqual({ works: false, offline: true, error: 'bad ***' });
  });
});
