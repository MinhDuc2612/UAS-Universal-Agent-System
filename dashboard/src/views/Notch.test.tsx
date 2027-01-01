import '@testing-library/jest-dom/vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ChatEvent, ChatView } from '../../../src/control/chat/contract';
import { api, ApiError, type ServiceEvent } from '../api/client';
import type { SettingsInfo } from '../api/types';
import * as desktop from '../desktop';
import { NotchSettings } from '../components/NotchSettings';
import { Notch } from './Notch';

const ALL = ['status', 'approvals', 'quickAsk', 'alerts', 'limits', 'resources', 'modeSwitch'];
const chat = (over: Partial<ChatView> = {}): ChatView => ({
  id: 'c1',
  title: 'Fix the login',
  cwd: '/p',
  model: 'm1',
  mode: 'auto',
  pinned: false,
  state: 'working',
  updatedAt: 1,
  costUsd: 0.5,
  contextPct: 3,
  turns: [],
  approvals: [],
  compacted: false,
  agents: [],
  ...over,
});
let feed: (e: ServiceEvent) => void;
let follow: Record<string, (e: ChatEvent) => void>;
let tell: ReturnType<typeof vi.spyOn>;

function setUp(
  show = ALL,
  bar: SettingsInfo['notch']['bar'] = 'both',
  metrics: SettingsInfo['notch']['metrics'] = ['cpu', 'ram', 'gpu']
): void {
  follow = {};
  tell = vi.spyOn(desktop, 'tellDesktop').mockImplementation(() => {});
  vi.spyOn(api, 'settings').mockResolvedValue({
    providers: [],
    defaultModel: 'm1',
    spendingLimit: {},
    defaultMode: 'ask',
    modes: ['ask', 'auto'],
    notch: { enabled: true, show, hotkey: '', screen: 'primary', bar, at: null, metrics },
    maxParallel: 3,
    absolute: true,
    checks: true,
    compare: true,
    escalateModel: null,
    autoAdd: true,
    autoUse: true,
    autoOn: false,
  } satisfies SettingsInfo);
  vi.spyOn(api, 'chats').mockResolvedValue({ chats: [] });
  vi.spyOn(api, 'eventsFollow').mockImplementation(async (on) => void (feed = on));
  vi.spyOn(api, 'chatFollow').mockImplementation(async (id, on) => void (follow[id] = on));
  vi.spyOn(api, 'cost').mockResolvedValue({
    used: { costUsd: 1.5, calls: 1, inputTokens: 0, outputTokens: 0, totalTokens: 0 },
    limits: { maxCostUsd: 5 },
  } as Awaited<ReturnType<typeof api.cost>>);
  vi.spyOn(api, 'hardware').mockRejectedValue(new Error('none'));
  vi.spyOn(api, 'resources').mockRejectedValue(new Error('none'));
}
beforeEach(() => setUp());
afterEach(() => vi.restoreAllMocks());

const event = (status: NonNullable<ServiceEvent['status']>, over: Partial<ServiceEvent> = {}): ServiceEvent => ({
  type: 'chat.status',
  chatId: 'c1',
  title: 'Fix the login',
  model: 'm1',
  mode: 'auto',
  status,
  costUsd: 0.5,
  ...over,
});
const bar = (): HTMLElement => screen.getByRole('button', { name: /^UAS:/ });

it('forgets a deleted chat at once', async () => {
  render(<Notch />);
  await waitFor(() => expect(api.eventsFollow).toHaveBeenCalled());
  act(() => feed(event('waiting')));
  expect(bar()).toHaveTextContent('Fix the login');
  act(() => feed({ type: 'chat.removed', chatId: 'c1' }));
  expect(bar()).not.toHaveTextContent('Fix the login');
});

