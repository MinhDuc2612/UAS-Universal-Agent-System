import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadedFromEnvFile } from '../../src/infrastructure/config/env-file.js';
import { loadConfig } from '../../src/infrastructure/config/index.js';
import { UasApiServer } from '../../src/interop/api/server.js';
import { buildProviderRouter, createRuntime, type UasRuntime } from '../../src/runtime/factory.js';
import { SubscriptionSessions } from '../../src/interop/api/subscriptions.js';
import { createStorage } from '../../src/runtime/storage/index.js';
import { requiredPermission } from '../../src/security/identity.js';
import { MemoryTokenStore } from '../../src/security/token-store.js';

const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const name of loadedFromEnvFile) delete process.env[name];
  loadedFromEnvFile.clear();
  for (const fn of cleanup.splice(0).reverse()) await fn();
});

describe('provider settings API', () => {
  it('switches providers, edits everyday settings, and saves keys without returning them', async () => {
    const root = mkdtempSync(join(tmpdir(), 'uas-settings-api-'));
    cleanup.push(() => rmSync(root, { recursive: true, force: true }));
    const configDir = join(root, 'global');
    const config = loadConfig({ cwd: root, globalDir: configDir, env: {} });
    const runtime: UasRuntime = createRuntime({
      provider: buildProviderRouter(config),
      config: { ...config, homeDir: join(root, 'home') },
      cwd: root,
      storage: createStorage({ backend: 'memory' }),
      memoryRoot: join(root, 'memory'),
    });
    cleanup.push(() => runtime.close());
    const remote: Server = createServer((req, res) => {
      res.writeHead(req.headers.authorization === 'Bearer good-key' ? 200 : 401, {
        'content-type': 'application/json',
      });
      res.end(JSON.stringify({ data: [{ id: 'local-model' }] }));
    });
    await new Promise<void>((resolve) => remote.listen(0, '127.0.0.1', resolve));
    cleanup.push(() => new Promise<void>((resolve) => void remote.close(() => resolve())));
    const remoteUrl = `http://127.0.0.1:${(remote.address() as AddressInfo).port}/v1`;
    const server = new UasApiServer({
      runtime,
      port: 0,
      apiKey: 'settings-key',
      configDir,
      subscriptionSessions: new SubscriptionSessions(
        new MemoryTokenStore(),
        undefined,
        undefined,
        join(configDir, '.env')
      ),
    });
    const port = await server.listen();
    cleanup.push(() => server.close());
    const base = server.baseUrl(port);
    const call = async (method: string, path: string, body?: unknown): Promise<Response> =>
      fetch(`${base}${path}`, {
        method,
        headers: { authorization: 'Bearer settings-key', 'content-type': 'application/json' },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });

    const initial = await call('GET', '/api/v1/settings');
    expect(initial.status).toBe(200);
    const settings = (await initial.json()) as { providers: Array<Record<string, unknown>> };
    expect(settings.providers.find((row) => row.id === 'ollama')).toMatchObject({ enabled: false });
    expect(settings.providers.find((row) => row.id === 'claude')).toMatchObject({ locked: true });
    expect(JSON.stringify(settings)).not.toContain('good-key');

    expect((await call('POST', '/api/v1/settings/providers/ollama', { enabled: true })).status).toBe(200);
    expect(runtime.listProviders()).toEqual(['ollama']);
    expect((await call('POST', '/api/v1/settings', { defaultModel: 'local-model', spendingLimit: 2.5 })).status).toBe(
      200
    );
    expect(runtime.config).toMatchObject({ defaultModel: 'local-model', spendingLimit: { perTaskUsd: 2.5 } });
    expect((await call('POST', '/api/v1/settings', { fox: 'yes' })).status).toBe(400);
    expect((await call('POST', '/api/v1/settings', { fox: true })).status).toBe(200);
    expect(await (await call('GET', '/api/v1/settings')).json()).toMatchObject({ fox: true });
    expect(await (await call('GET', '/api/v1/settings/fox')).json()).toEqual({ fox: true });

    expect((await call('POST', '/api/v1/settings/providers', { id: 'custom', baseUrl: remoteUrl })).status).toBe(200);
    const put = await call('PUT', '/api/v1/settings/providers/custom/key', { key: 'good-key' });
    expect(put.status).toBe(200);
    const putBody = await put.text();
    expect(JSON.parse(putBody)).toEqual({ works: true });
    expect(putBody).not.toContain('good-key');
    const raw = readFileSync(join(configDir, 'config.json'), 'utf8');
    expect(raw).not.toContain('good-key');
    expect(readFileSync(join(configDir, '.env'), 'utf8')).toContain('UAS_CUSTOM_API_KEY=good-key');

    expect((await call('DELETE', '/api/v1/settings/providers/custom/key')).status).toBe(200);
    expect(readFileSync(join(configDir, '.env'), 'utf8')).not.toContain('good-key');
    expect(process.env['UAS_CUSTOM_API_KEY']).toBeUndefined(); // no stale copy in the running server

    // A key from the shell wins, so the answer names it: "Key works" alone would be wrong.
    process.env['UAS_CUSTOM_API_KEY'] = 'old-shell-key';
    cleanup.push(() => void delete process.env['UAS_CUSTOM_API_KEY']);
    const shadowed = await call('PUT', '/api/v1/settings/providers/custom/key', { key: 'good-key' });
    expect(await shadowed.json()).toEqual({ works: true, shell: 'UAS_CUSTOM_API_KEY' });
    const removed = await call('DELETE', '/api/v1/settings/providers/custom/key');
    expect(await removed.json()).toEqual({ ok: true, shell: 'UAS_CUSTOM_API_KEY' });
    expect(requiredPermission('POST', '/api/v1/settings')).toBe('admin');
    expect(requiredPermission('PUT', '/api/v1/settings/providers/custom/key')).toBe('admin');
  });

  it('saving an OpenRouter key by hand removes the keychain copy of a sign-in key (D2)', async () => {
    const root = mkdtempSync(join(tmpdir(), 'uas-settings-api-'));
    cleanup.push(() => rmSync(root, { recursive: true, force: true }));
    const configDir = join(root, 'global');
    const loaded = loadConfig({ cwd: root, globalDir: configDir, env: {} });
    const remote: Server = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: [] }));
    });
    await new Promise<void>((resolve) => remote.listen(0, '127.0.0.1', resolve));
    cleanup.push(() => new Promise<void>((resolve) => void remote.close(() => resolve())));
    const url = `http://127.0.0.1:${(remote.address() as AddressInfo).port}/api`;
    const config = { ...loaded, providers: { ...loaded.providers, openrouter: { baseUrl: url } } };
    const runtime: UasRuntime = createRuntime({
      provider: buildProviderRouter(config),
      config: { ...config, homeDir: join(root, 'home') },
      cwd: root,
      storage: createStorage({ backend: 'memory' }),
      memoryRoot: join(root, 'memory'),
    });
    cleanup.push(() => runtime.close());
    const store = new MemoryTokenStore();
    await store.set('openrouter', { accessToken: 'sk-or-keychain' });
    const server = new UasApiServer({
      runtime,
      port: 0,
      apiKey: 'settings-key',
      configDir,
      subscriptionSessions: new SubscriptionSessions(store, undefined, undefined, join(configDir, '.env')),
    });
    const port = await server.listen();
    cleanup.push(() => server.close());

    const put = await fetch(`${server.baseUrl(port)}/api/v1/settings/providers/openrouter/key`, {
      method: 'PUT',
      headers: { authorization: 'Bearer settings-key', 'content-type': 'application/json' },
      body: JSON.stringify({ key: 'sk-or-new' }),
    });
    expect(put.status).toBe(200);
    expect(await put.text()).not.toContain('sk-or-new');
    expect(readFileSync(join(configDir, '.env'), 'utf8')).toContain('=sk-or-new');
    expect(await store.get('openrouter')).toBeUndefined();
  });

  it('adding a custom endpoint refuses built-in provider and plan ids', async () => {
    const root = mkdtempSync(join(tmpdir(), 'uas-settings-api-'));
    cleanup.push(() => rmSync(root, { recursive: true, force: true }));
    const configDir = join(root, 'global');
    const config = loadConfig({ cwd: root, globalDir: configDir, env: {} });
    const runtime: UasRuntime = createRuntime({
      provider: buildProviderRouter(config),
      config: { ...config, homeDir: join(root, 'home') },
      cwd: root,
      storage: createStorage({ backend: 'memory' }),
      memoryRoot: join(root, 'memory'),
    });
    cleanup.push(() => runtime.close());
    const server = new UasApiServer({ runtime, port: 0, apiKey: 'settings-key', configDir });
    const port = await server.listen();
    cleanup.push(() => server.close());
    const add = (id: string): Promise<Response> =>
      fetch(`${server.baseUrl(port)}/api/v1/settings/providers`, {
        method: 'POST',
        headers: { authorization: 'Bearer settings-key', 'content-type': 'application/json' },
        body: JSON.stringify({ id, baseUrl: 'https://my-llm.example/v1' }),
      });
    for (const id of ['openrouter', 'openai', 'ollama', 'chatgpt', 'claude']) {
      const res = await add(id);
      expect(res.status, id).toBe(400);
      expect(((await res.json()) as { error: string }).error).toBe(`"${id}" is a built-in provider id; use another id`);
    }
    for (const id of ['chatgpt-client', 'x-client']) {
      const res = await add(id);
      expect(res.status, id).toBe(400);
      expect(((await res.json()) as { error: string }).error).toBe(
        `"${id}" ends in -client, which is reserved; use another id`
      );
    }
    expect(existsSync(join(configDir, 'config.json'))).toBe(false); // nothing was written
    for (const id of ['my-llm', 'client', 'my-client-x']) expect((await add(id)).status, id).toBe(200);
  });
});
