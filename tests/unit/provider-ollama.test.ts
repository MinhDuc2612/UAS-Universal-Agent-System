import { describe, expect, it } from 'vitest';
import { OllamaAdapter } from '../../src/intelligence/providers/ollama.js';
import type { ChatRequest, ModelInfo } from '../../src/intelligence/providers/interface.js';
import type { FetchFn } from '../../src/intelligence/providers/http.js';
import { callBody, jsonResponse, mockFetch, ndjsonResponse } from './provider-mocks.js';

describe('Ollama thinking', () => {
  it('asks /api/show only for thinking models: levels, off and on, or none', async () => {
    const tags = {
      models: [
        { name: 'kimi-k3:cloud', capabilities: ['completion', 'tools', 'thinking'] },
        { name: 'qwen3:8b', capabilities: ['completion', 'thinking'] },
        { name: 'gemma3:4b', capabilities: ['completion', 'thinking'] },
        { name: 'bge-m3:latest', capabilities: ['embedding'] },
      ],
    };
    // What Ollama 0.40 really answers for kimi-k3:cloud.
    const kimi = { thinking: { values: [false, 'low', 'high', 'max'], default: 'max' } };
    const { fetch, calls } = mockFetch([
      jsonResponse(tags),
      jsonResponse(kimi),
      jsonResponse({}),
      jsonResponse({ thinking: { values: [false] } }),
    ]);
    const models = await new OllamaAdapter({ fetch }).listModels();
    expect(calls.slice(1).map((c) => [c.url, JSON.parse(c.init?.body ?? '{}').model])).toEqual([
      ['http://127.0.0.1:11434/api/show', 'kimi-k3:cloud'],
      ['http://127.0.0.1:11434/api/show', 'qwen3:8b'],
      ['http://127.0.0.1:11434/api/show', 'gemma3:4b'],
    ]);
    expect(models.map((m) => [m.id, m.efforts, m.defaultEffort])).toEqual([
      ['kimi-k3:cloud', ['off', 'low', 'high', 'max'], 'max'],
      ['qwen3:8b', ['off', 'on'], undefined],
      ['gemma3:4b', undefined, undefined],
      ['bge-m3:latest', undefined, undefined],
    ]);
  });
  it('sends `think`: false for off, true for on, the word for a level', async () => {
    const done = { model: 'm', message: { role: 'assistant', content: 'ok' }, done: true };
    const { fetch, calls } = mockFetch([jsonResponse(done), jsonResponse(done), jsonResponse(done)]);
    const adapter = new OllamaAdapter({ fetch });
    for (const effort of ['off', 'on', 'high']) await adapter.chat(req({ effort }));
    expect(calls.map((c) => callBody(c)['think'])).toEqual([false, true, 'high']);
  });
});

const req = (over: Partial<ChatRequest> = {}): ChatRequest => ({
  model: 'llama3.1:8b',
  messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
  ...over,
});

