import { it, expect } from 'vitest';
import { vertexAdapter, vertexHost } from '../../src/intelligence/providers/cloud.js';
import { ApiKeyAuth } from '../../src/intelligence/providers/auth.js';
import { mockFetch, jsonResponse, callBody, sseResponse } from './provider-mocks.js';
const req = { model: 'm', messages: [] };
const fields = { project: 'sample-project' };
const auth = new ApiKeyAuth('fixture');
it('selects Vertex global, replica, regional and express Gemini routes', async () => {
  expect(vertexHost('us')).toBe('https://aiplatform.us.rep.googleapis.com');
  expect(vertexHost('europe-west1')).toBe('https://europe-west1-aiplatform.googleapis.com');
  const gem = { candidates: [{ content: { parts: [{ text: 'ok' }] }, finishReason: 'STOP' }] };
  const { fetch, calls } = mockFetch([sseResponse(['data: ' + JSON.stringify(gem)]), jsonResponse(gem)]);
  const events = [];
  for await (const e of vertexAdapter('vertex', fields, auth, fetch, false).chatStream(req)) events.push(e);
  expect(events.at(-1)?.type).toBe('done');
  expect(calls[0]?.url).toBe(
    'https://aiplatform.googleapis.com/v1/projects/sample-project/locations/global/publishers/google/models/m:streamGenerateContent?alt=sse'
  );
  await vertexAdapter('vertex', {}, new ApiKeyAuth('fixture', 'x-goog-api-key'), fetch, true).chat(req);
  expect(calls[1]?.url).toBe('https://aiplatform.googleapis.com/v1/publishers/google/models/m:generateContent');
  expect(calls[1]?.init?.headers).toMatchObject({ 'x-goog-api-key': 'fixture' });
});
it('rewrites Claude before egress and accepts a stream endpoint that rejects the stream field', async () => {
  const { fetch, calls } = mockFetch([
    jsonResponse({
      content: [{ type: 'text', text: 'ok' }],
      stop_reason: 'end_turn',
      usage: { input_tokens: 1, output_tokens: 1 },
    }),
    jsonResponse({ error: { message: 'Unknown field stream' } }, 400),
    sseResponse([
      'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"ok"}}',
      'data: {"type":"message_stop"}',
    ]),
  ]);
  const claude = vertexAdapter('vertex-claude', fields, auth, fetch, false);
  await claude.chat(req);
  const events = [];
  for await (const e of claude.chatStream(req)) events.push(e);
  expect(events.at(-1)?.type).toBe('done');
  expect(calls[0]?.url).toContain('/publishers/anthropic/models/m:rawPredict');
  expect(calls[1]?.url).toContain('/m:streamRawPredict');
  expect(calls[1]?.init?.headers).not.toHaveProperty('anthropic-version');
  expect(callBody(calls[1]!)).toMatchObject({ anthropic_version: 'vertex-2023-10-16', stream: true });
  expect(callBody(calls[2]!)).not.toHaveProperty('stream');
  expect(callBody(calls[0]!)).not.toHaveProperty('model');
});
