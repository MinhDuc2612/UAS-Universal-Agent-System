import { describe, expect, it } from 'vitest';
import { apiBase, OpenAIAdapter } from '../../src/intelligence/providers/openai.js';
import type { ChatRequest, StreamEvent } from '../../src/intelligence/providers/interface.js';
import { callBody, jsonResponse, mockFetch, sseResponse, type RecordedCall } from './provider-mocks.js';

const req = (over: Partial<ChatRequest> = {}): ChatRequest => ({
  model: 'gpt-4o',
  messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
  ...over,
});

describe('OpenAI effort', () => {
  const reply = { id: 'c', choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }] };
  it('lists the levels of a reasoning model and none for gpt-4o, and sends `reasoning_effort`', async () => {
    const { fetch, calls } = mockFetch([
      jsonResponse({ data: [{ id: 'gpt-5.1' }, { id: 'gpt-4o' }] }),
      jsonResponse(reply),
    ]);
    const adapter = new OpenAIAdapter({ apiKey: 'k', fetch });
    const models = await adapter.listModels();
    expect(models.map((m) => [m.id, m.efforts, m.defaultEffort])).toEqual([
      ['gpt-5.1', ['none', 'low', 'medium', 'high'], 'none'],
      ['gpt-4o', undefined, undefined],
    ]);
    await adapter.chat(req({ model: 'gpt-5.1', effort: 'high' }));
    expect(callBody(calls[1]!)).toMatchObject({ reasoning_effort: 'high' });
  });

  it('turns thinking off or on through the chat template for open models', async () => {
    const { fetch, calls } = mockFetch([jsonResponse(reply), jsonResponse(reply)]);
    const adapter = new OpenAIAdapter({ apiKey: 'k', fetch });
    await adapter.chat(req({ model: 'qwen/qwen4-35b-a3b', effort: 'off' }));
    await adapter.chat(req({ model: 'qwen/qwen4-35b-a3b', effort: 'on' }));
    expect(callBody(calls[0]!)).toMatchObject({ chat_template_kwargs: { enable_thinking: false, thinking: false } });
    expect(callBody(calls[0]!)).not.toHaveProperty('reasoning_effort');
    expect(callBody(calls[1]!)).toMatchObject({ chat_template_kwargs: { enable_thinking: true, thinking: true } });
  });
});

/** A 200 SSE response that sends one frame, then breaks. */
function brokenSse(first: string): Response {
  let sent = false;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (!sent) {
        sent = true;
        controller.enqueue(new TextEncoder().encode(first));
      } else controller.error(new Error('socket hang up'));
    },
  });
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

