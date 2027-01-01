import { afterEach, expect, it, vi } from 'vitest';
import { readFileSync, existsSync, writeFileSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { inspect } from 'node:util';
import { copilotError, COPILOT_USAGE_URL } from '../../src/intelligence/providers/copilot.js';
import {
  BUILTIN_SUBSCRIPTIONS,
  SubscriptionProvider,
  PlanQuota,
} from '../../src/intelligence/providers/subscription.js';
import { buildProviderRouter, createRuntime } from '../../src/runtime/factory.js';
import { UasConfigSchema } from '../../src/infrastructure/config/index.js';
import { createCli } from '../../src/control/cli/index.js';
import { MemoryTokenStore } from '../../src/security/token-store.js';
import { SubscriptionSessions } from '../../src/interop/api/subscriptions.js';
import { providerRows } from '../../src/runtime/provider-settings.js';
import { CopilotAdapter } from '../../src/intelligence/providers/copilot.js';
import type { FetchFn } from '../../src/intelligence/providers/http.js';
import type { ChatRequest } from '../../src/intelligence/providers/interface.js';
import { CopilotRuntime, copilotEnv, type loadSdk } from '../../src/intelligence/providers/copilot.js';
const homes: string[] = [];
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  for (const h of homes.splice(0)) rmSync(h, { recursive: true, force: true });
});
function fixture() {
  const home = mkdtempSync(join(tmpdir(), 'uas-copilot-'));
  homes.push(home);
  const audit = { record: vi.fn() };
  const client = {
    start: vi.fn(async () => {}),
    stop: vi.fn(async () => []),
    forceStop: vi.fn(async () => {}),
    getAuthStatus: vi.fn(async () => ({ isAuthenticated: true, login: 'dev-user', authType: 'user' })),
    createSession: vi.fn(),
    deleteSession: vi.fn(),
    listModels: vi.fn(),
  };
  const options: Record<string, unknown>[] = [];
  const sdk = {
    RuntimeConnection: { forSpawnedStdio: (o: unknown) => o },
    CopilotClient: class {
      constructor(o: Record<string, unknown>) {
        options.push(o);
        return client;
      }
    },
  };
  const load = vi.fn(async () => sdk) as unknown as typeof loadSdk;
  const runtime = new CopilotRuntime(home, audit, load);
  return { home, audit, client, options, runtime, load };
}
it('spawns once, isolates HOME, filters credentials and checks auth without leaking SDK internals', async () => {
  const { home, runtime, options, client } = fixture();
  const env = copilotEnv({
    PATH: 'ok',
    COPILOT_GITHUB_TOKEN: 'fixture-value',
    OPENAI_API_KEY: 'bad',
    GH_TOKEN: 'bad',
    GITHUB_TOKEN: 'bad',
    COPILOT_PROVIDER_BASE_URL: 'bad',
  });
  expect(env).toEqual({ PATH: 'ok', COPILOT_GITHUB_TOKEN: 'fixture-value', COPILOT_TELEMETRY_DISABLED: 'true' });
  vi.stubEnv('COPILOT_GITHUB_TOKEN', 'fixture-value');
  await Promise.all([runtime.start(), runtime.start()]);
  expect(options).toHaveLength(1);
  expect(options[0]).toMatchObject({
    mode: 'empty',
    runtime: {
      baseDirectory: join(home, 'copilot'),
      workingDirectory: join(home, 'copilot', 'work'),
      sessionIdleTimeoutSeconds: 1800,
    },
    github: { useLoggedInUser: true },
  });
  if (process.platform !== 'win32') expect(statSync(join(home, 'copilot')).mode & 0o777).toBe(0o700);
  expect(await runtime.status()).toMatchObject({ signedIn: true, login: 'dev-user' });
  expect(JSON.stringify(runtime) + inspect(runtime)).not.toContain('fixture-value');
  await runtime.stop();
  expect(client.stop).toHaveBeenCalledOnce();
});
it('forces cleanup on startup and shutdown timeout without leaking errors', async () => {
  const { runtime, client } = fixture();
  vi.useFakeTimers();
  client.start.mockImplementationOnce(() => new Promise(() => {}));
  const failed = expect(runtime.start()).rejects.toThrow('30 s');
  await vi.advanceTimersByTimeAsync(30001);
  await failed;
  expect(client.forceStop).toHaveBeenCalledOnce();
  const next = fixture();
  await next.runtime.start();
  next.client.stop.mockImplementationOnce(() => new Promise(() => {}));
  const stop = next.runtime.stop();
  await vi.advanceTimersByTimeAsync(15001);
  await stop;
  expect(next.client.forceStop).toHaveBeenCalledOnce();
});
it('bounds status checks', async () => {
  const { runtime, client } = fixture();
  vi.useFakeTimers();
  client.getAuthStatus.mockImplementation(() => new Promise(() => {}));
  const status = runtime.status();
  await vi.advanceTimersByTimeAsync(20001);
  expect(await status).toMatchObject({ signedIn: false });
  await runtime.stop();
});
const tools = [{ name: 'read', description: 'Read', parameters: { type: 'object' as const } }];
type EventData = { type: string; data: Record<string, unknown>; agentId?: string };
function sessionFixture() {
  const f = fixture();
  const listeners = new Set<(event: EventData) => void>();
  const emit = (type: string, data: Record<string, unknown> = {}) => {
    for (const listener of listeners) listener({ type, data });
  };
  const rpcTools = {
    initializeAndValidate: vi.fn(async () => ({})),
    getCurrentMetadata: vi.fn(async (): Promise<{ tools: unknown[] | null }> => ({ tools: [{ name: 'read' }] })),
    listPendingRequests: vi.fn(async (): Promise<{ items: unknown[] }> => ({ items: [] })),
    handlePendingToolCall: vi.fn(async (_args: unknown) => ({ success: true })),
  };
  const session = {
    sessionId: 'test',
    on: (fn: (event: EventData) => void) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    rpc: { tools: rpcTools, sendMessages: vi.fn(async (_args: unknown) => ({})) },
    disconnect: vi.fn(async () => {}),
    abort: vi.fn(async () => {}),
  };
  f.client.createSession.mockResolvedValue(session);
  return { ...f, session, emit, rpcTools };
}
it('uses only declaration-only UAS tools and rejects all other permissions', async () => {
  const { runtime, client, session, rpcTools, options, audit } = sessionFixture();
  await runtime.session('m', 'system', tools);
  const opts = client.createSession.mock.calls[0]![0];
  expect(opts).toMatchObject({
    systemMessage: { mode: 'replace', content: 'system' },
    tools: { availableTools: ['custom:read'], excludedTools: ['builtin:*', 'mcp:*'], search: { enabled: false } },
    agents: { includedBuiltinAgents: [] },
    instructions: { skipCustomInstructions: true },
    execution: { autopilot: { continuationEnabled: false, maxContinues: 0 } },
    github: { telemetryEnabled: false },
    state: { infiniteSessions: { enabled: false } },
    events: { streaming: true },
  });
  expect(opts.tools.definitions[0]).not.toHaveProperty('handler');
  expect(opts.tools.definitions[0]).toMatchObject({ overridesBuiltInTool: true, skipPermission: true, defer: 'never' });
  for (const kind of ['shell', 'read', 'write', 'url', 'mcp', 'custom-tool'])
    expect((await opts.permissions.onRequest({ kind, toolName: 'other' })).kind).toBe('reject');
  expect((await opts.permissions.onRequest({ kind: 'custom-tool', toolName: 'read' })).kind).toBe('approve-once');
  expect(await opts.interaction.onAutoModeSwitchRequest()).toBe('no');
  expect(rpcTools.initializeAndValidate).toHaveBeenCalledOnce();
  const net = options[0]!.network as { resolveProxy: (r: { url: string }) => Promise<unknown> };
  await expect(net.resolveProxy({ url: 'https://api.githubcopilot.com' })).resolves.toBeUndefined();
  await expect(net.resolveProxy({ url: 'https://github.com.evil.test' })).rejects.toThrow();
  expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ action: 'policy.violation' }));
  await runtime.stop();
  expect(session.disconnect).toHaveBeenCalled();
  expect(client.deleteSession).toHaveBeenCalledWith('test');
});
it('fails closed on extra, missing, MCP and unverifiable tools and locks the row', async () => {
  for (const metadata of [[{ name: 'read' }, { name: 'bash' }], [], [{ name: 'read', mcpServerName: 'x' }], null]) {
    const { runtime, rpcTools, audit, client } = sessionFixture();
    rpcTools.getCurrentMetadata.mockResolvedValue({ tools: metadata });
    await expect(runtime.session('m', '', tools)).rejects.toMatchObject({ code: 'invalidRequest' });
    expect(client.deleteSession).toHaveBeenCalledWith('test');
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'policy.violation', target: 'copilot' })
    );
    expect((await runtime.status()).locked).toBeTruthy();
    await runtime.stop();
  }
});
it('aborts a session on an unexpected execution or external tool event', async () => {
  for (const type of ['tool.execution_start', 'external_tool.requested', 'assistant.message']) {
    const { runtime, emit, session } = sessionFixture();
    await runtime.session('m', '', tools);
    emit(type, { toolName: 'bash', toolRequests: [{ name: 'bash' }] });
    expect(runtime.locked).toBeTruthy();
    expect(session.abort).toHaveBeenCalled();
    await runtime.stop();
  }
});
const req: ChatRequest = {
  model: 'm',
  tools,
  messages: [
    { role: 'system', content: [{ type: 'text', text: 'system' }] },
    { role: 'user', content: [{ type: 'text', text: 'hi' }] },
  ],
};
function adapterFixture() {
  const f = sessionFixture();
  const gate = vi.fn<FetchFn>(async (_url, init) => new Response(init?.body));
  return { ...f, gate, adapter: new CopilotAdapter({ runtime: f.runtime, gate }) };
}
const pending = (id: string) => ({ requestId: 'r' + id, toolCallId: id, toolName: 'read', arguments: { path: id } });
const answering = (...ids: string[]): ChatRequest => ({
  ...req,
  messages: [
    ...req.messages,
    {
      role: 'tool',
      content: ids.map((id) => ({ type: 'toolResult', toolCallId: id, content: id, isError: id === 'b' })),
    },
  ],
});
it('hands parallel and sequential calls to the loop, maps errors, usage and deltas, then deletes', async () => {
  const { adapter, rpcTools, session, emit, client } = adapterFixture();
  session.rpc.sendMessages.mockImplementationOnce(async () => {
    emit('assistant.message_delta', { deltaContent: 'look' });
    emit('assistant.message', { content: 'look' });
    emit('external_tool.requested', { toolName: 'read' });
    return {};
  });
  rpcTools.listPendingRequests
    .mockResolvedValueOnce({ items: [pending('a'), pending('b')] })
    .mockResolvedValueOnce({ items: [pending('c')] });
  const out = [];
  for await (const e of adapter.chatStream(req)) out.push(e);
  expect(out.map((e) => e.type)).toEqual([
    'textDelta',
    'toolCallStart',
    'toolCallDelta',
    'toolCallStart',
    'toolCallDelta',
    'done',
  ]);
  expect(out[2]).toMatchObject({ id: 'a', inputJsonDelta: '{"path":"a"}' });
  expect(await adapter.chat(answering('a', 'b'))).toMatchObject({
    stopReason: 'toolCall',
    content: [{ id: 'c', name: 'read' }],
  });
  expect(rpcTools.handlePendingToolCall.mock.calls).toEqual([
    [{ requestId: 'ra', result: 'a' }],
    [{ requestId: 'rb', error: 'b' }],
  ]);
  expect(session.disconnect).not.toHaveBeenCalled();
  rpcTools.handlePendingToolCall.mockImplementationOnce(async () => {
    emit('assistant.message', { content: 'ok' });
    emit('assistant.usage', { inputTokens: 8, outputTokens: 3 });
    emit('assistant.usage', { inputTokens: 1, finishReason: 'length' });
    emit('session.idle');
    return { success: true };
  });
  expect(await adapter.chat(answering('c'))).toMatchObject({
    stopReason: 'maxTokens',
    content: [{ text: 'ok' }],
    usage: { inputTokens: 9, outputTokens: 3 },
  });
  expect(client.createSession).toHaveBeenCalledTimes(1);
  expect(client.deleteSession).toHaveBeenCalledWith('test');
});
it('replays orphan results with text only and filters disabled models', async () => {
  const { adapter, session, emit, client } = adapterFixture();
  session.rpc.sendMessages.mockImplementationOnce(async () => {
    emit('session.idle');
    return {};
  });
  await adapter.chat({
    ...req,
    messages: [
      { role: 'user', content: [{ type: 'image', mimeType: 'image/png', url: 'private' }] },
      ...answering('a').messages,
    ],
  });
  const sent = JSON.stringify(session.rpc.sendMessages.mock.calls);
  expect(sent).toContain('[image not sent]');
  expect(sent).not.toContain('private');
  expect(sent).toContain('[tool result] a');
  expect(sent).toContain('Continue the task.');
  client.listModels.mockResolvedValue([
    { id: 'x', name: 'X', capabilities: { limits: { max_context_window_tokens: 99, max_output_tokens: 5 } } },
    { id: 'no', policy: { state: 'disabled' } },
  ]);
  expect(await adapter.listModels()).toMatchObject([
    { id: 'x', maxContextTokens: 99, maxOutputTokens: 5, capabilities: { multimodal: false } },
  ]);
});
it('lists Copilot effort levels and opens the session with the chosen one', async () => {
  const { adapter, client, rpcTools, runtime } = adapterFixture();
  try {
    client.listModels.mockResolvedValue([
      {
        id: 'x',
        name: 'X',
        capabilities: {},
        supportedReasoningEfforts: ['low', 'high', 'Bad!'],
        defaultReasoningEffort: 'high',
      },
      { id: 'y', name: 'Y', capabilities: {} },
    ]);
    expect((await adapter.listModels()).map((m) => [m.id, m.efforts, m.defaultEffort])).toEqual([
      ['x', ['low', 'high'], 'high'],
      ['y', undefined, undefined],
    ]);
    rpcTools.listPendingRequests.mockResolvedValueOnce({ items: [pending('a')] });
    await adapter.chat({ ...req, effort: 'high' });
    rpcTools.listPendingRequests.mockResolvedValueOnce({ items: [pending('b')] });
    await adapter.chat(req);
    expect(client.createSession.mock.calls[0]![0]).toMatchObject({ inference: { reasoningEffort: 'high' } });
    expect(client.createSession.mock.calls[1]![0]).not.toHaveProperty('inference');
  } finally {
    await runtime.stop();
  }
});

