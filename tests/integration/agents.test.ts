/** Agents that work at once, smart add, and limit warnings. */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ChatEngine } from '../../src/control/chat/engine.js';
import type { AgentRow, ChatEvent, LimitRow } from '../../src/control/chat/contract.js';
import { limitsOf, LimitWatch } from '../../src/control/limits.js';
import { shippedCatalog } from '../../src/ecosystem/store/catalog.js';
import { CapabilityFinder } from '../../src/ecosystem/store/find.js';
import { UasConfigSchema } from '../../src/infrastructure/config/index.js';
import { forgetPlanUsage, notePlanUsage } from '../../src/infrastructure/resource-cost/plan-usage.js';
import type {
  ChatRequest,
  ChatResponse,
  ContentBlock,
  StreamEvent,
} from '../../src/intelligence/providers/interface.js';
import { ApprovalQueue } from '../../src/interop/api/approvals.js';
import { createRuntime, openLocalPolicy, type UasRuntime } from '../../src/runtime/factory.js';
import { createStorage } from '../../src/runtime/storage/index.js';
import { ToolExecutor } from '../../src/runtime/tool-executor.js';
import type { ApprovalMode } from '../../src/security/approval-mode.js';
import type { AuditLog } from '../../src/security/audit-log.js';
import type { PermissionRule } from '../../src/security/permissions.js';
import { mergePolicies, PolicyEngine, PolicyFileSchema } from '../../src/security/policy-engine.js';
import { HostShell, Sandbox } from '../../src/security/sandbox.js';

let dir: string;
let work: string;
let runtime: UasRuntime;
let engine: ChatEngine;
let approvals: ApprovalQueue;
let finder: CapabilityFinder | undefined;
let limits: LimitRow[];
let warned: LimitRow[];
/** The model: gets the whole request, gives text or one tool call. */
let answer: (last: string, request: ChatRequest) => string | { tool: string; input: Record<string, unknown> };

/** What the model waits for before it answers. */
let hold: (request: ChatRequest) => Promise<unknown>;
const soon = () => new Promise((r) => setTimeout(r, 5));

const lastText = (r: ChatRequest): string =>
  r.messages
    .at(-1)!
    .content.map((b) => (b.type === 'text' ? b.text : b.type === 'toolResult' ? `RESULT ${b.content}` : ''))
    .join('\n');
const model = {
  async chat(request: ChatRequest): Promise<ChatResponse> {
    for await (const e of model.chatStream(request)) if (e.type === 'done') return e.response;
    throw new Error('no answer');
  },
  async *chatStream(request: ChatRequest): AsyncGenerator<StreamEvent> {
    await hold(request);
    request.signal?.throwIfAborted();
    const said = answer(lastText(request), request);
    const content: ContentBlock[] =
      typeof said === 'string'
        ? [{ type: 'text', text: said }]
        : [{ type: 'toolCall', id: `c${Math.random()}`, name: said.tool, input: said.input }];
    if (typeof said === 'string') yield { type: 'textDelta', text: said };
    const usage = { inputTokens: 10, outputTokens: 5 };
    yield {
      type: 'done',
      response: { model: 'm', content, usage, stopReason: typeof said === 'string' ? 'end' : 'toolCall' },
    };
  },
  async listModels() {
    return [];
  },
};
const git = (...args: string[]): string =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: work, encoding: 'utf8' });
const write = (path: string, content: string) => ({ tool: 'write', input: { path, content } });
const read = (path: string): string => readFileSync(join(work, path), 'utf8');

beforeEach(() => {
  dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'uas-agents-')));
  work = join(dir, 'work');
  mkdirSync(work);
  vi.stubEnv('LANG', 'en_US.UTF-8');
  vi.stubEnv('LC_ALL', '');
  finder = undefined;
  limits = [];
  warned = [];
  answer = () => 'ok';
  hold = soon;
});
const start = (): string => {
  approvals = new ApprovalQueue();
  runtime = createRuntime({
    cwd: work,
    config: UasConfigSchema.parse({
      homeDir: join(dir, 'home'),
      storage: { backend: 'memory' },
      lowEnd: 'off',
      defaultModel: 'm',
    }),
    provider: model,
    approver: approvals.approver,
    storage: createStorage({ backend: 'memory' }),
    sandboxBackend: new HostShell(),
  });
  engine = new ChatEngine({
    base: runtime,
    runtimeFor: () => runtime,
    approvals,
    home: join(dir, 'home'),
    ...(finder !== undefined ? { finder } : {}),
    limits: () => limits,
    onLimit: (l) => warned.push(l),
  });
  approvals.onChange = (e) => void engine.approval(e);
  return engine.create({ cwd: work }).id;
};
/** Git needs more time on Windows and on a busy computer. A good run does not wait for it. */
const WAIT = 30_000;
const waitFor = <T>(look: () => T, options: { timeout?: number; interval?: number } = {}) =>
  vi.waitFor(look, { timeout: WAIT, ...options });