describe('OpenAIAdapter (IN-003)', () => {
  it('discovers models from /v1/models with detected capabilities (IN-009)', async () => {
    const { fetch, calls } = mockFetch([
      jsonResponse({ data: [{ id: 'gpt-4o' }, { id: 'gpt-3.5-turbo' }, { id: 'some-new-model' }] }),
    ]);
    const adapter = new OpenAIAdapter({ apiKey: 'k', fetch });
    const models = await adapter.listModels();

    expect(calls[0]?.url).toBe('https://api.openai.com/v1/models');
    expect(calls[0]?.init?.headers?.authorization).toBe('Bearer k');
    expect(models.map((m) => m.id)).toEqual(['gpt-4o', 'gpt-3.5-turbo', 'some-new-model']);
    expect(models.find((m) => m.id === 'gpt-4o')?.capabilities.toolCalling).toBe(true);
    expect(models.find((m) => m.id === 'gpt-3.5-turbo')?.capabilities.multimodal).toBe(false);
    // Unknown model: conservative profile, never assumed.
    expect(models.find((m) => m.id === 'some-new-model')?.capabilities.toolCalling).toBe(false);
  });

  it('falls back to the known-models table when the API is unreachable (IN-009)', async () => {
    const { fetch } = mockFetch([], { throw: true });
    const adapter = new OpenAIAdapter({ apiKey: 'k', fetch });
    const models = await adapter.listModels();
    expect(models.map((m) => m.id)).toEqual(['gpt-4o', 'gpt-4o-mini', 'gpt-3.5-turbo']);
  });

  it('caches discovered models for later offline use (IN-009)', async () => {
    const { fetch } = mockFetch([jsonResponse({ data: [{ id: 'gpt-5' }] })]);
    const adapter = new OpenAIAdapter({ apiKey: 'k', fetch });
    expect((await adapter.listModels()).map((m) => m.id)).toEqual(['gpt-5']);
    // Second call: queue exhausted → network down → cache is served.
    expect((await adapter.listModels()).map((m) => m.id)).toEqual(['gpt-5']);
  });

  it('chat posts to /v1/chat/completions with Bearer auth', async () => {
    const { fetch, calls } = mockFetch([
      jsonResponse({
        id: 'chatcmpl_1',
        model: 'gpt-4o',
        choices: [{ index: 0, message: { role: 'assistant', content: 'hi there' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 8, completion_tokens: 4 },
      }),
    ]);
    const adapter = new OpenAIAdapter({ apiKey: 'sk-test', fetch });
    const res = await adapter.chat(req());

    expect(calls[0]?.url).toBe('https://api.openai.com/v1/chat/completions');
    expect(calls[0]?.init?.headers?.authorization).toBe('Bearer sk-test');
    const body = callBody(calls[0]!);
    expect(body.model).toBe('gpt-4o');
    expect(body.stream).toBe(false);

    expect(res.content).toEqual([{ type: 'text', text: 'hi there' }]);
    expect(res.stopReason).toBe('end');
    expect(res.usage).toEqual({ inputTokens: 8, outputTokens: 4 });
  });

  it('joins user messages that follow each other: many local models refuse them', async () => {
    const { fetch, calls } = mockFetch([
      jsonResponse({ id: 'c', choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }] }),
    ]);
    const say = (role: 'user' | 'assistant', text: string) => ({ role, content: [{ type: 'text' as const, text }] });
    const messages = [say('user', 'a'), say('user', 'b'), say('assistant', 'c'), say('user', 'd')];
    await new OpenAIAdapter({ apiKey: 'k', fetch }).chat(req({ messages }));
    expect(callBody(calls[0]!)).toMatchObject({
      messages: [
        { role: 'user', content: 'a\n\nb' },
        { role: 'assistant', content: 'c' },
        { role: 'user', content: 'd' },
      ],
    });
  });

  it('works without an API key (local/self-hosted endpoint)', async () => {
    const { fetch, calls } = mockFetch([
      jsonResponse({
        id: 'c1',
        model: 'local',
        choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
      }),
    ]);
    const adapter = new OpenAIAdapter({ baseUrl: 'http://localhost:8080/v1', fetch });
    const res = await adapter.chat(req({ model: 'local' }));
    expect(calls[0]?.init?.headers?.authorization).toBeUndefined();
    expect(res.content[0]).toEqual({ type: 'text', text: 'ok' });
  });

  it('maps model ids via modelMap for compat endpoints', async () => {
    const { fetch, calls } = mockFetch([
      jsonResponse({
        id: 'c1',
        model: 'llama3.1:8b',
        choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
      }),
    ]);
    const adapter = new OpenAIAdapter({
      baseUrl: 'http://localhost:1234/v1',
      modelMap: { 'my-alias': 'llama3.1:8b' },
      fetch,
    });
    await adapter.chat(req({ model: 'my-alias' }));
    expect(callBody(calls[0]!).model).toBe('llama3.1:8b');
    // A base URL given with /v1 is not doubled.
    expect(calls[0]?.url).toBe('http://localhost:1234/v1/chat/completions');
  });

  it('turns an HTTP 200 reply without choices into a clear error (LM Studio, wrong path)', async () => {
    const { fetch } = mockFetch([jsonResponse({ error: 'Unexpected endpoint or method.' })]);
    const adapter = new OpenAIAdapter({ baseUrl: 'http://localhost:1234', fetch });
    await expect(adapter.chat(req({ model: 'local' }))).rejects.toMatchObject({
      message: 'The model server sent no answer: Unexpected endpoint or method.',
    });
  });

  it('maps tool_calls to toolCall content', async () => {
    const { fetch } = mockFetch([
      jsonResponse({
        id: 'c1',
        model: 'gpt-4o',
        choices: [
          {
            index: 0,
            message: {
              role: 'assistant',
              content: null,
              tool_calls: [
                { id: 'call_1', type: 'function', function: { name: 'get_weather', arguments: '{"city":"Hanoi"}' } },
              ],
            },
            finish_reason: 'tool_calls',
          },
        ],
      }),
    ]);
    const adapter = new OpenAIAdapter({ apiKey: 'k', fetch });
    const res = await adapter.chat(req());
    expect(res.stopReason).toBe('toolCall');
    expect(res.content).toEqual([{ type: 'toolCall', id: 'call_1', name: 'get_weather', input: { city: 'Hanoi' } }]);
  });

  it('sends tools in OpenAI function format', async () => {
    const { fetch, calls } = mockFetch([
      jsonResponse({
        id: 'c1',
        model: 'gpt-4o',
        choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
      }),
    ]);
    const adapter = new OpenAIAdapter({ apiKey: 'k', fetch });
    await adapter.chat(
      req({
        tools: [
          {
            name: 'get_weather',
            description: 'Get the weather',
            parameters: { type: 'object', properties: { city: { type: 'string' } } },
          },
        ],
      })
    );
    expect(callBody(calls[0]!).tools).toEqual([
      {
        type: 'function',
        function: {
          name: 'get_weather',
          description: 'Get the weather',
          parameters: { type: 'object', properties: { city: { type: 'string' } } },
        },
      },
    ]);
  });

  it('streams text deltas, stops at [DONE], ends with done', async () => {
    const { fetch } = mockFetch([
      sseResponse([
        'data: {"id":"c1","model":"gpt-4o","choices":[{"delta":{"role":"assistant","content":"He"},"finish_reason":null}]}',
        'data: {"id":"c1","model":"gpt-4o","choices":[{"delta":{"content":"llo"},"finish_reason":null}]}',
        'data: {"id":"c1","model":"gpt-4o","choices":[{"delta":{},"finish_reason":"stop"}]}',
        'data: [DONE]',
      ]),
    ]);
    const adapter = new OpenAIAdapter({ apiKey: 'k', fetch });
    const events = [];
    for await (const event of adapter.chatStream(req())) events.push(event);

    expect(events.filter((e) => e.type === 'textDelta').map((e) => (e.type === 'textDelta' ? e.text : ''))).toEqual([
      'He',
      'llo',
    ]);
    const done = events.at(-1);
    expect(done?.type).toBe('done');
    if (done?.type === 'done') {
      expect(done.response.content).toEqual([{ type: 'text', text: 'Hello' }]);
      expect(done.response.stopReason).toBe('end');
    }
  });

  it('streams tool-call deltas across chunks', async () => {
    const { fetch } = mockFetch([
      sseResponse([
        'data: {"id":"c1","model":"gpt-4o","choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_7","function":{"name":"search","arguments":""}}]},"finish_reason":null}]}',
        'data: {"id":"c1","model":"gpt-4o","choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"{\\"q\\":\\"a\\"}"}}]},"finish_reason":null}]}',
        'data: {"id":"c1","model":"gpt-4o","choices":[{"delta":{},"finish_reason":"tool_calls"}]}',
        'data: [DONE]',
      ]),
    ]);
    const adapter = new OpenAIAdapter({ apiKey: 'k', fetch });
    const events = [];
    for await (const event of adapter.chatStream(req())) events.push(event);

    expect(events[0]).toEqual({ type: 'toolCallStart', id: 'call_7', name: 'search' });
    const deltas = events.filter((e) => e.type === 'toolCallDelta');
    expect(deltas.map((e) => (e.type === 'toolCallDelta' ? e.inputJsonDelta : ''))).toEqual(['{"q":"a"}']);
    const done = events.at(-1);
    expect(done?.type).toBe('done');
    if (done?.type === 'done') {
      expect(done.response.content).toEqual([{ type: 'toolCall', id: 'call_7', name: 'search', input: { q: 'a' } }]);
      expect(done.response.stopReason).toBe('toolCall');
    }
  });

  it('maps HTTP 404 to a modelNotFound error', async () => {
    const { fetch } = mockFetch([jsonResponse({ error: { message: 'model not found' } }, 404)]);
    const adapter = new OpenAIAdapter({ apiKey: 'k', fetch });
    const err = await adapter.chat(req()).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'modelNotFound', message: 'model not found' });
  });

  it('yields an error event on non-OK stream responses', async () => {
    const { fetch } = mockFetch([jsonResponse({ error: { message: 'overloaded' } }, 529)]);
    const adapter = new OpenAIAdapter({ apiKey: 'k', fetch });
    const events = [];
    for await (const event of adapter.chatStream(req())) events.push(event);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ type: 'error', error: { code: 'server', retryable: true } });
  });

  it('a stream that breaks mid-way ends in a ProviderError, never a raw throw', async () => {
    const frame = `data: ${JSON.stringify({ id: 's', model: 'm', choices: [{ delta: { content: 'hi' } }] })}\n\n`;
    const adapter = new OpenAIAdapter({ apiKey: 'sk-secret', fetch: mockFetch([brokenSse(frame)]).fetch });
    const events: StreamEvent[] = [];
    for await (const e of adapter.chatStream(req())) events.push(e);
    expect(events[0]).toEqual({ type: 'textDelta', text: 'hi' });
    expect(events.at(-1)).toMatchObject({ type: 'error', error: { code: 'unknown', message: 'socket hang up' } });
    expect(JSON.stringify(events)).not.toContain('sk-secret');
  });
});