it('aborts a hanging request and drops unexpected pending names', async () => {
  const { adapter, session, client } = adapterFixture();
  const c = new AbortController();
  session.rpc.sendMessages.mockImplementationOnce(async () => {
    c.abort();
    return {};
  });
  await expect(adapter.chat({ ...req, signal: c.signal })).rejects.toMatchObject({ code: 'network', retryable: false });
  expect(session.abort).toHaveBeenCalled();
  expect(client.deleteSession).toHaveBeenCalled();
  const f = adapterFixture();
  f.rpcTools.listPendingRequests.mockResolvedValueOnce({ items: [{ ...pending('a'), toolName: 'bash' }] });
  await expect(f.adapter.chat(req)).rejects.toMatchObject({ code: 'invalidRequest' });
  expect(f.runtime.locked).toBeTruthy();
});
it('only a real quota error freezes the plan and never echoes SDK diagnostics', async () => {
  const { adapter, session } = adapterFixture();
  const auth = { adapter: BUILTIN_SUBSCRIPTIONS.find((p) => p.id === 'copilot')!, ensureFresh: async () => {} };
  const plan = new SubscriptionProvider(adapter, auth, new PlanQuota({ windowMs: 3600000 }));
  for (const [errorType, code, retryable] of [
    ['rate_limit', 'rateLimit', true],
    ['authentication', 'auth', false],
    ['policy', 'invalidRequest', false],
    ['capacity', 'server', true],
    ['unknown', 'unknown', false],
  ]) {
    const error = copilotError({ errorType, message: 'private', errorCode: 'private', url: 'private' });
    expect(error).toMatchObject({ code, retryable });
    expect(JSON.stringify(error)).not.toContain('private');
  }
  for (const e of [{ errorType: 'session_limits' }, { statusCode: 402 }, { errorType: 'quota' }])
    expect(copilotError(e)).toMatchObject({
      code: 'rateLimit',
      retryable: false,
      usageUrl: 'https://github.com/settings/billing',
    });
  session.rpc.sendMessages
    .mockRejectedValueOnce({ errorType: 'rate_limit' })
    .mockRejectedValueOnce({ errorType: 'quota' });
  await expect(plan.chat(req)).rejects.toMatchObject({ retryable: true });
  expect(plan.quota.status().exhausted).toBe(false);
  await expect(plan.chat(req)).rejects.toMatchObject({ retryable: false, usageUrl: COPILOT_USAGE_URL });
  await expect(plan.chat(req)).rejects.toMatchObject({ message: expect.stringContaining(COPILOT_USAGE_URL) });
  expect(session.rpc.sendMessages).toHaveBeenCalledTimes(2);
});
it('replays a continued session once for context limits and never retries after output', async () => {
  const { adapter, session, emit, rpcTools } = adapterFixture();
  rpcTools.listPendingRequests.mockResolvedValueOnce({ items: [pending('a')] });
  await adapter.chat(req);
  rpcTools.handlePendingToolCall.mockRejectedValueOnce({ errorType: 'context_limit' });
  session.rpc.sendMessages.mockRejectedValueOnce({ errorType: 'context_limit' });
  await expect(adapter.chat(answering('a'))).rejects.toMatchObject({ code: 'invalidRequest' });
  expect(session.rpc.sendMessages).toHaveBeenCalledTimes(2);
  session.rpc.sendMessages.mockImplementationOnce(async () => {
    emit('assistant.message_delta', { deltaContent: 'hi' });
    emit('session.error', { errorType: 'connection_closed' });
    return {};
  });
  await expect(adapter.chat(req)).rejects.toMatchObject({ code: 'network' });
  expect(session.rpc.sendMessages).toHaveBeenCalledTimes(3);
});
it('restarts a lost connection just once', async () => {
  const { adapter, session, client } = adapterFixture();
  session.rpc.sendMessages.mockRejectedValue(new Error('Connection closed'));
  await expect(adapter.chat(req)).rejects.toMatchObject({ code: 'network' });
  expect(client.start).toHaveBeenCalledTimes(2);
});
it('routes Copilot only when on, blocks before the SDK, redacts every path and releases the child', async () => {
  const { runtime, home, session, client, rpcTools, emit } = sessionFixture();
  const config = UasConfigSchema.parse({
    homeDir: home,
    providers: { copilot: { enabled: true } },
    dlp: { email: 'redact' },
  });
  const router = buildProviderRouter(config, undefined, { copilot: runtime });
  expect(buildProviderRouter(UasConfigSchema.parse({})).providerIds).not.toContain('copilot');
  expect(router.providerIds).toContain('copilot');
  const model = 'copilot/m';
  const text = 'dev@example.org';
  const message = (text: string) => ({ role: 'user' as const, content: [{ type: 'text' as const, text }] });
  await expect(router.chat({ ...req, model, messages: [message('123-45-6789')] })).rejects.toThrow();
  expect(client.createSession).not.toHaveBeenCalled();
  const input = {
    model,
    tools: [{ ...tools[0]!, description: text }],
    messages: [{ ...message(text), role: 'system' as const }, message(text)],
  };
  rpcTools.listPendingRequests.mockResolvedValueOnce({ items: [pending('a')] });
  expect((await router.chat(input)).stopReason).toBe('toolCall');
  expect(router.costs[0]).toMatchObject({ provider: 'copilot', costUsd: 0 });
  expect(JSON.stringify(client.createSession.mock.calls)).not.toContain(text);
  expect(JSON.stringify(session.rpc.sendMessages.mock.calls)).not.toContain(text);
  const result = (content: string): ChatRequest => ({
    ...input,
    messages: [...input.messages, { role: 'tool', content: [{ type: 'toolResult', toolCallId: 'a', content }] }],
  });
  await expect(router.chat(result('123-45-6789'))).rejects.toThrow();
  expect(rpcTools.handlePendingToolCall).not.toHaveBeenCalled();
  rpcTools.handlePendingToolCall.mockImplementationOnce(async () => {
    emit('session.idle');
    return { success: true };
  });
  await router.chat(result(text));
  expect(rpcTools.handlePendingToolCall).toHaveBeenCalledTimes(1);
  expect(JSON.stringify(rpcTools.handlePendingToolCall.mock.calls)).not.toContain(text);
  const owner = createRuntime({ cwd: home, config, provider: router });
  owner.close();
  await vi.waitFor(() => expect(client.stop).toHaveBeenCalled());
});
it('reports external status only when enabled, caches it and locks missing installations', async () => {
  const { runtime, home, client, audit } = fixture();
  const cfg = (enabled: boolean) => UasConfigSchema.parse({ homeDir: home, providers: { copilot: { enabled } } });
  const row = async (enabled: boolean, copilot = runtime) =>
    (await providerRows(cfg(enabled), { copilot })).find((p) => p.id === 'copilot');
  expect(await row(false)).toMatchObject({
    external: true,
    locked: false,
    credential: 'none',
    note: expect.stringContaining('uas provider on copilot'),
  });
  expect(client.start).not.toHaveBeenCalled();
  expect(await row(true)).toMatchObject({ external: true, credential: 'login' });
  await row(true);
  expect(client.getAuthStatus).toHaveBeenCalledTimes(1);
  const missing = new CopilotRuntime(home, audit, async () => {
    throw new Error('private');
  });
  expect(await row(false, missing)).toMatchObject({
    locked: true,
    credential: 'none',
    note: expect.stringContaining('npm install'),
  });
  const store = new MemoryTokenStore();
  const sessions = new SubscriptionSessions(store, undefined, undefined, join(home, '.env'));
  await expect(sessions.start(cfg(true), 'copilot')).rejects.toMatchObject({
    status: 409,
    message: expect.stringContaining('uas auth login copilot'),
  });
  await expect(sessions.logout(cfg(true), 'copilot')).rejects.toMatchObject({
    status: 409,
    message: expect.stringContaining('/logout'),
  });
});
it.skipIf(process.platform === 'win32')(
  'uses terminal login or the environment, verifies status, never stores a token or changes the switch',
  async () => {
    const { runtime, home, client } = fixture();
    const config = UasConfigSchema.parse({ homeDir: home, providers: { copilot: { enabled: true } } });
    const owner = createRuntime({
      config,
      cwd: home,
      provider: buildProviderRouter(config, undefined, { copilot: runtime }),
    });
    const audit = vi.spyOn(owner.audit, 'record');
    const lines: string[] = [];
    const out = (s: string) => lines.push(s);
    const store = new MemoryTokenStore();
    const cli = createCli();
    const exec = (...args: string[]) =>
      cli.execute('auth', args, {
        cwd: home,
        config,
        globalDir: home,
        runtime: owner,
        tokenStore: store,
        out,
        err: out,
      });
    vi.stubEnv('COPILOT_GITHUB_TOKEN', undefined);
    const bin = mkdtempSync(join(home, 'bin'));
    vi.stubEnv('PATH', bin);
    try {
      expect(await exec('login', 'copilot', '--save-to', 'env')).toBe(2);
      expect(await exec('login', 'copilot')).toBe(1);
      expect(lines.join(' ')).toContain('@github/copilot');
      const executable = join(bin, 'copilot');
      writeFileSync(executable, '#!/bin/sh\n[ "$#" = 1 ] && [ "$1" = login ]\n', { mode: 0o700 });
      expect(await exec('login', 'copilot')).toBe(0);
      rmSync(executable);
      vi.stubEnv('COPILOT_GITHUB_TOKEN', 'fixture-value');
      expect(await exec('login', 'copilot')).toBe(0);
      expect(client.getAuthStatus).toHaveBeenCalledTimes(2);
      expect(await exec('list')).toBe(0);
      expect(await exec('logout', 'copilot')).toBe(0);
      expect(lines.join(' ')).toContain('/logout');
      expect(lines.join(' ')).toContain('dev-user');
      expect(audit).toHaveBeenCalledWith(
        expect.objectContaining({ action: 'subscription.signin', target: 'copilot', outcome: 'ok' })
      );
      expect(JSON.stringify([lines, audit.mock.calls])).not.toContain('fixture-value');
      expect(await store.get('copilot')).toBeUndefined();
      expect(existsSync(join(home, 'config.json'))).toBe(false);
    } finally {
      owner.close();
    }
  }
);
it('documents the pinned SDK, sign-in, optional install, billing and manual verification', () => {
  const guide = readFileSync('docs/guides/provider-sign-in.md', 'utf8').split('## GitHub: Copilot')[1];
  for (const term of [
    '@microsoft/copilot-sdk',
    'COPILOT_GITHUB_TOKEN',
    'uas auth login copilot',
    'uas provider on copilot',
    '270 MB',
    '$0',
    COPILOT_USAGE_URL,
    'tool.call',
    '/logout',
    'COPILOT_DISABLE_KEYTAR',
  ])
    expect(guide).toContain(term);
});
it('aborts and deletes sessions on the provider deadline', async () => {
  const { adapter, session, client } = adapterFixture();
  const controller = new AbortController();
  const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(controller.signal);
  session.rpc.sendMessages.mockImplementationOnce(() => {
    controller.abort();
    return new Promise(() => {});
  });
  await expect(adapter.chat(req)).rejects.toMatchObject({ code: 'network', retryable: false, timedOut: true });
  expect(timeout).toHaveBeenCalledWith(600000);
  expect(session.abort).toHaveBeenCalled();
  expect(client.deleteSession).toHaveBeenCalled();
});
