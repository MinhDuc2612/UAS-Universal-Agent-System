/** A model that Ollama runs in its cloud is reached over localhost, but the data leaves this computer. */
import { describe, expect, it } from 'vitest';
import { OllamaAdapter } from '../../src/intelligence/providers/ollama.js';
import { guardedFetch } from '../../src/runtime/factory.js';
import { DlpFilter } from '../../src/security/dlp.js';
import { ResidencyGuard } from '../../src/security/residency.js';

const send = (model: string): Promise<Response> =>
  guardedFetch(new ResidencyGuard({}), new DlpFilter({ policy: { actions: { secret: 'block' } } }), async (url) =>
    url.endsWith('/api/tags')
      ? Response.json({
          models: [{ name: 'mine:latest', remote_host: 'https://ollama.com:443' }, { name: 'qwen3:4b' }],
        })
      : new Response('{}')
  )('http://127.0.0.1:11434/api/chat', {
    method: 'POST',
    body: JSON.stringify({ model, messages: [{ role: 'user', content: 'key AKIAIOSFODNN7EXAMPLE' }] }),
  });

describe('Ollama cloud models', () => {
  it.each(['kimi-k3:cloud', 'gpt-oss:120b-cloud', 'mine'])('%s gets no secret', async (model) => {
    await expect(send(model)).rejects.toMatchObject({ message: expect.stringContaining('DLP blocked') });
  });

  it('a model on this computer gets everything', async () => {
    await expect(send('qwen3:4b')).resolves.toBeInstanceOf(Response);
  });

  it('are marked in the model list', async () => {
    const tags = { models: [{ name: 'kimi-k3:cloud', remote_host: 'https://ollama.com' }, { name: 'qwen3:4b' }] };
    const models = await new OllamaAdapter({ fetch: async () => Response.json(tags) }).listModels();
    expect(models.map((m) => m.remote)).toEqual([true, undefined]);
  });
});
