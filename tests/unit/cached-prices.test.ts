/** Cached prompt tokens are cheaper. UAS counted them at the full price, so the cost it showed was too high. */
import { describe, expect, it } from 'vitest';
import { NoAuth } from '../../src/intelligence/providers/auth.js';
import { GeminiAdapter } from '../../src/intelligence/providers/gemini.js';
import type { FetchFn } from '../../src/intelligence/providers/http.js';
import type { ProviderAdapter } from '../../src/intelligence/providers/interface.js';
import { OpenAIResponsesAdapter } from '../../src/intelligence/providers/openai-responses.js';
import { OpenAIAdapter } from '../../src/intelligence/providers/openai.js';
import { openRouterPrices, xaiPrices } from '../../src/intelligence/providers/presets.js';
import { ModelRouter, type ModelPrice } from '../../src/intelligence/providers/router.js';
import { infer } from '../../src/runtime/agent-loop.js';

const M = 1_000_000;
const openai = { prompt_tokens: M, completion_tokens: 0, prompt_tokens_details: { cached_tokens: 800_000 } };
const choice = { message: { content: 'ok' }, delta: { content: 'ok' }, finish_reason: 'stop' };

async function cost(
  make: (fetch: FetchFn) => ProviderAdapter,
  body: string,
  model: string,
  price: Partial<ModelPrice> = {},
  stream = true
): Promise<number> {
  const router = new ModelRouter({ prices: { [model]: { inputPerMTokens: 10, outputPerMTokens: 50, ...price } } });
  router.register(make(() => Promise.resolve(new Response(body))));
  const request = { model, messages: [{ role: 'user' as const, content: [{ type: 'text' as const, text: 'hi' }] }] };
  await (stream ? infer(router, request, () => {}) : router.chat(request));
  return router.totalCostUsd();
}
const chat = (fetch: FetchFn): ProviderAdapter => new OpenAIAdapter({ apiKey: 'k', fetch });
const streamed = (usage: object): string => `data: ${JSON.stringify({ choices: [choice], usage })}\n\ndata: [DONE]\n\n`;

describe('cached input', () => {
  // $10 for 1M tokens; 0.8M of them were cached.
  it.each([
    ['gpt-5', 2 + 0.8],
    ['gpt-6-astra', 2 + 0.8],
    ['openai/gpt-5.6', 2 + 0.8],
    ['gpt-4.1-mini', 2 + 2],
    ['gpt-4o', 2 + 4],
    ['o3-mini', 2 + 4],
    ['gpt-5-pro', 10], // no discount
    ['some-new-model', 10], // unknown: never too little
  ])('%s costs $%d', async (model, usd) => {
    expect(await cost(chat, streamed(openai), model)).toBeCloseTo(usd, 8);
    expect(await cost(chat, JSON.stringify({ choices: [choice], usage: openai }), model, {}, false)).toBeCloseTo(
      usd,
      8
    );
  });

  it('a listed cached price wins', async () => {
    expect(await cost(chat, streamed(openai), 'gpt-5', { cachedInputPerMTokens: 5 })).toBeCloseTo(2 + 4, 8);
  });

  it('a cache write costs 1.25 times', async () => {
    const usage = { ...openai, prompt_tokens_details: { cached_tokens: 0, cache_write_tokens: 800_000 } };
    expect(await cost(chat, streamed(usage), 'gpt-6-astra')).toBeCloseTo(2 + 10, 8);
  });

  it('reads the Responses API and Gemini too', async () => {
    const usage = { input_tokens: M, output_tokens: 0, input_tokens_details: { cached_tokens: 800_000 } };
    const done = `data: ${JSON.stringify({ type: 'response.completed', response: { usage } })}\n\n`;
    const responses = (fetch: FetchFn): ProviderAdapter => new OpenAIResponsesAdapter({ auth: new NoAuth(), fetch });
    expect(await cost(responses, done, 'gpt-5')).toBeCloseTo(2.8, 8);
    const candidates = [{ content: { parts: [{ text: 'ok' }] }, finishReason: 'STOP' }];
    const gemini = JSON.stringify({
      candidates,
      usageMetadata: { promptTokenCount: M, candidatesTokenCount: 0, cachedContentTokenCount: 800_000 },
    });
    const google = (fetch: FetchFn): ProviderAdapter => new GeminiAdapter({ apiKey: 'k', fetch });
    expect(await cost(google, `data: ${gemini}\n\n`, 'gemini-3', { cachedInputPerMTokens: 1 })).toBeCloseTo(2.8, 8);
  });

  it('takes the cached price from the lists of OpenRouter and xAI', () => {
    const router = {
      data: [{ id: 'a', pricing: { prompt: '0.000002', completion: '0.00001', input_cache_read: '0.0000002' } }],
    };
    expect(openRouterPrices(router).get('a')?.cachedInputPerMTokens).toBeCloseTo(0.2, 8);
    const grok = {
      id: 'g',
      prompt_text_token_price: 20000,
      completion_text_token_price: 60000,
      cached_prompt_text_token_price: 2000,
    };
    expect(xaiPrices({ data: [grok] }).get('g')?.cachedInputPerMTokens).toBeCloseTo(0.2, 8);
  });
});
