import '@testing-library/jest-dom/vitest';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ChatEvent, ChatView as Chat, TurnView } from '../../../src/control/chat/contract';
import { api, ApiError } from '../api/client';
import { Markdown } from '../components/Markdown';
import { unsent } from '../components/Composer';
import { ChatView } from './ChatView';

const turn = (id: string, more: Partial<TurnView> = {}): TurnView => ({
  id,
  at: 0,
  text: `ask ${id}`,
  files: [],
  state: 'done',
  items: [{ type: 'text', text: `answer ${id}` }],
  ...more,
});
const change = { path: 'a.txt', added: 1, removed: 1, diff: '-old\n+new' };
const chat: Chat = {
  id: 'c1',
  title: 'First',
  cwd: '/w/app',
  model: 'm1',
  mode: 'ask',
  pinned: false,
  state: 'idle',
  updatedAt: 1,
  costUsd: 0.5,
  contextPct: 12,
  turns: [
    turn('1', { speed: 41.6 }),
    turn('2', {
      items: [
        { type: 'change', change },
        { type: 'text', text: '- [x] one\n- [ ] two' },
      ],
    }),
  ],
  approvals: [],
  compacted: false,
  agents: [],
};
let push: (event: ChatEvent) => void;
const onOpen = vi.fn();
const onCommand = vi.fn();
const onForbidden = vi.fn();
const ok = <T,>(value: T) => vi.fn().mockResolvedValue(value);
const show = async (openId: string | undefined = 'c1') => {
  function Page() {
    const [listOpen, onList] = useState(false);
    return (
      <>
        <button onClick={() => onList(true)}>Show all</button>
        <ChatView
          listOpen={listOpen}
          onList={onList}
          connection="connected"
          openId={openId}
          onOpen={onOpen}
          onCommand={onCommand}
          onForbidden={onForbidden}
        />
      </>
    );
  }
  render(<Page />);
  if (openId !== undefined) await screen.findByText('answer 1');
};
const box = () => screen.getByRole('combobox', { name: /Ask anything/ });
const type = (text: string) => {
  fireEvent.change(box(), { target: { value: text, selectionStart: text.length, selectionEnd: text.length } });
};

