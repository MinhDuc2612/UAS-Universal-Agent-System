/** The model's thinking is saved with the chat: a new UAS process sends it back to the same model. */
import { expect, it } from 'vitest';
import { AnthropicAdapter } from '../../src/intelligence/providers/anthropic.js';
import { NoAuth } from '../../src/intelligence/providers/auth.js';
import { GeminiAdapter } from '../../src/intelligence/providers/gemini.js';
import type { FetchFn } from '../../src/intelligence/providers/http.js';
import type { ProviderAdapter } from '../../src/intelligence/providers/interface.js';
import { OllamaAdapter } from '../../src/intelligence/providers/ollama.js';
import { OpenAIResponsesAdapter } from '../../src/intelligence/providers/openai-responses.js';
import { OpenAIAdapter } from '../../src/intelligence/providers/openai.js';
import { AgentLoop } from '../../src/runtime/agent-loop.js';
import { ContextManager } from '../../src/runtime/context-manager.js';
import { SessionStore } from '../../src/runtime/state.js';
import { createStorage } from '../../src/runtime/storage/index.js';

const sse = (...events: object[]): string =>
  events.map((e) => `event: ${(e as { type?: string }).type ?? 'message'}\ndata: ${JSON.stringify(e)}\n\n`).join('');

const cases: [string, (fetch: FetchFn) => ProviderAdapter, string][] = [
  [
    'ollama',
    (fetch) => new OllamaAdapter({ fetch }),
    `${JSON.stringify({ message: { content: 'hi', thinking: 'SECRET' }, done: true, done_reason: 'stop' })}\n`,
  ],
  [
    'openai',
    (fetch) => new OpenAIAdapter({ apiKey: 'k', fetch }),
    `${sse({ choices: [{ delta: { content: 'hi', reasoning: 'SECRET' }, finish_reason: 'stop' }] })}data: [DONE]\n\n`,
  ],
  [
    'openai-responses',
    (fetch) => new OpenAIResponsesAdapter({ auth: new NoAuth(), fetch }),
    sse(
      { type: 'response.output_text.delta', delta: 'hi' },
      {
        type: 'response.output_item.done',
        item: { type: 'reasoning', id: 'r', summary: [], encrypted_content: 'SECRET' },
      },
      { type: 'response.completed', response: { id: 'x' } }
    ),
  ],
  [
    'anthropic',
    (fetch) => new AnthropicAdapter({ apiKey: 'k', fetch }),
    sse(
      { type: 'message_start', message: { usage: { input_tokens: 1, output_tokens: 1 } } },
      { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'SECRET' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'sig' } },
      { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'hi' } },
      { type: 'message_delta', delta: { stop_reason: 'end_turn' } },
      { type: 'message_stop' }
    ),
  ],
  [
    'gemini',
    (fetch) => new GeminiAdapter({ apiKey: 'k', fetch }),
    sse({
      candidates: [
        {
          content: {
            parts: [
              { functionCall: { name: 'a', args: {} }, thoughtSignature: 'SECRET' },
              { functionCall: { name: 'b', args: {} } },
            ],
          },
          finishReason: 'STOP',
        },
      ],
    }),
  ],
];

/** One UAS process: a new adapter and a new loop. Gives the body of each request. */
async function run(
  make: (fetch: FetchFn) => ProviderAdapter,
  answer: string,
  store: SessionStore,
  id: string,
  model = 'm'
) {
  const bodies: string[] = [];
  const provider = make((_url, init) => {
    bodies.push(init?.body ?? '');
    return Promise.resolve(new Response(answer));
  });
  const context = new ContextManager({ maxTokens: 100_000 });
  // As after a restart: only what the disk has.
  context.setMessages(JSON.parse(JSON.stringify(store.getSession(id)!.messages)));
  const executor = { definitions: () => [], execute: () => Promise.resolve({ ok: true, output: 'done' }) } as never;
  const loop = new AgentLoop({
    provider,
    executor,
    context,
    model,
    session: store,
    sessionId: id,
    maxIterations: 1,
    onText: () => {},
  });
  await loop.run('hello');
  return bodies;
}

it.each(cases)('%s gets its thinking back after a restart, another model does not', async (_name, make, answer) => {
  const store = new SessionStore(createStorage({ backend: 'memory' }));
  const { id } = store.createSession({ title: 't' } as never);
  expect((await run(make, answer, store, id))[0]).not.toContain('SECRET');
  const [again] = await run(make, answer, store, id);
  expect(again).toContain('SECRET');
  expect(again).not.toContain('"thoughtSignature":null');
  expect(again).not.toContain('"hidden"');
  expect((await run(make, answer, store, id, 'other'))[0]).not.toContain('SECRET');
});

it('another API with a model of the same name does not get it', async () => {
  const store = new SessionStore(createStorage({ backend: 'memory' }));
  const { id } = store.createSession({ title: 't' } as never);
  const [, openai, responses] = cases;
  await run(openai![1], openai![2], store, id);
  expect((await run(responses![1], responses![2], store, id))[0]).not.toContain('SECRET');
});
