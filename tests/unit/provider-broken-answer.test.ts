import { expect, it, vi } from 'vitest';
import { OpenAIAdapter } from '../../src/intelligence/providers/openai.js';
import { ModelRouter } from '../../src/intelligence/providers/router.js';

const good = JSON.stringify({
  choices: [{ message: { role: 'assistant', content: 'hi' }, finish_reason: 'stop' }],
  usage: { prompt_tokens: 1, completion_tokens: 1 },
});
const request = {
  model: 'm',
  messages: [{ role: 'user' as const, content: [{ type: 'text' as const, text: 'hey' }] }],
};

function setup(...bodies: string[]) {
  const fetch = vi.fn(async () => new Response(bodies.shift() ?? '', { status: 200 }));
  return { fetch, router: new ModelRouter().register(new OpenAIAdapter({ apiKey: 'test', fetch })) };
}

it('asks once more when the provider sends an empty or cut-off answer', async () => {
  for (const broken of ['', good.slice(0, 40)]) {
    const { fetch, router } = setup(broken, good);
    expect((await router.chat(request)).content).toEqual([{ type: 'text', text: 'hi' }]);
    expect(fetch).toHaveBeenCalledTimes(2);
  }
});

it('says what happened when the second answer is broken too', async () => {
  const { fetch, router } = setup('', '');
  await expect(router.chat(request)).rejects.toThrow('broken answer');
  expect(fetch).toHaveBeenCalledTimes(2);
});
