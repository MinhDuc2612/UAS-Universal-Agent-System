import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { UasConfigSchema } from '../../src/infrastructure/config/index.js';
import { buildProviderRouter, providerEndpoint } from '../../src/runtime/factory.js';
import { saveProviderModels } from '../../src/runtime/provider-setup.js';
import { keyEnvName } from '../../src/runtime/provider-switches.js';
import { MemoryTokenStore } from '../../src/security/token-store.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ChatRequest, StreamEvent } from '../../src/intelligence/providers/interface.js';
import { KeyProviderAdapter } from '../../src/intelligence/providers/key-provider.js';
import { hfPrices, keyPreset, KEY_PRESETS, xaiPrices } from '../../src/intelligence/providers/presets.js';
import { ModelRouter, type ModelPrice } from '../../src/intelligence/providers/router.js';
import { callBody, jsonResponse, mockFetch, sseResponse } from './provider-mocks.js';

const preset = (id: string) => keyPreset(id)!;
const answer = (): Response =>
  jsonResponse({
    id: 'c',
    model: 'm',
    choices: [{ message: { role: 'assistant', content: 'hi' }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 1000, completion_tokens: 2000 },
  });
const ask = (model: string): ChatRequest => ({
  model,
  messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
});
const routerFor = (adapter: KeyProviderAdapter, prices: Partial<Record<string, ModelPrice>> = {}): ModelRouter =>
  new ModelRouter({ rules: [{ match: `${adapter.id}/`, provider: adapter.id }], prices }).register(adapter);

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('key presets', () => {
  it('one entry per key provider, with ids the keychain accepts', () => {
    expect(KEY_PRESETS.map((p) => p.id)).toEqual([
      'openrouter',
      'hf',
      'xai',
      'moonshot',
      'kimi-code',
      'mistral',
      'deepseek',
      'minimax',
      'zai',
      'qwen',
    ]);
    for (const p of KEY_PRESETS) expect(p.id).toMatch(/^[a-z0-9][a-z0-9_-]{0,63}$/);
  });

  it('xAI prices: cents per 100M tokens become USD per 1M, for each alias, from either list shape', () => {
    const model = {
      id: 'grok-4.7',
      aliases: ['grok-latest'],
      prompt_text_token_price: 30_000,
      completion_text_token_price: 150_000,
    };
    for (const json of [{ data: [model] }, { models: [model] }]) {
      const prices = xaiPrices(json);
      expect(prices.get('grok-4.7')).toEqual({ inputPerMTokens: 3, outputPerMTokens: 15 });
      expect(prices.get('grok-latest')).toEqual({ inputPerMTokens: 3, outputPerMTokens: 15 });
    }
    expect(xaiPrices({ data: [{ id: 'grok-x' }] }).size).toBe(0); // no price: not guessed
  });

  it('Hugging Face prices: exact per provider, :cheapest lowest, bare and :fastest highest, live only', () => {
    const prices = hfPrices({
      data: [
        {
          id: 'org/m',
          providers: [
            { provider: 'novita', status: 'live', pricing: { input: 0.2, output: 0.8 } },
            { provider: 'together', status: 'live', pricing: { input: 0.5, output: 1.5 } },
            { provider: 'groq', status: 'staging', pricing: { input: 0.01, output: 0.01 } },
          ],
        },
      ],
    });
    expect(prices.get('org/m:novita')).toEqual({ inputPerMTokens: 0.2, outputPerMTokens: 0.8 });
    expect(prices.get('org/m:together')).toEqual({ inputPerMTokens: 0.5, outputPerMTokens: 1.5 });
    expect(prices.get('org/m:groq')).toBeUndefined();
    expect(prices.get('org/m:cheapest')).toEqual({ inputPerMTokens: 0.2, outputPerMTokens: 0.8 });
    expect(prices.get('org/m')).toEqual({ inputPerMTokens: 0.5, outputPerMTokens: 1.5 });
    expect(prices.get('org/m:fastest')).toEqual({ inputPerMTokens: 0.5, outputPerMTokens: 1.5 });
  });
});

describe('KeyProviderAdapter', () => {
  it('lists prefixed models with the key, prices them, and sends the bare model', async () => {
    const { fetch, calls } = mockFetch([
      jsonResponse({
        data: [{ id: 'grok-4.7', prompt_text_token_price: 30_000, completion_text_token_price: 150_000 }],
      }),
      answer(),
    ]);
    const xai = new KeyProviderAdapter({ preset: preset('xai'), key: async () => 'xai-key', fetch });
    const router = routerFor(xai);
    await router.chat(ask('xai/grok-4.7'));
    expect(calls.map((c) => c.url)).toEqual([
      'https://api.grok.com/v1/models',
      'https://api.grok.com/v1/chat/completions',
    ]);
    expect(calls[0]?.init?.headers?.authorization).toBe('Bearer xai-key');
    expect(callBody(calls[1]!)['model']).toBe('grok-4.7');
    expect(router.costs[0]?.costUsd).toBeCloseTo((1000 * 3 + 2000 * 15) / 1_000_000);
    expect((await xai.listModels()).map((m) => m.id)).toEqual(['xai/grok-4.7']);
    expect(JSON.stringify(xai)).not.toContain('xai-key');
  });

  it('without a key: names the env var, no sign-in for a key-only preset, and nothing is sent', async () => {
    const { fetch, calls } = mockFetch([]);
    const xai = new KeyProviderAdapter({ preset: preset('xai'), key: async () => undefined, fetch });
    await expect(xai.chat(ask('xai/grok-4.7'))).rejects.toMatchObject({
      code: 'auth',
      message: 'No xAI key. Set XAI_API_KEY or add it in Settings.',
    });
    expect(calls).toHaveLength(0);
  });

  it('a key lookup that fails (an expired sign-in) is an auth error with its message', async () => {
    const hf = new KeyProviderAdapter({
      preset: preset('hf'),
      key: () => Promise.reject(new Error('Hugging Face: sign-in expired. Run: uas auth login hf')),
      fetch: mockFetch([]).fetch,
    });
    await expect(hf.chat(ask('hf/org/m'))).rejects.toMatchObject({
      code: 'auth',
      message: expect.stringContaining('uas auth login hf'),
    });
  });

  it('a preset without a price list counts $0 and loads no list; config prices count', async () => {
    const { fetch, calls } = mockFetch([answer(), answer()]);
    const deepseek = new KeyProviderAdapter({ preset: preset('deepseek'), key: async () => 'ds-key', fetch });
    const plain = routerFor(deepseek);
    await plain.chat(ask('deepseek/deepseek-flash'));
    expect(calls.map((c) => c.url)).toEqual(['https://api.deepseek.com/v1/chat/completions']);
    expect(plain.costs[0]?.costUsd).toBe(0);
    const priced = routerFor(deepseek, { 'deepseek/deepseek-flash': { inputPerMTokens: 1, outputPerMTokens: 2 } });
    await priced.chat(ask('deepseek/deepseek-flash'));
    expect(priced.costs[0]?.costUsd).toBeCloseTo((1000 * 1 + 2000 * 2) / 1_000_000);
  });

  it('Kimi Code is flat: $0 even with a config price', async () => {
    const { fetch } = mockFetch([answer()]);
    const kimi = new KeyProviderAdapter({ preset: preset('kimi-code'), key: async () => 'kc', fetch });
    const router = routerFor(kimi, { 'kimi-code/k3.1-pro': { inputPerMTokens: 1, outputPerMTokens: 1 } });
    await router.chat(ask('kimi-code/k3.1-pro'));
    expect(kimi.billing).toBe('flat');
    expect(router.costs[0]?.costUsd).toBe(0);
  });

  it('Kimi Code at its quota: HTTP 429 names where to see usage, is not retried, and never switches provider', async () => {
    const usageUrl = preset('kimi-code').usageUrl!;
    expect(usageUrl).toMatch(/^https:\/\//);
    const limit = (): Response => jsonResponse({ error: { message: 'Too many requests' } }, 429);
    const { fetch, calls } = mockFetch([limit(), limit()]);
    const kimi = new KeyProviderAdapter({ preset: preset('kimi-code'), key: async () => 'kc', fetch });

    await expect(kimi.chat(ask('kimi-code/k3.1-pro'))).rejects.toMatchObject({
      code: 'rateLimit',
      retryable: false,
      usageUrl,
      message: `Too many requests. If your plan limit is reached, see ${usageUrl}.`,
    });

    const events: StreamEvent[] = [];
    for await (const e of kimi.chatStream(ask('kimi-code/k3.1-pro'))) events.push(e);
    expect(events).toEqual([
      {
        type: 'error',
        error: expect.objectContaining({
          code: 'rateLimit',
          usageUrl,
          message: expect.stringMatching(/ If your plan limit is reached, see https:\/\/\S+\.$/),
        }),
      },
    ]);
    expect(calls).toHaveLength(2); // one call each: no retry and no other provider
  });

  it('a 429 from a preset without a usage page is left as it is', async () => {
    const { fetch } = mockFetch([jsonResponse({ error: { message: 'Too many requests' } }, 429)]);
    const deepseek = new KeyProviderAdapter({ preset: preset('deepseek'), key: async () => 'ds', fetch });
    const err = await deepseek.chat(ask('deepseek/deepseek-flash')).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'rateLimit', message: 'Too many requests' });
    expect(err).not.toHaveProperty('usageUrl');
  });

  it('sends the given User-Agent; Mistral gets no stream_options', async () => {
    const { fetch, calls } = mockFetch([sseResponse(['data: [DONE]'])]);
    const mistral = new KeyProviderAdapter({
      preset: preset('mistral'),
      key: async () => 'm-key',
      fetch,
      userAgent: 'UAS/0.1.0',
    });
    const events: StreamEvent[] = [];
    for await (const e of mistral.chatStream(ask('mistral/mistral-large-latest'))) events.push(e);
    expect(calls[0]?.url).toBe('https://api.mistral.ai/v1/chat/completions');
    expect(calls[0]?.init?.headers?.['user-agent']).toBe('UAS/0.1.0');
    expect(callBody(calls[0]!)).not.toHaveProperty('stream_options');
  });
});

