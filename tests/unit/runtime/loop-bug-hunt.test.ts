import { expect, it } from 'vitest';
import type { ChatRequest, ProviderError, StreamEvent } from '../../../src/intelligence/providers/interface.js';
import { AgentLoop } from '../../../src/runtime/agent-loop.js';
import { ContextManager } from '../../../src/runtime/context-manager.js';
import type { Executor } from '../../../src/runtime/tool-executor.js';
import { mockProvider, textResponse, toolCallResponse } from './mock-provider.js';

function setup(
  responses: ReturnType<typeof textResponse>[],
  context = new ContextManager({ maxTokens: 100_000 }),
  out = 'ok'
) {
  const ran: unknown[] = [];
  const asked: ChatRequest[] = [];
  const executor: Executor = {
    definitions: () => [{ name: 'bash', description: '', parameters: { type: 'object', properties: {} } }],
    execute: async (_name, input) => {
      ran.push(input);
      return { ok: true, output: out };
    },
  };
  const loop = new AgentLoop({
    provider: mockProvider({ responses, onCall: (r) => asked.push(r) }),
    executor,
    context,
    model: 'm',
    maxIterations: 200,
  });
  return { loop, ran, asked };
}

it('runs the tool when the server says "stop" but the answer has a tool call', async () => {
  const call = { ...toolCallResponse('a', 'bash', { command: 'ls' }), stopReason: 'end' as const };
  const { loop, ran } = setup([call, textResponse('done')]);
  expect(await loop.run('go')).toMatchObject({ ok: true, finalText: 'done' });
  expect(ran).toEqual([{ command: 'ls' }]);
});

it('does not run a tool call that was cut off at the length limit', async () => {
  const cut = {
    ...toolCallResponse('a', 'bash', { raw: '{"command":"rm -rf /tmp/x' }),
    stopReason: 'maxTokens' as const,
  };
  const { loop, ran, asked } = setup([cut, textResponse('done')]);
  expect(await loop.run('go')).toMatchObject({ ok: true, finalText: 'done' });
  expect(ran).toEqual([]);
  expect(JSON.stringify(asked[1]!.messages.at(-1))).toContain('cut off');
});

it('remembers more than the last 4 messages after the memory is full', async () => {
  const steps = Array.from({ length: 60 }, (_, i) => toolCallResponse(`c${i}`, 'bash', { command: `step ${i}` }));
  const { loop, asked } = setup(
    [...steps, textResponse('done')],
    new ContextManager({ maxTokens: 20_000 }),
    'x'.repeat(2_000)
  );
  await loop.run('go');
  for (const r of asked) expect(JSON.stringify(r.messages).length / 4).toBeLessThan(21_000);
  // In any request after step 20 the model must still see at least its last 8 steps.
  for (const r of asked.slice(20)) expect(r.messages.filter((m) => m.role === 'tool').length).toBeGreaterThanOrEqual(8);
});

const failing = (code: 'invalidRequest' | 'network', message: string): ProviderError => ({
  code,
  message,
  retryable: code === 'network',
});
const quiet: Executor = { definitions: () => [], execute: async () => ({ ok: true, output: '' }) };

it('asks again with less text when the model says that the request is too long', async () => {
  const context = new ContextManager({ maxTokens: 100_000 });
  context.setMessages(
    Array.from({ length: 40 }, (_, i) => ({
      role: i % 2 === 0 ? ('user' as const) : ('assistant' as const),
      content: [{ type: 'text' as const, text: `m${i} ${'x'.repeat(4_000)}` }],
    }))
  );
  const limit = 20_000; // tokens that this model takes
  let calls = 0;
  const provider = {
    chat: async (r: ChatRequest) => {
      calls += 1;
      if (JSON.stringify(r.messages).length / 4 > limit)
        throw failing(
          'invalidRequest',
          "This model's maximum context length is 20000 tokens. Please reduce the length"
        );
      return textResponse('done');
    },
  };
  const loop = new AgentLoop({ provider, executor: quiet, context, model: 'm' });
  expect(await loop.run('the newest wish')).toMatchObject({ ok: true, finalText: 'done' });
  expect(calls).toBeLessThanOrEqual(4);
  expect(JSON.stringify(context.messages())).toContain('the newest wish');
});

it('streams a task too, and asks again when the stream breaks in the middle', async () => {
  let calls = 0;
  const provider = {
    chat: async () => Promise.reject(new Error('a task must stream: only then a slow answer has no total time limit')),
    async *chatStream(): AsyncGenerator<StreamEvent> {
      calls += 1;
      yield { type: 'textDelta', text: 'half' };
      if (calls === 1) yield { type: 'error', error: failing('network', 'broke off') };
      else yield { type: 'done', response: textResponse('whole') };
    },
  };
  const loop = new AgentLoop({ provider, executor: quiet, context: new ContextManager(), model: 'm' });
  expect(await loop.run('go')).toMatchObject({ ok: true, finalText: 'whole' });
  expect(calls).toBe(2);
});

it('nudges after an empty answer, and never says that an empty answer is success', async () => {
  const one = setup([textResponse(''), textResponse('done')]);
  expect(await one.loop.run('go')).toMatchObject({ ok: true, finalText: 'done' });
  const all = setup([textResponse(''), textResponse(''), textResponse('')]);
  expect(await all.loop.run('go')).toMatchObject({ ok: false, error: expect.stringContaining('empty') });
});

it('waits and asks again when the server is busy, but gives up at once on a dead connection', async () => {
  const run = async (error: ProviderError, okAfter: number) => {
    let calls = 0;
    const chat = async () => {
      if (++calls <= okAfter) throw error;
      return textResponse('done');
    };
    const options = { executor: quiet, context: new ContextManager(), model: 'm', retryWaitsMs: [1, 1] };
    const result = await new AgentLoop({ provider: { chat }, ...options }).run('go');
    return { ok: result.ok, calls };
  };
  const busy: ProviderError = { code: 'rateLimit', message: 'busy', retryable: true };
  expect(await run(busy, 2)).toEqual({ ok: true, calls: 3 });
  expect(await run(busy, 9)).toEqual({ ok: false, calls: 3 });
  expect(await run(failing('network', 'timeout'), 1)).toEqual({ ok: false, calls: 1 });
});
