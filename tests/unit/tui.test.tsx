import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { render } from 'ink-testing-library';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readEvents, type ChatEvent, type ChatView, type TurnView } from '../../src/control/chat/contract.js';
import { ServiceCallError } from '../../src/control/cli/client.js';
import { App } from '../../src/control/tui/App.js';
import type { ChatApi } from '../../src/control/tui/client.js';
import { at, complete, edit, insert, menuFor, type Edit } from '../../src/control/tui/editor.js';
import { gitBranch, parseChatArgs, printOnce } from '../../src/control/tui/index.js';
import { FOX_ROWS, FOX_WIDTH, pixels } from '../../src/control/tui/fox.js';
import { clean } from '../../src/control/tui/markdown.js';

describe('the input box', () => {
  const press = (text: string, cursor: number, ...keys: Edit[]) =>
    keys.reduce((e, k) => edit(e, k) ?? e, at(text, cursor));
  it.each<[string, number, Edit[], string, number]>([
    ['ab', 2, ['left', 'backspace'], 'b', 0],
    ['a👍b', 3, ['backspace'], 'ab', 1],
    ['one two', 7, ['deleteWord'], 'one ', 4],
    ['one two', 7, ['wordLeft', 'wordLeft'], 'one two', 0],
    ['ab\ncd', 5, ['home', 'deleteToEnd'], 'ab\n', 3],
    ['abc\nd\nefg', 9, ['up'], 'abc\nd\nefg', 5],
    ['abc\nd', 2, ['down'], 'abc\nd', 5],
    ['ab', 0, ['delete', 'end'], 'b', 1],
  ])('%j at %i, %j', (text, cursor, keys, wantText, wantCursor) =>
    expect(press(text, cursor, ...keys)).toEqual({ text: wantText, cursor: wantCursor })
  );
  it('leaves the first and last line to the history', () => {
    expect(edit(at('a\nb', 0), 'up')).toBeUndefined();
    expect(edit(at('a\nb', 3), 'down')).toBeUndefined();
  });
  it('takes a paste without control characters', () =>
    expect(insert(at('x'), 'a\r\nb\t\u001b[31mc\u0007').text).toBe('xa\nb  [31mc'));
  it('opens the right menu, and completes', () => {
    expect(menuFor(at('/mo'))).toEqual({ kind: '/', query: 'mo', from: 0 });
    expect(menuFor(at('see @src/a'))).toEqual({ kind: '@', query: 'src/a', from: 4 });
    for (const t of ['a /mo', 'me@home', '/model x']) expect(menuFor(at(t)), t).toBeUndefined();
    expect(complete(at('see @sr now', 7), 4, '@src/').text).toBe('see @src/ now');
    expect(complete(at('@my'), 0, '@my notes.md').text).toBe('@"my notes.md" ');
  });
});

it('removes escape sequences from what a model or a file says', () =>
  expect(clean('a\u001b[2Jb\u001b]0;title\u0007c‮d')).toBe('abcd'));

it('every pose of the fox has the same size and its own picture', () => {
  const poses = (['ready', 'working', 'ask', 'done', 'problem', 'sleep'] as const).map((m) => pixels(m));
  for (const p of poses) {
    expect(p).toHaveLength(FOX_ROWS * 2);
    expect(p.every((row) => row.length === FOX_WIDTH)).toBe(true);
  }
  expect(new Set(poses.map((p) => p.join())).size).toBe(6);
});

it('reads events that arrive in pieces', async () => {
  const parts = [': \n\nda', 'ta: {"type":"usa', 'ge","tokens":1}\n\ndata: {"type":"x"}\n\n'].map((s) =>
    new TextEncoder().encode(s)
  );
  const out: unknown[] = [];
  for await (const e of readEvents(
    (async function* () {
      yield* parts;
    })()
  ))
    out.push(e);
  expect(out).toEqual([{ type: 'usage', tokens: 1 }, { type: 'x' }]);
});