it('closed: the bar says what UAS does, the plan so far, and the mode', async () => {
  render(<Notch />);
  await waitFor(() => expect(bar()).toHaveTextContent('Ready'));
  act(() => feed(event('working')));
  expect(bar()).toHaveTextContent('Fix the login');
  expect(bar()).toHaveTextContent('Auto');
  expect(bar()).toHaveTextContent('m1');
  expect(bar()).toHaveTextContent('$0.50');
  expect(document.documentElement).toHaveClass('notch');
  const text = '- [x] read\n- [ ] write';
  const turn = {
    id: 't',
    at: 1,
    text: 'go',
    files: [],
    state: 'running' as const,
    items: [{ type: 'text' as const, text }],
  };
  act(() => follow['c1']!({ type: 'snapshot', chat: chat({ turns: [turn] }) }));
  expect(bar()).toHaveTextContent('1/2');
  expect(bar().querySelector('.notch-dot')).toHaveClass('working');
  // The page tells the app how tall the open panel is, and when it closes.
  fireEvent.click(bar());
  expect(tell).toHaveBeenLastCalledWith('open', { height: expect.any(Number) as number });
  fireEvent.keyDown(window, { key: 'Escape' });
  expect(tell).toHaveBeenLastCalledWith('close');
});

it('open: answers a question, and opens the chat in the app', async () => {
  const answer = vi.spyOn(api, 'chatAnswer').mockResolvedValue({ ok: true });
  render(<Notch />);
  await waitFor(() => expect(api.eventsFollow).toHaveBeenCalled());
  act(() => feed(event('waiting')));
  expect(bar().querySelector('.notch-dot')).toHaveClass('waiting');
  act(() =>
    follow['c1']!({
      type: 'snapshot',
      chat: chat({ approvals: [{ id: 'a1', kind: 'command', target: 'npm test', risk: 'medium' }] }),
    })
  );
  fireEvent.click(bar());
  const question = await screen.findByRole('group', { name: 'Run this command?' });
  expect(question).toHaveTextContent('npm test');
  fireEvent.click(within(question).getByRole('button', { name: 'Always allow' }));
  await waitFor(() => expect(answer).toHaveBeenCalledWith('c1', 'a1', 'always'));
  fireEvent.click(screen.getByTitle('Open in UAS'));
  expect(tell).toHaveBeenCalledWith('app', { chat: 'c1' });
});

it('keeps the last 10 alerts, and a failed task turns the dot red until you look', async () => {
  const failed = {
    id: 't',
    at: 1,
    text: '',
    files: [],
    state: 'failed' as const,
    items: [],
    problem: { text: 'Connection lost.' },
  } as unknown as ChatView['turns'][number];
  vi.spyOn(api, 'chat').mockResolvedValue({ chat: chat({ turns: [failed] }) });
  render(<Notch />);
  await waitFor(() => expect(api.eventsFollow).toHaveBeenCalled());
  for (let i = 0; i < 12; i++) act(() => feed(event('waiting', { chatId: `w${i}`, title: `Chat ${i}` })));
  act(() => {
    for (let i = 0; i < 12; i++) feed(event('idle', { chatId: `x${i}` })); // not seen before: no alert
    for (let i = 0; i < 12; i++) feed(event('working', { chatId: `w${i}` }));
  });
  act(() => feed(event('idle', { chatId: 'w0' })));
  fireEvent.click(bar());
  const list = await screen.findByRole('region', { name: 'Alerts' });
  await waitFor(() => expect(within(list).getAllByRole('button')).toHaveLength(10));
  expect(within(list).getAllByRole('button')[0]).toHaveTextContent('Fix the login: something went wrong');
  expect(await screen.findByText('$1.50 / $5.00')).toBeInTheDocument();
  act(() => feed({ type: 'limit.warning', limit: { id: 'budget', name: '', pct: 95 } }));
  expect(within(list).getAllByRole('button')[0]).toHaveTextContent('Spending limit: 95% used.');
});