/** A git project with one commit, one change that is not committed, and one new file. */
const project = (): void => {
  git('init', '-q');
  writeFileSync(join(work, 'a.txt'), 'one\n');
  writeFileSync(join(work, '.gitignore'), 'secret.env\n');
  git('add', '-A');
  git('commit', '-qm', 'first');
  writeFileSync(join(work, 'a.txt'), 'one\ntwo\n');
  writeFileSync(join(work, 'new.txt'), 'n\n');
  writeFileSync(join(work, 'secret.env'), 'KEY=1\n');
};
afterEach(async () => {
  engine.close();
  runtime.close();
  forgetPlanUsage();
  vi.unstubAllEnvs();
  await rm(dir, { recursive: true, force: true, maxRetries: 10 }); // on Windows, git may hold it a moment longer
});
const rows = (id: string): readonly AgentRow[] => engine.view(id).agents;
const settled = (id: string, n: number) =>
  waitFor(
    () => {
      expect(rows(id)).toHaveLength(n);
      for (const r of rows(id)) expect(['done', 'failed']).toContain(r.state);
      expect(engine.view(id).state).toBe('idle');
      expect(engine.view(id).turns.filter((t) => t.agent !== undefined)).toHaveLength(n);
    },
    { timeout: WAIT, interval: 20 }
  );

