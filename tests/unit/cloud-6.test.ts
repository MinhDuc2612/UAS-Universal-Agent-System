import { inspect } from 'node:util';
import { it, expect } from 'vitest';
import { azureAdapter } from '../../src/intelligence/providers/cloud.js';
import { ApiKeyAuth } from '../../src/intelligence/providers/auth.js';
import { mockFetch, jsonResponse, callBody, sseResponse } from './provider-mocks.js';
it('uses Azure deployments with api-key chat or Entra Responses', async () => {
  const endpoint = 'https://r.openai.azure.com';
  const { fetch, calls } = mockFetch([
    jsonResponse({ choices: [{ message: { role: 'assistant', content: 'hi' }, finish_reason: 'stop' }] }),
    sseResponse([
      'data: {"type":"response.output_text.delta","delta":"ok"}',
      'data: {"type":"response.completed","response":{"id":"r","usage":{"input_tokens":1,"output_tokens":1}}}',
    ]),
  ]);
  const req = { model: 'deployment', messages: [] };
  await azureAdapter({ endpoint }, new ApiKeyAuth('test', 'api-key'), fetch).chat(req);
  await azureAdapter({ endpoint: endpoint + '/', api: 'responses' }, new ApiKeyAuth('test'), fetch).chat(req);
  expect(calls.map((c) => c.url)).toEqual([
    endpoint + '/openai/v1/chat/completions',
    endpoint + '/openai/v1/responses',
  ]);
  expect(calls[0]?.init?.headers).toMatchObject({ 'api-key': 'test' });
  expect(calls[1]?.init?.headers).toMatchObject({ authorization: 'Bearer test' });
  expect(callBody(calls[1]!)).toMatchObject({ model: 'deployment', store: false });
});

it('hides the API key in serialized and inspected auth', () => {
  const auth = new ApiKeyAuth('private-value', 'api-key');
  expect(inspect(auth) + JSON.stringify(auth)).not.toContain('private-value');
});
