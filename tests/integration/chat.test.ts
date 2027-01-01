import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { holdOpen } from '../hold-open.js';
import type { WorkTurn } from '../../src/ecosystem/store/auto.js';
import { slashes } from '../../src/security/programs.js';
import { attach } from '../../src/control/chat/attachments.js';
import { ChatEngine } from '../../src/control/chat/engine.js';
import { RuntimePool } from '../../src/control/chat/pool.js';
import { Checkpoints } from '../../src/control/chat/checkpoints.js';
import { diffFile } from '../../src/control/chat/diff.js';
import { applyEvent, speedText, type ChatEvent, type ChatView } from '../../src/control/chat/contract.js';
import { UasConfigSchema } from '../../src/infrastructure/config/index.js';
import type {
  ChatRequest,
  ChatResponse,
  ContentBlock,
  StreamEvent,
} from '../../src/intelligence/providers/interface.js';
import { ApprovalQueue } from '../../src/interop/api/approvals.js';
import { findFiles } from '../../src/interop/api/chats.js';
import { UasApiServer } from '../../src/interop/api/server.js';
import { paceOf } from '../../src/runtime/agent-loop.js';
import { chatMeta, projectNotes } from '../../src/runtime/chat-run.js';
import { createRuntime, type UasRuntime } from '../../src/runtime/factory.js';
import { createStorage } from '../../src/runtime/storage/index.js';
import { HostShell, SeatbeltSandbox } from '../../src/security/sandbox.js';
import { requiredPermission } from '../../src/security/identity.js';

type Step = string | { tool: string; input: Record<string, unknown> } | Error | 'hang';
let dir: string;
let work: string;
let steps: Step[];
let requests: ChatRequest[];
let runtime: UasRuntime;
let approvals: ApprovalQueue;
let engine: ChatEngine;
let removed: string[];
let mirrors: Map<string, { chat?: ChatView; events: ChatEvent[] }>;

/** A model that answers from `steps`, word by word. */
const model = {
  async chat(request: ChatRequest): Promise<ChatResponse> {
    // It makes no pictures.
    if (request.picture !== undefined)
      return { model: 'm', content: [], stopReason: 'end', usage: { inputTokens: 0, outputTokens: 0 } };
    for await (const e of model.chatStream(request)) if (e.type === 'done') return e.response;
    throw new Error('no answer');
  },
  async *chatStream(request: ChatRequest): AsyncGenerator<StreamEvent> {
    requests.push(request);
    const step = steps.shift() ?? 'ok';
    if (step instanceof Error) throw step;
    if (step === 'hang') {
      yield { type: 'textDelta', text: 'half an ' };
      await new Promise((_, stop) => request.signal!.addEventListener('abort', () => stop(new Error('aborted'))));
    }
    const content: ContentBlock[] =
      typeof step === 'string'
        ? [{ type: 'text', text: step }]
        : [
            {
              type: 'toolCall',
              id: `c${requests.length}`,
              name: (step as { tool: string }).tool,
              input: (step as { input: Record<string, unknown> }).input,
            },
          ];
    if (typeof step === 'string')
      for (const w of step.match(/\S+\s*/g) ?? []) {
        yield { type: 'textDelta', text: w };
        if (step.startsWith('slow')) await new Promise((next) => setTimeout(next, 60));
      }
    yield {
      type: 'done',
      response: {
        model: 'm',
        content,
        stopReason: typeof step === 'string' ? 'end' : 'toolCall',
        usage: { inputTokens: 1000, outputTokens: 10 },
      },
    };
  },
  async listModels() {
    const capabilities = { toolCalling: true, streaming: true, multimodal: false, structuredOutput: false };
    return [
      { id: 'm', name: 'm', capabilities, maxContextTokens: 10_000, efforts: ['low', 'high'] },
      { id: 'tiny', name: 'tiny', capabilities, maxContextTokens: 1_100 },
    ];
  },
};
const start = (chat: Record<string, unknown> = {}): void => {
  approvals = new ApprovalQueue();
  runtime = createRuntime({
    cwd: work,
    config: UasConfigSchema.parse({
      homeDir: join(dir, 'home'),
      storage: { backend: 'memory' },
      lowEnd: 'off',
      defaultModel: 'm',
      // One more model call per change: only its own tests want it.
      chat: { compare: false, ...chat },
    }),
    provider: model,
    approver: approvals.approver,
    storage: createStorage({ backend: 'memory' }),
    sandboxBackend: new HostShell(), // the same on every system: runs commands, isolates nothing
  });
  removed = [];
  engine = new ChatEngine({
    base: runtime,
    runtimeFor: () => runtime,
    approvals,
    home: join(dir, 'home'),
    onRemove: (id) => void removed.push(id),
  });
  approvals.onChange = (e) => void engine.approval(e);
};
/** Follow a chat the way a window does. */
function follow(id: string) {
  const mirror: { chat?: ChatView; events: ChatEvent[] } = { events: [] };
  engine.listen(id, (e) => {
    mirror.events.push(e);
    const next = applyEvent(mirror.chat, e);
    if (next !== undefined) mirror.chat = next;
  });
  mirrors.set(id, mirror);
  return mirror;
}
const idle = (id: string): Promise<void> => {
  if (engine.view(id).state === 'idle') return Promise.resolve();
  return new Promise((resolve) => {
    const unlisten = engine.listen(id, (event) => {
      if (event.type === 'chat.updated' && event.chat.state === 'idle') {
        unlisten();
        resolve();
      }
    });
  });
};
const asked = async (id: string) => {
  await vi.waitFor(() => expect(engine.view(id).approvals).toHaveLength(1));
  return engine.view(id).approvals[0]!;
};
const say = async (id: string, text: string, more = {}) => {
  const { turnId } = await engine.send(id, { text, ...more });
  await idle(id);
  return engine.view(id).turns.find((t) => t.id === turnId)!;
};
const textIn = (r: ChatRequest) =>
  r.messages
    .map((m) => `${m.role}: ${m.content.map((b) => ('text' in b ? b.text : JSON.stringify(b))).join(' ')}`)
    .join('\n');

