import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { createCli } from '../../src/control/cli/index.js';
import { firstRun, routeFor } from '../../src/control/setup.js';
import { ensureService } from '../../src/control/service.js';
import { loadConfig, readGlobalConfig } from '../../src/infrastructure/config/index.js';
import { UasApiServer } from '../../src/interop/api/server.js';
import { SubscriptionSessions } from '../../src/interop/api/subscriptions.js';
import { createRuntime, buildProviderRouter } from '../../src/runtime/factory.js';
import { createStorage } from '../../src/runtime/storage/index.js';
import { requiredPermission } from '../../src/security/identity.js';
import { MemoryTokenStore } from '../../src/security/token-store.js';

vi.mock('../../src/control/service.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/control/service.js')>()),
  ensureService: vi.fn(),
}));

it('makes a route for exactly one model, also with special characters in its name', () => {
  for (const model of ['tiny:1', 'gpt-5.1+x', 'a\\d', 'odd(1)[2]*?']) {
    const rule = new RegExp(routeFor(model).slice(1, -1));
    expect(rule.test(model)).toBe(true);
    expect(rule.test(model + 'x')).toBe(false);
  }
  expect(new RegExp(routeFor('a\\d').slice(1, -1)).test('a1')).toBe(false);
  expect(routeFor('gpt-5.1')).toBe('/^gpt-5\\.1$/');
});