describe('agents that work at once', () => {
  it('tries: each works in its own copy, a judge picks, and one merge puts the files in the project', async () => {
    project();
    const id = start();
    const status = git('status', '--porcelain');
    answer = (last, r) => {
      if (last.startsWith('You are the judge')) return last.includes('+from try') ? 'Try 1 is best.' : 'no work seen';
      if (!last.startsWith('RESULT')) {
        // The copy has the change that is not committed yet, and not the ignored file.
        const cwd = /works in the folder (\S+)\./.exec(JSON.stringify(r.messages[0]))![1]!;
        expect(readFileSync(join(cwd, 'a.txt'), 'utf8')).toBe('one\ntwo\n');
        expect(existsSync(join(cwd, 'new.txt'))).toBe(true);
        expect(existsSync(join(cwd, 'secret.env'))).toBe(false);
        return write('a.txt', 'one\ntwo\nfrom try\n');
      }
      return 'I added a line.';
    };
    await engine.runAgents(id, { task: 'add a line', count: 2 });
    await settled(id, 3);
    expect(rows(id).map((r) => [r.role, r.state, r.files])).toEqual([
      ['try-1', 'done', 1],
      ['try-2', 'done', 1],
      ['judge', 'done', 0],
    ]);
    // Nothing of the user's own files, index or branch changed.
    expect(read('a.txt')).toBe('one\ntwo\n');
    expect(git('status', '--porcelain')).toBe(status);
    // The main chat has the reports, and the main model can read them.
    const chat = engine.view(id);
    expect(chat.turns.map((t) => t.text)).toEqual(
      expect.arrayContaining(['Try 1: done', 'Try 2: done', 'Judge: done'])
    );
    expect(chat.turns.at(-1)!.items).toEqual([{ type: 'text', text: 'Try 1 is best.' }]);
    expect(JSON.stringify(runtime.sessions.getSession(id)!.messages)).toContain('Report of the agent');
    // Agents are on the board, not in the list of chats.
    expect(engine.list().map((c) => c.id)).toEqual([id]);

    const [first] = rows(id);
    expect(await engine.agentChanges(first!.id)).toEqual([
      { path: 'a.txt', added: 1, removed: 0, diff: ' one\n two\n+from try' },
    ]);
    expect(await engine.mergeAgent(first!.id)).toEqual({ files: ['a.txt'] });
    expect(read('a.txt')).toBe('one\ntwo\nfrom try\n');
    expect(git('log', '--oneline').trim().split('\n')).toHaveLength(1); // no commit in the user's name
    expect(rows(id)[0]).toMatchObject({ merged: true, files: 0 });
    await expect(engine.mergeAgent(first!.id)).rejects.toThrow('already answered');
    // Undo takes it back, like every other change.
    engine.undoTurn(id, engine.view(id).turns.at(-1)!.id);
    expect(read('a.txt')).toBe('one\ntwo\n');
    // The second try still fits, and deleting the chat removes the copies.
    engine.remove(id);
    await waitFor(async () => expect(await runtime.worktrees.list()).toEqual([]));
    await waitFor(async () => expect(git('branch').trim().split('\n')).toHaveLength(1));
  }, 15_000);

  it('UAS ends after the copies are removed; what is left of a copy does not stop the agent', async () => {
    project();
    const id = start();
    answer = (last) => (last.startsWith('RESULT') ? 'done' : write('a.txt', 'one\ntwo\nmore\n'));
    await engine.runAgents(id, { task: 'x', count: 1 });
    await settled(id, 1);
    const agent = rows(id)[0]!.id;
    const [copy] = await runtime.worktrees.list();
    await engine.mergeAgent(agent);
    await engine.copiesRemoved();
    // A file of the copy was open in another program.
    mkdirSync(copy!.path, { recursive: true });
    writeFileSync(join(copy!.path, 'left.txt'), 'x');
    answer = (last) => (last.startsWith('RESULT') ? 'done' : write('b.txt', 'b\n'));
    await engine.send(agent, { text: 'go on' });
    await waitFor(() => expect(engine.view(agent).turns.at(-1)).toMatchObject({ state: 'done' }));
    expect(await engine.agentChanges(agent)).toMatchObject([{ path: 'b.txt' }]);
    engine.remove(id);
    await engine.copiesRemoved();
    expect(await runtime.worktrees.list()).toEqual([]);
    expect(git('branch').trim().split('\n')).toHaveLength(1);
  }, 20_000);

  it('a merge that does not fit changes nothing', async () => {
    project();
    const id = start();
    answer = (last) => (last.startsWith('RESULT') ? 'done' : write('a.txt', 'one\nTWO\n'));
    await engine.runAgents(id, { task: 'x', count: 1 });
    await settled(id, 1);
    writeFileSync(join(work, 'a.txt'), 'other\ntext\n');
    const turns = engine.view(id).turns.length;
    await expect(engine.mergeAgent(rows(id)[0]!.id)).rejects.toMatchObject({
      code: 'conflict',
      key: 'msg.mergeConflict',
    });
    expect(read('a.txt')).toBe('other\ntext\n');
    expect(engine.view(id)).toMatchObject({ state: 'idle' });
    expect(engine.view(id).turns).toHaveLength(turns);
    expect(rows(id)[0]).toMatchObject({ files: 1, merged: false });
  });

  it('plan, code, review: one after the other, and the reviewer reads the copy of the coder', async () => {
    project();
    const id = start();
    const order: string[] = [];
    answer = (last) => {
      const role = /^You are the (\w+)/.exec(last)?.[1];
      if (role !== undefined) order.push(role);
      if (role === 'planner') return '1. write b.txt';
      if (role === 'coder') {
        expect(last).toContain('1. write b.txt');
        return write('b.txt', 'b\n');
      }
      if (role === 'reviewer') {
        expect(last).toContain('+b');
        return { tool: 'read', input: { path: 'b.txt' } };
      }
      return last.includes('b\n') || last.includes('b') ? `Looks good: ${last.slice(0, 20)}` : 'wrote it';
    };
    await engine.runAgents(id, { task: 'make b', preset: 'plan-code-review' });
    await settled(id, 3);
    expect(order).toEqual(['planner', 'coder', 'reviewer']);
    expect(rows(id).map((r) => [r.role, r.files])).toEqual([
      ['planner', 0],
      ['coder', 1],
      ['reviewer', 0],
    ]);
    expect(runtime.sessions.getSession(rows(id)[2]!.id)!.metadata?.['approvalMode']).toBe('plan'); // it cannot write
    expect(existsSync(join(work, 'b.txt'))).toBe(false);
  });

  it('a step that fails ends the team, and says so in the main chat', async () => {
    project();
    const id = start();
    answer = () => {
      throw Object.assign(new Error('no'), { code: 'modelNotFound', retryable: false });
    };
    await engine.runAgents(id, { task: 'x', preset: 'plan-code-review' });
    await waitFor(() => expect(engine.view(id).turns.at(-1)?.text).toBe('Planner: stopped early'), {
      timeout: WAIT,
    });
    expect(rows(id).map((r) => r.state)).toEqual(['failed', 'queued', 'queued']);
    await engine.runAgents(id, { task: 'again', preset: 'angles' }); // and a new team can start
    await waitFor(() => expect(rows(id)).toHaveLength(6));
  });

  it('a review needs no git; changes do, and the message says what to do', async () => {
    const id = start();
    await expect(engine.runAgents(id, { task: 'x' })).rejects.toMatchObject({ key: 'msg.needsGit' });
    expect(rows(id)).toEqual([]);
    expect(engine.list()).toHaveLength(1);
    await engine.runAgents(id, { task: 'look', preset: 'angles' });
    await settled(id, 3);
    git('init', '-q'); // no commit yet: that is enough
    writeFileSync(join(work, 'a.txt'), 'a\n');
    answer = (last) => (last.startsWith('RESULT') ? 'done' : write('a.txt', 'b\n'));
    await engine.runAgents(id, { task: 'x', count: 1 });
    await settled(id, 4);
    await engine.mergeAgent(rows(id)[3]!.id);
    expect(read('a.txt')).toBe('b\n');
  });

  it('a git project that git cannot copy does not ask for git init', async () => {
    project();
    const id = start();
    vi.spyOn(runtime.worktrees, 'createFromNow').mockRejectedValue(new Error('Filename too long'));
    await expect(engine.runAgents(id, { task: 'x' })).rejects.toMatchObject({ key: 'msg.noCopy' });
    expect(rows(id)).toEqual([]);
  });

  it('works on a computer where git does not know a name yet', async () => {
    project();
    for (const who of ['AUTHOR', 'COMMITTER'])
      for (const what of ['NAME', 'EMAIL']) vi.stubEnv(`GIT_${who}_${what}`, undefined);
    vi.stubEnv('EMAIL', undefined);
    vi.stubEnv('GIT_CONFIG_GLOBAL', '/dev/null');
    vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
    git('config', 'user.useConfigOnly', 'true'); // some systems make up a name: not here
    const id = start();
    answer = (last) => (last.startsWith('RESULT') ? 'done' : write('b.txt', 'b\n'));
    await engine.runAgents(id, { task: 'make b', count: 1 });
    await settled(id, 1);
    expect(rows(id)[0]).toMatchObject({ state: 'done', files: 1 });
    // The user's own name wins.
    git('config', 'user.name', 'Me');
    git('config', 'user.email', 'me@example.com');
    await engine.send(rows(id)[0]!.id, { text: 'again' });
    answer = (last) => (last.startsWith('RESULT') ? 'done' : write('c.txt', 'c\n'));
    await waitFor(() => expect(engine.view(rows(id)[0]!.id).state).toBe('idle'));
    await engine.send(rows(id)[0]!.id, { text: 'and c' });
    await waitFor(() => expect(rows(id)[0]).toMatchObject({ state: 'done', files: 2 }));
    const [tree] = await runtime.worktrees.list();
    expect(git('log', '-3', '--format=%an', tree!.branch).trim().split('\n')).toEqual(['Me', 'UAS', 'UAS']);
  });

  it('my own team: checked before anything starts', async () => {
    project();
    const id = start();
    const team = (agents: { role: string; mode?: string }[]) =>
      engine.runAgents(id, { task: 'x', preset: 'custom', agents });
    await expect(team([])).rejects.toThrow('Choose 1 to 5 agents.');
    await expect(team(Array.from({ length: 6 }, () => ({ role: 'a' })))).rejects.toThrow('Choose 1 to 5 agents.');
    await expect(team([{ role: 'a', mode: 'wild' }])).rejects.toMatchObject({ code: 'mode' });
    expect(await runtime.worktrees.list()).toEqual([]);
    const seen: string[] = [];
    answer = (last) => (seen.push(last), 'done');
    // Full auto is allowed here: each has its own copy.
    await team([
      { role: 'docs', mode: 'full-auto' },
      { role: 'docs', mode: 'plan' },
    ]);
    await settled(id, 2);
    expect(rows(id).map((r) => r.role)).toEqual(['docs', 'docs (2)']);
    expect(seen[0]).toContain('Your role in this task: docs.');
    const child = rows(id)[0]!.id;
    await expect(engine.runAgents(child, { task: 'x' })).rejects.toThrow(); // agents do not start agents
  });

  it('Stop in the main chat stops the whole team', async () => {
    project();
    const id = start();
    hold = (r) => new Promise((_, stop) => r.signal!.addEventListener('abort', () => stop(new Error('aborted'))));
    await engine.runAgents(id, { task: 'x', count: 2 });
    await waitFor(() => expect(rows(id).filter((r) => r.state === 'working')).toHaveLength(2));
    await expect(engine.runAgents(id, { task: 'y' })).rejects.toMatchObject({ code: 'busy' });
    expect(engine.stop(id)).toBe(true);
    await waitFor(() => expect(rows(id).map((r) => r.state)).toEqual(['failed', 'failed', 'queued']));
  });

  it('an agent that you talk to again keeps its copy: the board counts, and ! runs there', async () => {
    project();
    const id = start();
    answer = (last) => (last.startsWith('RESULT') ? 'done' : write('b.txt', 'b\n'));
    await engine.runAgents(id, { task: 'make b', count: 1 });
    await settled(id, 1);
    const agent = rows(id)[0]!.id;
    answer = (last) => (last.startsWith('RESULT') ? 'done' : write('c.txt', 'c\n'));
    await engine.send(agent, { text: 'and c' });
    await waitFor(() => expect(rows(id)[0]).toMatchObject({ state: 'done', files: 2 }));
    engine.patch(agent, { mode: 'auto' });
    await engine.send(agent, { text: '!ls b.txt c.txt' });
    const card = await waitFor(() => {
      expect(engine.view(agent).turns.at(-1)!.state !== 'running' || engine.view(agent).approvals.length === 1).toBe(
        true
      );
      return engine.view(agent).approvals[0];
    });
    if (card !== undefined) engine.decide(agent, card.id, 'approve');
    await waitFor(() => expect(engine.view(agent).state).toBe('idle'));
    expect(JSON.stringify(engine.view(agent).turns.at(-1)!.items)).toContain('c.txt');
    expect(engine.view(agent).turns.at(-1)!.items[0]).toMatchObject({ ok: true });
    expect(existsSync(join(work, 'b.txt'))).toBe(false);
    // Two clicks at the same moment merge once.
    const both = await Promise.allSettled([engine.mergeAgent(agent), engine.mergeAgent(agent)]);
    expect(both.map((r) => r.status)).toEqual(['fulfilled', 'rejected']);
    expect(engine.view(id).turns).toHaveLength(2);
  });

  it('deleting an agent that works does not block the team, and the next team can start', async () => {
    project();
    const id = start();
    hold = (r) => new Promise((_, stop) => r.signal!.addEventListener('abort', () => stop(new Error('aborted'))));
    await engine.runAgents(id, { task: 'x', count: 1 });
    await waitFor(() => expect(rows(id)[0]?.state).toBe('working'));
    engine.remove(rows(id)[0]!.id);
    expect(rows(id)).toEqual([]);
    hold = soon;
    await waitFor(() => engine.runAgents(id, { task: 'look', preset: 'angles' }));
    await settled(id, 3);
  });

  it('a key in the task never shows in the feed of all chats', async () => {
    const feed: string[] = [];
    start();
    engine = new ChatEngine({
      base: runtime,
      runtimeFor: () => runtime,
      approvals,
      home: join(dir, 'home'),
      onStatus: (c) => feed.push(JSON.stringify(c)),
    });
    const { id } = engine.create({ cwd: work });
    const key = 'sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789';
    await engine.runAgents(id, { task: `use ${key} here`, preset: 'angles' });
    await settled(id, 3);
    expect(feed.length).toBeGreaterThan(6);
    expect(feed.join('\n')).not.toContain('abcdefghijklmnop');
  });

  it('a report waits for the end of the running answer', async () => {
    const id = start();
    let free: () => void = () => {};
    const gate = new Promise<void>((done) => (free = done));
    hold = (r) => (lastText(r) === 'main question' ? gate : soon());
    await engine.send(id, { text: 'main question' });
    await engine.runAgents(id, { task: 'look', preset: 'angles' });
    await waitFor(() => expect(rows(id).map((r) => r.state)).toEqual(['done', 'done', 'done']));
    expect(engine.view(id).turns).toHaveLength(1);
    free();
    await waitFor(() => expect(engine.view(id).turns).toHaveLength(4));
    expect(engine.view(id).turns[0]).toMatchObject({ text: 'main question', state: 'done' });
  });
});

