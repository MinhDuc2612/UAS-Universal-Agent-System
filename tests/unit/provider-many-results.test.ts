import { expect, it } from 'vitest';
import type { ChatMessage } from '../../src/intelligence/providers/interface.js';
import { OllamaAdapter } from '../../src/intelligence/providers/ollama.js';
import { OpenAIAdapter } from '../../src/intelligence/providers/openai.js';

const messages: ChatMessage[] = [
  { role: 'user', content: [{ type: 'text', text: 'go' }] },
  {
    role: 'assistant',
    content: ['a', 'b'].map((id) => ({ type: 'toolCall' as const, id, name: 'bash', input: {} })),
  },
  {
    role: 'tool',
    content: ['a', 'b'].map((id) => ({ type: 'toolResult' as const, toolCallId: id, content: `result ${id}` })),
  },
];

function recorder(answer: object) {
  const sent: Array<{ messages: Array<{ role: string; content: string; tool_call_id?: string }> }> = [];
  const fetch = async (_url: string, init?: { body?: string }) => {
    if (init?.body?.includes('"messages"')) sent.push(JSON.parse(init.body) as (typeof sent)[number]);
    return new Response(JSON.stringify(answer));
  };
  return { fetch, results: () => sent.at(-1)!.messages.filter((m) => m.role === 'tool') };
}

it('sends the result of every tool call to an OpenAI-style server', async () => {
  const { fetch, results } = recorder({ choices: [{ message: { content: 'ok' } }] });
  await new OpenAIAdapter({ apiKey: 'test', fetch }).chat({ model: 'm', messages });
  expect(results()).toEqual([
    { role: 'tool', tool_call_id: 'a', content: 'result a' },
    { role: 'tool', tool_call_id: 'b', content: 'result b' },
  ]);
});

it('sends the result of every tool call to Ollama', async () => {
  const { fetch, results } = recorder({ message: { role: 'assistant', content: 'ok' }, done: true });
  await new OllamaAdapter({ fetch }).chat({ model: 'm', messages });
  expect(results().map((m) => m.content)).toEqual(['result a', 'result b']);
});
