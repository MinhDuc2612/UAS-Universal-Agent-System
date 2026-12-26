import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { expect, it } from 'vitest';
import { explain } from '../../src/control/messages/index.js';
import { OpenAIAdapter } from '../../src/intelligence/providers/openai.js';
import { ModelRouter } from '../../src/intelligence/providers/router.js';

/** What the user reads when a real server at this address answers so, or does not. */
async function problem(port: number): Promise<{ text: string; details?: string }> {
  const router = new ModelRouter().register(new OpenAIAdapter({ apiKey: 'k', baseUrl: `http://127.0.0.1:${port}/v1` }));
  try {
    for await (const event of router.chatStream({ model: 'm', messages: [] }))
      if (event.type === 'error')
        return explain(Object.assign(new Error(event.error.message), event.error), 'chat', 'en');
  } catch (err) {
    return explain(err, 'chat', 'en');
  }
  throw new Error('no problem');
}

async function served(status: number | 'cut', check: (port: number) => Promise<void>): Promise<void> {
  const server = createServer((_, res) => {
    if (status !== 'cut') return void res.writeHead(status).end(JSON.stringify({ error: { message: 'the reason' } }));
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('data: {"choices":[{"index":0,"delta":{"content":"half"}}]}\n\n', () =>
      setTimeout(() => res.destroy(), 50)
    );
  });
  await new Promise<void>((ready) => server.listen(0, '127.0.0.1', ready));
  try {
    await check((server.address() as AddressInfo).port);
  } finally {
    server.closeAllConnections();
    await new Promise((done) => server.close(done));
  }
}

it.each([
  [400, 'Something went wrong while running UAS.', 'the reason'],
  [402, 'Plan limit reached.', 'the reason'],
  [429, 'The provider is busy, try again.', undefined],
  ['cut', 'Connection lost.', undefined],
] as const)('explains %s from a provider', async (status, text, reason) => {
  await served(status, async (port) => {
    const p = await problem(port);
    expect(p.text).toBe(text);
    if (reason !== undefined) expect(p.details).toContain(reason);
  });
});

it('explains a provider that is not there', async () => {
  let gone = 0;
  await served(200, (port) => Promise.resolve(void (gone = port)));
  expect((await problem(gone)).text).toBe('Connection lost.');
});

it('a provider that cannot list its models says why, and a good list clears it', async () => {
  const openai = new OpenAIAdapter({ apiKey: 'k', baseUrl: 'http://127.0.0.1:1/v1' });
  openai.setModelCache([]);
  const router = new ModelRouter().register(openai);
  expect(await router.listModels()).toEqual([]);
  expect(router.listProblems).toEqual({ openai: expect.stringMatching(/ECONNREFUSED|bad port/) });
  // It still works offline with the last list.
  openai.setModelCache([{ id: 'm', name: 'm', capabilities: {} as never }]);
  expect(await router.listModels()).toHaveLength(1);
  expect(router.listProblems).toEqual({});
});