describe('smart add', () => {
  const repo = (full_name: string, stargazers_count: number, more = {}) => ({
    full_name,
    stargazers_count,
    description: `about ${full_name}`,
    pushed_at: new Date().toISOString(),
    license: { spdx_id: 'MIT' },
    ...more,
  });
  let asked: string[];
  const github = (async (url: string | URL | Request, init?: RequestInit) => {
    asked.push(`${init?.method ?? 'GET'} ${String(url)}`);
    if (String(url).includes('api.github.com'))
      return Response.json({
        items: [
          repo('big/plain', 90_000),
          repo('small/skill', 12),
          repo('old/archive', 99_999, { archived: true }),
          repo('bad name/<script>', 99_999),
          repo('mid/plain', 500, { license: { spdx_id: 'NOASSERTION' } }),
          repo('low/plain', 3),
        ],
      });
    return new Response(null, { status: String(url).includes('small/skill/HEAD/SKILL.md') ? 200 : 404 });
  }) as typeof fetch;
  beforeEach(() => (asked = []));
  const make = (installed: string[] = []) =>
    new CapabilityFinder({ catalog: shippedCatalog, installed: () => installed, fetch: github });

  it('the Store comes first, and then nothing goes online', async () => {
    const found = await make().find('superpowers');
    expect(found[0]).toMatchObject({ input: 'superpowers', from: 'store' });
    expect(found.length).toBeLessThanOrEqual(3);
    expect(asked).toEqual([]);
    expect(
      make(['superpowers'])
        .local('superpowers')
        .map((o) => o.input)
    ).not.toContain('superpowers');
  });

  it('GitHub: ready ones first, then stars; asked once an hour, with no sign-in', async () => {
    const f = make();
    const found = await f.find('quantum banana peeling');
    expect(found.map((o) => o.input)).toEqual([
      'github.com/small/skill',
      'github.com/big/plain',
      'github.com/mid/plain',
    ]);
    expect(found[0]).toEqual({
      input: 'github.com/small/skill',
      name: 'small/skill',
      description: 'about small/skill',
      from: 'github',
      stars: 12,
      license: 'MIT',
    });
    expect(found[2]!.license).toBeUndefined();
    const calls = asked.length;
    await f.find('Quantum  banana peeling');
    expect(asked).toHaveLength(calls);
    expect(asked.filter((a) => a.startsWith('GET'))).toHaveLength(1);
  });

  it('the model can only look: the user sees the offers, and nothing is added', async () => {
    finder = make();
    const id = start();
    engine.patch(id, { mode: 'auto-edit' });
    answer = (last) =>
      last.startsWith('RESULT') ? 'I go on.' : { tool: 'find_capability', input: { query: 'superpowers' } };
    const events: ChatEvent[] = [];
    engine.listen(id, (e) => events.push(e));
    await engine.send(id, { text: 'help' });
    await waitFor(() => expect(engine.view(id).state).toBe('idle'));
    expect(events.some((e) => e.type === 'approval.requested')).toBe(false); // it only read the list here
    const offers = engine.view(id).turns[0]!.items.find((i) => i.type === 'offers');
    expect(offers).toMatchObject({ offers: [{ input: 'superpowers' }] });
    expect(existsSync(join(dir, 'home', 'capabilities'))).toBe(false);

    // GitHub is the internet: the mode asks first, and "no" means no call.
    answer = (last) =>
      last.startsWith('RESULT') || last.includes('denied') || last === ''
        ? 'fine'
        : { tool: 'find_capability', input: { query: 'quantum banana peeling' } };
    await engine.send(id, { text: 'more' });
    await waitFor(() => expect(engine.view(id).approvals).toHaveLength(1));
    expect(engine.view(id).approvals[0]).toMatchObject({ kind: 'network' });
    engine.decide(id, engine.view(id).approvals[0]!.id, 'deny');
    await waitFor(() => expect(engine.view(id).state).toBe('idle'));
    expect(asked).toEqual([]);
  });
});