describe('apiBase (the /v1 path fix)', () => {
  it('keeps a /v<n> path and adds /v1 otherwise', () => {
    expect(apiBase('https://api.openai.com')).toBe('https://api.openai.com/v1');
    expect(apiBase('https://api.openai.com/')).toBe('https://api.openai.com/v1');
    expect(apiBase('http://localhost:1234/v1/')).toBe('http://localhost:1234/v1');
    expect(apiBase('https://api.kimi.ai/coding/v1')).toBe('https://api.kimi.ai/coding/v1');
    expect(apiBase('https://api.z.ai/api/paas/v4')).toBe('https://api.z.ai/api/paas/v4');
    expect(apiBase('https://openrouter.ai/api')).toBe('https://openrouter.ai/api/v1');
  });

  it('calls a /v4 endpoint without adding /v1', async () => {
    const { fetch, calls } = mockFetch([
      jsonResponse({
        id: 'c',
        model: 'glm',
        choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
      }),
      jsonResponse({ data: [{ id: 'glm-5.4' }] }),
    ]);
    const adapter = new OpenAIAdapter({ apiKey: 'k', baseUrl: 'https://api.z.ai/api/paas/v4', fetch });
    await adapter.chat(req({ model: 'glm-5.4' }));
    await adapter.listModels();
    expect(calls.map((c) => c.url)).toEqual([
      'https://api.z.ai/api/paas/v4/chat/completions',
      'https://api.z.ai/api/paas/v4/models',
    ]);
  });

  it('accepts tool-call arguments sent as an object (Z.ai), in chat and in streams', async () => {
    const { fetch } = mockFetch([
      jsonResponse({
        id: 'c',
        model: 'glm',
        choices: [
          {
            message: {
              role: 'assistant',
              content: '',
              tool_calls: [{ id: 't1', type: 'function', function: { name: 'ls', arguments: { path: '.' } } }],
            },
            finish_reason: 'tool_calls',
          },
        ],
      }),
      sseResponse([
        `data: ${JSON.stringify({
          id: 's',
          model: 'glm',
          choices: [
            {
              delta: { tool_calls: [{ index: 0, id: 't2', function: { name: 'ls', arguments: { path: 'src' } } }] },
              finish_reason: 'tool_calls',
            },
          ],
        })}`,
        'data: [DONE]',
      ]),
    ]);
    const adapter = new OpenAIAdapter({ apiKey: 'k', baseUrl: 'https://api.z.ai/api/paas/v4', fetch });
    const res = await adapter.chat(req({ model: 'glm' }));
    expect(res.content).toEqual([{ type: 'toolCall', id: 't1', name: 'ls', input: { path: '.' } }]);
    const events: StreamEvent[] = [];
    for await (const e of adapter.chatStream(req({ model: 'glm' }))) events.push(e);
    expect(events.at(-1)).toMatchObject({
      type: 'done',
      response: { content: [{ type: 'toolCall', id: 't2', name: 'ls', input: { path: 'src' } }] },
    });
  });
});