it('requires explicit choices, saves only the selection and runs hi with it', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'uas-first-'));
  const home = join(cwd, 'global');
  const config = { ...loadConfig({ cwd, globalDir: home, env: {} }), homeDir: join(cwd, 'home') };
  const runtime = createRuntime({
    cwd,
    config,
    provider: buildProviderRouter(config),
    storage: createStorage({ backend: 'memory' }),
  });
  const store = new MemoryTokenStore();
  const server = new UasApiServer({
    runtime,
    configDir: home,
    port: 0,
    apiKey: 'local-test',
    subscriptionSessions: new SubscriptionSessions(store, undefined, undefined, join(home, '.env')),
  });
  const baseUrl = server.baseUrl(await server.listen());
  vi.mocked(ensureService).mockResolvedValue({ baseUrl, token: 'local-test' });
  const web = globalThis.fetch;
  const calls: string[] = [];
  const asked: string[] = [];
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (url.startsWith(baseUrl + '/')) return web(url, init);
    calls.push(url);
    if (url === 'http://127.0.0.1:11434/api/tags') return Response.json({ models: [{ name: 'tiny:1' }] });
    if (url === 'https://openrouter.ai/api/v1/models?output_modalities=text,image')
      return Response.json({ data: [{ id: 'lab/chat-1' }, { id: 'lab/text-embedding-3' }, { id: 'bad id' }] });
    if (url === 'http://127.0.0.1:1234/v1/models') return Response.json({ data: [{ id: 'local/test' }] });
    if (url.endsWith('/api/chat'))
      return Response.json({ model: 'tiny:1', message: { role: 'assistant', content: 'hello' }, done: true });
    if (url === 'https://integrate.api.nvidia.com/v1/chat/completions') {
      if (new Headers(init?.headers).get('authorization') !== 'Bearer nvapi-right')
        return new Response('{}', { status: 403 });
      const { model, messages, stream } = JSON.parse(String(init?.body));
      if (messages.length === 0) return new Response('{}', { status: 400 });
      asked.push(model);
      if (!stream) return Response.json({ model, choices: [{ message: { content: 'hello' }, finish_reason: 'stop' }] });
      const chunk = { model, choices: [{ delta: { content: 'hello' }, finish_reason: 'stop' }] };
      return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`);
    }
    throw new Error('network disabled');
  });
  try {
    const status = baseUrl + '/api/v1/setup';
    const headers = { authorization: 'Bearer local-test', 'content-type': 'application/json' };
    const post = (data: object) => web(status, { headers, method: 'POST', body: JSON.stringify(data) });
    expect(firstRun(home, true)).toBe(true);
    expect(firstRun(home, false)).toBe(false);
    expect((await web(status)).status).toBe(401);
    expect(requiredPermission('POST', '/api/v1/setup')).toBe('admin');
    expect(requiredPermission('GET', '/api/v1/setup/options')).toBe('admin');
    expect(await (await web(status, { headers })).json()).toEqual({ done: false });
    const options = await (await web(status + '/options', { headers })).text();
    expect(options).toContain('tiny:1');
    expect(options).toContain('local/test');
    expect(options).not.toContain('full-auto');
    expect(JSON.parse(options).providers.find((p: { id: string }) => p.id === 'chatgpt').name).not.toBe('chatgpt');
    // Picking a provider lists its chat models. It does not turn the provider on.
    vi.stubEnv('OPENROUTER_API_KEY', 'private-value');
    const list = (id: string) => web(status + '/models?provider=' + id, { headers });
    expect(await (await list('openrouter')).json()).toEqual({ models: ['lab/chat-1'] });
    expect((await list('../x')).status).toBe(400);
    expect(requiredPermission('GET', '/api/v1/setup/models')).toBe('admin');
    expect(existsSync(join(home, 'config.json'))).toBe(false);
    expect(runtime.listProviders()).toEqual([]);
    const choice = { provider: 'ollama', model: 'tiny:1', mode: 'ask' };
    for (const bad of [
      { mode: 'full-auto' },
      { provider: 'unknown' },
      { model: 'missing' },
      { key: 'private-value' },
    ]) {
      const response = await post({ ...choice, ...bad });
      expect(response.status).toBe(400);
      expect(await response.text()).not.toContain('private-value');
    }
    const lines: string[] = [];
    const ctx = { cwd, globalDir: home, config, out: (s: string) => lines.push(s), err: (s: string) => lines.push(s) };
    const cli = createCli();
    const flags = ['--model', 'tiny:1', '--mode', 'plan', '--yes'];
    for (const bad of [['--yes'], ['--model', 'tiny:1', '--yes'], [...flags, '--pack', 'no-such-pack']]) {
      expect(await cli.execute('setup', bad, ctx)).not.toBe(0);
    }
    expect(existsSync(join(home, 'setup.json'))).toBe(false);
    // Skip saves only the marker.
    expect((await post({ skip: true })).status).toBe(200);
    expect(await (await web(status, { headers })).json()).toEqual({ done: true });
    expect(existsSync(join(home, 'config.json'))).toBe(false);
    rmSync(join(home, 'setup.json'));
    expect(existsSync(join(home, 'config.json'))).toBe(false);
    // The research pack is only web servers: no download, and their addresses are shown.
    expect(await cli.execute('setup', [...flags, '--pack', 'research'], ctx)).toBe(0);
    expect(lines.join('\n')).toContain('mcp.context7.com');
    expect(readGlobalConfig(home)).toMatchObject({ mcp: { servers: { deepwiki: { enabled: true } } } });
    expect(firstRun(home, true)).toBe(false);
    expect(await (await web(status, { headers })).json()).toEqual({ done: true });
    expect(runtime.listProviders()).toEqual(['ollama']);
    expect(readGlobalConfig(home)).toMatchObject({ defaultModel: 'tiny:1', approvals: { defaultMode: 'plan' } });
    expect(await cli.execute('run', ['hi'], { ...ctx, config: loadConfig({ cwd, globalDir: home }) })).toBe(0);
    expect(lines.join(' ')).toContain('hello');
    expect(calls).toContain('http://127.0.0.1:11434/api/chat');
    expect(await cli.execute('setup', ['--model', 'lmstudio/local/test', '--mode', 'ask', '--yes'], ctx)).toBe(0);
    expect(readGlobalConfig(home)).toMatchObject({
      defaultModel: 'local/test',
      providers: { lmstudio: { enabled: true, baseUrl: 'http://127.0.0.1:1234' } },
    });
    const { details } = JSON.parse(await (await web(baseUrl + '/api/v1/providers', { headers })).text());
    expect(details.find((p: { id: string }) => p.id === 'lmstudio').auth).toBe('no key needed');
    // UAS is the first choice. A key is all it needs: all its models are ready then.
    const first = async () => JSON.parse(await (await web(status + '/options', { headers })).text()).providers[0];
    expect(await first()).toMatchObject({ id: 'nim', name: 'UAS', ready: false, key: true });
    const saveKey = (key: string) =>
      web(baseUrl + '/api/v1/settings/providers/nim/key', { headers, method: 'PUT', body: JSON.stringify({ key }) });
    expect((await post({ provider: 'nim', model: 'z-ai/glm-5.3-flash', mode: 'ask' })).status).toBe(400);
    expect(await (await saveKey('nvapi-wrong')).json()).toMatchObject({ works: false });
    expect(await (await saveKey('nvapi-right')).json()).toMatchObject({ works: true });
    const { ready, models } = await first();
    expect(ready).toBe(true);
    expect((await post({ provider: 'nim', model: models[0], mode: 'ask' })).status).toBe(200);
    const offered = (await runtime.listModels()).filter((m) => m.provider === 'nim').map((m) => m.id);
    expect(offered).toEqual(models);
    expect(await cli.execute('run', ['hi'], { ...ctx, config: loadConfig({ cwd, globalDir: home }) })).toBe(0);
    expect(asked.at(-1)).toBe(models[0]);
    expect(readFileSync(join(home, 'config.json'), 'utf8')).not.toContain('nvapi-right');
    expect(lines.join(' ') + readFileSync(join(home, 'setup.json'), 'utf8')).not.toMatch(/local-test|private-value/);
  } finally {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    await server.close();
    runtime.close();
    rmSync(cwd, { recursive: true, force: true });
  }
});
