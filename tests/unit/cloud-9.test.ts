import { it, expect, vi, afterEach } from 'vitest';
import { inspect } from 'node:util';
import { buildProviderRouter } from '../../src/runtime/factory.js';
import { UasConfigSchema } from '../../src/infrastructure/config/index.js';
import { MemoryTokenStore } from '../../src/security/token-store.js';
import { mockFetch, jsonResponse } from './provider-mocks.js';
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});
it('omits disabled and unsafe rows, routes deployment prefixes with shell, keychain then CLI', async () => {
  const row = { enabled: true, models: ['m'], endpoint: 'https://r.openai.azure.com' };
  const config = UasConfigSchema.parse({
    providers: {
      azure: row,
      bedrock: { region: 'us-east-1', models: ['m'] },
      'vertex-claude': { enabled: true, project: '-invalid', models: ['m'] },
    },
  });
  const tokenStore = new MemoryTokenStore();
  await tokenStore.set('azure', { accessToken: 'fixture-store' });
  const cloudRun = vi.fn(async () => ({ code: 0, stdout: '{"access_token":"fixture-login"}' }));
  const { fetch, calls } = mockFetch(
    Array.from({ length: 3 }, () =>
      jsonResponse({ choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }] })
    )
  );
  vi.stubGlobal('fetch', fetch);
  vi.stubEnv('AZURE_OPENAI_API_KEY', 'fixture-env');
  const router = buildProviderRouter(config, undefined, { tokenStore, cloudRun });
  expect(router.providerIds).toEqual(['azure']);
  const req = { model: 'azure/m', messages: [] };
  await router.chat(req);
  vi.stubEnv('AZURE_OPENAI_API_KEY', undefined);
  await router.chat(req);
  await tokenStore.delete('azure');
  await router.chat(req);
  expect(calls.map((c) => c.init?.headers?.['api-key'] ?? c.init?.headers?.authorization)).toEqual([
    'fixture-env',
    'fixture-store',
    'Bearer fixture-login',
  ]);
  expect(calls.every((c) => c.url === row.endpoint + '/openai/v1/chat/completions')).toBe(true);
  expect(cloudRun).toHaveBeenCalledTimes(1);
  expect(inspect(router, { depth: 8 }) + JSON.stringify(router)).not.toContain('fixture-login');
  expect(
    buildProviderRouter(UasConfigSchema.parse({ providers: { azure: { ...row, endpoint: 'https://evil.example' } } }))
      .providerIds
  ).toEqual([]);
});
it('recognizes all three non-Azure cloud prefixes without calling a CLI for discovery', async () => {
  const cloudRun = vi.fn();
  const v = { enabled: true, models: ['m'], project: 'test-project' };
  const router = buildProviderRouter(
    UasConfigSchema.parse({
      providers: { vertex: v, 'vertex-claude': v, bedrock: { enabled: true, region: 'us-east-1', models: ['m'] } },
    }),
    undefined,
    { cloudRun }
  );
  expect((await router.listModels()).map((m) => m.id).sort()).toEqual(['bedrock/m', 'vertex-claude/m', 'vertex/m']);
  expect(cloudRun).not.toHaveBeenCalled();
});