it('quick ask: the keys open it, one chat holds the questions, the answer shows here', async () => {
  vi.spyOn(api, 'chatCreate').mockResolvedValue({ chat: chat({ id: 'q', title: '', state: 'idle' }) });
  const send = vi.spyOn(api, 'chatSend').mockResolvedValue({ turnId: 't' });
  render(<Notch />);
  await waitFor(() => expect(bar()).toHaveTextContent('Ready'));
  act(() => void window.dispatchEvent(new Event('uas-ask')));
  const box = await screen.findByRole('textbox', { name: 'Quick ask' });
  fireEvent.change(box, { target: { value: 'What is 2+2?' } });
  fireEvent.submit(box);
  await waitFor(() => expect(send).toHaveBeenCalledWith('q', { text: 'What is 2+2?', files: [] }));
  act(() => feed(event('working', { chatId: 'q', title: 'What is 2+2?' })));
  const turn = {
    id: 't',
    at: 1,
    text: 'What is 2+2?',
    files: [],
    state: 'done' as const,
    items: [{ type: 'text' as const, text: '**4**' }],
  };
  await waitFor(() => expect(follow['q']).toBeDefined());
  act(() => follow['q']!({ type: 'snapshot', chat: chat({ id: 'q', turns: [turn] }) }));
  expect(await screen.findByText('4')).toBeVisible();
  fireEvent.change(box, { target: { value: 'And 3+3?' } });
  fireEvent.submit(box);
  await waitFor(() => expect(send).toHaveBeenCalledTimes(2));
  expect(api.chatCreate).toHaveBeenCalledOnce();
});

it('quick ask: a question that was not sent stays in the box, and a deleted chat gets a new one', async () => {
  const create = vi.spyOn(api, 'chatCreate');
  create.mockResolvedValueOnce({ chat: chat({ id: 'q', title: '', state: 'idle' }) });
  create.mockResolvedValueOnce({ chat: chat({ id: 'q2', title: '', state: 'idle' }) });
  const send = vi.spyOn(api, 'chatSend').mockResolvedValue({ turnId: 't' });
  render(<Notch />);
  fireEvent.click(bar());
  const box = await screen.findByRole('textbox', { name: 'Quick ask' });
  const ask = (value: string): void => {
    fireEvent.change(box, { target: { value } });
    fireEvent.submit(box);
  };
  ask('one');
  await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
  send.mockRejectedValueOnce(new ApiError('busy', 'UAS is still working.', undefined, 409, 'busy', true));
  ask('two');
  expect(await screen.findByRole('alert')).toBeVisible();
  expect(box).toHaveValue('two');
  send.mockRejectedValueOnce(new ApiError('gone', 'This chat does not exist any more.', undefined, 404));
  ask('three');
  await waitFor(() => expect(send).toHaveBeenLastCalledWith('q2', { text: 'three', files: [] }));
  await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
  expect(box).toHaveValue('');
});

it('reads the chats again after a new connection: UAS stopped, so nothing works any more', async () => {
  let opened: (() => void) | undefined;
  vi.mocked(api.eventsFollow).mockImplementation(async (on, _signal, onOpen) => {
    feed = on;
    opened = onOpen;
  });
  render(<Notch />);
  await waitFor(() => expect(opened).toBeDefined());
  act(() => feed(event('working')));
  expect(bar()).toHaveAccessibleName(/Fix the login/);
  expect(document.querySelector('.notch-dot')).toHaveClass('working');
  act(() => opened!());
  await waitFor(() => expect(document.querySelector('.notch-dot')).toHaveClass('idle'));
});

it('a list of chats that comes late does not hide a newer question', async () => {
  const late: ((list: { chats: ChatView[] }) => void)[] = [];
  vi.spyOn(api, 'chats').mockImplementation(() => new Promise((done) => void late.push(done as never)));
  render(<Notch />);
  await waitFor(() => expect(api.eventsFollow).toHaveBeenCalled());
  act(() => feed(event('waiting')));
  expect(bar()).toHaveTextContent('Fix the login');
  // This list was made before the question came.
  await act(async () => late[0]!({ chats: [chat({ state: 'idle' })] }));
  expect(bar().querySelector('.notch-dot')).toHaveClass('waiting');
  // UAS asks again, and takes the list that is up to date.
  await waitFor(() => expect(late).toHaveLength(2));
  await act(async () => late[1]!({ chats: [chat({ state: 'waiting' }), chat({ id: 'c2', title: 'Old' })] }));
  expect(bar().querySelector('.notch-dot')).toHaveClass('waiting');
});

it('shows only what the user chose', async () => {
  setUp(['status']);
  render(<Notch />);
  await waitFor(() => expect(bar()).toHaveTextContent('Ready'));
  fireEvent.click(bar());
  expect(screen.queryByRole('textbox')).toBeNull();
  expect(screen.queryByRole('combobox')).toBeNull();
  expect(screen.getByRole('button', { name: 'Open in UAS' })).toBeVisible();
});

