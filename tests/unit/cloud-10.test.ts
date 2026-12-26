import { it, expect, vi, afterEach } from 'vitest';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCli } from '../../src/control/cli/index.js';
import { loadConfig } from '../../src/infrastructure/config/index.js';
import { UasApiServer } from '../../src/interop/api/server.js';
import { SubscriptionSessions } from '../../src/interop/api/subscriptions.js';
import { buildProviderRouter, createRuntime } from '../../src/runtime/factory.js';
import { createStorage } from '../../src/runtime/storage/index.js';
import { MemoryTokenStore } from '../../src/security/token-store.js';
const root = mkdtempSync(join(tmpdir(), 'uas-cloud-'));
const globalDir = join(root, 'global');
const config = () => loadConfig({ cwd: root, globalDir, env: {} });
const store = new MemoryTokenStore();
const cloudRun = vi.fn(async () => ({ code: 0, stdout: '{"accessToken":"private-value"}' }));
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
  cloudRun.mockClear();
});
it('validates CLI edits, prints only fixed status and never runs logout', async () => {
  const out: string[] = [];
  const run = (cmd: string, ...args: string[]) =>
    createCli().execute(cmd, args, {
      config: config(),
      cwd: root,
      globalDir,
      tokenStore: store,
      cloudRun,
      out: (m) => out.push(m),
      err: (m) => out.push(m),
    });
  expect(await run('provider', 'on', 'azure')).not.toBe(0);
  expect(await run('provider', 'set', 'azure', 'endpoint', 'https://evil.test')).not.toBe(0);
  expect(await run('provider', 'set', 'azure', 'endpoint', 'https://r.openai.azure.com')).toBe(0);
  expect(await run('provider', 'set', 'azure', 'models', 'a,b')).toBe(0);
  expect(await run('auth', 'login', 'azure')).toBe(0);
  expect(cloudRun.mock.calls).toHaveLength(2);
  expect(await run('auth', 'check', 'azure')).toBe(0);
  expect(await run('auth', 'logout', 'azure')).toBe(0);
  expect(cloudRun.mock.calls).toHaveLength(3);
  expect(out.join(' ')).toContain('az logout');
  expect(out.join(' ')).not.toContain('private-value');
  expect(config().providers.azure).toEqual({ models: ['a', 'b'], endpoint: 'https://r.openai.azure.com' });
  expect(await run('provider', 'on', 'azure')).toBe(0);
});
it('validates API saves, audits names only, single-flights checks and never enables on check', async () => {
  const cfg = { ...config(), homeDir: join(root, 'home') };
  const runtime = createRuntime({
    config: cfg,
    cwd: root,
    provider: buildProviderRouter(cfg),
    storage: createStorage({ backend: 'memory' }),
    memoryRoot: join(root, 'memory'),
  });
  let release!: () => void;
  const ready = new Promise<void>((r) => {
    release = r;
  });
  const check = vi.fn(async () => {
    await ready;
    return cloudRun();
  });
  const server = new UasApiServer({
    runtime,
    port: 0,
    configDir: globalDir,
    cloudRun: check,
    subscriptionSessions: new SubscriptionSessions(store, undefined, undefined, join(globalDir, '.env')),
  });
  const port = await server.listen();
  try {
    const call = (path: string, body: unknown, method = 'POST') =>
      fetch(server.baseUrl(port) + '/api/v1/settings/providers/azure' + path, {
        method,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
    expect((await call('', { enabled: true })).status).toBe(400);
    expect((await call('/cloud', { fields: { apiKey: 'private-value' } }, 'PUT')).status).toBe(400);
    expect(
      (await call('/cloud', { fields: { endpoint: 'https://r.openai.azure.com', models: ['a'] } }, 'PUT')).status
    ).toBe(200);
    const checks = Promise.all([call('/check', {}), call('/check', {})]);
    await vi.waitFor(() => expect(check).toHaveBeenCalledOnce());
    await new Promise((r) => setTimeout(r, 300)); // a slow computer: the second request arrives too
    release();
    for (const res of await checks) expect(await res.json()).toEqual({ ok: true, message: 'OK' });
    expect(check).toHaveBeenCalledOnce();
    expect(config().providers.azure).not.toHaveProperty('enabled');
    const audit = runtime.audit.query({ action: 'provider.cloud.set' });
    expect(audit).toHaveLength(1);
    expect(JSON.stringify(audit)).not.toContain('r.openai.azure.com');
    expect(readFileSync(join(globalDir, 'config.json'), 'utf8')).not.toContain('private-value');
  } finally {
    release();
    await server.close();
    runtime.close();
  }
});
