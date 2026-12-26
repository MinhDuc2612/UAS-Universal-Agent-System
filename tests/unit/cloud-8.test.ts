import { it, expect, vi, afterEach } from 'vitest';
import { bedrockAdapter } from '../../src/intelligence/providers/cloud.js';
import { ApiKeyAuth } from '../../src/intelligence/providers/auth.js';
import { CloudCredential } from '../../src/intelligence/providers/cloud-credential.js';
import { signHeaders } from '../../src/intelligence/providers/sigv4.js';
import { mockFetch, sseResponse } from './provider-mocks.js';
afterEach(() => {
  vi.useRealTimers();
});
it('signs the guarded body on mantle and runtime, streams with either auth method', async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-01-02T12:34:56Z'));
  const region = 'us-east-1';
  const cli = new CloudCredential('bedrock', { region }, async () => ({
    code: 0,
    stdout: JSON.stringify({ AccessKeyId: 'example', SecretAccessKey: 'fixture' }),
  }));
  await cli.get();
  for (const key of [true, false])
    for (const runtime of [true, false]) {
      const baseUrl = runtime
        ? 'https://bedrock-runtime.us-east-1.amazonaws.com/anthropic'
        : 'https://bedrock-mantle.us-east-1.api.aws/anthropic';
      const { fetch, calls } = mockFetch([
        sseResponse([
          'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"ok"}}',
          'data: {"type":"message_stop"}',
        ]),
      ]);
      const adapter = bedrockAdapter(
        { region, ...(runtime ? { baseUrl } : {}) },
        key ? new ApiKeyAuth('fixture', 'x-api-key') : cli,
        (inner) => (url, init) => inner(url, { ...init, body: init!.body!.replace('before-filter', 'after-filter') }),
        fetch
      );
      const events = [];
      for await (const e of adapter.chatStream({
        model: 'm',
        messages: [{ role: 'user', content: [{ type: 'text', text: 'before-filter' }] }],
      }))
        events.push(e);
      expect(events.at(-1)?.type).toBe('done');
      const { url, init } = calls[0]!;
      expect(url).toBe(baseUrl + '/v1/messages');
      expect(init?.body).toContain('after-filter');
      if (key) expect(init?.headers?.['x-api-key']).toBe('fixture');
      else {
        const { authorization, ...headers } = init!.headers!;
        const signed = signHeaders({
          method: 'POST',
          url,
          headers,
          body: init!.body!,
          region,
          service: runtime ? 'bedrock' : 'bedrock-mantle',
          creds: cli.aws(),
          now: new Date(),
        });
        expect(authorization).toBe(signed.authorization);
      }
    }
});