it('settings: off until the user turns it on; the desktop app is told at once', async () => {
  const save = vi.spyOn(api, 'saveSettings').mockResolvedValue({ ok: true });
  const notch = {
    enabled: false,
    show: ALL,
    hotkey: 'CmdOrCtrl+Shift+Space',
    metrics: ['cpu', 'ram', 'gpu'] as ('cpu' | 'ram' | 'gpu')[],
    screen: 'primary' as const,
    bar: 'both' as const,
    at: null,
  };
  const changed = vi.fn();
  const told = vi.spyOn(desktop, 'tellNotch').mockImplementation(() => {});
  const { rerender } = render(<NotchSettings notch={notch} onChange={changed} />);
  expect(screen.getByText('The notch is in the desktop app only.')).toBeVisible();
  expect(screen.queryByRole('group', { name: 'What it shows' })).toBeNull();
  fireEvent.click(screen.getByRole('checkbox', { name: 'Show the notch' }));
  await waitFor(() => expect(told).toHaveBeenCalledWith({ ...notch, enabled: true }));
  expect(save).toHaveBeenCalledWith({ notch: { enabled: true } });
  rerender(<NotchSettings notch={{ ...notch, enabled: true }} onChange={changed} />);
  fireEvent.click(screen.getByRole('checkbox', { name: 'Computer' }));
  await waitFor(() => expect(save).toHaveBeenLastCalledWith({ notch: { show: ALL.filter((x) => x !== 'resources') } }));
  act(() => void window.dispatchEvent(new Event('uas-keys-taken')));
  expect(screen.getByRole('alert')).toHaveTextContent('Another app uses these keys. Choose others.');
});

it('idle: the bar names the last session, and the panel offers the 2 newest', async () => {
  setUp(ALL, 'session');
  vi.spyOn(api, 'chats').mockResolvedValue({
    chats: [
      chat({ id: 'old', title: 'Oldest', state: 'idle', updatedAt: 1 }),
      chat({ id: 'new', title: 'Newest', state: 'idle', updatedAt: 3 }),
      chat({ id: 'mid', title: 'Middle', state: 'idle', updatedAt: 2 }),
    ],
  });
  render(<Notch />);
  await waitFor(() => expect(bar()).toHaveTextContent('Newest'));
  expect(bar()).not.toHaveTextContent('Ready');
  expect(bar()).toHaveAccessibleName('UAS: Newest Ready');
  fireEvent.click(bar());
  const rows = within(await screen.findByRole('list')).getAllByRole('button');
  expect(rows.map((r) => r.textContent)).toEqual([
    expect.stringContaining('Newest'),
    expect.stringContaining('Middle'),
  ]);
  fireEvent.click(rows[1]!);
  expect(tell).toHaveBeenCalledWith('app', { chat: 'mid' });
});

it('idle: the bar shows computer use and limits by default, without the panel open', async () => {
  const GB = 1024 ** 3;
  vi.spyOn(api, 'hardware').mockResolvedValue({
    memory: { kind: 'unified', totalBytes: 32 * GB, freeBytes: 8 * GB },
    cpu: { model: 'M2', cores: 8, load1: 2 },
    gpus: [],
  });
  render(<Notch />);
  await waitFor(() => expect(bar()).toHaveTextContent('CPU 25% · RAM 75%'));
  expect(bar()).toHaveTextContent('$1.50 / $5.00');
  expect(bar()).toHaveAccessibleName('UAS: CPU 25% · RAM 75% $1.50 / $5.00 Ready');
});

it('idle: the bar shows only the numbers the user picked, in their order', async () => {
  setUp(ALL, 'resources', ['ram', 'cpu']);
  const GB = 1024 ** 3;
  vi.spyOn(api, 'hardware').mockResolvedValue({
    memory: { kind: 'unified', totalBytes: 32 * GB, freeBytes: 8 * GB },
    cpu: { model: 'M2', cores: 8, load1: 2 },
    gpus: [{ vendor: 'apple', index: 0, name: 'M2', utilizationPct: 40 }],
  });
  render(<Notch />);
  await waitFor(() => expect(bar()).toHaveTextContent('RAM 75% · CPU 25%'));
  expect(bar()).not.toHaveTextContent('GPU');
});