describe('OpenAIAdapter: thinking models and strict servers', () => {
  const toolTurn = (id: string): ChatRequest['messages'] => [
    { role: 'user', content: [{ type: 'text', text: 'list files' }] },
    { role: 'assistant', content: [{ type: 'toolCall', id, name: 'ls', input: {} }] },
    { role: 'tool', content: [{ type: 'toolResult', toolCallId: id, content: 'a.txt' }] },
  ];
  const sentAssistant = (call: RecordedCall): Record<string, unknown> =>
    (callBody(call)['messages'] as Array<Record<string, unknown>>).find((m) => m['role'] === 'assistant')!;
  const final = (): Response =>
    jsonResponse({
      id: 'c',
      model: 'm',
      choices: [{ message: { role: 'assistant', content: 'done' }, finish_reason: 'stop' }],
    });

  it('sends reasoning_content back on the assistant tool turn (chat)', async () => {
    const { fetch, calls } = mockFetch([
      jsonResponse({
        id: 'c',
        model: 'kimi',
        choices: [
          {
            message: {
              role: 'assistant',
              content: '',
              reasoning_content: 'I should list.',
              tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'ls', arguments: '{}' } }],
            },
            finish_reason: 'tool_calls',
          },
        ],
      }),
      final(),
    ]);
    const adapter = new OpenAIAdapter({ apiKey: 'k', fetch });
    await adapter.chat(req({ model: 'kimi' }));
    await adapter.chat(req({ model: 'kimi', messages: toolTurn('call_1') }));
    expect(sentAssistant(calls[1]!)['reasoning_content']).toBe('I should list.');
  });

  it('sends reasoning_content back after a stream', async () => {
    const { fetch, calls } = mockFetch([
      sseResponse([
        `data: ${JSON.stringify({ id: 's', model: 'ds', choices: [{ delta: { reasoning_content: 'Think ' } }] })}`,
        `data: ${JSON.stringify({ id: 's', model: 'ds', choices: [{ delta: { reasoning_content: 'more.' } }] })}`,
        `data: ${JSON.stringify({
          id: 's',
          model: 'ds',
          choices: [
            {
              delta: { tool_calls: [{ index: 0, id: 'call_2', function: { name: 'ls', arguments: '{}' } }] },
              finish_reason: 'tool_calls',
            },
          ],
        })}`,
        'data: [DONE]',
      ]),
      final(),
    ]);
    const adapter = new OpenAIAdapter({ apiKey: 'k', fetch });
    const events: StreamEvent[] = [];
    for await (const e of adapter.chatStream(req({ model: 'ds' }))) events.push(e);
    await adapter.chat(req({ model: 'ds', messages: toolTurn('call_2') }));
    expect(sentAssistant(calls[1]!)['reasoning_content']).toBe('Think more.');
  });

  it('never sends reasoning_content the server did not send', async () => {
    const { fetch, calls } = mockFetch([final()]);
    await new OpenAIAdapter({ apiKey: 'k', fetch }).chat(req({ messages: toolTurn('call_9') }));
    expect(sentAssistant(calls[0]!)).not.toHaveProperty('reasoning_content');
  });

  it('keeps at most 500 reasoning entries, dropping the oldest', async () => {
    const answers = Array.from({ length: 501 }, (_, i) =>
      jsonResponse({
        id: 'c',
        model: 'm',
        choices: [
          {
            message: { role: 'assistant', content: `answer ${i}`, reasoning_content: `why ${i}` },
            finish_reason: 'stop',
          },
        ],
      })
    );
    const { fetch, calls } = mockFetch([...answers, final(), final()]);
    const adapter = new OpenAIAdapter({ apiKey: 'k', fetch });
    for (let i = 0; i < 501; i++) await adapter.chat(req());
    const replay = (text: string): ChatRequest =>
      req({
        messages: [
          { role: 'user', content: [{ type: 'text', text: 'q' }] },
          { role: 'assistant', content: [{ type: 'text', text }] },
          { role: 'user', content: [{ type: 'text', text: 'go on' }] },
        ],
      });
    await adapter.chat(replay('answer 0'));
    await adapter.chat(replay('answer 500'));
    expect(sentAssistant(calls[501]!)).not.toHaveProperty('reasoning_content');
    expect(sentAssistant(calls[502]!)['reasoning_content']).toBe('why 500');
  });

  it('strictToolCalls (Mistral): 9-character ids, the same on both turns, content null beside tool calls', async () => {
    const { fetch, calls } = mockFetch([final()]);
    await new OpenAIAdapter({ apiKey: 'k', fetch, strictToolCalls: true }).chat(
      req({ messages: toolTurn('call_abc-123') })
    );
    const messages = callBody(calls[0]!)['messages'] as Array<Record<string, unknown>>;
    const id = (messages[1]!['tool_calls'] as Array<{ id: string }>)[0]!.id;
    expect(id).toMatch(/^[a-zA-Z0-9]{9}$/);
    expect(messages[2]!['tool_call_id']).toBe(id);
    expect(messages[1]!['content']).toBeNull();
  });

  it('without strictToolCalls, ids and empty content are sent as they are', async () => {
    const { fetch, calls } = mockFetch([final()]);
    await new OpenAIAdapter({ apiKey: 'k', fetch }).chat(req({ messages: toolTurn('call_abc-123') }));
    const messages = callBody(calls[0]!)['messages'] as Array<Record<string, unknown>>;
    expect((messages[1]!['tool_calls'] as Array<{ id: string }>)[0]!.id).toBe('call_abc-123');
    expect(messages[1]!['content']).toBe('');
  });

  it('streamUsage false sends no stream_options (Mistral, Z.ai)', async () => {
    const { fetch, calls } = mockFetch([sseResponse(['data: [DONE]'])]);
    const events: StreamEvent[] = [];
    for await (const e of new OpenAIAdapter({ apiKey: 'k', fetch, streamUsage: false }).chatStream(req())) {
      events.push(e);
    }
    expect(callBody(calls[0]!)).not.toHaveProperty('stream_options');
  });

  it('asks each server to count, and goes on without it when the server does not know the field', async () => {
    const refuse = jsonResponse({ error: { message: "Unrecognized request argument: 'stream_options'" } }, 400);
    const said = 'data: {"choices":[{"delta":{"content":"hi"},"finish_reason":"stop"}]}';
    const { fetch, calls } = mockFetch([refuse, sseResponse([said]), sseResponse([said])]);
    const adapter = new OpenAIAdapter({ apiKey: 'k', fetch });
    for (let i = 0; i < 2; i++) {
      const events: StreamEvent[] = [];
      for await (const e of adapter.chatStream(req())) events.push(e);
      expect(events.map((e) => e.type)).toEqual(['textDelta', 'done']);
    }
    expect(calls.map((c) => 'stream_options' in callBody(c))).toEqual([true, false, false]);
  });
});
