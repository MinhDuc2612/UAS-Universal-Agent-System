import { it, expect, vi } from 'vitest';
import { CloudCredential } from '../../src/intelligence/providers/cloud-credential.js';
import { CloudProvider } from '../../src/intelligence/providers/cloud.js';
import { OpenAIAdapter } from '../../src/intelligence/providers/openai.js';
import { ModelRouter } from '../../src/intelligence/providers/router.js';
import { jsonResponse, mockFetch, sseResponse } from './provider-mocks.js';
const req = { model: 'azure/m', messages: [] };
const answer = () =>
  jsonResponse({
    model: 'm',
    choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 1000, completion_tokens: 2000 },
  });
function fixture(responses: Response[]) {
  const run = vi.fn(async () => ({ code: 0, stdout: '{"accessToken":"private-value"}' }));
  const auth = new CloudCredential('azure', {}, run);
  const { fetch, calls } = mockFetch(responses);
  const inner = new OpenAIAdapter({ auth, fetch });
  return { p: new CloudProvider('azure', ['m'], inner, auth), inner, calls, run };
}
it('uses prefixed configured models only and retries auth once', async () => {
  const { p, run, calls } = fixture([jsonResponse({}, 401), answer(), answer()]);
  expect((await p.listModels()).map((m) => m.id)).toEqual(['azure/m']);
  await expect(p.chat({ ...req, model: 'bad' })).rejects.toMatchObject({ code: 'modelNotFound' });
  expect(run).not.toHaveBeenCalled();
  const router = new ModelRouter({
    rules: [{ match: 'azure/', provider: 'azure' }],
    prices: { 'azure/m': { inputPerMTokens: 1, outputPerMTokens: 2 } },
  }).register(p);
  await router.chat(req);
  expect(router.costs[0]?.costUsd).toBe(0.005);
  expect(run).toHaveBeenCalledTimes(2);
  expect(calls).toHaveLength(2);
  const free = new ModelRouter({ rules: [{ match: 'azure/', provider: 'azure' }] }).register(p);
  await free.chat(req);
  expect(free.costs[0]?.costUsd).toBe(0);
});
it('retries a stream before output only and discards remote error payloads', async () => {
  const { p, inner, run } = fixture([jsonResponse({}, 403), sseResponse(['data: [DONE]'])]);
  const events = [];
  for await (const e of p.chatStream(req)) events.push(e);
  expect(events.at(-1)?.type).toBe('done');
  expect(run).toHaveBeenCalledTimes(2);
  vi.spyOn(inner, 'chatStream').mockImplementation(async function* () {
    yield { type: 'textDelta', text: 'hello' } as const;
    yield { type: 'error', error: { code: 'auth', retryable: false, message: 'private-value' } } as const;
  });
  for await (const e of p.chatStream(req)) events.push(e);
  expect(events.at(-1)?.type).toBe('error');
  expect(JSON.stringify(events)).not.toContain('private-value');
  expect(run).toHaveBeenCalledTimes(2);
});
