import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ChatEngine } from '../../src/control/chat/engine.js';
import { UasConfigSchema } from '../../src/infrastructure/config/index.js';
import type { ChatRequest, ChatResponse } from '../../src/intelligence/providers/interface.js';
import { ApprovalQueue } from '../../src/interop/api/approvals.js';
import { chatRoute } from '../../src/interop/api/chats.js';
import { createRuntime } from '../../src/runtime/factory.js';
import { createStorage } from '../../src/runtime/storage/index.js';
import { HostShell } from '../../src/security/sandbox.js';

let dir: string;
let work: string;
let requests: ChatRequest[];
let answers: (string | Error)[];
let engine: ChatEngine;

beforeEach(() => {
  dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'uas-chatwf-')));
  work = join(dir, 'work');
  mkdirSync(work);
  requests = [];
  answers = [];
  const approvals = new ApprovalQueue();
  const storage = createStorage({ backend: 'memory' });
  const provider = {
    chat: async (request: ChatRequest): Promise<ChatResponse> => {
      requests.push(request);
      const next = answers.shift() ?? `answer ${requests.length}`;
      if (next instanceof Error) throw next;
      const usage = { inputTokens: 10, outputTokens: 5 };
      return { model: 'm', content: [{ type: 'text', text: next }], stopReason: 'end', usage };
    },
  };
  const config = UasConfigSchema.parse({ homeDir: join(dir, 'home'), lowEnd: 'off', defaultModel: 'm' });
  const runtime = createRuntime({
    cwd: work,
    config,
    provider,
    approver: approvals.approver,
    storage,
    sandboxBackend: new HostShell(),
  });
  engine = new ChatEngine({ base: runtime, runtimeFor: () => runtime, approvals, home: join(dir, 'home') });
  approvals.onChange = (e) => void engine.approval(e);
});
afterEach(() => {
  engine.close();
  rmSync(dir, { recursive: true, force: true });
});

const spec = {
  name: 'Plan & Build',
  stages: [
    { kind: 'fanOut' as const, tasks: ['Write a plan', 'Look for risks'] },
    { kind: 'gate' as const, name: 'review' },
    { kind: 'fanOut' as const, tasks: ['Build it'] },
  ],
};
const lastAsk = (r: ChatRequest | undefined): string =>
  r?.messages
    .filter((m) => m.role === 'user')
    .at(-1)!
    .content.map((b) => ('text' in b ? b.text : ''))
    .join('') ?? '';
const last = (id: string) => engine.view(id).turns.at(-1)!;
const gate = (id: string) =>
  vi.waitFor(() => {
    const card = engine.view(id).approvals[0];
    expect(card).toMatchObject({ action: 'gate', target: 'review' });
    return card!;
  });
const ended = (id: string) => vi.waitFor(() => expect(last(id).state).not.toBe('running'));

it('runs the steps in order in the chat, and goes past the gate only after a yes', async () => {
  const { command } = engine.workflows.add(spec);
  expect(command).toBe('plan-build');
  // No approval mode answers the gate.
  const { id } = engine.create({ cwd: work, mode: 'auto' });
  await engine.send(id, { text: '/plan-build for the login page' });
  const card = await gate(id);
  expect(requests).toHaveLength(2);
  expect(lastAsk(requests[0])).toContain('Write a plan');
  expect(lastAsk(requests[0])).toContain('for the login page');
  expect(lastAsk(requests[1])).toContain('Look for risks');
  // The second step knows what the first one said.
  expect(JSON.stringify(requests[1]!.messages)).toContain('answer 1');

  engine.decide(id, card.id, 'approve');
  await ended(id);
  expect(last(id).state).toBe('done');
  expect(lastAsk(requests[2])).toContain('Build it');
  const texts = last(id).items.map((i) => (i.type === 'text' ? i.text : ''));
  expect(texts).toEqual([
    '**1/4 · Write a plan**',
    'answer 1',
    '**2/4 · Look for risks**',
    'answer 2',
    '**4/4 · Build it**',
    'answer 3',
  ]);
  expect(last(id).text).toBe('/plan-build for the login page');
});

it.each(['deny', 'stop'] as const)('ends at the gate after %s', async (how) => {
  engine.workflows.add(spec);
  const { id } = engine.create({ cwd: work });
  await engine.send(id, { text: '/plan-build' });
  const card = await gate(id);
  if (how === 'deny') engine.decide(id, card.id, 'deny');
  else engine.stop(id);
  await ended(id);
  expect(last(id).state).toBe('stopped');
  expect(requests).toHaveLength(2);
  expect(engine.view(id).approvals).toEqual([]);
});

it('a step that fails ends the workflow', async () => {
  engine.workflows.add(spec);
  const { id } = engine.create({ cwd: work });
  answers = [new Error('broken')];
  await engine.send(id, { text: '/plan-build' });
  await ended(id);
  expect(last(id).state).toBe('failed');
  expect(requests).toHaveLength(1);
});

it('is in the / menu, never replaces another command, and can be removed', async () => {
  const names = ['Kiểm tra Đơn', 'image', 'image', '修复'].map(
    (name) => engine.workflows.add({ ...spec, name }).command
  );
  expect(names).toEqual(['kiem-tra-don', 'image-2', 'image-3', 'workflow']);
  const found = (await engine.commands(work)).find((c) => c.name === 'kiem-tra-don');
  expect(found).toMatchObject({ kind: 'command', description: 'Write a plan · Look for risks · [review] · Build it' });
  expect(engine.workflows.remove('kiem-tra-don')).toBe(true);
  expect((await engine.commands(work)).some((c) => c.name === 'kiem-tra-don')).toBe(false);
  const { id } = engine.create({ cwd: work });
  await expect(engine.send(id, { text: '/kiem-tra-don' })).rejects.toThrow();
});

it('keeps, lists and removes one over the API, and refuses a bad one', async () => {
  const call = (method: string, path: string, body: Record<string, unknown> = {}) =>
    chatRoute(method, path, new URL(`http://x${path}`), engine, work, {} as never, async () => body);
  const base = '/api/v1/chats/workflows';
  expect(await call('POST', base, spec)).toMatchObject({ status: 200, body: { workflow: { command: 'plan-build' } } });
  expect(await call('GET', base)).toMatchObject({ body: { workflows: [{ name: 'Plan & Build' }] } });
  expect(await call('POST', base, { name: 'x', stages: [] })).toMatchObject({ status: 400 });
  expect(await call('DELETE', `${base}/plan-build`)).toMatchObject({ status: 200 });
  expect(await call('DELETE', `${base}/plan-build`)).toBeUndefined();
});