describe('key presets in the factory', () => {
  /** Answers every model call; records `url authorization user-agent`. */
  function stubProviders(): string[] {
    const seen: string[] = [];
    vi.stubGlobal('fetch', async (url: string, init?: { headers?: Record<string, string> }) => {
      seen.push(`${url} ${init?.headers?.authorization ?? ''} ${init?.headers?.['user-agent'] ?? ''}`);
      return url.endsWith('/models') ? jsonResponse({ data: [] }) : answer();
    });
    return seen;
  }
  const chatCalls = (seen: string[]): string[] => seen.filter((s) => s.includes('/chat/completions'));

  it('every preset is off by default and has a default endpoint and key name', () => {
    const config = UasConfigSchema.parse({});
    const ids = buildProviderRouter(config).providerIds;
    for (const p of KEY_PRESETS) {
      expect(ids).not.toContain(p.id);
      expect(providerEndpoint(config, p.id)).toBe(p.baseUrl);
      expect(keyEnvName(config, p.id)).toBe(p.keyEnv);
    }
  });

  it('on: registered with a prefix rule, its origin allowed, the shell key, an honest User-Agent', async () => {
    const seen = stubProviders();
    vi.stubEnv('XAI_API_KEY', 'xai-shell');
    const config = UasConfigSchema.parse({ providers: { xai: { enabled: true } } });
    const router = buildProviderRouter(config, undefined, { tokenStore: new MemoryTokenStore() });
    expect(router.providerIds).toContain('xai');
    await router.chat(ask('xai/grok-4.7'));
    expect(chatCalls(seen)).toEqual([
      expect.stringMatching(/^https:\/\/api\.grok\.com\/v1\/chat\/completions Bearer xai-shell UAS\/\d/),
    ]);
  });

  it('a config baseUrl replaces the default URL and origin; an old custom entry with a preset id is the preset', async () => {
    const seen = stubProviders();
    vi.stubEnv('DASHSCOPE_API_KEY', 'ds-key');
    const config = UasConfigSchema.parse({
      providers: {
        qwen: {
          enabled: true,
          baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
          name: 'My Qwen',
          models: ['qwen-x'],
        },
      },
    });
    await buildProviderRouter(config, undefined, { tokenStore: new MemoryTokenStore() }).chat(ask('qwen/qwen4-max'));
    expect(chatCalls(seen)).toEqual([
      expect.stringMatching(
        /^https:\/\/dashscope\.aliyuncs\.com\/compatible-mode\/v1\/chat\/completions Bearer ds-key/
      ),
    ]);
  });

  it('Hugging Face: HF_TOKEN first, else the sign-in token, refreshed before the call', async () => {
    vi.stubEnv('UAS_HF_CLIENT_ID', 'hf-app');
    vi.stubEnv('HF_TOKEN', undefined as unknown as string); // the real shell must not change the result
    const seen = stubProviders();
    const store = new MemoryTokenStore();
    await store.set('hf', { accessToken: 'hf_old', refreshToken: 'hf_r1', expiresAt: Date.now() - 1 });
    const { fetch: oauthFetch } = mockFetch([
      jsonResponse({ access_token: 'hf_new', refresh_token: 'hf_r2', expires_in: 28_800 }),
    ]);
    const config = UasConfigSchema.parse({ providers: { hf: { enabled: true } } });
    await buildProviderRouter(config, undefined, { tokenStore: store, oauthFetch }).chat(ask('hf/org/m:cheapest'));
    vi.stubEnv('HF_TOKEN', 'hf_shell');
    await buildProviderRouter(config, undefined, { tokenStore: store, oauthFetch }).chat(ask('hf/org/m:cheapest'));
    expect(chatCalls(seen).map((s) => s.split(' ').slice(0, 3).join(' '))).toEqual([
      'https://router.huggingface.co/v1/chat/completions Bearer hf_new',
      'https://router.huggingface.co/v1/chat/completions Bearer hf_shell',
    ]);
  });

  it('the Add-model wizard cannot turn a preset id into a custom provider', () => {
    const dir = mkdtempSync(join(tmpdir(), 'uas-presets-'));
    try {
      // `isBuiltinId` is wider than the old 4-id set: it now also covers openrouter, presets and plan ids.
      for (const providerId of ['xai', 'openrouter', 'chatgpt']) {
        expect(() => saveProviderModels({ providerId, models: ['m-x'] }, { configDir: dir, cwd: dir })).toThrow(
          'Built-in providers cannot be changed here.'
        );
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