beforeEach(() => {
  unsent.clear();
  Object.assign(api, {
    chats: ok({ chats: [chat, { ...chat, id: 'c2', title: 'Second', state: 'waiting' }] }),
    chatGet: vi.fn().mockRejectedValue(new ApiError('x', 'Not found', undefined, 404)),
    chatCreate: ok({ chat: { ...chat, id: 'new' } }),
    chatPatch: ok({ chat }),
    chatDelete: ok({ removed: true }),
    chatSend: ok({ turnId: 't' }),
    chatUpload: ok({ path: '/up/pic.png' }),
    chatAnswer: ok({ ok: true }),
    chatStop: ok({ stopping: true }),
    chatBranch: ok({ chat: { ...chat, id: 'copy' } }),
    chatCompact: ok({ ok: true }),
    chatUndo: ok({ files: ['a.txt'] }),
    chatCommands: ok({
      commands: [
        { name: 'model', kind: 'builtin', description: 'chat.cmd.model' },
        { name: 'new', kind: 'builtin', description: 'chat.cmd.new' },
        { name: 'cost', kind: 'builtin', description: 'chat.cmd.cost' },
        { name: 'add', kind: 'builtin', description: 'chat.cmd.add' },
        { name: 'tidy', kind: 'skill', description: 'Tidies.' },
      ],
    }),
    chatFiles: ok({ files: ['src/a.ts'] }),
    models: ok({
      models: [
        { id: 'm1', efforts: ['low', 'high'], defaultEffort: 'low' },
        { id: 'm2', makesPictures: true },
        { id: 'm3', efforts: ['off', 'on'] },
      ],
      prices: {},
    }),
    chatFollow: vi.fn(async (_id: string, onEvent: (e: ChatEvent) => void) => {
      push = onEvent;
      onEvent({ type: 'snapshot', chat });
    }),
  });
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('the chat page', () => {
  it('shows the fox only when it is on, and its pose follows the chat', async () => {
    const mood = () => document.querySelector('.fox')?.getAttribute('data-mood');
    await show();
    expect(mood()).toBeUndefined();
    cleanup();
    Object.assign(api, { settings: ok({ fox: true }) });
    await show();
    await waitFor(() => expect(mood()).toBe('ready'));
    // `/fox` in the terminal, then back to this window.
    Object.assign(api, { settings: ok({ fox: false }) });
    fireEvent.focus(window);
    await waitFor(() => expect(mood()).toBeUndefined());
    Object.assign(api, { settings: ok({ fox: true }) });
    fireEvent.focus(window);
    await waitFor(() => expect(mood()).toBe('ready'));
    const [last] = chat.turns.slice(-1);
    push({ type: 'turn.started', turn: { ...last!, id: 'n', state: 'running', items: [] } });
    await waitFor(() => expect(mood()).toBe('working'));
    push({ type: 'approval.requested', approval: { id: 'q', kind: 'file', target: 'a', risk: 'low' } });
    await waitFor(() => expect(mood()).toBe('ask'));
    push({ type: 'approval.resolved', id: 'q', decision: 'approve' });
    await waitFor(() => expect(mood()).toBe('working'));
    push({ type: 'turn.done', turn: { ...last!, id: 'n', state: 'done' } });
    await waitFor(() => expect(mood()).toBe('done'));
    expect(document.querySelectorAll('.fox')).toHaveLength(1);
  });
  it('shows the speed after an answer when it was measured', async () => {
    await show('c1');
    expect(screen.getByText('42 tok/s')).toHaveAttribute('title', expect.stringContaining('tokens per second'));
    expect(screen.getAllByText(/tok\/s/)).toHaveLength(1); // the second answer has no number
  });

  it('fills a suggestion without sending', async () => {
    await show();
    push({ type: 'snapshot', chat: { ...chat, turns: [] } });
    fireEvent.click(await screen.findByRole('button', { name: 'Fix a bug' }));
    expect(box()).toHaveValue('Fix a bug');
    expect(api.chatSend).not.toHaveBeenCalled();
  });
  it('sends with Enter, keeps Shift+Enter for a new line, and streams the answer', async () => {
    await show();
    type('hello');
    fireEvent.keyDown(box(), { key: 'Enter', shiftKey: true });
    expect(api.chatSend).not.toHaveBeenCalled();
    fireEvent.keyDown(box(), { key: 'Enter' });
    await waitFor(() => expect(api.chatSend).toHaveBeenCalledWith('c1', { text: 'hello', files: [], confirm: false }));
    expect(box()).toHaveValue('');
    push({ type: 'turn.started', turn: turn('3', { state: 'running', items: [] }) });
    push({ type: 'thinking', turnId: '3', text: 'hmm' });
    expect(await screen.findByText('hmm')).toBeVisible();
    push({ type: 'text.delta', turnId: '3', text: 'Hel' });
    push({ type: 'text.delta', turnId: '3', text: 'lo **you**' });
    expect(await screen.findByText('you')).toBeVisible();
    // Enter now: it waits for the end of this answer.
    type('and then?');
    fireEvent.keyDown(box(), { key: 'Enter' });
    expect(screen.getByText('Goes out when this answer is done.')).toBeVisible();
    expect(api.chatSend).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole('button', { name: 'Stop' }));
    await waitFor(() => expect(api.chatStop).toHaveBeenCalledWith('c1'));
    push({ type: 'turn.done', turn: turn('3') });
    await waitFor(() =>
      expect(api.chatSend).toHaveBeenLastCalledWith('c1', { text: 'and then?', files: [], confirm: false })
    );
    expect(box()).toHaveValue('');
  });

  it('groups reads and searches and renders ANSI command output as text', async () => {
    await show();
    push({
      type: 'turn.started',
      turn: turn('tools', {
        items: [
          { type: 'tool', id: 'one', name: 'read', target: 'foo.txt', ok: true },
          { type: 'tool', id: 'two', name: 'grep', target: 'abc', ok: true },
          { type: 'tool', id: 'three', name: 'read', target: 'bar.txt', ok: true },
          { type: 'tool', id: 'four', name: 'bash', target: 'ls', ok: true, output: '\x1b[32mresult\x1b[0m' },
        ],
      }),
    });
    const group = await screen.findByRole('button', { name: 'Read 2 files, searched 1 time' });
    expect(screen.getByText('foo.txt')).toBeVisible();
    fireEvent.click(group);
    expect(screen.queryByText('foo.txt')).toBeNull();
    expect(screen.getByText('result')).toBeVisible();
  });

  it('asks in plain words and sends the answer; a sensitive action has no "always"', async () => {
    await show();
    push({ type: 'approval.requested', approval: { id: 'q1', kind: 'file', target: 'a.txt', risk: 'low', change } });
    const card = within(await screen.findByRole('group', { name: 'Change a.txt?' }));
    expect(card.getByText('+new')).toBeVisible();
    fireEvent.click(card.getByRole('button', { name: 'Always allow' }));
    await waitFor(() => expect(api.chatAnswer).toHaveBeenCalledWith('c1', 'q1', 'always'));
    push({ type: 'approval.resolved', id: 'q1', decision: 'always' });
    push({ type: 'approval.requested', approval: { id: 'q2', kind: 'command', target: 'rm -rf x', risk: 'high' } });
    const risky = within(await screen.findByRole('group', { name: 'Run this command?' }));
    expect(risky.getByText('High risk: check it carefully')).toBeVisible();
    expect(risky.queryByRole('button', { name: 'Always allow' })).toBeNull();
  });

  it('the second click of a double-click does not answer the next question', async () => {
    const pause = () => new Promise((r) => setTimeout(r, 650));
    await pause(); // the test before this one clicked too
    const answer = vi.spyOn(api, 'chatAnswer').mockResolvedValue({ ok: true } as never);
    await show();
    const ask = (id: string): void =>
      push({ type: 'approval.requested', approval: { id, kind: 'command', target: `run ${id}`, risk: 'low' } });
    ask('q1');
    fireEvent.click(await screen.findByRole('button', { name: 'Allow' }));
    push({ type: 'approval.resolved', id: 'q1', decision: 'approve' });
    ask('q2');
    await screen.findByText('run q2');
    fireEvent.click(screen.getByRole('button', { name: 'Allow' }));
    expect(answer.mock.calls).toEqual([['c1', 'q1', 'approve']]);
    await pause();
    fireEvent.click(screen.getByRole('button', { name: 'Allow' }));
    expect(answer).toHaveBeenLastCalledWith('c1', 'q2', 'approve');
  });

  it('undoes the last change at once, and asks when later messages or other edits are in the way', async () => {
    await show();
    fireEvent.click(screen.getByRole('button', { name: 'Undo: a.txt' }));
    expect(await screen.findByText('Put back: a.txt')).toBeVisible();
    push({ type: 'turn.started', turn: turn('3') });
    await screen.findAllByText('answer 3');
    vi.mocked(api.chatUndo).mockRejectedValueOnce(
      new ApiError('x', 'Changed since then: a.txt. Undo anyway?', undefined, 409, 'changed')
    );
    fireEvent.click(screen.getByRole('button', { name: 'Undo: a.txt' }));
    fireEvent.click(
      within(screen.getByRole('alertdialog', { name: /Later messages are undone too/ })).getByRole('button', {
        name: 'Yes, do it',
      })
    );
    fireEvent.click(
      within(await screen.findByRole('alertdialog', { name: /Undo anyway/ })).getByRole('button', {
        name: 'Yes, do it',
      })
    );
    await waitFor(() => expect(api.chatUndo).toHaveBeenLastCalledWith('c1', '2', true));
    fireEvent.click(screen.getByRole('button', { name: 'Keep: a.txt' }));
    expect(screen.queryByRole('button', { name: 'Undo: a.txt' })).toBeNull();
  });

  it('completes / and @, runs built-ins here, and hands /add to the Store', async () => {
    await show();
    type('/ti');
    fireEvent.click(await screen.findByRole('option', { name: /tidy/ }));
    fireEvent.mouseDown(screen.getByRole('option', { name: /tidy/ }));
    expect(box()).toHaveValue('/tidy ');
    type('see @a');
    await screen.findByRole('option', { name: /src\/a.ts/ });
    fireEvent.keyDown(box(), { key: 'Tab' });
    expect(box()).toHaveValue('see @src/a.ts ');
    type('/cost');
    fireEvent.keyDown(box(), { key: 'Enter' });
    expect(await screen.findByText('This chat cost $0.50. Memory 12% full')).toBeVisible();
    type('/add github.com/a/b');
    fireEvent.keyDown(box(), { key: 'Enter' });
    expect(onCommand).toHaveBeenCalledWith('add', 'github.com/a/b');
    expect(api.chatSend).not.toHaveBeenCalled();
  });

  it('takes dropped files, and gives the text back when sending fails', async () => {
    await show();
    const file = new File(['x'], 'pic.png', { type: 'image/png' });
    fireEvent.drop(box(), { dataTransfer: { files: [file] } });
    expect(await screen.findByText('pic.png')).toBeVisible();
    expect(api.chatUpload).toHaveBeenCalledWith('c1', 'pic.png', btoa('x'));
    vi.mocked(api.chatSend).mockRejectedValueOnce(
      new ApiError('x', "This model can't see images. Switch the model.", undefined, 400, 'model')
    );
    type('look');
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    expect(await screen.findByRole('alert')).toHaveTextContent("This model can't see images. Switch the model.");
    expect(api.chatSend).toHaveBeenCalledWith('c1', { text: 'look', files: ['/up/pic.png'], confirm: false });
    expect(box()).toHaveValue('look');
    expect(screen.getByText('pic.png')).toBeVisible();
  });

  it('keeps what you typed for its own chat, when you open another chat or page', async () => {
    const page = (openId: string) => (
      <ChatView
        connection="connected"
        openId={openId}
        onOpen={onOpen}
        onCommand={onCommand}
        onForbidden={onForbidden}
      />
    );
    vi.mocked(api.chatFollow).mockImplementation(async (id, onEvent) =>
      onEvent({ type: 'snapshot', chat: { ...chat, id, title: id } })
    );
    const view = render(page('c1'));
    await screen.findByRole('heading', { name: 'c1' });
    type('half a message');
    // The question is about this chat: in another chat, a yes would delete a chat you do not see.
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    expect(screen.getByRole('alertdialog')).toBeVisible();
    view.rerender(page('c2'));
    await screen.findByRole('heading', { name: 'c2' });
    expect(box()).toHaveValue('');
    expect(screen.queryByRole('alertdialog')).toBeNull();
    view.unmount();
    render(page('c1'));
    await screen.findByRole('heading', { name: 'c1' });
    expect(box()).toHaveValue('half a message');
  });

  it('stays in a chat that is not in the list, such as an agent of another chat', async () => {
    vi.mocked(api.chatGet).mockResolvedValue({ chat: { ...chat, id: 'agent' } });
    await show('agent');
    await waitFor(() => expect(api.chatGet).toHaveBeenCalledWith('agent'));
    expect(onOpen).not.toHaveBeenCalled();
    cleanup();
    vi.mocked(api.chatGet).mockRejectedValue(new ApiError('x', 'Not found', undefined, 404));
    await show('gone');
    await waitFor(() => expect(onOpen).toHaveBeenCalledWith('c1'));
  });

  it('starts a new chat in the home folder when the folder of this chat is gone', async () => {
    await show();
    vi.mocked(api.chatCreate).mockRejectedValueOnce(
      new ApiError('x', 'Folder not found. Check the path.', undefined, 400, 'input')
    );
    type('/new');
    fireEvent.keyDown(box(), { key: 'Enter' });
    await waitFor(() => expect(onOpen).toHaveBeenCalledWith('new'));
    expect(api.chatCreate).toHaveBeenLastCalledWith({ model: 'm1', mode: 'ask' });
  });

  it('switches model and mode, and asks before Full auto works in a copy', async () => {
    await show();
    fireEvent.click(await screen.findByRole('combobox', { name: 'Choose a model' }));
    fireEvent.change(await screen.findByRole('combobox', { name: 'Search' }), { target: { value: 'm2' } });
    fireEvent.click(await screen.findByRole('option', { name: /^m2/ }));
    expect(await screen.findByText('Next answers use m2.')).toBeVisible();
    vi.mocked(api.chatPatch).mockRejectedValueOnce(
      new ApiError('x', 'Full auto needs a sandbox or worktree.', undefined, 400, 'mode')
    );
    fireEvent.change(screen.getByRole('combobox', { name: /permission/ }), { target: { value: 'full-auto' } });
    fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Yes, do it' }));
    await waitFor(() => expect(api.chatPatch).toHaveBeenLastCalledWith('c1', { mode: 'full-auto', worktree: true }));
    push({ type: 'chat.updated', chat: { ...chat, mode: 'full-auto' } });
    expect(await screen.findByText(/Full auto is on\. UAS does not ask\. You are responsible/)).toBeVisible();
  });

  it("offers the model's effort levels, and hides them for a model with none", async () => {
    await show();
    const effort = await screen.findByRole('combobox', { name: 'Effort' });
    expect(effort).toHaveValue('low');
    fireEvent.change(effort, { target: { value: 'high' } });
    await waitFor(() => expect(api.chatPatch).toHaveBeenLastCalledWith('c1', { effort: 'high' }));
    push({ type: 'chat.updated', chat: { ...chat, model: 'm2' } });
    await waitFor(() => expect(screen.queryByRole('combobox', { name: 'Effort' })).toBeNull());
    // Thinking that is only off or on is named "Thinking mode".
    push({ type: 'chat.updated', chat: { ...chat, model: 'm3' } });
    expect(await screen.findByRole('combobox', { name: 'Thinking mode' })).toBeVisible();
    expect(screen.queryByRole('combobox', { name: 'Effort' })).toBeNull();
  });

  it('lists, searches, pins, renames, branches and deletes chats', async () => {
    await show();
    fireEvent.click(screen.getByRole('button', { name: 'Show all' }));
    const list = within(screen.getByRole('region', { name: 'Search chats' }));
    expect(list.getByRole('button', { name: /Second.*Waiting for you/ })).toBeVisible();
    fireEvent.change(list.getByRole('searchbox'), { target: { value: 'login' } });
    await waitFor(() => expect(api.chats).toHaveBeenLastCalledWith('login'));
    fireEvent.click(list.getByRole('button', { name: /Second/ }));
    expect(onOpen).toHaveBeenLastCalledWith('c2');
    fireEvent.click(screen.getByRole('button', { name: 'Pin' }));
    await waitFor(() => expect(api.chatPatch).toHaveBeenCalledWith('c1', { pinned: true }));
    fireEvent.click(screen.getByRole('button', { name: 'Rename' }));
    const name = screen.getByRole('textbox', { name: 'Rename' });
    fireEvent.change(name, { target: { value: 'Better' } });
    fireEvent.blur(name);
    await waitFor(() => expect(api.chatPatch).toHaveBeenCalledWith('c1', { title: 'Better' }));
    fireEvent.click(screen.getAllByRole('button', { name: 'Branch from here' })[0]!);
    await waitFor(() => expect(onOpen).toHaveBeenLastCalledWith('copy'));
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    expect(api.chatDelete).not.toHaveBeenCalled();
    fireEvent.click(
      within(screen.getByRole('alertdialog', { name: 'Delete this chat?' })).getByRole('button', { name: 'Yes, do it' })
    );
    await waitFor(() => expect(api.chatDelete).toHaveBeenCalledWith('c1'));
  });

  it('the details panel shows changed files and the plan', async () => {
    await show();
    fireEvent.click(screen.getByRole('button', { name: 'Details' }));
    const panel = within(screen.getByRole('complementary', { name: 'Details' }));
    expect(panel.getByText('a.txt')).toBeVisible();
    expect(panel.getByText('☑ one')).toBeVisible();
    expect(panel.getByText('☐ two')).toBeVisible();
  });

  it('starts a first chat when there is none, and leaves when chats are not allowed', async () => {
    vi.mocked(api.chats).mockResolvedValue({ chats: [] });
    await show(undefined);
    await waitFor(() => expect(onOpen).toHaveBeenCalledWith('new'));
    cleanup();
    vi.mocked(api.chats).mockRejectedValue(new ApiError('x', 'Only the owner', undefined, 403));
    await show(undefined);
    await waitFor(() => expect(onForbidden).toHaveBeenCalled());
  });
});

describe('answers', () => {
  it('draws Markdown as elements and never as HTML', () => {
    const { container } = render(
      <Markdown
        text={
          '# Title\n\nA `code` and **bold** [site](https://a.test) [bad](javascript:alert(1))\n<img src=x onerror=alert(1)>\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n1. one\n2. two\n\n```js\nconst x = "<b>";\n```'
        }
      />
    );
    expect(screen.getByRole('heading', { name: 'Title' })).toBeInTheDocument();
    expect(screen.getAllByRole('link').map((a) => a.getAttribute('href'))).toEqual(['https://a.test']);
    expect(container.querySelector('img, script, b')).toBeNull();
    expect(screen.getByRole('cell', { name: '2' })).toBeInTheDocument();
    expect(screen.getAllByRole('listitem')).toHaveLength(2);
    expect(container.querySelector('pre')).toHaveTextContent('const x = "<b>";');
  });

  const row = { id: 'a1', role: 'try-1', model: 'm1', costUsd: 0.1, files: 0, merged: false };
  it('starts a team from /agents, shows the board, and merges only after a look and a yes', async () => {
    Object.assign(api, {
      settings: ok({ maxParallel: 3 }),
      chatAgents: ok({ ok: true }),
      chatChanges: ok({ changes: [change] }),
      chatMerge: ok({ files: ['a.txt'] }),
      chatCommands: ok({ commands: [{ name: 'agents', kind: 'builtin', description: 'chat.cmd.agents' }] }),
    });
    await show();
    await waitFor(() => expect(api.chatCommands).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 0));
    type('/agents add tests');
    fireEvent.keyDown(box(), { key: 'Enter' });
    const dialog = await screen.findByRole('dialog', { name: 'Run in parallel' });
    expect(within(dialog).getByRole('textbox', { name: 'What should they do?' })).toHaveValue('add tests');
    expect(within(dialog).getByRole('spinbutton', { name: 'How many' })).toHaveValue(3);
    fireEvent.change(within(dialog).getByRole('combobox', { name: 'Team' }), { target: { value: 'custom' } });
    fireEvent.change(within(dialog).getByRole('spinbutton'), { target: { value: '2' } });
    const second = within(dialog).getByRole('group', { name: 'Role 2' });
    fireEvent.change(within(second).getByRole('textbox'), { target: { value: 'docs' } });
    fireEvent.change(within(second).getByRole('combobox', { name: /asks/ }), { target: { value: 'plan' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Start' }));
    await waitFor(() =>
      expect(api.chatAgents).toHaveBeenCalledWith('c1', {
        task: 'add tests',
        preset: 'custom',
        agents: [
          { role: '', mode: 'auto-edit', model: 'm1' },
          { role: 'docs', mode: 'plan', model: 'm1' },
        ],
      })
    );
    expect(screen.queryByRole('dialog')).toBeNull();

    push({ type: 'agents', agents: [{ ...row, state: 'working' }] });
    fireEvent.click(await screen.findByRole('button', { name: 'Stop: Try 1' }));
    await waitFor(() => expect(api.chatStop).toHaveBeenCalledWith('a1'));
    push({ type: 'agents', agents: [{ ...row, state: 'done', files: 1 }] });
    fireEvent.click(await screen.findByRole('button', { name: 'Merge changes: Try 1' }));
    const card = await screen.findByRole('group', { name: 'Put 1 changed files into your project?' });
    expect(card).toHaveTextContent('+new');
    expect(api.chatMerge).not.toHaveBeenCalled();
    fireEvent.click(within(card).getByRole('button', { name: 'Merge changes' }));
    await waitFor(() => expect(api.chatMerge).toHaveBeenCalledWith('a1'));
    expect(await screen.findByText('Merged.')).toBeVisible();
  });

  it('the model menu says which model makes pictures, and asks the user nothing', async () => {
    await show();
    fireEvent.click(await screen.findByRole('combobox', { name: 'Choose a model' }));
    const m2 = await screen.findByRole('option', { name: /m2/ });
    expect(within(m2).getByRole('img', { name: 'Makes pictures' })).toBeVisible();
    expect(screen.queryByRole('group', { name: /Makes pictures/ })).toBeNull();
  });

  it('offers open their safety card, a report opens its agent, and a limit shows once', async () => {
    await show();
    const offers = [{ input: 'github.com/a/b', name: 'a/b', description: 'Helps', from: 'github' as const, stars: 9 }];
    push({ type: 'turn.done', turn: turn('9', { items: [{ type: 'offers', offers }], agent: 'a1' }) });
    push({ type: 'turn.started', turn: turn('9', { items: [{ type: 'offers', offers }], agent: 'a1' }) });
    const box = await screen.findByRole('region', { name: 'This may help' });
    expect(box).toHaveTextContent('GitHub · 9 stars');
    fireEvent.click(within(box).getByRole('button', { name: 'Look at it: a/b' }));
    expect(onCommand).toHaveBeenCalledWith('add', 'github.com/a/b');
    fireEvent.click(screen.getByRole('button', { name: 'Open' }));
    expect(onOpen).toHaveBeenCalledWith('a1');
    push({ type: 'limit', limit: { id: 'copilot', name: 'GitHub Copilot', pct: 80, usageUrl: 'https://x.test/u' } });
    expect(await screen.findByText(/GitHub Copilot: 80% used\./)).toBeVisible();
    expect(screen.getByRole('link', { name: 'View usage' })).toHaveAttribute('href', 'https://x.test/u');
  });
});