describe('OllamaAdapter (IN-005)', () => {
  it('discovers models from /api/tags with detected capabilities', async () => {
    const { fetch, calls } = mockFetch([jsonResponse({ models: [{ name: 'llama3.1:8b' }, { name: 'gemma2:2b' }] })]);
    const adapter = new OllamaAdapter({ fetch });
    const models = await adapter.listModels();

    expect(calls[0]?.url).toBe('http://127.0.0.1:11434/api/tags');
    expect(models.map((m) => m.id)).toEqual(['llama3.1:8b', 'gemma2:2b']);
    expect(models[0]?.capabilities.toolCalling).toBe(true);
    expect(models[1]?.capabilities.toolCalling).toBe(false);
  });

  it('falls back to the offline model cache when the server is unreachable', async () => {
    const cached: ModelInfo[] = [
      {
        id: 'llama3.1:8b',
        name: 'llama3.1:8b',
        capabilities: { toolCalling: true, streaming: true, multimodal: false, structuredOutput: false },
      },
    ];
    const { fetch } = mockFetch([], { throw: true });
    const adapter = new OllamaAdapter({ fetch });
    adapter.setModelCache(cached);
    const models = await adapter.listModels();
    expect(models).toEqual(cached);
  });

  it('caches discovered models for later offline use', async () => {
    // First call hits /api/tags; the second finds the server down (queue
    // exhausted → mock throws) and must fall back to the populated cache.
    const { fetch } = mockFetch([jsonResponse({ models: [{ name: 'qwen2.5:7b' }] })]);
    const adapter = new OllamaAdapter({ fetch });
    const first = await adapter.listModels();
    expect(first.map((m) => m.id)).toEqual(['qwen2.5:7b']);
    const offline = await adapter.listModels();
    expect(offline.map((m) => m.id)).toEqual(['qwen2.5:7b']);
  });

  it('chat posts to /api/chat and maps the response', async () => {
    const { fetch, calls } = mockFetch([
      jsonResponse({
        model: 'llama3.1:8b',
        message: { role: 'assistant', content: 'hi there' },
        done: true,
        prompt_eval_count: 11,
        eval_count: 6,
      }),
    ]);
    const adapter = new OllamaAdapter({ fetch });
    const res = await adapter.chat(req());

    expect(calls[0]?.url).toBe('http://127.0.0.1:11434/api/chat');
    const body = callBody(calls[0]!);
    expect(body.model).toBe('llama3.1:8b');
    expect(body.stream).toBe(false);

    expect(res.content).toEqual([{ type: 'text', text: 'hi there' }]);
    expect(res.stopReason).toBe('end');
    expect(res.usage).toEqual({ inputTokens: 11, outputTokens: 6 });
  });

  it('maps tool_calls to toolCall content', async () => {
    const { fetch } = mockFetch([
      jsonResponse({
        model: 'llama3.1:8b',
        message: {
          role: 'assistant',
          content: '',
          tool_calls: [{ function: { name: 'get_weather', arguments: { city: 'Hanoi' } } }],
        },
        done: true,
      }),
    ]);
    const adapter = new OllamaAdapter({ fetch });
    const res = await adapter.chat(req());
    expect(res.stopReason).toBe('toolCall');
    expect(res.content).toEqual([
      { type: 'toolCall', id: expect.any(String), name: 'get_weather', input: { city: 'Hanoi' } },
    ]);
  });

  it('sends tool definitions to the server', async () => {
    const { fetch, calls } = mockFetch([
      jsonResponse({ model: 'llama3.1:8b', message: { role: 'assistant', content: 'ok' }, done: true }),
    ]);
    const adapter = new OllamaAdapter({ fetch });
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
    // Ollama reads the name only inside `function`: without it, the model saw tools with no names.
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

  it('streams NDJSON chunks and ends with done', async () => {
    const { fetch } = mockFetch([
      ndjsonResponse([
        { model: 'llama3.1:8b', message: { role: 'assistant', content: 'Hel' }, done: false },
        {
          model: 'llama3.1:8b',
          message: { role: 'assistant', content: 'lo' },
          done: false,
          prompt_eval_count: 5,
          eval_count: 2,
        },
        { model: 'llama3.1:8b', message: { role: 'assistant', content: '' }, done: true, eval_count: 4 },
      ]),
    ]);
    const adapter = new OllamaAdapter({ fetch });
    const events = [];
    for await (const event of adapter.chatStream(req())) events.push(event);

    expect(events.filter((e) => e.type === 'textDelta').map((e) => (e.type === 'textDelta' ? e.text : ''))).toEqual([
      'Hel',
      'lo',
    ]);
    const done = events.at(-1);
    expect(done?.type).toBe('done');
    if (done?.type === 'done') {
      expect(done.response.content).toEqual([{ type: 'text', text: 'Hello' }]);
      expect(done.response.stopReason).toBe('end');
      expect(done.response.usage).toEqual({ inputTokens: 5, outputTokens: 4 });
    }
  });

  it('streams tool calls from NDJSON chunks', async () => {
    const { fetch } = mockFetch([
      ndjsonResponse([
        {
          model: 'llama3.1:8b',
          message: {
            role: 'assistant',
            content: '',
            tool_calls: [{ function: { name: 'search', arguments: { q: 'x' } } }],
          },
          done: true,
        },
      ]),
    ]);
    const adapter = new OllamaAdapter({ fetch });
    const events = [];
    for await (const event of adapter.chatStream(req())) events.push(event);

    expect(events.some((e) => e.type === 'toolCallStart' && e.name === 'search')).toBe(true);
    const done = events.at(-1);
    expect(done?.type).toBe('done');
    if (done?.type === 'done') {
      expect(done.response.stopReason).toBe('toolCall');
      expect(done.response.content).toEqual([
        { type: 'toolCall', id: expect.any(String), name: 'search', input: { q: 'x' } },
      ]);
    }
  });

  it('maps HTTP 404 to a modelNotFound error', async () => {
    const { fetch } = mockFetch([jsonResponse({ error: 'model not found' }, 404)]);
    const adapter = new OllamaAdapter({ fetch });
    const err = await adapter.chat(req()).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'modelNotFound' });
  });

  it('yields an error event on non-OK stream responses', async () => {
    const { fetch } = mockFetch([jsonResponse({ error: 'server busy' }, 500)]);
    const adapter = new OllamaAdapter({ fetch });
    const events = [];
    for await (const event of adapter.chatStream(req())) events.push(event);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ type: 'error', error: { code: 'server', retryable: true } });
  });

  it('a server that never answers is stopped by the time limit and by cancel', async () => {
    // Fetch that only ends when its signal aborts (like a stuck model server).
    const hang: FetchFn = (_url, init) =>
      new Promise((_resolve, reject) => init?.signal?.addEventListener('abort', () => reject(init.signal?.reason)));

    const timed = new OllamaAdapter({ fetch: hang, timeoutMs: 20 });
    await expect(timed.chat(req())).rejects.toBeDefined();

    const cancel = new AbortController();
    const slow = new OllamaAdapter({ fetch: hang });
    const call = slow.chat(req({ signal: cancel.signal }));
    cancel.abort();
    await expect(call).rejects.toBeDefined();
  });
});
