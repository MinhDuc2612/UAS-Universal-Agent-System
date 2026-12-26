import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadedFromEnvFile } from '../../src/infrastructure/config/env-file.js';
import { loadConfig, updateGlobalConfig } from '../../src/infrastructure/config/index.js';
import { UasApiServer } from '../../src/interop/api/server.js';
import { SubscriptionSessions } from '../../src/interop/api/subscriptions.js';
import { KeychainTokenStore, MemoryTokenStore } from '../../src/security/token-store.js';
import { buildProviderRouter, createRuntime, type UasRuntime } from '../../src/runtime/factory.js';
import { createStorage } from '../../src/runtime/storage/index.js';

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  for (const name of loadedFromEnvFile) delete process.env[name];
  loadedFromEnvFile.clear();
});

async function endpoint(chatOnly = false): Promise<{ url: string; server: Server; authorizations: string[] }> {
  const authorizations: string[] = [];
  const server = createServer((req, res) => {
    if (!chatOnly || req.url === '/v1/chat/completions') authorizations.push(String(req.headers.authorization ?? ''));
    if (req.url === '/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'a-1' }, { id: 'b-2' }] }));
      return;
    }
    let raw = '';
    req.on('data', (chunk: Buffer) => (raw += chunk.toString()));
    req.on('end', () => {
      const model = String((JSON.parse(raw || '{}') as { model?: string }).model);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'chat-1',
          model,
          choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 1, completion_tokens: 1 },
        })
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  cleanups.push(() => new Promise<void>((resolve) => void server.close(() => resolve())));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, server, authorizations };
}