beforeEach(() => {
  dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'uas-chat-Bố-')));
  work = join(dir, 'work');
  mkdirSync(work);
  steps = [];
  requests = [];
  mirrors = new Map();
  start();
});
afterEach(() => {
  engine.close();
  runtime.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('a conversation', () => {
  it('streams, keeps the history, counts, and a live window shows the same as a saved chat', async () => {
    const { id } = engine.create({ cwd: work });
    const live = follow(id);
    steps = ['Hello there friend.', 'You said hi.'];
    const first = await say(id, 'hi');
    expect(first).toMatchObject({ state: 'done', items: [{ type: 'text', text: 'Hello there friend.' }] });
    expect(live.events.filter((e) => e.type === 'text.delta')).toHaveLength(3);
    await say(id, 'what did I say?');
    expect(textIn(requests[1]!)).toMatch(/user: hi\nassistant: Hello there friend\.\nuser: what did I say\?/);
    expect(engine.view(id)).toMatchObject({ title: 'hi', mode: 'ask', contextPct: 10 });
    expect(live.chat).toEqual(engine.view(id));
    // Another window that opens later sees the same.
    expect(follow(id).chat).toEqual(live.chat);
    expect(engine.list({ q: 'friend' }).map((c) => c.id)).toEqual([id]);
    expect(engine.list({ q: 'nothing like it' })).toEqual([]);
  });

  it('says how fast the model wrote, and nothing when all came at once', async () => {
    const { id } = engine.create({ cwd: work, mode: 'ask' });
    const seen = follow(id);
    steps = ['slow answer in five words', 'fast'];
    for (const text of ['one', 'two']) {
      await engine.send(id, { text });
      await idle(id);
    }
    // 9 tokens after the first one, in at least 4 x 60 ms.
    const [slow, fast] = seen.chat!.turns;
    expect(slow!.speed).toBeGreaterThan(1);
    expect(slow!.speed).toBeLessThan(9 / 0.23);
    expect(fast!.speed).toBeUndefined();
    expect(engine.view(id).turns[0]!.speed).toBe(slow!.speed);
    expect([speedText(4.44), speedText(41.6)]).toEqual(['4.4', '42']);

    const usage = { inputTokens: 1, outputTokens: 101 };
    expect(paceOf(usage, 0, 900, 1000)).toEqual({ tokens: 100, ms: 1000 });
    // The provider says that 80 were thoughts: only the answer counts, from its first word.
    expect(paceOf({ ...usage, reasoningTokens: 80 }, 0, 900, 1000)).toEqual({ tokens: 20, ms: 100 });
    expect(paceOf({ ...usage, reasoningTokens: 101 }, 0, undefined, 1000)).toBeUndefined();
    expect(paceOf({ inputTokens: 0, outputTokens: 0 }, 0, 0, 1000)).toBeUndefined(); // it does not count
  });

  it('keeps what was already said when it is stopped, and can go on', async () => {
    const { id } = engine.create({ cwd: work });
    const live = follow(id);
    steps = ['hang'];
    await engine.send(id, { text: 'long story' });
    await vi.waitFor(() => expect(live.chat?.turns[0]?.items).toHaveLength(1));
    await expect(engine.send(id, { text: 'more' })).rejects.toThrow('still working');
    expect(engine.stop(id)).toBe(true);
    await idle(id);
    expect(engine.view(id).turns[0]).toMatchObject({ state: 'stopped', items: [{ type: 'text', text: 'half an ' }] });
    expect(live.chat).toEqual(engine.view(id));
    steps = ['fine'];
    expect(await say(id, 'go on')).toMatchObject({ state: 'done' });
  });

  it('says a failure in one plain line with a next step', async () => {
    const { id } = engine.create({ cwd: work });
    const limit = { code: 'rateLimit', retryable: false, usageUrl: 'https://chatgpt.com/settings/usage' };
    steps = [Object.assign(new Error('plan limit'), limit), new Error('odd thing')];
    expect((await say(id, 'a')).problem).toMatchObject({
      text: 'Plan limit reached.',
      action: { route: 'https://chatgpt.com/settings/usage' },
    });
    steps.unshift(Object.assign(new Error('no such model'), { code: 'modelNotFound', retryable: false }));
    expect((await say(id, 'c')).problem?.text).toBe('Model unavailable.');
    const other = await say(id, 'b');
    expect(other.state).toBe('failed');
    expect(other.problem?.text).toMatch(/^Something went wrong/);
    expect(other.problem?.details).toContain('odd thing');
  });

  it('marks a turn as stopped when the service went away in the middle of it', async () => {
    const { id } = engine.create({ cwd: work });
    steps = ['hang'];
    await engine.send(id, { text: 'long' });
    const again = new ChatEngine({
      base: runtime,
      runtimeFor: () => runtime,
      approvals: new ApprovalQueue(),
      home: join(dir, 'home'),
    });
    expect(again.view(id)).toMatchObject({ state: 'idle', turns: [{ state: 'stopped' }] });
  });

  /** The service was killed: a new engine finds the storage as the old one left it. */
  const restart = (): void => {
    engine = new ChatEngine({ base: runtime, runtimeFor: () => runtime, approvals, home: join(dir, 'home') });
  };

  it('a killed answer does not take over the text of the next one', async () => {
    const { id } = engine.create({ cwd: work });
    steps = ['hang'];
    await engine.send(id, { text: 'long' });
    await vi.waitFor(() => expect(requests).toHaveLength(1));
    restart();
    steps = ['second answer'];
    await say(id, 'next');
    expect(engine.view(id).turns).toMatchObject([
      { state: 'stopped', items: [] },
      { state: 'done', items: [{ type: 'text', text: 'second answer' }] },
    ]);
    // A copy keeps both.
    expect(engine.view(engine.branch(id).id).turns).toHaveLength(2);
  });

  it('a chat goes on after a kill in the middle of a tool', async () => {
    const { id } = engine.create({ cwd: work });
    steps = [{ tool: 'bash', input: { command: 'sleep 5' } }];
    await engine.send(id, { text: 'run it' });
    await asked(id);
    restart();
    steps = ['fine'];
    expect(await say(id, 'go on')).toMatchObject({ state: 'done' });
    // Providers refuse a tool call that no result follows.
    const sent = requests.at(-1)!.messages;
    const call = sent.findIndex((m) => m.content.some((b) => b.type === 'toolCall'));
    expect(call).toBeGreaterThan(-1);
    expect(sent[call + 1]).toMatchObject({
      role: 'tool',
      content: [{ type: 'toolResult', toolCallId: 'c1', isError: true }],
    });
  });

  it('never puts a pasted key in the title', async () => {
    const { id } = engine.create({ cwd: work });
    await say(id, 'my key is sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789');
    expect(engine.view(id).title).not.toContain('abcdefghij');
  });
});

describe('files and approvals', () => {
  const write = (path: string, content: string): Step => ({ tool: 'write', input: { path, content } });

  it('asks with a diff, writes after yes, and undo puts everything back', async () => {
    writeFileSync(join(work, 'a.txt'), 'one\ntwo\n');
    const { id } = engine.create({ cwd: work });
    const live = follow(id);
    steps = [write('a.txt', 'one\n2\n'), write('new.txt', 'n\n'), 'Done.'];
    const { turnId } = await engine.send(id, { text: 'change it' });
    const card = await asked(id);
    expect(card).toMatchObject({
      kind: 'file',
      target: 'a.txt',
      risk: 'low',
      change: { added: 1, removed: 1, diff: ' one\n-two\n+2' },
    });
    expect(engine.view(id).state).toBe('waiting');
    expect(readFileSync(join(work, 'a.txt'), 'utf8')).toBe('one\ntwo\n');
    engine.decide(id, card.id, 'approve');
    await vi.waitFor(() => expect(engine.view(id).approvals[0]?.target).toBe('new.txt'));
    engine.decide(id, engine.view(id).approvals[0]!.id, 'approve');
    await idle(id);
    expect(live.chat!.turns[0]!.items.map((i) => i.type).sort()).toEqual(['change', 'change', 'text', 'tool', 'tool']);
    expect([...engine.undoTurn(id, turnId).files].sort()).toEqual(['a.txt', 'new.txt']);
    expect(readFileSync(join(work, 'a.txt'), 'utf8')).toBe('one\ntwo\n');
    expect(existsSync(join(work, 'new.txt'))).toBe(false);
    expect(live.chat).toEqual(engine.view(id));
    expect(live.chat!.turns[0]!.state).toBe('undone');
    // The model does not see an undone turn.
    steps = ['ok'];
    await say(id, 'next');
    expect(textIn(requests.at(-1)!)).not.toContain('change it');
  });

  it('works the same when the service was started in the folder through a link', async () => {
    const link = join(dir, 'link');
    symlinkSync(work, link);
    writeFileSync(join(work, 'a.txt'), 'old\n');
    const linked = createRuntime({
      cwd: link,
      config: runtime.config,
      provider: model,
      approver: approvals.approver,
      storage: createStorage({ backend: 'memory' }),
      sandboxBackend: new HostShell(),
    });
    engine = new ChatEngine({ base: linked, runtimeFor: () => linked, approvals, home: join(dir, 'home') });
    try {
      const { id } = engine.create({ cwd: link, mode: 'auto-edit' });
      steps = [write('a.txt', 'new\n'), 'ok'];
      const done = await say(id, 'go');
      expect(done.items).toContainEqual({
        type: 'change',
        change: { path: 'a.txt', added: 1, removed: 1, diff: '-old\n+new' },
      });
      expect(engine.undoTurn(id, done.id).files).toEqual(['a.txt']);
      expect(readFileSync(join(work, 'a.txt'), 'utf8')).toBe('old\n');
    } finally {
      linked.close();
    }
  });

  it('undo takes back later turns too, and asks when someone else changed a file since', async () => {
    const { id } = engine.create({ cwd: work, mode: 'auto-edit' });
    steps = [write('a.txt', '1'), 'ok', write('a.txt', '2'), write('b.txt', 'b'), 'ok'];
    const one = await say(id, 'first');
    await say(id, 'second');
    expect(readFileSync(join(work, 'a.txt'), 'utf8')).toBe('2');
    writeFileSync(join(work, 'a.txt'), 'mine');
    expect(() => engine.undoTurn(id, one.id)).toThrow('Changed since then: a.txt. Undo anyway?');
    expect(readFileSync(join(work, 'a.txt'), 'utf8')).toBe('mine');
    engine.undoTurn(id, one.id, true);
    expect([existsSync(join(work, 'a.txt')), existsSync(join(work, 'b.txt'))]).toEqual([false, false]);
    expect(engine.view(id).turns.map((t) => t.state)).toEqual(['undone', 'undone']);
  });

  it('a refused write is not a change of UAS: undo leaves the file of the user alone', async () => {
    writeFileSync(join(work, 'mine.txt'), 'old');
    const { id } = engine.create({ cwd: work });
    steps = [write('mine.txt', 'new'), write('other.txt', 'o'), write('third.txt', 't'), 'ok'];
    const { turnId } = await engine.send(id, { text: 'go' });
    engine.decide(id, (await asked(id)).id, 'deny');
    for (const path of ['other.txt', 'third.txt']) {
      await vi.waitFor(() => expect(engine.view(id).approvals[0]?.target).toBe(path));
      engine.decide(id, engine.view(id).approvals[0]!.id, 'approve');
    }
    await idle(id);
    writeFileSync(join(work, 'mine.txt'), 'my own work');
    expect([...engine.undoTurn(id, turnId).files].sort()).toEqual(['other.txt', 'third.txt']);
    expect(readFileSync(join(work, 'mine.txt'), 'utf8')).toBe('my own work');
  });

  it('undo gives back the room that the turns took in the context', async () => {
    const { id } = engine.create({ cwd: work });
    steps = ['short', 'word '.repeat(2000)];
    await say(id, 'one');
    const long = await say(id, 'two');
    const used = () => chatMeta(runtime.sessions.getSession(id))!.contextUsed!;
    const before = used();
    engine.undoTurn(id, long.id);
    expect(used()).toBeLessThan(before);
  });

  it('Stop works from the moment a message is sent, also before its turn starts', async () => {
    const { id } = engine.create({ cwd: work });
    let list!: () => void;
    vi.spyOn(runtime, 'listModels').mockImplementation(() => new Promise((done) => (list = () => done([]))));
    const sent = engine.send(id, { text: 'go' });
    await vi.waitFor(() => expect(list).toBeTypeOf('function'));
    expect(engine.stop(id)).toBe(true);
    list();
    await sent;
    await idle(id);
    expect(engine.view(id).turns.map((t) => t.state)).toEqual(['stopped']);
    expect(requests).toHaveLength(0);
    // The next message is not stopped.
    expect((await say(id, 'again')).state).toBe('done');
  });

  it('undo says so when a folder now stands where the file was, and changes nothing', async () => {
    const { id } = engine.create({ cwd: work, mode: 'auto-edit' });
    steps = [write('new.txt', 'n'), write('b.txt', 'b'), 'ok'];
    const turn = await say(id, 'go');
    rmSync(join(work, 'new.txt'));
    mkdirSync(join(work, 'new.txt'));
    for (const confirm of [false, true])
      expect(() => engine.undoTurn(id, turn.id, confirm)).toThrow('new.txt is a folder now. Move it, then undo.');
    expect(readFileSync(join(work, 'b.txt'), 'utf8')).toBe('b');
    expect(engine.view(id).turns[0]!.state).toBe('done');
  });

  it('"always" lasts for the chat, but never for a sensitive action, and a no is told to the model', async () => {
    const { id } = engine.create({ cwd: work });
    steps = [
      write('a.txt', '1'),
      'ok',
      write('a.txt', '2'),
      'ok',
      write('.env', 'X=1'),
      'ok',
      write('.env', 'X=2'),
      'ok',
    ];
    await engine.send(id, { text: '1' });
    engine.decide(id, (await asked(id)).id, 'always');
    await idle(id);
    await say(id, '2'); // no question
    expect(readFileSync(join(work, 'a.txt'), 'utf8')).toBe('2');
    await engine.send(id, { text: '3' });
    const card = await asked(id);
    expect(card.risk).toBe('high');
    engine.decide(id, card.id, 'always');
    await idle(id);
    await engine.send(id, { text: '4' });
    engine.decide(id, (await asked(id)).id, 'deny');
    await idle(id);
    expect(readFileSync(join(work, '.env'), 'utf8')).toBe('X=1');
    expect(textIn(requests.at(-1)!)).toContain('Action blocked');
    expect(() => engine.decide(id, card.id, 'approve')).toThrow('already answered');
  });

  it('checks modes: full auto needs isolation, and plan tells the model', async () => {
    expect(() => engine.create({ cwd: work, mode: 'full-auto' })).toThrow('sandbox or worktree');
    expect(() => engine.create({ cwd: work, mode: 'wild' })).toThrow('Settings invalid.');
    expect(() => engine.create({ cwd: join(dir, 'none') })).toThrow('Folder not found');
    const { id } = engine.create({ cwd: work });
    expect(engine.patch(id, { mode: 'plan', title: ' My  chat ', pinned: true })).toMatchObject({
      mode: 'plan',
      title: 'My chat',
      pinned: true,
    });
    steps = [write('a.txt', 'x'), 'The plan: 1. …'];
    await say(id, 'do it');
    expect(existsSync(join(work, 'a.txt'))).toBe(false);
    expect(textIn(requests[0]!)).toContain('Plan mode is on');
  });

  it('runs a ! command under the same rules, and the model sees the result', async () => {
    const { id } = engine.create({ cwd: work });
    await engine.send(id, { text: '!echo hello-from-shell' });
    expect(await asked(id)).toMatchObject({ kind: 'command', target: 'echo hello-from-shell', risk: 'medium' });
    engine.decide(id, engine.view(id).approvals[0]!.id, 'approve');
    await idle(id);
    expect(engine.view(id).turns[0]!.items).toMatchObject([
      { type: 'tool', name: 'bash', ok: true, output: expect.stringContaining('hello-from-shell') },
    ]);
    await say(id, 'what came out?');
    expect(textIn(requests[0]!)).toContain('hello-from-shell');
  });
});

describe('what goes into a message', () => {
  it('adds @files and folders, and refuses keys, other folders, binaries and big files', async () => {
    mkdirSync(join(work, 'src'));
    writeFileSync(join(work, 'src/a.ts'), 'const a = 1;');
    writeFileSync(join(work, 'my notes.md'), 'remember');
    writeFileSync(join(work, '.env'), 'KEY=secret-value');
    writeFileSync(join(work, 'pic.bin'), Buffer.from([1, 0, 2]));
    writeFileSync(join(work, 'big.txt'), 'x'.repeat(300_000));
    writeFileSync(join(dir, 'outside.txt'), 'no');
    symlinkSync(join(dir, 'outside.txt'), join(work, 'link.txt'));
    const { id } = engine.create({ cwd: work });
    const turn = await say(id, 'look at @src and @"my notes.md", @someone said so.');
    expect(turn.files).toEqual(['src', 'my notes.md']);
    expect(turn.text).toBe('look at @src and @"my notes.md", @someone said so.');
    const sent = textIn(requests[0]!);
    expect(sent).toContain('<file path="src/a.ts">\nconst a = 1;');
    expect(sent).toContain('remember');
    for (const [file, why] of [
      ['.env', 'holds keys'],
      ['../outside.txt', 'outside this folder'],
      ['link.txt', 'outside this folder'],
      ['pic.bin', 'not text'],
      ['big.txt', 'too big'],
      ['none.txt', 'not found'],
    ])
      await expect(engine.send(id, { text: 'x', files: [file!] }), file).rejects.toThrow(why);
    expect(engine.view(id).turns).toHaveLength(1);
    const up = engine.upload(id, '../../evil name.txt', Buffer.from('dropped'));
    expect(up).toBe(join(dir, 'home', 'uploads', id, 'evil name.txt'));
    await say(id, 'see', { files: [up] });
    expect(textIn(requests.at(-1)!)).toContain('dropped');
  });

  it('takes a dropped picture when the chat works in the home folder, and still no keys', () => {
    const uploads = join(work, '.uas', 'uploads', 'c1');
    mkdirSync(uploads, { recursive: true });
    for (const f of ['shot.png', 'id_rsa']) writeFileSync(join(uploads, f), 'x');
    writeFileSync(join(work, '.uas', 'auth.json'), '{}');
    expect(attach(work, [join(uploads, 'shot.png')], { uploads }).names).toEqual(['shot.png']);
    for (const f of [join(uploads, 'id_rsa'), '.uas/auth.json', '.uas'])
      expect(() => attach(work, [f], { uploads }), f).toThrow('holds keys');
  });

  it('asks before more than 1 MB, and before an image goes to a model that cannot see', async () => {
    for (let i = 0; i < 5; i++) writeFileSync(join(work, `f${i}.txt`), 'y'.repeat(250_000));
    const files = [0, 1, 2, 3, 4].map((i) => `f${i}.txt`);
    const { id } = engine.create({ cwd: work });
    await expect(engine.send(id, { text: 'x', files })).rejects.toMatchObject({ code: 'big' });
    expect(await say(id, 'x', { files, confirm: true })).toMatchObject({ state: 'done' });
    writeFileSync(join(work, 'a.png'), Buffer.from([137, 80, 78, 71]));
    await expect(engine.send(id, { text: 'x', files: ['a.png'] })).rejects.toThrow("can't see images");
  });

  it('keeps the effort per chat and sends it only to a model that lists it', async () => {
    const { id } = engine.create({ cwd: work });
    expect(engine.patch(id, { effort: 'high' }).effort).toBe('high');
    expect(engine.patch(id, { effort: 'Not a level!' }).effort).toBe('high');
    await say(id, 'x');
    expect(requests.at(-1)?.effort).toBe('high');
    engine.patch(id, { model: 'tiny' });
    await say(id, 'y');
    expect(requests.at(-1)?.effort).toBeUndefined();
  });

  it('starts skills and commands with /, and offers the skills to the model', async () => {
    const src = join(dir, 'src');
    mkdirSync(join(src, 'skills/tidy/references'), { recursive: true });
    mkdirSync(join(src, 'commands'));
    writeFileSync(join(src, 'LICENSE'), 'MIT License\n\nPermission is hereby granted, free of charge');
    writeFileSync(
      join(src, 'skills/tidy/SKILL.md'),
      '---\nname: tidy\ndescription: Tidies things.\n---\n\nPut it away.\n'
    );
    writeFileSync(join(src, 'skills/tidy/references/how.md'), 'step by step');
    writeFileSync(join(src, 'commands/list.md'), '---\ndescription: Lists.\n---\n\nList $ARGUMENTS now.\n');
    await runtime.capabilities.install('mine', src);
    await runtime.reloadContent(runtime.config);
    const names = (await engine.commands(work)).map((c) => `${c.kind} ${c.name}`);
    expect(names).toEqual(expect.arrayContaining(['builtin undo', 'command list', 'skill tidy']));
    const { id } = engine.create({ cwd: work });
    await say(id, '/list the files');
    expect(textIn(requests[0]!)).toContain('user: List the files now.');
    await say(id, '/tidy my desk');
    expect(textIn(requests[1]!)).toContain('Put it away.');
    expect(engine.view(id).turns.map((t) => t.text)).toEqual(['/list the files', '/tidy my desk']);
    await expect(engine.send(id, { text: '/nope' })).rejects.toThrow('No command "/nope"');
    // It can also pick one by itself. Reading a skill needs no question.
    steps = [
      { tool: 'skill', input: { name: 'mine:tidy' } },
      { tool: 'skill', input: { name: 'mine:tidy', file: 'references/how.md' } },
      { tool: 'skill', input: { name: 'mine:tidy', file: '../../../LICENSE' } },
      'ok',
    ];
    const turn = await say(id, 'clean up');
    expect(textIn(requests[2]!)).toContain('- mine:tidy: Tidies things.');
    expect(turn.items.filter((i) => i.type === 'tool').map((i) => (i.type === 'tool' ? [i.ok, i.output] : []))).toEqual(
      [
        [true, expect.stringContaining('- references/how.md')],
        [true, 'step by step'],
        [false, expect.stringContaining('no such file')],
      ]
    );
  });

  it("reads the project's notes from the top of the git project down, and nothing above it", () => {
    writeFileSync(join(dir, 'CLAUDE.md'), 'above the project');
    mkdirSync(join(work, '.git'));
    mkdirSync(join(work, 'pkg'));
    writeFileSync(join(work, 'AGENTS.md'), 'top rules');
    writeFileSync(join(work, 'pkg', 'UAS.md'), 'pkg rules');
    const notes = projectNotes(join(work, 'pkg'));
    expect(notes.indexOf('top rules')).toBeLessThan(notes.indexOf('pkg rules'));
    expect(notes).not.toContain('above the project');
    writeFileSync(join(work, 'AGENTS.md'), 'z'.repeat(50_000));
    expect(projectNotes(work).length).toBeLessThan(33_000);
  });
});

describe('the work check', () => {
  const write = (path: string, content: string): Step => ({ tool: 'write', input: { path, content } });
  /** Say yes to every question of a chat, until the returned function is called. */
  const approveAll = (id: string): (() => void) => {
    const timer = setInterval(() => {
      for (const card of engine.view(id).approvals) {
        try {
          engine.decide(id, card.id, 'approve');
        } catch {
          // answered already
        }
      }
    }, 5);
    return () => clearInterval(timer);
  };
  const project = (): void => {
    writeFileSync(join(work, 'package.json'), JSON.stringify({ scripts: { test: 'node check.js' } }));
    writeFileSync(
      join(work, 'check.js'),
      "const s = require('fs').readFileSync('state.txt', 'utf8'); if (s !== 'good') { console.log('FAIL: state is ' + s); process.exit(1); }"
    );
  };

  it('checks a change, sends failures back with more effort the second time, and keeps the lesson', async () => {
    project();
    const { id } = engine.create({ cwd: work });
    const stop = approveAll(id);
    try {
      steps = [
        write('state.txt', 'bad'),
        'Done.',
        write('state.txt', 'worse'),
        'Fixed.',
        write('state.txt', 'good'),
        'Fixed now.\nLesson: Run the tests before saying done.',
      ];
      const turn = await say(id, 'make it good');
      expect(turn.state).toBe('done');
      const checks = turn.items.filter((i) => i.type === 'tool' && i.name === 'bash');
      expect(checks.map((i) => i.type === 'tool' && i.ok)).toEqual([false, false, true]);
      expect(textIn(requests[0]!)).toContain('Absolute mode');
      expect(textIn(requests[2]!)).toContain('FAIL: state is bad');
      expect(requests[2]!.effort).toBeUndefined();
      // The second failure: one effort level up.
      expect(textIn(requests[4]!)).toContain('FAIL: state is worse');
      expect(requests[4]!.effort).toBe('high');
      expect(
        runtime.memory
          .entries()
          .filter((e) => e.kind === 'lesson')
          .map((e) => e.title)
      ).toEqual(['Run the tests before saying done.']);
      steps = ['ok'];
      await say(id, 'next');
      expect(textIn(requests.at(-1)!)).toContain('- Run the tests before saying done.');
    } finally {
      stop();
    }
  });

  it('gives up after three fixes and says that the checks still fail', async () => {
    project();
    const { id } = engine.create({ cwd: work });
    const stop = approveAll(id);
    try {
      steps = [write('state.txt', 'bad'), 'Done.'];
      for (let i = 0; i < 3; i++) steps.push(write('state.txt', `bad-${i}`), 'Tried.');
      const turn = await say(id, 'make it good');
      expect(turn.state).toBe('failed');
      expect(turn.items.filter((i) => i.type === 'tool' && i.name === 'bash')).toHaveLength(4);
    } finally {
      stop();
    }
  });

  it('stops early when two fixes leave the same failure', async () => {
    project();
    const { id } = engine.create({ cwd: work });
    const stop = approveAll(id);
    try {
      steps = [
        write('state.txt', 'bad'),
        'Done.',
        write('state.txt', 'worse'),
        'Tried.',
        write('state.txt', 'worse'),
        'Tried.',
      ];
      const turn = await say(id, 'make it good');
      expect(turn.state).toBe('failed');
      expect(turn.items.filter((i) => i.type === 'tool' && i.name === 'bash')).toHaveLength(3);
    } finally {
      stop();
    }
  });

  const restart = (chat: Record<string, unknown>): void => {
    engine.close();
    runtime.close();
    start(chat);
  };

  it('compares the work with the request once, adds what is missing, and checks that too', async () => {
    restart({ compare: true });
    project();
    const { id } = engine.create({ cwd: work });
    const stop = approveAll(id);
    try {
      steps = ['Sure: a state file and a note.'];
      await say(id, 'what do we need?');
      steps = [
        write('state.txt', 'good'),
        'All done!',
        '- The note is not written.', // the second look
        write('note.txt', 'hi'),
        'Added the note.',
        'must not be used',
      ];
      requests = [];
      const turn = await say(id, 'yes, make both');
      expect(turn.state).toBe('done');
      expect(readFileSync(join(work, 'note.txt'), 'utf8')).toBe('hi');
      expect(steps).toEqual(['must not be used']); // one look, one fix
      const look = textIn(requests[2]!);
      expect(requests[2]!.tools ?? []).toEqual([]);
      expect(look).toContain('yes, make both');
      expect(look).toContain('a state file and a note'); // what "both" means
      expect(look).toContain('+good');
      expect(look).not.toContain('All done!'); // not the model's own story
      expect(textIn(requests[3]!)).toContain('- The note is not written.');
      // The tests ran after the work and again after the addition.
      expect(turn.items.filter((i) => i.type === 'tool' && i.name === 'bash')).toHaveLength(2);
      const kept = chatMeta(runtime.sessions.getSession(id))!.turns.at(-1)!;
      expect(kept.tokens).toBe(5 * 1010); // the look counts too
    } finally {
      stop();
    }
  });

  it('a second look that finds nothing or fails leaves the work as it is', async () => {
    restart({ compare: true, checks: false });
    const { id } = engine.create({ cwd: work });
    const stop = approveAll(id);
    try {
      for (const answer of ['DONE', new Error('no credit')]) {
        requests = [];
        steps = [write('a.txt', String(answer)), 'Written.', answer, 'must not be used'];
        expect((await say(id, 'write a')).state).toBe('done');
        expect(steps).toEqual(['must not be used']);
      }
      // No file changed: no extra call.
      requests = [];
      steps = ['Hello.'];
      await say(id, 'hi');
      expect(requests).toHaveLength(1);
    } finally {
      stop();
    }
  });

  it('stop during the second look stops the turn', async () => {
    restart({ compare: true, checks: false });
    const { id } = engine.create({ cwd: work });
    const stop = approveAll(id);
    try {
      steps = [write('a.txt', 'a'), 'Written.', 'hang'];
      const { turnId } = await engine.send(id, { text: 'write a' });
      await vi.waitFor(() => expect(requests).toHaveLength(3));
      engine.stop(id);
      await idle(id);
      expect(engine.view(id).turns.find((t) => t.id === turnId)!.state).toBe('stopped');
    } finally {
      stop();
    }
  });

  it('checks nothing when it is off, and absolute mode can be turned off', async () => {
    engine.close();
    runtime.close();
    start({ checks: false, absolute: false });
    project();
    const { id } = engine.create({ cwd: work });
    const stop = approveAll(id);
    try {
      steps = [write('state.txt', 'bad'), 'Done.'];
      const turn = await say(id, 'make it good');
      expect(turn.items.filter((i) => i.type === 'tool' && i.name === 'bash')).toHaveLength(0);
      expect(textIn(requests[0]!)).not.toContain('Absolute mode');
    } finally {
      stop();
    }
  });
});

describe('long chats', () => {
  it('compacts on demand and by itself, and the user still sees everything', async () => {
    const { id } = engine.create({ cwd: work, model: 'm' });
    for (let i = 1; i <= 4; i++) await say(id, `question ${i}`);
    await expect(engine.compact(id)).rejects.toThrow('still short');
    await say(id, 'question 5');
    steps = ['SUMMARY: we counted.'];
    await engine.compact(id);
    expect(engine.view(id)).toMatchObject({ compacted: true, contextPct: 0 });
    expect(engine.view(id).turns).toHaveLength(5);
    await say(id, 'and now?');
    const sent = textIn(requests.at(-1)!);
    expect(sent).toContain('SUMMARY: we counted.');
    expect(sent).not.toContain('question 1');
    expect(sent).toContain('question 2');

    // A model with a small memory: it happens before the next message.
    engine.patch(id, { model: 'tiny' });
    steps = ['SUMMARY: again.', 'ok'];
    await say(id, 'more');
    expect(textIn(requests.at(-1)!)).toContain('SUMMARY: again.');
  });

  it('clears old tool output first, and summarizes only when that is not enough', async () => {
    writeFileSync(join(work, 'big.txt'), 'BIGLINE '.repeat(400));
    const { id } = engine.create({ cwd: work, model: 'm' });
    steps = [{ tool: 'read', input: { path: 'big.txt' } }, 'Read it.'];
    await say(id, 'read big.txt');
    for (let i = 2; i <= 5; i++) await say(id, `question ${i}`);
    expect(textIn(requests.at(-1)!)).toContain('BIGLINE');

    // A small memory: the old file text goes, and that frees enough room.
    engine.patch(id, { model: 'tiny' });
    steps = ['ok'];
    await say(id, 'more');
    const sent = textIn(requests.at(-1)!);
    expect(sent).not.toContain('BIGLINE');
    expect(sent).toContain('Old tool output removed');
    expect(sent).toContain('user: read big.txt'); // the talk stays
    expect(sent).not.toContain('Summary of the chat so far');
    expect(engine.view(id).turns.at(-1)!.text).toBe('more');
  });

  it('branches from any message', async () => {
    const { id } = engine.create({ cwd: work });
    steps = ['A', 'B', 'C'];
    const one = await say(id, 'one');
    await say(id, 'two');
    const copy = engine.branch(id, one.id);
    expect(engine.view(copy.id).turns.map((t) => t.text)).toEqual(['one']);
    await say(copy.id, 'other way');
    expect(textIn(requests.at(-1)!)).not.toContain('user: two');
    expect(engine.view(id).turns).toHaveLength(2);
    engine.remove(id);
    expect(() => engine.view(id)).toThrow('does not exist');
    expect(removed).toEqual([id]); // the notch forgets it
    expect(engine.view(copy.id).turns).toHaveLength(2);
  });
});

describe('the shell of a chat', () => {
  const shell = new HostShell();
  it('gives a command no keys, the right folder, its exit code, and an end', async () => {
    vi.stubEnv('MY_API_KEY', 'top-secret');
    vi.stubEnv('PLAIN_VALUE', 'visible');
    try {
      const r = await shell.run(
        `${process.platform === 'win32' ? 'pwd -W' : 'pwd'}; echo "[$MY_API_KEY][$PLAIN_VALUE]"; echo oops >&2; exit 3`,
        { root: work }
      );
      expect(r).toEqual({
        stdout: `${slashes(work)}\n[][visible]\n`,
        stderr: 'oops\n',
        exitCode: 3,
      });
    } finally {
      vi.unstubAllEnvs();
    }
    const slow = await shell.run('sleep 30 & echo started; wait', { root: work, timeoutMs: 300 });
    expect(slow).toMatchObject({ exitCode: 124, stdout: 'started\n' });
    const stop = new AbortController();
    const running = shell.run('sleep 30', { root: work, signal: stop.signal });
    stop.abort();
    expect((await running).exitCode).not.toBe(0);
  });
  it.runIf(process.platform === 'darwin')('in Full auto cannot leave the project or use the network', async () => {
    writeFileSync(join(dir, 'private.txt'), 'private');
    const run = (c: string) => new SeatbeltSandbox().run(c, { root: work });
    expect((await run('echo ok > in.txt; cat in.txt')).stdout).toBe('ok\n');
    expect((await run(`cat ${join(dir, 'private.txt')}`)).exitCode).not.toBe(0);
    expect((await run(`echo x > ${join(dir, 'private.txt')}`)).exitCode).not.toBe(0);
    expect(readFileSync(join(dir, 'private.txt'), 'utf8')).toBe('private');
  });
});

it('diffs: small changes, new and deleted files, and very long ones', () => {
  expect(diffFile('a', 'a\nb\nc\nd\n', 'a\nB\nc\nd\n')).toEqual({
    path: 'a',
    added: 1,
    removed: 1,
    diff: ' a\n-b\n+B\n c\n d',
  });
  expect(diffFile('a', undefined, 'x\ny')).toMatchObject({ added: 2, removed: 0, diff: '+x\n+y' });
  expect(diffFile('a', 'same', 'same')).toMatchObject({ added: 0, removed: 0 });
  const long = diffFile('a', '', Array.from({ length: 1000 }, (_, i) => `l${i}`).join('\n'));
  expect(long.added).toBe(1000);
  expect(long.diff.split('\n')).toHaveLength(401);
});

it('deletes old undo copies, and the oldest when they get too big', () => {
  const root = join(dir, 'cp');
  const cp = new Checkpoints(root);
  const file = join(work, 'x');
  writeFileSync(file, 'x'.repeat(1000));
  for (const t of ['t1', 't2', 't3']) cp.save('c', t, file);
  const day = 86_400_000;
  utimesSync(join(root, 'c', 't1'), new Date(Date.now() - 40 * day), new Date(Date.now() - 40 * day));
  utimesSync(join(root, 'c', 't2'), new Date(Date.now() - 2 * day), new Date(Date.now() - 2 * day));
  cp.prune(Date.now(), 1500);
  expect(['t1', 't2', 't3'].map((t) => existsSync(join(root, 'c', t)))).toEqual([false, false, true]);
});

it('one runtime per folder, and a folder behind a link is the same folder', () => {
  const link = join(dir, 'link');
  symlinkSync(work, link);
  const base = createRuntime({
    cwd: link,
    config: runtime.config,
    provider: model,
    storage: createStorage({ backend: 'memory' }),
  });
  const pool = new RuntimePool(base, join(dir, 'home'), undefined);
  try {
    expect(pool.get(link)).toBe(base);
    expect(pool.get(work)).toBe(base);
    mkdirSync(join(dir, 'two'));
    const other = pool.get(join(dir, 'two'));
    expect(other).not.toBe(base);
    expect(pool.get(join(dir, 'two'))).toBe(other);
    // The same chats, whichever folder they are in; closing one folder keeps them.
    other.sessions.createSession({ id: 's1' });
    pool.close();
    expect(base.sessions.getSession('s1')).toBeDefined();
  } finally {
    base.close();
  }
});

it('works over the API, for the owner only, and says problems plainly', async () => {
  const server = new UasApiServer({
    runtime,
    approvals: new ApprovalQueue(),
    configDir: join(dir, 'home'),
    apiKey: 'local-test',
  });
  const base = `${server.baseUrl(await server.listen())}/api/v1/chats`;
  const headers = { authorization: 'Bearer local-test', 'content-type': 'application/json' };
  const call = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(base + path, {
      method,
      headers,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test reads loose JSON
    return { status: res.status, json: (await res.json()) as any };
  };
  try {
    expect((await fetch(base)).status).toBe(401);
    for (const m of ['GET', 'POST']) expect(requiredPermission(m, '/api/v1/chats/x/messages')).toBe('admin');
    writeFileSync(join(work, 'readme.md'), 'hi');
    const { chat } = (await call('POST', '', { cwd: work })).json;
    const stop = new AbortController();
    const res = await fetch(`${base}/${chat.id}/stream`, { headers, signal: stop.signal });
    const reader = res.body!.pipeThrough(new TextDecoderStream()).getReader();
    steps = ['Hello from the API.'];
    expect((await call('POST', `/${chat.id}/messages`, { text: 'hi' })).json.turnId).toBeTruthy();
    let seen = '';
    while (!seen.includes('"turn.done"')) seen += (await reader.read()).value ?? '';
    expect(seen).toMatch(/^data: \{"type":"snapshot"/);
    expect(seen).toContain('"type":"text.delta"');
    stop.abort();
    expect((await call('GET', '')).json.chats).toMatchObject([{ id: chat.id, title: 'hi' }]);
    expect((await call('PATCH', `/${chat.id}`, { mode: 'full-auto' })).json).toEqual({
      error: 'Full auto needs a sandbox or worktree.',
      key: 'msg.isolation',
      code: 'mode',
    });
    expect((await call('GET', '/nope')).status).toBe(404);
    expect((await call('GET', `/files?cwd=${encodeURIComponent(work)}&q=read`)).json.files).toEqual(['readme.md']);
    expect(
      (await call('POST', `/${chat.id}/files`, { name: 'a.txt', data: Buffer.from('x').toString('base64') })).json.path
    ).toContain('a.txt');
    expect((await call('DELETE', `/${chat.id}`)).json).toEqual({ removed: true });
  } finally {
    await server.close();
  }
});

describe('the work log', () => {
  it('gives the service the title, files, tools and result of each turn, not the messages', async () => {
    start({ checks: false });
    const turns: WorkTurn[] = [];
    engine = new ChatEngine({
      base: runtime,
      runtimeFor: () => runtime,
      approvals,
      home: join(dir, 'home'),
      onTurn: (turn) => turns.push(turn),
    });
    approvals.onChange = (e) => void engine.approval(e);
    const { id } = engine.create({ cwd: work });
    const timer = setInterval(() => {
      for (const card of engine.view(id).approvals) {
        try {
          engine.decide(id, card.id, 'approve');
        } catch {
          // answered already
        }
      }
    }, 5);
    try {
      steps = [{ tool: 'write', input: { path: 'page.tsx', content: 'x' } }, 'Done.'];
      await say(id, 'Make the pdf page');
    } finally {
      clearInterval(timer);
    }
    expect(turns).toMatchObject([{ paths: ['page.tsx'], tools: ['write'], skills: [], failed: false }]);
    expect(turns[0]!.title).toContain('pdf page');
  });
});

it('the work log scrubs custom titles and finishes the turn even when the work log fails', async () => {
  start({ checks: false });
  let title: string | undefined;
  engine = new ChatEngine({
    base: runtime,
    runtimeFor: () => runtime,
    approvals,
    home: join(dir, 'home'),
    onTurn: (turn) => {
      title = turn.title;
      throw new Error('Store unavailable');
    },
  });
  const { id } = engine.create({ cwd: work });
  engine.patch(id, { title: 'Project sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789' });
  expect(await say(id, 'work on this')).toMatchObject({ state: 'done' });
  expect(title).toBe('[REDACTED:provider API key]');
  expect(title).not.toContain('abcdefghijklmnopqrstuvwxyz');
  engine.patch(id, { title: 'Project notes' });
  expect(await say(id, 'second turn')).toMatchObject({ state: 'done' });
  expect(title).toContain('Project');
  expect(title).toBe('Project notes');
});

it('loads the fitting skill once, records its id, and respects autoUse', async () => {
  const src = join(dir, 'forms-pack');
  mkdirSync(join(src, 'skills/forms'), { recursive: true });
  writeFileSync(join(src, 'LICENSE'), 'MIT License\n\nPermission is hereby granted, free of charge');
  writeFileSync(
    join(src, 'skills/forms/SKILL.md'),
    '---\nname: forms\ndescription: Fill printable forms.\n---\n\nRead the boxes carefully.\n'
  );
  await runtime.capabilities.install('mine', src);
  await runtime.reloadContent(runtime.config);
  const turns: WorkTurn[] = [];
  engine = new ChatEngine({
    base: runtime,
    runtimeFor: () => runtime,
    approvals,
    home: join(dir, 'home'),
    onTurn: (turn) => turns.push(turn),
  });
  await say(engine.create({ cwd: work }).id, 'Fill printable forms');
  expect(textIn(requests[0]!)).toContain('Read the boxes carefully.');
  expect(turns[0]?.skills).toEqual(['mine/skill/forms']);
  await say(engine.create({ cwd: work }).id, '/forms Fill printable forms');
  expect(textIn(requests[1]!).match(/Read the boxes carefully/g)).toHaveLength(1);
  engine.close();
  runtime.close();
  start({ autoUse: false, autoAdd: false });
  await runtime.reloadContent(runtime.config);
  expect((await engine.commands(work)).some((c) => c.name === 'forms')).toBe(true);
  await say(engine.create({ cwd: work }).id, 'Fill printable forms');
  expect(textIn(requests[2]!)).not.toContain('Read the boxes carefully.');
  await say(engine.create({ cwd: work }).id, '/forms Fill printable forms');
  expect(textIn(requests[3]!)).toContain('Read the boxes carefully.');
  expect(runtime.storage.get('store/used')).toBeUndefined();
});

it('keeps installed helper agents read-only and records use', async () => {
  const src = join(dir, 'review-pack');
  mkdirSync(join(src, 'agents'), { recursive: true });
  writeFileSync(join(src, 'LICENSE'), 'MIT License\n\nPermission is hereby granted, free of charge');
  writeFileSync(
    join(src, 'agents/reviewer.md'),
    '---\nname: reviewer\ndescription: Review code.\n---\n\nCheck all divisions.\n'
  );
  await runtime.capabilities.install('mine', src);
  await runtime.reloadContent(runtime.config);
  steps = [
    { tool: 'agent', input: { name: 'mine:reviewer', task: 'Check a.ts' } },
    { tool: 'write', input: { path: 'bad.txt', content: 'no' } },
    'No divisions.',
    'All done.',
  ];
  const { id } = engine.create({ cwd: work });
  expect(await say(id, 'Review this')).toMatchObject({ state: 'done' });
  expect(requests[0]?.tools?.map((t) => t.name)).toContain('agent');
  expect(textIn(requests[1]!)).toContain('Check all divisions.');
  expect(requests[1]?.tools?.map((t) => t.name).sort()).toEqual(['grep', 'read', 'search']);
  expect(existsSync(join(work, 'bad.txt'))).toBe(false);
  expect(textIn(requests[3]!)).toContain('No divisions.');
  expect(runtime.storage.get('store/used')).toHaveProperty('mine');
});

it('undo works in a copy of a chat', async () => {
  writeFileSync(join(work, 'a.txt'), 'original');
  const { id } = engine.create({ cwd: work, mode: 'auto-edit' });
  steps = [{ tool: 'write', input: { path: 'a.txt', content: 'new' } }, 'done'];
  await say(id, 'change it');
  const copy = engine.branch(id);
  expect(engine.undoTurn(copy.id, engine.view(copy.id).turns[0]!.id).files).toEqual(['a.txt']);
  expect(readFileSync(join(work, 'a.txt'), 'utf8')).toBe('original');
});

it.runIf(process.platform === 'win32' || process.platform === 'darwin')(
  'undo gives the original back when the model spells one file in two ways',
  async () => {
    writeFileSync(join(work, 'Note.txt'), 'original');
    const { id } = engine.create({ cwd: work, mode: 'auto-edit' });
    steps = [
      { tool: 'write', input: { path: 'Note.txt', content: 'one' } },
      { tool: 'write', input: { path: 'note.txt', content: 'two' } },
      'done',
    ];
    await say(id, 'change it');
    steps = [{ tool: 'write', input: { path: 'NOTE.txt', content: 'three' } }, 'done'];
    await say(id, 'again');
    engine.undoTurn(id, engine.view(id).turns[0]!.id);
    expect(readFileSync(join(work, 'Note.txt'), 'utf8')).toBe('original');
  }
);

it.runIf(process.platform === 'win32')(
  'undo changes nothing while another program holds one of the files',
  async () => {
    for (const f of ['a.txt', 'b.txt']) writeFileSync(join(work, f), 'original');
    const { id } = engine.create({ cwd: work, mode: 'auto-edit' });
    steps = [
      { tool: 'write', input: { path: 'a.txt', content: 'new' } },
      { tool: 'write', input: { path: 'b.txt', content: 'new' } },
      'done',
    ];
    await say(id, 'change them');
    const turn = engine.view(id).turns[0]!.id;
    const letGo = await holdOpen(join(work, 'b.txt'));
    try {
      expect(() => engine.undoTurn(id, turn)).toThrow('b.txt');
      expect(readFileSync(join(work, 'a.txt'), 'utf8')).toBe('new');
    } finally {
      await letGo();
    }
    expect(engine.undoTurn(id, turn).files).toEqual(['a.txt', 'b.txt']);
    expect(readFileSync(join(work, 'b.txt'), 'utf8')).toBe('original');
  }
);

it('undo copies: a stray file is no problem, and an unknown end state counts as changed', () => {
  const root = join(dir, 'checkpoints');
  const file = join(work, 'a.txt');
  const cp = new Checkpoints(root);
  writeFileSync(file, 'original');
  cp.save('c', 't', file);
  writeFileSync(file, 'edited by the user after UAS was killed');
  expect(cp.conflicts('c', ['t'])).toEqual([file]);
  cp.close('c', 't');
  expect(cp.conflicts('c', ['t'])).toEqual([]);
  // Finder puts one in every folder that you open.
  writeFileSync(join(root, '.DS_Store'), '');
  writeFileSync(join(root, 'c', '.DS_Store'), '');
  expect(() => cp.prune()).not.toThrow();
  expect(cp.before('c', 't', file)).toBe('original');
});

it('tells the model and the window why a command failed', async () => {
  const { id } = engine.create({ cwd: work, mode: 'auto' });
  const live = follow(id);
  steps = [{ tool: 'bash', input: { command: 'cat missing.txt' } }, 'done'];
  await say(id, 'read it');
  expect(textIn(requests[1]!)).toMatch(/exit 1[\s\S]*missing\.txt/);
  const shown = live.events.flatMap((e) => (e.type === 'tool.finished' ? [e.output] : []));
  expect(shown).toEqual([expect.stringMatching(/exit 1[\s\S]*missing\.txt/)]);
});

// Windows has no such folders, and root may read all of them.
it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
  'one locked folder hides nothing else, as in the home folder of a Mac',
  () => {
    for (const d of ['a-locked', 'b']) mkdirSync(join(work, d));
    for (const f of ['b/target.txt', 'c-locked.txt', 'top.txt']) writeFileSync(join(work, f), 'text');
    chmodSync(join(work, 'a-locked'), 0o000);
    chmodSync(join(work, 'c-locked.txt'), 0o000);
    try {
      expect(findFiles(work, 'target')).toEqual(['b/target.txt']);
      expect(findFiles(work, 'top')).toEqual(['top.txt']);
      const { text } = attach(work, ['.']);
      expect(text).toContain('<file path="b/target.txt">');
      expect(text).toContain('<file path="top.txt">');
    } finally {
      chmodSync(join(work, 'a-locked'), 0o700);
    }
  }
);

it('the @ menu finds a file near the top although an earlier folder is huge', () => {
  for (let i = 0; i < 40; i++) mkdirSync(join(work, 'a', `d${i}`), { recursive: true });
  for (let i = 0; i < 40; i++) writeFileSync(join(work, 'a', `f${i}`), '');
  mkdirSync(join(work, 'b'));
  writeFileSync(join(work, 'b', 'target.txt'), '');
  expect(findFiles(work, 'target', 30, 20)).toEqual(['b/target.txt']);
});

it('says so when the folder of the chat is gone, and does not make an empty one', async () => {
  const { id } = engine.create({ cwd: work });
  rmSync(work, { recursive: true });
  await expect(engine.send(id, { text: 'hi' })).rejects.toThrow('Folder not found');
  expect(existsSync(work)).toBe(false);
  mkdirSync(work);
  expect(await say(id, 'hi')).toMatchObject({ state: 'done' });
});

it.runIf(process.platform === 'win32')('deletes a chat while another program holds one of its files', async () => {
  writeFileSync(join(work, 'a.txt'), 'original');
  const { id } = engine.create({ cwd: work, mode: 'auto-edit' });
  steps = [{ tool: 'write', input: { path: 'a.txt', content: 'new' } }, 'done'];
  await say(id, 'change it');
  const saved = join(dir, 'home', 'checkpoints', id, engine.view(id).turns[0]!.id, 'files.json');
  const letGo = await holdOpen(saved);
  try {
    engine.remove(id);
    expect(() => engine.view(id)).toThrow('does not exist');
  } finally {
    await letGo();
  }
});
