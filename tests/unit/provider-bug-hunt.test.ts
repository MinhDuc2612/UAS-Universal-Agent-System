import { describe, expect, it } from 'vitest';
import { AnthropicAdapter } from '../../src/intelligence/providers/anthropic.js';
import { GeminiAdapter } from '../../src/intelligence/providers/gemini.js';
import { sseFrames } from '../../src/intelligence/providers/http.js';
import type {
  ChatMessage,
  ChatRequest,
  ChatResponse,
  ProviderAdapter,
  ProviderError,
  StreamEvent,
} from '../../src/intelligence/providers/interface.js';
import { CustomEndpointAdapter } from '../../src/intelligence/providers/custom.js';
import type { FetchFn } from '../../src/intelligence/providers/http.js';
import { OllamaAdapter } from '../../src/intelligence/providers/ollama.js';
import { OpenAIResponsesAdapter } from '../../src/intelligence/providers/openai-responses.js';
import { OpenAIAdapter } from '../../src/intelligence/providers/openai.js';
import { ApiKeyAuth } from '../../src/intelligence/providers/auth.js';

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const user: ChatMessage = { role: 'user', content: [{ type: 'text', text: 'go' }] };
const ask: ChatRequest = { model: 'm', messages: [user] };
const sse = (...events: object[]): string => events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join('');
const lines = (...events: object[]): string => events.map((e) => `${JSON.stringify(e)}\n`).join('');

/** A fake server: gives the answers in order and keeps what it was sent. */
function server(...answers: Array<string | object>) {
  const sent: Json[] = [];
  const fetch = async (_url: string, init?: { body?: string }) => {
    sent.push(JSON.parse(init?.body ?? '{}') as Json);
    const a = answers.shift() ?? '';
    return new Response(typeof a === 'string' ? a : JSON.stringify(a));
  };
  return { sent, fetch };
}
const make = {
  openai: (fetch: any) => new OpenAIAdapter({ apiKey: 't', fetch }), // eslint-disable-line
  anthropic: (fetch: any) => new AnthropicAdapter({ apiKey: 't', fetch }), // eslint-disable-line
  gemini: (fetch: any) => new GeminiAdapter({ apiKey: 't', fetch }), // eslint-disable-line
  ollama: (fetch: any) => new OllamaAdapter({ fetch }), // eslint-disable-line
  responses: (fetch: any) => new OpenAIResponsesAdapter({ auth: new ApiKeyAuth('t'), fetch }), // eslint-disable-line
};

async function stream(
  p: ProviderAdapter,
  request = ask
): Promise<{ done?: ChatResponse; error?: ProviderError; events: StreamEvent[] }> {
  const events: StreamEvent[] = [];
  for await (const e of p.chatStream(request)) events.push(e);
  const done = events.find((e) => e.type === 'done');
  const error = events.find((e) => e.type === 'error');
  return {
    events,
    ...(done?.type === 'done' ? { done: done.response } : {}),
    ...(error?.type === 'error' ? { error: error.error } : {}),
  };
}

describe('a stream that breaks off is an error, not a finished answer', () => {
  it('OpenAI style', async () => {
    const r = await stream(make.openai(server(sse({ choices: [{ delta: { content: 'half an' } }] })).fetch));
    expect(r.done).toBeUndefined();
    expect(r.error?.retryable).toBe(true);
  });
  it('Claude', async () => {
    const r = await stream(
      make.anthropic(
        server(sse({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'half an' } })).fetch
      )
    );
    expect(r.done).toBeUndefined();
    expect(r.error?.retryable).toBe(true);
  });
  it('Gemini', async () => {
    const r = await stream(
      make.gemini(server(sse({ candidates: [{ content: { parts: [{ text: 'half an' }] } }] })).fetch)
    );
    expect(r.done).toBeUndefined();
    expect(r.error?.retryable).toBe(true);
  });
  it('Ollama', async () => {
    const r = await stream(make.ollama(server(lines({ message: { content: 'half an' }, done: false })).fetch));
    expect(r.done).toBeUndefined();
    expect(r.error?.retryable).toBe(true);
  });
});