describe('dashboard provider setup', () => {
  it('discovers, saves without a JSON secret, reloads, and works after a restart', async () => {
    const root = mkdtempSync(join(tmpdir(), 'uas-provider-setup-'));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const configDir = join(root, 'global');
    const homeDir = join(root, 'home');
    updateGlobalConfig(configDir, { homeDir });
    const config = loadConfig({ cwd: root, globalDir: configDir, env: {} });
    const runtime: UasRuntime = createRuntime({
      provider: buildProviderRouter(config),
      config,
      cwd: root,
      storage: createStorage({ backend: 'memory' }),
      memoryRoot: join(root, 'memory'),
    });
    cleanups.push(() => runtime.close());
    const server = new UasApiServer({
      runtime,
      port: 0,
      apiKey: 'local-test-key',
      configDir,
      subscriptionSessions: new SubscriptionSessions(
        new MemoryTokenStore(),
        undefined,
        undefined,
        join(configDir, '.env')
      ),
    });
    const port = await server.listen();
    cleanups.push(() => server.close());
    const base = server.baseUrl(port);
    const remote = await endpoint();
    const call = async (path: string, body: unknown): Promise<Response> =>
      fetch(`${base}${path}`, {
        method: 'POST',
        headers: { authorization: 'Bearer local-test-key', 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });

    const tested = await call('/api/v1/providers/test', {
      providerId: 'nim',
      baseUrl: `${remote.url}/v1`,
      apiKey: 'fake-provider-secret',
    });
    expect(tested.status).toBe(200);
    expect(await tested.json()).toEqual({ models: ['a-1', 'b-2'] });
    expect(remote.authorizations[0]).toBe('Bearer fake-provider-secret');

    const saved = await call('/api/v1/providers', {
      providerId: 'nim',
      newProvider: true,
      name: 'NVIDIA',
      baseUrl: `${remote.url}/v1`,
      apiKey: 'fake-provider-secret',
      models: ['a-1'],
      makeDefault: true,
    });
    expect(saved.status).toBe(200);
    expect(await saved.json()).toEqual({ ok: true, providerId: 'nim', models: ['a-1'], restartRequired: false });
    const json = readFileSync(join(configDir, 'config.json'), 'utf8');
    expect(json).not.toContain('fake-provider-secret');
    expect(JSON.parse(json)).toMatchObject({
      defaultModel: 'a-1',
      providers: { nim: { name: 'NVIDIA', enabled: true, apiKeyEnv: 'UAS_NIM_API_KEY', models: ['a-1'] } },
      routes: [{ match: 'a-1', provider: 'nim' }],
    });
    expect(readFileSync(join(configDir, '.env'), 'utf8')).toContain('fake-provider-secret');

    expect((await runtime.listModels()).some((m) => m.id === 'a-1' && m.provider === 'nim')).toBe(true);
    const reply = await runtime.engine.chat({
      model: 'a-1',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'Hi' }] }],
    });
    expect(reply.content).toEqual([{ type: 'text', text: 'ok' }]);

    const added = await call('/api/v1/providers', { providerId: 'nim', models: ['b-2', 'c-3'] });
    expect(added.status).toBe(200);
    expect(await added.json()).toMatchObject({ models: ['a-1', 'b-2', 'c-3'] });
    const restarted = loadConfig({ cwd: root, globalDir: configDir, env: {} });
    expect(restarted.providers['nim']).toMatchObject({
      apiKeyRuntime: 'fake-provider-secret',
      models: ['a-1', 'b-2', 'c-3'],
    });
    expect(
      loadConfig({ cwd: root, globalDir: configDir, env: { UAS_NIM_API_KEY: 'shell-wins' } }).providers['nim']
    ).toMatchObject({
      apiKeyRuntime: 'shell-wins',
    });

    // Remove a model you added: it leaves the list and its route, and the running server stops offering it.
    const remove = async (body: unknown): Promise<Response> =>
      fetch(`${base}/api/v1/providers`, {
        method: 'DELETE',
        headers: { authorization: 'Bearer local-test-key', 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
    const active = await remove({ providerId: 'nim', model: 'a-1' });
    expect(active.status).toBe(400);
    expect(await active.json()).toMatchObject({ error: expect.stringContaining('active') });

    // The new default is used at once, with no restart, and is now the one that must stay.
    const next = await call('/api/v1/routing', { defaultModel: 'b-2' });
    expect(await next.json()).toEqual({ ok: true, restartRequired: false });
    expect(runtime.config.defaultModel).toBe('b-2');
    expect((await remove({ providerId: 'nim', model: 'b-2' })).status).toBe(400);
    expect((await remove({ providerId: 'nim', model: 'c-3' })).status).toBe(200);
    expect((await runtime.listModels()).map((m) => m.id)).toEqual(['a-1', 'b-2']);
    expect(runtime.config.defaultModel).toBe('b-2');
    expect(loadConfig({ cwd: root, globalDir: configDir }).defaultModel).toBe('b-2');
    expect((await call('/api/v1/routing', { defaultModel: 'a-1' })).status).toBe(200);

    const unknown = await remove({ providerId: 'nim', model: 'c-3' });
    expect(unknown.status).toBe(400);
    const removed = await remove({ providerId: 'nim', model: 'b-2' });
    expect(removed.status).toBe(200);
    expect(await removed.json()).toEqual({ ok: true, providerId: 'nim', models: ['a-1'] });
    expect(JSON.parse(readFileSync(join(configDir, 'config.json'), 'utf8'))).toMatchObject({
      providers: { nim: { models: ['a-1'] } },
      routes: [{ match: 'a-1', provider: 'nim' }],
    });
    expect((await runtime.listModels()).some((m) => m.id === 'b-2')).toBe(false);
  });

  it('uses the new OpenRouter key on the next chat after dashboard sign-in', async () => {
    const root = mkdtempSync(join(tmpdir(), 'uas-or-reload-'));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const remote = await endpoint(true);
    const configDir = join(root, 'global');
    const envPath = join(configDir, '.env');
    vi.stubEnv('OPENROUTER_API_KEY', undefined);
    cleanups.push(() => {
      vi.unstubAllEnvs();
      vi.restoreAllMocks();
    });
    updateGlobalConfig(configDir, {
      homeDir: join(root, 'home'),
      providers: { openrouter: { enabled: true, baseUrl: remote.url, apiKeyEnv: 'OPENROUTER_API_KEY' } },
    });
    writeFileSync(envPath, 'OPENROUTER_API_KEY=fixture-old\n', { mode: 0o600 });
    const config = loadConfig({ cwd: root, globalDir: configDir, env: {} });
    const store = new MemoryTokenStore();
    vi.spyOn(KeychainTokenStore.prototype, 'get').mockImplementation((id) => store.get(id));
    const runtime = createRuntime({
      provider: buildProviderRouter(config),
      config,
      cwd: root,
      storage: createStorage({ backend: 'memory' }),
      memoryRoot: join(root, 'memory'),
    });
    cleanups.push(() => runtime.close());
    const sessions = new SubscriptionSessions(
      store,
      async () => Response.json({ key: 'fixture-new' }),
      undefined,
      envPath
    );
    const server = new UasApiServer({ runtime, port: 0, configDir, subscriptionSessions: sessions });
    await server.listen();
    cleanups.push(() => server.close());
    const chat = () =>
      runtime.engine.chat({
        model: 'openrouter/test',
        messages: [{ role: 'user', content: [{ type: 'text', text: 'Hi' }] }],
      });
    await chat();
    const started = await sessions.start(config, 'openrouter');
    const back = new URL(new URL(started.verificationUrl!).searchParams.get('callback_url')!);
    back.hostname = '127.0.0.1';
    back.searchParams.set('code', 'fixture-code');
    await fetch(back);
    await vi.waitFor(async () => expect((await sessions.status('openrouter')).state).toBe('signed-in'));
    await chat();
    expect(remote.authorizations).toEqual(['Bearer fixture-old', 'Bearer fixture-new']);
  });

  it('refuses built-in, plan and -client ids for a new custom provider and writes nothing', async () => {
    const root = mkdtempSync(join(tmpdir(), 'uas-provider-setup-'));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const configDir = join(root, 'global');
    updateGlobalConfig(configDir, {
      homeDir: join(root, 'home'),
      subscriptions: {
        myplan: {
          baseUrl: 'https://llm.example/v1',
          method: 'device-code',
          clientId: 'client',
          tokenUrl: 'https://auth.example/token',
          deviceUrl: 'https://auth.example/device',
          terms: 'allowed',
        },
      },
    });
    const config = loadConfig({ cwd: root, globalDir: configDir, env: {} });
    const runtime: UasRuntime = createRuntime({
      provider: buildProviderRouter(config),
      config,
      cwd: root,
      storage: createStorage({ backend: 'memory' }),
      memoryRoot: join(root, 'memory'),
    });
    cleanups.push(() => runtime.close());
    const server = new UasApiServer({
      runtime,
      port: 0,
      apiKey: 'local-test-key',
      configDir,
      subscriptionSessions: new SubscriptionSessions(
        new MemoryTokenStore(),
        undefined,
        undefined,
        join(configDir, '.env')
      ),
    });
    const port = await server.listen();
    cleanups.push(() => server.close());
    const remote = await endpoint();
    const call = async (providerId: string): Promise<Response> =>
      fetch(`${server.baseUrl(port)}/api/v1/providers`, {
        method: 'POST',
        headers: { authorization: 'Bearer local-test-key', 'content-type': 'application/json' },
        body: JSON.stringify({ providerId, newProvider: true, baseUrl: `${remote.url}/v1`, models: ['a-1'] }),
      });
    const before = readFileSync(join(configDir, 'config.json'), 'utf8');
    for (const id of ['chatgpt', 'copilot', 'openrouter', 'x-client', 'myplan']) {
      const res = await call(id);
      expect(res.status, id).toBeGreaterThanOrEqual(400);
      expect(res.status, id).toBeLessThan(500);
    }
    const after = readFileSync(join(configDir, 'config.json'), 'utf8');
    expect(after).toBe(before);
    expect(JSON.parse(after).providers?.chatgpt).toBeUndefined();
    expect((await call('my-llm')).status).toBe(200);
  });
});