it('reads the arguments', () => {
  expect(parseChatArgs([])).toEqual({ json: false, verbose: false });
  expect(parseChatArgs(['-c', '--model=m', '--mode', 'plan'])).toMatchObject({
    resume: 'last',
    model: 'm',
    mode: 'plan',
  });
  expect(parseChatArgs(['-p', '- a list', '--json'])).toMatchObject({ print: '- a list', json: true });
  for (const bad of [['-p'], ['--model'], ['-x'], ['-c', 'word']])
    expect(parseChatArgs(bad), bad.join(' ')).toBeUndefined();
});

it('finds the git branch, also in a worktree and a folder below', () => {
  const dir = mkdtempSync(join(tmpdir(), 'uas-branch-'));
  try {
    mkdirSync(join(dir, 'p/.git'), { recursive: true });
    mkdirSync(join(dir, 'p/sub'));
    writeFileSync(join(dir, 'p/.git/HEAD'), 'ref: refs/heads/feat/x\n');
    expect(gitBranch(join(dir, 'p/sub'))).toBe('feat/x');
    mkdirSync(join(dir, 'w'));
    writeFileSync(join(dir, 'w/.git'), `gitdir: ${join(dir, 'p/.git')}\n`);
    expect(gitBranch(join(dir, 'w'))).toBe('feat/x');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const turn = (id: string, more: Partial<TurnView> = {}): TurnView => ({
  id,
  at: 0,
  text: `ask ${id}`,
  files: [],
  state: 'done',
  items: [{ type: 'text', text: `answer ${id}` }],
  ...more,
});
const base: ChatView = {
  id: 'c1',
  title: 'T',
  cwd: '/w',
  model: 'm1',
  mode: 'ask',
  pinned: false,
  state: 'idle',
  updatedAt: 0,
  costUsd: 0.5,
  contextPct: 12,
  turns: [turn('1')],
  approvals: [],
  compacted: false,
  agents: [],
};

describe('the screen', () => {
  let api: { [K in keyof ChatApi]: ReturnType<typeof vi.fn> };
  let push: (event: ChatEvent) => void;
  let foxOn = false;
  let ui: ReturnType<typeof render>;
  const onExit = vi.fn();
  const onCommand = vi.fn();
  const see = (text: string | RegExp) =>
    vi.waitFor(() =>
      expect(ui.frames.join('\n') && ui.lastFrame()).toMatch(
        typeof text === 'string' ? new RegExp(text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')) : text
      )
    );
  const type = async (...keys: string[]) => {
    for (const k of keys) {
      ui.stdin.write(k);
      await new Promise((r) => setTimeout(r, 15));
    }
  };
  const ENTER = '\r';
  const ESC = '\u001b';
  beforeEach(async () => {
    vi.stubEnv('LANG', 'en_US.UTF-8');
    vi.stubEnv('LC_ALL', '');
    const nothing = () => vi.fn(async () => undefined);
    api = {
      list: vi.fn(async () => [{ ...base, id: 'c2', title: 'Older one' }]),
      create: vi.fn(async () => ({ ...base, id: 'new' })),
      get: vi.fn(async (id: string) => ({ ...base, id, turns: [turn('of ' + id)] })),
      patch: vi.fn(async () => base),
      send: nothing(),
      stop: nothing(),
      remove: nothing(),
      answer: nothing(),
      compact: nothing(),
      agents: vi.fn(async () => undefined),
      changes: vi.fn(async () => [{ path: 'a.txt', added: 2, removed: 1, diff: '' }]),
      merge: vi.fn(async () => ['a.txt']),
      undo: vi.fn(async () => ['a.txt']),
      commands: vi.fn(async () => [
        { name: 'model', kind: 'builtin', description: 'chat.cmd.model' },
        { name: 'mode', kind: 'builtin', description: 'chat.cmd.mode' },
        { name: 'tidy', kind: 'skill', description: 'Tidies.' },
      ]),
      files: vi.fn(async () => ['src/', 'src/a.ts']),
      models: vi.fn(async () => [{ id: 'm2', provider: 'p', context: 200_000, price: { in: 1, out: 5 } }]),
      fox: vi.fn(async (on?: boolean) => (foxOn = on ?? foxOn)),
      follow: vi.fn(async (_id: string, onEvent: (e: ChatEvent) => void) => void (push = onEvent)),
    };
    foxOn = false;
    onExit.mockReset();
    onCommand.mockReset();
    ui = render(
      <App api={api as unknown as ChatApi} chat={base} cwd="/w" branch="main" onCommand={onCommand} onExit={onExit} />
    );
    await see('Ask anything');
  });
  afterEach(() => {
    ui.unmount();
    vi.unstubAllEnvs();
  });

  it('shows the chat and its status line, and sends a message with more than one line', async () => {
    expect(ui.lastFrame()).toContain('answer 1');
    const rows = ui.lastFrame()!.split('\n');
    expect(rows).toHaveLength(24); // the whole terminal
    expect(rows[0]).toMatch(/ T +\/w \(main\)/);
    expect(rows.at(-1)).toMatch(/Ask +Shift\+Tab/);
    expect(ui.lastFrame()).toMatch(/m1[\s\S]*Memory 12% full[\s\S]*This chat cost \$0\.50/);
    await type('hello', '\n', 'you', ENTER);
    expect(api.send).toHaveBeenCalledWith('c1', 'hello\nyou', false);
    await see('Ask anything');
  });

  it('streams the running turn, and Esc stops it', async () => {
    push({ type: 'turn.started', turn: turn('2', { state: 'running', items: [] }) });
    push({ type: 'thinking', turnId: '2', text: 'First I look around' });
    await see('First I look around');
    push({ type: 'text.delta', turnId: '2', text: 'Hel' });
    push({ type: 'text.delta', turnId: '2', text: 'lo' });
    await see('Hello');
    await see('Esc stops it');
    expect(ui.lastFrame()).not.toContain('look around');
    // A message typed now waits. Esc gives it back.
    await type('next one', ENTER);
    await see('Goes out when this answer is done.');
    expect(api.send).not.toHaveBeenCalled();
    await type(ESC);
    await vi.waitFor(() => expect(api.stop).toHaveBeenCalledWith('c1'));
    await see(/next one[\s\S]*Ask +Shift/);
    await type(ENTER);
    push({
      type: 'turn.error',
      turn: turn('2', {
        state: 'failed',
        problem: { text: 'Plan limit reached.', action: { label: 'View usage', route: 'https://x.test/u' } },
      }),
    });
    await see('Plan limit reached. View usage: https://x.test/u');
    await vi.waitFor(() => expect(api.send).toHaveBeenCalledWith('c1', 'next one', false));
  });

  it('asks in plain words: y, n and a; a sensitive action has no "always"', async () => {
    const change = { path: 'a.txt', added: 1, removed: 1, diff: '-old\n+new' };
    push({ type: 'approval.requested', approval: { id: 'q1', kind: 'file', target: 'a.txt', risk: 'low', change } });
    await see('Change a.txt?');
    expect(ui.lastFrame()).toContain('+new');
    await type('x', 'a');
    expect(api.answer.mock.calls).toEqual([['c1', 'q1', 'always']]);
    push({ type: 'approval.resolved', id: 'q1', decision: 'always' });
    push({ type: 'approval.requested', approval: { id: 'q2', kind: 'command', target: 'rm -rf build', risk: 'high' } });
    await see('High risk');
    expect(ui.lastFrame()).not.toContain('Always allow');
    await type('a');
    expect(api.answer).toHaveBeenCalledOnce();
    await type('n');
    expect(api.answer).toHaveBeenLastCalledWith('c1', 'q2', 'deny');
  });

  it('opens the / menu, runs a built-in, and fills in a skill', async () => {
    await type('/', 'm', 'o', 'd', 'e', 'l');
    await see('Switch the model');
    await type(ENTER);
    await see('m2');
    expect(ui.lastFrame()).toContain('$1 / $5 (1M) · 200k');
    await type(ENTER);
    await vi.waitFor(() => expect(api.patch).toHaveBeenCalledWith('c1', { model: 'm2' }));
    await see('Next answers use m2.');
    await type('/', 't', 'i', '\t');
    await see('/tidy');
    await type('my desk', ENTER);
    expect(api.send).toHaveBeenCalledWith('c1', '/tidy my desk', false);
  });

  it('opens the @ menu and completes a file', async () => {
    await type('look @', 's');
    await see('@src/a.ts');
    await type('\u001b[B', '\t', 'please', ENTER);
    expect(api.send).toHaveBeenCalledWith('c1', 'look @src/a.ts please', false);
  });

  it('Shift+Tab goes to the next mode but never to Full auto; /mode asks before it uses a copy', async () => {
    await type('\u001b[Z');
    await vi.waitFor(() => expect(api.patch).toHaveBeenLastCalledWith('c1', { mode: 'auto-edit' }));
    push({ type: 'chat.updated', chat: { ...base, mode: 'plan' } });
    await see('Plan');
    await type('\u001b[Z');
    await vi.waitFor(() => expect(api.patch).toHaveBeenLastCalledWith('c1', { mode: 'ask' }));
    api.patch.mockRejectedValueOnce(
      new ServiceCallError(400, 'Full auto needs a sandbox or worktree.', undefined, 'mode')
    );
    await type('/mode full-auto', ENTER);
    await see(/Work in a separate\s+copy\?/);
    await type(ENTER); // the first answer is no
    expect(api.patch).toHaveBeenCalledTimes(3);
  });

  it('/undo takes back the last change, and asks when a file changed since', async () => {
    const change = { path: 'a.txt', added: 1, removed: 0, diff: '+x' };
    push({ type: 'turn.done', turn: turn('1', { items: [{ type: 'change', change }], speed: 7.25 }) });
    await see('7.3 tok/s');
    api.undo.mockRejectedValueOnce(
      new ServiceCallError(409, 'Changed since then: a.txt. Undo anyway?', undefined, 'changed')
    );
    await new Promise((r) => setTimeout(r, 30));
    await type('/undo', ENTER);
    await see('Undo anyway?');
    await type('\u001b[B', ENTER);
    await see('Put back: a.txt');
    expect(api.undo.mock.calls).toEqual([
      ['c1', '1', false],
      ['c1', '1', true],
    ]);
  });

  it('finds earlier messages, switches chats, and hands /add to its command', async () => {
    await type('\u001b[A');
    await see(/answer 1[\s\S]*ask 1[\s\S]*Ask +Shift/);
    await type('\u0003', '\u0012', 'ask');
    await type(ENTER, ENTER);
    expect(api.send).toHaveBeenCalledWith('c1', 'ask 1', false);
    await type('/resume', ENTER);
    await see('Older one');
    await type(ENTER);
    await vi.waitFor(() => expect(api.get).toHaveBeenCalledWith('c2'));
    await see('answer of c2');
    await type('/add github.com/a/b', ENTER);
    expect(onCommand).toHaveBeenCalledWith(['add', 'github.com/a/b']);
    expect(onExit).toHaveBeenLastCalledWith(expect.objectContaining({ id: 'c2' })); // it comes back to this chat
  });

  it('letters of a message you are typing do not answer a question that comes up', async () => {
    await type('m', 'y');
    push({ type: 'approval.requested', approval: { id: 'q1', kind: 'command', target: 'touch x', risk: 'low' } });
    await vi.waitFor(() => expect(ui.lastFrame()).toContain('touch x'), { interval: 5 });
    await type(' ', 'a', 'n', 'y');
    expect(api.answer).not.toHaveBeenCalled();
    await new Promise((r) => setTimeout(r, 750));
    await type('y');
    expect(api.answer.mock.calls).toEqual([['c1', 'q1', 'approve']]);
    push({ type: 'approval.resolved', id: 'q1', decision: 'approve' });
    await see('my any');
  });

  it('a held key answers one question, not the next one too', async () => {
    const ask = (id: string) =>
      push({ type: 'approval.requested', approval: { id, kind: 'command', target: `run ${id}`, risk: 'low' } });
    ask('q1');
    await see('run q1');
    await type('y');
    push({ type: 'approval.resolved', id: 'q1', decision: 'approve' });
    ask('q2');
    await vi.waitFor(() => expect(ui.lastFrame()).toContain('run q2'), { interval: 5 });
    await type('y', 'y');
    expect(api.answer).toHaveBeenCalledOnce();
    await new Promise((r) => setTimeout(r, 750));
    await type('y');
    expect(api.answer).toHaveBeenLastCalledWith('c1', 'q2', 'approve');
  });

  it('a waiting message does not go to another chat', async () => {
    push({ type: 'turn.started', turn: turn('2', { state: 'running', items: [] }) });
    await type('for the first chat', ENTER);
    await see('for the first chat');
    await type('/resume', ENTER);
    await see('Older one');
    await type(ENTER);
    await see('answer of c2');
    await see('for the first chat');
    expect(api.send).not.toHaveBeenCalled();
  });

  it('gives the text back when sending fails, clears on Ctrl+C, and leaves on the second one', async () => {
    api.send.mockRejectedValueOnce(
      new ServiceCallError(409, 'UAS is still working. Wait, or stop it.', undefined, 'busy')
    );
    await type('keep me', ENTER);
    await see('UAS is still working.');
    await see('keep me');
    await type('\u0003');
    await vi.waitFor(() => expect(ui.lastFrame()).not.toContain('keep me'));
    expect(onExit).not.toHaveBeenCalled();
    await type('\u0003');
    expect(onExit).toHaveBeenCalledOnce();
  });

  it('starts a new chat with first steps: Enter puts one into the box, and sends nothing', async () => {
    ui.unmount();
    const chat = { ...base, turns: [], model: 'maker/m1' };
    ui = render(<App {...{ api: api as unknown as ChatApi, chat, cwd: '/w', branch: 'main', onCommand, onExit }} />);
    await see('› Explain this folder');
    await type('\u001b[B', ENTER);
    await see(/Fix a bug[\s\S]*Fix a bug *\n/);
    expect(api.send).not.toHaveBeenCalled();
    await type('\u0003', '\u0003');
    expect(onExit).toHaveBeenCalledOnce();
  });

  it('scrolls its own history with the keys and the wheel, and stays there when new text comes', async () => {
    push({ type: 'snapshot', chat: { ...base, turns: Array.from({ length: 40 }, (_, i) => turn(`n${i}`)) } });
    await see('answer n39');
    await type('\u001b[5~', '\u001b[<64;5;5M');
    await vi.waitFor(() => expect(ui.lastFrame()).not.toContain('answer n39'));
    // The key and the wheel each move it: wait until it stands still.
    for (let was = ''; was !== ui.lastFrame(); await new Promise((r) => setTimeout(r, 100))) was = ui.lastFrame()!;
    const read = /answer n\d+/.exec(ui.lastFrame()!)![0];
    push({ type: 'turn.started', turn: turn('late') });
    await new Promise((r) => setTimeout(r, 60));
    await see(read);
    expect(ui.lastFrame()).not.toContain('answer late');
    for (let i = 0; i < 40; i++) await type('\u001b[5~');
    await see('answer n0');
    for (let i = 0; i < 40; i++) await type('\u001b[6~');
    await see('answer late');
  });

  it('has no fox until /fox, and then its face shows what UAS does', async () => {
    expect(ui.lastFrame()).not.toContain('◣');
    await type('/fox', ENTER);
    await see('◣• •◢');
    expect(api.fox).toHaveBeenCalledWith(true);
    push({ type: 'turn.started', turn: turn('2', { state: 'running', items: [] }) });
    push({ type: 'approval.requested', approval: { id: 'q', kind: 'file', target: 'a', risk: 'low' } });
    await see('◣o o◢');
    push({ type: 'approval.resolved', id: 'q', decision: 'approve' });
    push({ type: 'turn.done', turn: turn('2') });
    await see('◣^ ^◢');
    const problem = { text: 'No provider enabled.' };
    push({ type: 'turn.started', turn: turn('3', { state: 'running', items: [] }) });
    push({ type: 'turn.error', turn: turn('3', { state: 'failed', items: [], problem }) });
    await see('◣x x◢');
    await type('/fox', ENTER);
    await vi.waitFor(() => expect(ui.lastFrame()).not.toContain('◣'));
  });

  it('the fox comes and goes with the switch in the desktop app', async () => {
    foxOn = true;
    await vi.waitFor(() => expect(ui.lastFrame()).toContain('◣'), 4000);
    foxOn = false;
    await vi.waitFor(() => expect(ui.lastFrame()).not.toContain('◣'), 4000);
  });

  it('? shows the keys', async () => {
    await type('?');
    await see('Search messages');
    expect(ui.lastFrame()).toContain('Send');
    await type(ESC);
    await vi.waitFor(() => expect(ui.lastFrame()).not.toContain('Search messages'));
  });

  it('-p prints one answer, denies every question, and has an exit code', async () => {
    const events: ChatEvent[] = [
      { type: 'snapshot', chat: base },
      { type: 'approval.requested', approval: { id: 'q', kind: 'file', target: 'a', risk: 'low' } },
      { type: 'turn.done', turn: turn('9') },
    ];
    api.follow.mockImplementation(async (_id: string, onEvent: (e: ChatEvent) => void) => events.forEach(onEvent));
    const out: string[] = [];
    const io = { out: (s: string) => out.push(s), err: (s: string) => out.push(s) };
    const args = { print: 'hi', json: false, verbose: false };
    expect(await printOnce(api as unknown as ChatApi, args, '/w', io)).toBe(0);
    expect(out).toEqual(['answer 9']);
    expect(api.answer).toHaveBeenCalledWith('new', 'q', 'deny');
    out.length = 0;
    events[2] = {
      type: 'turn.error',
      turn: turn('9', { state: 'failed', items: [], problem: { text: 'No provider enabled.' } }),
    };
    expect(await printOnce(api as unknown as ChatApi, args, '/w', io)).toBe(1);
    expect(out).toEqual(['No provider enabled.']);
    out.length = 0;
    await printOnce(api as unknown as ChatApi, { ...args, json: true }, '/w', io);
    expect(out.map((l) => (JSON.parse(l) as ChatEvent).type)).toEqual(['snapshot', 'approval.requested', 'turn.error']);
  });

  it('/agents starts a team, the board shows it, and a finished agent can be merged', async () => {
    await type('/agents add tests', ENTER);
    await see('Several tries, pick the best');
    await type(ENTER);
    await vi.waitFor(() => expect(api.agents).toHaveBeenCalledWith('c1', { task: 'add tests', preset: 'tries' }));
    const row = { id: 'a1', role: 'try-1', model: 'm1', costUsd: 0.1, files: 0, merged: false };
    push({ type: 'agents', agents: [{ ...row, state: 'working' }] });
    await see(/Agents[\s\S]*… Try 1/);
    push({ type: 'agents', agents: [{ ...row, state: 'done', files: 1 }] });
    await type('/agents', ENTER);
    await see(/✓ Try 1.*Merge changes/);
    await type(ENTER);
    await see('Put 1 changed files into your project?');
    await see('a.txt +2 -1');
    expect(api.merge).not.toHaveBeenCalled(); // the first choice only opens it
    await type('Merge', ENTER);
    await vi.waitFor(() => expect(api.merge).toHaveBeenCalledWith('a1'));
  });

  it('shows what may help, and warns when a limit is near', async () => {
    const offers = [{ input: 'context7', name: 'Context7', description: 'Docs', from: 'store' as const }];
    push({ type: 'turn.started', turn: turn('2', { state: 'running', items: [] }) });
    push({ type: 'offers', turnId: '2', offers });
    await see('/add context7');
    push({ type: 'limit', limit: { id: 'budget', name: '', pct: 81 } });
    await see('Spending limit: 81% used.');
  });
});