describe('an error inside an HTTP 200 answer', () => {
  const error = { code: 502, message: 'Upstream died' };
  it('OpenAI style, streamed', async () => {
    const r = await stream(
      make.openai(server(sse({ error, choices: [{ delta: { content: '' }, finish_reason: 'error' }] })).fetch)
    );
    expect(r.done).toBeUndefined();
    expect(r.error).toMatchObject({
      code: 'server',
      retryable: true,
      message: expect.stringContaining('Upstream died'),
    });
  });
  it('OpenAI style, whole', async () => {
    await expect(make.openai(server({ error }).fetch).chat(ask)).rejects.toMatchObject({
      code: 'server',
      retryable: true,
    });
    await expect(
      make.openai(server({ choices: [{ error, finish_reason: 'error', message: { content: '' } }] }).fetch).chat(ask)
    ).rejects.toMatchObject({ code: 'server', retryable: true });
  });
  it('Ollama, streamed', async () => {
    const r = await stream(make.ollama(server(lines({ error: 'model runner has stopped' })).fetch));
    expect(r.done).toBeUndefined();
    expect(r.error?.message).toContain('model runner has stopped');
  });
});

describe('Claude', () => {
  it('does not turn thinking into an empty text, which Claude refuses in the next request', async () => {
    const answer = {
      content: [
        { type: 'thinking', thinking: 'hm', signature: 's' },
        { type: 'tool_use', id: 'a', name: 'bash', input: {} },
      ],
      stop_reason: 'tool_use',
      usage: {},
    };
    const r = await make.anthropic(server(answer).fetch).chat(ask);
    expect(r.content).toEqual([{ type: 'toolCall', id: 'a', name: 'bash', input: {} }]);
  });
  it('gets its thinking back with the tool result, whole and streamed', async () => {
    const thinking = { type: 'thinking', thinking: 'hm', signature: 's' };
    const whole = {
      content: [thinking, { type: 'tool_use', id: 'a', name: 'bash', input: {} }],
      stop_reason: 'tool_use',
      usage: {},
    };
    const parts = sse(
      { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'hm' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 's' } },
      { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'a', name: 'bash' } },
      { type: 'message_delta', delta: { stop_reason: 'tool_use' } },
      { type: 'message_stop' }
    );
    for (const streamed of [false, true]) {
      const s = server(streamed ? parts : whole, whole);
      const p = make.anthropic(s.fetch);
      const first = streamed ? await stream(p) : { done: await p.chat(ask), events: [] };
      if (streamed) expect(first.events).toContainEqual({ type: 'thinkingDelta', text: 'hm' });
      await p.chat({
        model: 'm',
        messages: [
          user,
          { role: 'assistant', content: first.done!.content },
          { role: 'tool', content: [{ type: 'toolResult', toolCallId: 'a', content: 'ok' }] },
        ],
      });
      expect(s.sent[1]!['messages'][1].content[0]).toEqual(thinking);
    }
  });
  it('may write more than 4096 tokens in one answer', async () => {
    const s = server({ content: [], stop_reason: 'end_turn', usage: {} });
    await make.anthropic(s.fetch).chat({ ...ask, model: 'claude-opus-5-6' });
    expect(s.sent[0]!['max_tokens']).toBeGreaterThanOrEqual(32_000);
  });
});

describe('Gemini', () => {
  const answer = (sig: string) => ({
    candidates: [
      {
        finishReason: 'STOP',
        content: { parts: [{ functionCall: { name: 'bash', args: {} }, thoughtSignature: sig }] },
      },
    ],
  });
  it('says that it wants a tool, with a new id each time', async () => {
    const p = make.gemini(server(answer('x'), answer('y')).fetch);
    const [a, b] = [await p.chat(ask), await p.chat(ask)];
    expect(a.stopReason).toBe('toolCall');
    const id = (r: ChatResponse) => (r.content[0]?.type === 'toolCall' ? r.content[0].id : '');
    expect(id(a)).not.toBe(id(b));
  });
  it('gets the tool name with the result, and its own signature back', async () => {
    for (const streamed of [false, true]) {
      const s = server(streamed ? sse(answer('SIG')) : answer('SIG'), answer('z'));
      const p = make.gemini(s.fetch);
      const first = streamed ? (await stream(p)).done! : await p.chat(ask);
      const call = first.content[0]!;
      if (call.type !== 'toolCall') throw new Error('no call');
      await p.chat({
        model: 'm',
        messages: [
          user,
          { role: 'assistant', content: first.content },
          { role: 'tool', content: [{ type: 'toolResult', toolCallId: call.id, content: 'ok' }] },
        ],
      });
      const contents = s.sent[1]!['contents'] as Json[];
      expect(contents[1]!['parts'][0].thoughtSignature).toBe('SIG');
      expect(contents[2]!['parts'][0].functionResponse.name).toBe('bash');
    }
  });
});