describe('the internet in a chat', () => {
  const ask = (rules: readonly PermissionRule[], mode: ApprovalMode, policyMode?: 'strict') => {
    const asked: string[] = [];
    const file = PolicyFileSchema.parse({
      version: 1,
      permissions: rules,
      ...(policyMode !== undefined ? { mode: policyMode } : {}),
    });
    const policy = new PolicyEngine({ policy: mergePolicies([{ name: 'user', policy: file }]) });
    const tool = {
      name: 'mcp__docs__find',
      description: '',
      parameters: { type: 'object' as const },
      remoteUrl: 'https://docs.example.com/mcp',
      operation: () => ({ kind: 'tool' as const, action: 'execute', target: 'mcp__docs__find' }),
      execute: async () => ({ ok: true, output: 'found' }),
    };
    const executor = new ToolExecutor({
      root: work,
      tools: [tool],
      sandbox: new Sandbox({ root: work, backend: new HostShell() }),
      permissions: policy,
      approver: async (op) => (asked.push(op.kind), true),
      chat: { mode, policy, origins: new Set(), audit: { record: () => undefined } as unknown as AuditLog },
    });
    return executor.execute('mcp__docs__find', {}).then((r) => ({ ok: r.ok, asked: asked.length }));
  };
  it('without a rule the mode decides; a deny rule and strict mode win', async () => {
    start();
    const open = openLocalPolicy();
    expect(await ask(open, 'ask')).toEqual({ ok: true, asked: 1 });
    expect(await ask(open, 'full-auto')).toEqual({ ok: true, asked: 0 });
    const deny: PermissionRule = { name: 'offline', effect: 'deny', kind: 'network' };
    expect(await ask([...open, deny], 'full-auto')).toEqual({ ok: false, asked: 0 });
    expect(await ask(open, 'full-auto', 'strict')).toEqual({ ok: false, asked: 0 });
  });
});