it('drag: the bar moves instead of opening, and the spot is kept', async () => {
  const save = vi.spyOn(api, 'saveSettings').mockResolvedValue({ ok: true });
  render(<Notch />);
  await waitFor(() => expect(tell).toHaveBeenCalledWith('place', { at: '' }));
  fireEvent.pointerDown(bar(), { button: 0, screenX: 100, screenY: 10 });
  fireEvent.pointerMove(bar(), { screenX: 102, screenY: 11 }); // a shaky click is still a click
  expect(tell).not.toHaveBeenCalledWith('drag');
  fireEvent.pointerMove(bar(), { screenX: 160, screenY: 300 });
  fireEvent.pointerUp(bar());
  fireEvent.click(bar());
  expect(tell).toHaveBeenCalledWith('drag');
  expect(tell).toHaveBeenCalledWith('drop');
  expect(bar()).toHaveAttribute('aria-expanded', 'false');
  // The app says where it was dropped; the page keeps it.
  window.dispatchEvent(new CustomEvent('uas-moved', { detail: [0.2, 0.7] }));
  expect(save).toHaveBeenCalledWith({ notch: { at: { x: 0.2, y: 0.7 } } });
  fireEvent.click(bar());
  expect(bar()).toHaveAttribute('aria-expanded', 'true');
});

it('drag: an open notch moves by its bar and stays open', async () => {
  render(<Notch />);
  await waitFor(() => expect(tell).toHaveBeenCalledWith('place', { at: '' }));
  fireEvent.click(bar());
  fireEvent.pointerDown(bar(), { button: 0, screenX: 100, screenY: 10 });
  fireEvent.pointerMove(bar(), { screenX: 160, screenY: 300 });
  fireEvent.pointerUp(bar());
  fireEvent.click(bar());
  expect(tell).toHaveBeenCalledWith('drag');
  expect(tell).toHaveBeenCalledWith('drop');
  expect(bar()).toHaveAttribute('aria-expanded', 'true');
  fireEvent.click(bar());
  expect(bar()).toHaveAttribute('aria-expanded', 'false');
});

it('settings: a moved notch can go back on top', async () => {
  const save = vi.spyOn(api, 'saveSettings').mockResolvedValue({ ok: true });
  const told = vi.spyOn(desktop, 'tellDesktop').mockImplementation(() => {});
  vi.spyOn(desktop, 'tellNotch').mockImplementation(() => {});
  const notch = {
    enabled: true,
    show: ALL,
    hotkey: '',
    screen: 'primary' as const,
    bar: 'both' as const,
    metrics: ['cpu', 'ram', 'gpu'] as ('cpu' | 'ram' | 'gpu')[],
  };
  const { rerender } = render(<NotchSettings notch={{ ...notch, at: null }} onChange={vi.fn()} />);
  expect(screen.getByText('Drag the bar to move it.')).toBeVisible();
  expect(screen.queryByRole('button', { name: 'Put it back on top' })).toBeNull();
  rerender(<NotchSettings notch={{ ...notch, at: { x: 0.2, y: 0.7 } }} onChange={vi.fn()} />);
  fireEvent.click(screen.getByRole('button', { name: 'Put it back on top' }));
  expect(save).toHaveBeenCalledWith({ notch: { at: null } });
  await waitFor(() => expect(told).toHaveBeenCalledWith('place', { at: '' }));
});

it('alerts when UAS adds or removes something by itself', async () => {
  render(<Notch />);
  await waitFor(() => expect(bar()).toBeVisible());
  act(() =>
    feed({ type: 'store.auto', store: { kind: 'added', name: 'gstack', why: 'Your UI work often fails its checks.' } })
  );
  act(() =>
    feed({
      type: 'store.auto',
      store: { kind: 'added', name: 'context7', why: 'You read library docs a lot.', off: true },
    })
  );
  act(() => feed({ type: 'store.auto', store: { kind: 'removed', name: 'Old tools' } }));
  fireEvent.click(bar());
  expect(await screen.findByText('Added gstack: Your UI work often fails its checks.')).toBeVisible();
  expect(screen.getByText('Added context7, off until you turn it on: You read library docs a lot.')).toBeVisible();
  expect(screen.getByText('Removed Old tools: not used for 30 days.')).toBeVisible();
});