describe('Ollama', () => {
  it('says when an answer was cut at the length limit', async () => {
    const cut = { message: { content: 'half' }, done: true, done_reason: 'length' };
    expect((await make.ollama(server(cut).fetch).chat(ask)).stopReason).toBe('maxTokens');
    expect((await stream(make.ollama(server(lines(cut)).fetch))).done?.stopReason).toBe('maxTokens');
  });
  it('gives each call its own id, shows the thinking and sends it back', async () => {
    const answer = {
      message: { content: '', thinking: 'hm', tool_calls: [{ function: { name: 'bash', arguments: {} } }] },
      done: true,
    };
    const s = server(lines(answer), answer, answer);
    const p = make.ollama(s.fetch);
    const first = await stream(p);
    expect(first.events).toContainEqual({ type: 'thinkingDelta', text: 'hm' });
    const call = first.done!.content[0]!;
    if (call.type !== 'toolCall') throw new Error('no call');
    const second = await p.chat({
      model: 'm',
      messages: [
        user,
        { role: 'assistant', content: first.done!.content },
        { role: 'tool', content: [{ type: 'toolResult', toolCallId: call.id, content: 'ok' }] },
      ],
    });
    expect(s.sent[1]!['messages'][1].thinking).toBe('hm');
    expect(second.content[0]).not.toEqual(call);
  });
});

describe('OpenAI style', () => {
  it('keeps two streamed calls apart when the server gives no index', async () => {
    const call = (id: string) => ({ id, function: { name: 'bash', arguments: `{"command":"${id}"}` } });
    const r = await stream(
      make.openai(
        server(
          sse(
            { choices: [{ delta: { tool_calls: [call('a')] } }] },
            { choices: [{ delta: { tool_calls: [call('b')] }, finish_reason: 'tool_calls' }] }
          )
        ).fetch
      )
    );
    expect(r.done?.content).toEqual(
      ['a', 'b'].map((id) => ({ type: 'toolCall', id, name: 'bash', input: { command: id } }))
    );
  });
});

describe('ChatGPT plan', () => {
  it('gets its hidden thinking back', async () => {
    const reasoning = { type: 'reasoning', id: 'r1', summary: [], encrypted_content: 'ENC' };
    const answer = sse(
      { type: 'response.output_item.done', item: reasoning },
      { type: 'response.output_item.added', item: { type: 'function_call', id: 'f1', call_id: 'a', name: 'bash' } },
      { type: 'response.function_call_arguments.done', item_id: 'f1', arguments: '{}' },
      { type: 'response.completed', response: {} }
    );
    const s = server(answer, answer);
    const p = make.responses(s.fetch);
    const first = await p.chat(ask);
    expect(s.sent[0]!['include']).toContain('reasoning.encrypted_content');
    await p.chat({
      model: 'm',
      messages: [
        user,
        { role: 'assistant', content: first.content },
        { role: 'tool', content: [{ type: 'toolResult', toolCallId: 'a', content: 'ok' }] },
      ],
    });
    expect(s.sent[1]!['input'].map((i: Json) => i['type'])).toEqual([
      'message',
      'reasoning',
      'function_call',
      'function_call_output',
    ]);
  });
});

it('reads a stream whose line ends are split between two pieces', async () => {
  const pieces = ['data: 1\r', '\n\r', '\ndata: 2\r\n\r\n'].map((p) => new TextEncoder().encode(p));
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      for (const p of pieces) c.enqueue(p);
      c.close();
    },
  });
  const got: string[] = [];
  for await (const f of sseFrames(body)) got.push(f.data);
  expect(got).toEqual(['1', '2']);
});

it('shows the reason that Ollama gives, not only the HTTP number', async () => {
  const fetch = async () => new Response(JSON.stringify({ error: "model 'x' not found" }), { status: 404 });
  await expect(make.ollama(fetch).chat(ask)).rejects.toMatchObject({
    code: 'modelNotFound',
    message: "model 'x' not found",
  });
});

it('sends the key of a custom provider when it asks for the model list', async () => {
  const fetch = async (_url: string, init?: { headers?: Record<string, string> }) =>
    init?.headers?.['authorization'] === 'Bearer k'
      ? Response.json({ data: [{ id: 'm1' }] })
      : new Response('{}', { status: 401 });
  const adapter = new CustomEndpointAdapter({ baseUrl: 'http://x/v1', apiKey: 'k', fetch: fetch as FetchFn });
  expect((await adapter.listModels()).map((m) => m.id)).toEqual(['m1']);
});