describe('limits', () => {
  it('warns once at 80% and once at 95%, in the chat and outside', async () => {
    const id = start();
    const events: ChatEvent[] = [];
    engine.listen(id, (e) => events.push(e));
    for (const pct of [79, 80, 85, 96, 99, 100, 10, 81]) {
      limits = [{ id: 'budget', name: '', pct }];
      await engine.send(id, { text: 'x' });
      await waitFor(() => expect(engine.view(id).state).toBe('idle'));
    }
    expect(warned.map((w) => w.pct)).toEqual([80, 96, 81]); // it started again at 10%
    expect(events.filter((e) => e.type === 'limit')).toHaveLength(3);
  });

  it('reads the budget and the plans that report their use', () => {
    const usage = (used: object, max: object) => ({
      usage: () => ({
        used: { calls: 0, totalTokens: 0, costUsd: 0, inputTokens: 0, outputTokens: 0, ...used },
        limits: max,
        byActor: [],
      }),
    });
    expect(limitsOf(usage({ costUsd: 4 }, {}))).toEqual([]);
    expect(limitsOf(usage({ costUsd: 4, calls: 9 }, { maxCostUsd: 5, maxCalls: 10 }))).toEqual([
      { id: 'budget', name: '', pct: 90 },
    ]);
    notePlanUsage({
      id: 'copilot',
      name: 'GitHub Copilot',
      pct: 120.4,
      usageUrl: 'https://github.com/settings/billing',
    });
    expect(limitsOf(usage({}, {}))).toMatchObject([{ id: 'copilot', pct: 100 }]);
    const watch = new LimitWatch();
    expect(watch.check([{ id: 'a', name: '', pct: 97 }])).toHaveLength(1); // straight to the second level: one warning
    expect(watch.check([{ id: 'a', name: '', pct: 98 }])).toHaveLength(0);
  });
});
