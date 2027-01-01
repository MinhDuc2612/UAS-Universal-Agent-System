/**
 * UAS — The terminal chat. It takes the whole terminal and
 * scrolls its own history. The chat itself lives in the service: closing this
 * window stops nothing.
 */
import { homedir } from 'node:os';
import { Box, useApp, useInput, usePaste, useStdout, useWindowSize } from 'ink';
import { memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  applyEvent,
  roleText,
  type AgentPreset,
  type AgentRow,
  type ApprovalCard,
  type ChatItem,
  type ChatSummary,
  type ChatView,
  type LimitRow,
  type SlashCommand,
  speedText,
  type TurnView,
} from '../chat/contract.js';
import type { BuiltinName } from '../chat/commands.js';
import { useMood, type Mood } from '../chat/mood.js';
import { MODES, modeText, type Mode } from '../modes.js';
import { ServiceCallError } from '../cli/client.js';
import { explain, message, say } from '../messages/index.js';
import type { ChatApi, ModelRow } from './client.js';
import { at, complete, edit, empty, insert, menuFor, rank, type Edit, type Editor } from './editor.js';
import { Fox, FOX_ROWS, FOX_WIDTH, FoxFace, HEAD_ROWS } from './fox.js';
import { Chip, Key, List, Meter, Screen, Scroll, Spinner, Text, Wordmark, WORDMARK_WIDTH } from './ui.js';
import { clean, Diff, Markdown } from './markdown.js';
import { colored, surface, theme } from './theme.js';

const PICK_ROWS = 12;
const QUIT_MS = 2000;
/** A letter this soon after another one is still part of a message. */
const TYPING_MS = 700;
/** From this width there is space for the panel at the side. */
const SIDE_FROM = 100;
const SIDE = 33;
/** An answer is not wider than this: long lines are hard to read. */
const READ = 92;
/** Rows for one turn of the mouse wheel. */
const WHEEL = 3;
// ponytail: only the last turns are drawn, and more when you scroll up to them. Every key press lays out all of them; a chat of many hundreds drawn turns needs a list that draws only what is visible.
const TURNS = 15;
const SIDE_FILES = 8;
/** The same first steps as in the app. */
const STARTERS = ['chat.explain', 'chat.fixBug', 'chat.planChange'] as const;

interface Row {
  readonly label: string;
  readonly hint?: string;
  readonly run: () => void | Promise<void>;
}
interface Picker {
  readonly title: string;
  readonly rows: readonly Row[];
}
export interface AppProps {
  readonly api: ChatApi;
  readonly chat: ChatView;
  readonly cwd: string;
  readonly branch?: string | undefined;
  readonly version?: string | undefined;
  /** Leave the chat to run a full-screen command, e.g. `uas add x`. */
  readonly onCommand: (argv: readonly string[]) => void;
  readonly onExit: (chat: ChatView) => void;
}

const home = (path: string): string => (path.startsWith(homedir()) ? `~${path.slice(homedir().length)}` : path);
const money = (usd: number): string => (usd === 0 ? '$0' : usd < 0.01 ? '<$0.01' : `$${usd.toFixed(2)}`);
const one = (s: string, n: number): string => {
  const line = clean(s).replace(/\s+/g, ' ').trim();
  return line.length > n ? `${line.slice(0, Math.max(0, n - 1))}…` : line;
};

const roleName = (role: string): string => {
  const text = roleText(role);
  return text === undefined ? clean(role) : say(text.key, text.values);
};
const limitLine = (limit: LimitRow): string =>
  [
    say('limit.near', { name: limit.id === 'budget' ? message('limit.budget') : limit.name, pct: limit.pct }),
    ...(limit.resetsAt !== undefined ? [say('limit.resets', { when: new Date(limit.resetsAt).toLocaleString() })] : []),
    ...(limit.usageUrl !== undefined ? [`${message('msg.usage')}: ${limit.usageUrl}`] : []),
  ].join(' ');
const PRESETS: readonly (readonly [AgentPreset, string])[] = [
  ['tries', 'agents.tries'],
  ['plan-code-review', 'agents.planCode'],
  ['angles', 'agents.angles'],
];
const MARK: Readonly<Record<AgentRow['state'], string>> = {
  queued: '·',
  working: '…',
  waiting: '?',
  idle: '✓',
  done: '✓',
  failed: '✗',
};

function Item({ item, width }: { item: ChatItem; width: number }) {
  if (item.type === 'text')
    return (
      <Box marginY={1}>
        <Markdown text={item.text} />
      </Box>
    );
  if (item.type === 'change')
    return (
      <Box flexDirection="column" paddingX={1} marginY={1} {...surface.panel}>
        <Text bold>
          {clean(item.change.path)} <Text {...theme.ok}>+{item.change.added}</Text>{' '}
          <Text {...theme.err}>-{item.change.removed}</Text>
        </Text>
        <Diff diff={item.change.diff} max={20} />
      </Box>
    );
  if (item.type === 'picture') {
    const { state, step, steps, path, problem, by, note, sound, there } = item.picture;
    const [making, byLocal] =
      sound === undefined
        ? (['pic.making', 'pic.byLocal'] as const)
        : sound.kind === 'voice'
          ? (['snd.voice', 'snd.byVoice'] as const)
          : (['snd.song', 'snd.bySong'] as const);
    return (
      <Box marginTop={1}>
        {state === 'done' ? (
          <Text>
            {clean(path ?? '')}
            {'\n'}
            <Text {...theme.muted}>
              {note !== undefined ? `${clean(note)} ` : ''}
              {clean(by === undefined ? message(there === true ? 'share.by' : byLocal) : say('pic.by', { name: by }))}
            </Text>
          </Text>
        ) : state === 'failed' ? (
          <Text {...theme.err}>{clean(problem ?? '')}</Text>
        ) : (
          <Text {...theme.muted}>
            {message(state === 'making' ? making : 'chat.stopped')}
            {state === 'making' && step !== undefined ? ` ${step}/${steps}` : ''}
          </Text>
        )}
      </Box>
    );
  }
  if (item.type === 'offers')
    return (
      <Box flexDirection="column" marginTop={1}>
        <Text bold>{message('find.title')}:</Text>
        {item.offers.map((o) => (
          <Text key={o.input} wrap="truncate">
            <Text {...theme.accent}>/add {clean(o.input)}</Text>{' '}
            <Text {...theme.muted}>
              {o.stars !== undefined ? `${say('find.stars', { count: o.stars })}  ` : ''}
              {one(o.description, Math.max(20, width - o.input.length - 24))}
            </Text>
          </Text>
        ))}
      </Box>
    );
  const [mark, paint] =
    item.ok === undefined ? ['…', theme.live] : item.ok ? ['✓', theme.ok] : (['✗', theme.err] as const);
  return (
    <Box flexDirection="column">
      <Text wrap="truncate">
        <Text {...paint}>{mark}</Text> {item.name} <Text {...theme.muted}>{one(item.target, width)}</Text>
      </Text>
      {item.ok === false && item.output !== undefined && <Text {...theme.warn}> {one(item.output, width - 2)}</Text>}
      {item.name === 'bash' && item.ok === true && item.output !== undefined && item.output.trim() !== '' && (
        <Text {...theme.muted}>
          {clean(item.output)
            .trimEnd()
            .split('\n')
            .slice(-5)
            .map((l) => `  ${l.slice(0, width - 2)}`)
            .join('\n')}
        </Text>
      )}
    </Box>
  );
}

/** You are at the right, UAS is at the left. */
const Turn = memo(function Turn({ turn, width }: { turn: TurnView; width: number }) {
  const { problem } = turn;
  const read = Math.min(READ, width);
  return (
    <Box flexDirection="column" marginBottom={1} width={width}>
      <Box justifyContent="flex-end" marginBottom={turn.items[0]?.type === 'tool' ? 1 : 0}>
        <Box flexDirection="column" flexShrink={1} maxWidth={Math.floor(width * 0.75)} paddingX={2} {...surface.raised}>
          <Text>{clean(turn.text)}</Text>
          {turn.files.length > 0 && <Text {...theme.muted}>@ {turn.files.map(clean).join(', ')}</Text>}
        </Box>
      </Box>
      <Box flexDirection="column" width={read}>
        {turn.items.map((item, i) => (
          <Item key={i} item={item} width={read - 12} />
        ))}
        {problem !== undefined && (
          <Text {...theme.err}>
            {problem.text}
            {problem.action?.command !== undefined && ` ${problem.action.label}: ${problem.action.command}`}
            {problem.action?.route?.startsWith('https://') === true &&
              ` ${problem.action.label}: ${problem.action.route}`}
          </Text>
        )}
        {problem?.details !== undefined && <Text {...theme.muted}>{one(problem.details, read - 2)}</Text>}
        {(turn.state === 'stopped' || turn.state === 'undone') && (
          <Text {...theme.muted}>{message(turn.state === 'stopped' ? 'chat.stopped' : 'chat.undone')}</Text>
        )}
        {turn.speed !== undefined && <Text {...theme.muted}>{say('chat.speed', { n: speedText(turn.speed) })}</Text>}
      </Box>
    </Box>
  );
});

/** It takes the place of the input: nothing else can be done now. */
function Question({ card, max }: { card: ApprovalCard; max: number }) {
  const command = clean(card.target).split('\n');
  const target = one(card.target, 200);
  const what =
    card.kind === 'file'
      ? say('chat.askFile', { target })
      : card.kind === 'command'
        ? message('chat.askCommand')
        : card.kind === 'network'
          ? say('chat.askNetwork', { target })
          : card.action === 'gate'
            ? say('chat.askGate', { target })
            : say('chat.askOther', { target });
  const risk = card.risk === 'high' ? 'err' : card.risk === 'medium' ? 'warn' : 'ok';
  return (
    <Box flexDirection="column" flexShrink={0} {...surface.raised}>
      <Chip fill={risk}>
        {message(card.risk === 'high' ? 'chat.riskHigh' : card.risk === 'medium' ? 'chat.riskMedium' : 'chat.riskLow')}
      </Chip>
      <Box flexDirection="column" paddingX={2} paddingY={1}>
        <Text bold>{what}</Text>
        {card.kind === 'command' && (
          <Text {...theme.code}>
            {command.slice(0, max).join('\n')}
            {command.length > max && `\n… +${command.length - max}`}
          </Text>
        )}
        {card.change !== undefined && <Diff diff={card.change.diff} max={max} />}
        <Box marginTop={1} columnGap={3}>
          <Box columnGap={1}>
            <Chip fill="ok">y</Chip>
            <Text>{message('chat.allow')}</Text>
          </Box>
          <Box columnGap={1}>
            <Chip fill="err">n</Chip>
            <Text>{message('chat.deny')}</Text>
          </Box>
          {card.risk !== 'high' && card.action !== 'gate' && (
            <Box columnGap={1}>
              <Chip fill="accent">a</Chip>
              <Text>{message('chat.always')}</Text>
            </Box>
          )}
        </Box>
      </Box>
    </Box>
  );
}

function changedFiles(chat: ChatView): ReadonlyMap<string, { added: number; removed: number }> {
  const files = new Map<string, { added: number; removed: number }>();
  for (const turn of chat.turns)
    if (turn.state !== 'undone')
      for (const item of turn.items)
        if (item.type === 'change') {
          const old = files.get(item.change.path) ?? { added: 0, removed: 0 };
          files.set(item.change.path, {
            added: old.added + item.change.added,
            removed: old.removed + item.change.removed,
          });
        }
  return files;
}
const FOX_LOOK_MS = 2000;
/** The facts come first: the fox takes only the rows that they leave at the side. */
const sideRoom = (chat: ChatView, height: number): number => {
  const files = changedFiles(chat).size;
  const agents = chat.agents.length;
  return height - 16 - (files > 0 ? Math.min(files, SIDE_FILES) + 3 : 0) - (agents > 0 ? agents + 2 : 0);
};

/** What is true now: who answers, what it may do, how full it is, what it cost, and what it changed. */
function Side({ chat, height, mood }: { chat: ChatView; height: number; mood: Mood | undefined }) {
  const files = changedFiles(chat);
  const room = sideRoom(chat, height);
  const { name, maker } = modelParts(chat);
  const wide = SIDE - 4;
  return (
    <Box
      flexDirection="column"
      flexShrink={0}
      width={SIDE}
      paddingX={2}
      paddingY={1}
      rowGap={1}
      overflow="hidden"
      {...surface.panel}
    >
      <Box flexDirection="column" flexShrink={0}>
        <Text bold wrap="truncate">
          {name}
        </Text>
        {maker !== '' && (
          <Text {...theme.muted} wrap="truncate">
            {maker}
          </Text>
        )}
        {chat.effort !== undefined && (
          <Text {...theme.muted} wrap="truncate">
            {message('chat.effort')}: {clean(chat.effort)}
          </Text>
        )}
      </Box>
      <Box flexDirection="column" flexShrink={0}>
        <Meter pct={chat.contextPct} width={wide} />
        <Text {...theme.muted}>{say('chat.memory', { pct: chat.contextPct })}</Text>
        <Text {...theme.muted}>{say('chat.cost', { cost: money(chat.costUsd) })}</Text>
      </Box>
      <Box flexDirection="column" flexShrink={0}>
        <Text bold>{message(modeText(chat.mode).label)}</Text>
        <Text {...theme.muted}>{message(modeText(chat.mode).hint)}</Text>
      </Box>
      {files.size > 0 && (
        <Box flexDirection="column" flexShrink={0}>
          <Text bold>{message('chat.changed')}</Text>
          {[...files].slice(-SIDE_FILES).map(([path, n]) => (
            <Box key={path} columnGap={1}>
              <Box flexGrow={1} flexShrink={1}>
                <Text {...theme.muted} wrap="truncate-start">
                  {clean(path)}
                </Text>
              </Box>
              <Box flexShrink={0}>
                <Text>
                  <Text {...theme.ok}>+{n.added}</Text> <Text {...theme.err}>-{n.removed}</Text>
                </Text>
              </Box>
            </Box>
          ))}
          {files.size > SIDE_FILES && <Text {...theme.muted}>… +{files.size - SIDE_FILES}</Text>}
        </Box>
      )}
      {chat.agents.length > 0 && (
        <Box flexDirection="column" flexShrink={0}>
          <Text bold>{message('nav.agents')}</Text>
          {chat.agents.map((a) => (
            <Text key={a.id} wrap="truncate">
              <Text {...(a.state === 'failed' ? theme.err : a.state === 'waiting' ? theme.warn : theme.live)}>
                {MARK[a.state]}
              </Text>{' '}
              {roleName(a.role)}
            </Text>
          ))}
        </Box>
      )}
      {mood !== undefined && (
        <Box flexGrow={1} alignItems="flex-end" justifyContent="center">
          <Fox mood={mood} {...(room < FOX_ROWS || wide < FOX_WIDTH ? { only: 'head' } : {})} />
        </Box>
      )}
    </Box>
  );
}

export function App({ api, chat: first, cwd, branch, version, onCommand, onExit }: AppProps) {
  const app = useApp();
  const { columns, rows: height } = useWindowSize();
  const width = Math.max(30, columns);
  const [chat, setChat] = useState(first);
  const [editor, setEditor] = useState<Editor>(empty);
  const [menuAt, setMenuAt] = useState(0);
  const [closed, setClosed] = useState(false);
  const [picker, setPicker] = useState<Picker>();
  const [filter, setFilter] = useState('');
  const [searching, setSearching] = useState(false);
  const [note, setNote] = useState('');
  const [lost, setLost] = useState(false);
  const [help, setHelp] = useState(false);
  const [commands, setCommands] = useState<readonly SlashCommand[]>([]);
  const [files, setFiles] = useState<readonly string[]>([]);
  /** Typed during an answer: it goes out when the answer is done. */
  const [queued, setQueued] = useState('');
  const queuedFor = useRef(first.id);
  /** Rows that the user went back in the chat. */
  const [up, setUp] = useState(0);
  /** The first turn that is drawn. It follows the end of the chat, but not while the user reads older text. */
  const [from, setFrom] = useState(0);
  const drawn = useRef(from);
  const most = useRef(0);
  /** The first step that Enter takes. */
  const [stepAt, setStepAt] = useState(0);
  const quitAt = useRef(0);
  const typedAt = useRef(-Infinity);
  const answered = useRef({ by: '', at: -Infinity });
  const back = useRef(-1);
  const draft = useRef('');
  const live = useRef(chat);
  live.current = chat;
  // Keys can come faster than the screen redraws: always work on the newest text.
  const box = useRef(editor);
  const write = useCallback((e: Editor): void => {
    box.current = e;
    setEditor(e);
    setMenuAt(0);
    setClosed(false);
  }, []);

  const fail = useCallback((e: unknown): void => {
    setNote(e instanceof ServiceCallError && e.status < 500 ? e.message : explain(e, 'chat').text);
  }, []);
  const act = useCallback((work: () => Promise<void>): void => void work().catch(fail), [fail]);

  const { id } = chat;
  useEffect(() => {
    const stop = new AbortController();
    void api.follow(
      id,
      (event) => {
        if (event.type === 'limit') setNote(limitLine(event.limit));
        setChat((c) => applyEvent(c, event) ?? c);
      },
      setLost,
      stop.signal
    );
    return () => stop.abort();
  }, [api, id]);
  useEffect(() => act(async () => setCommands(await api.commands(cwd))), [api, cwd, act]);
  const [fox, setFox] = useState(false);
  // The desktop app has the same switch, so this follows it. It is only a picture: without it, the chat goes on.
  useEffect(() => {
    const look = (): void => void api.fox().then(setFox, () => undefined);
    look();
    const timer = setInterval(look, FOX_LOOK_MS);
    return () => clearInterval(timer);
  }, [api]);
  const feels = useMood(chat, editor);
  const mood = fox ? feels : undefined;

  const fresh = chat.turns.length === 0 && chat.approvals.length === 0;
  const { write: tell } = useStdout();
  // What you read stays in place when more text comes under it.
  const onSize = useCallback((max: number, grown: number): void => {
    most.current = max;
    // Older turns came in above: that moves nothing under them.
    const below = drawn.current === start.current ? grown : 0;
    drawn.current = start.current;
    setUp((u) => (u === 0 ? 0 : Math.max(0, Math.min(max, u + below))));
  }, []);
  const end = Math.max(0, chat.turns.length - TURNS);
  const oldest = up === 0 ? end : Math.min(from, end);
  const start = useRef(oldest);
  start.current = oldest;
  useEffect(() => setUp(0), [id]);
  const scroll = (by: number): void => {
    if (by > 0) setFrom(up + by >= most.current ? Math.max(0, oldest - TURNS) : oldest);
    setUp((u) => Math.max(0, Math.min(most.current, u + by)));
  };

  const running = chat.turns.find((t) => t.state === 'running');
  const card = chat.approvals[0];
  const history = useMemo(() => chat.turns.map((t) => t.text).reverse(), [chat.turns]);
  const hits = searching ? history.filter((h) => h.toLowerCase().includes(editor.text.toLowerCase())) : [];

  const found = closed || searching ? undefined : menuFor(editor);
  const wantFiles = found?.kind === '@' ? found.query : undefined;
  useEffect(() => {
    if (wantFiles === undefined) return setFiles([]);
    let active = true;
    const timer = setTimeout(
      () =>
        act(async () => {
          const list = await api.files(cwd, wantFiles);
          if (active) setFiles(list);
        }),
      80
    );
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [api, cwd, wantFiles, act]);
  const menu =
    found?.kind === '/'
      ? rank(commands, found.query, (c) => c.name).map((c) => ({
          label: `/${c.name}`,
          hint: c.kind === 'builtin' ? message(c.description) : one(c.description, width - c.name.length - 8),
        }))
      : found?.kind === '@'
        ? files.map((f) => ({ label: `@${f}`, hint: undefined }))
        : [];

  const pick = (title: string, list: readonly Row[]): void => {
    setFilter('');
    setMenuAt(0);
    setPicker({ title, rows: list });
  };
  const confirm = (question: string, run: () => Promise<void>): void =>
    pick(question, [
      { label: message('store.cancel'), run: () => undefined },
      { label: message('chat.yes'), run },
    ]);
  const open = (next: ChatSummary): Promise<void> => api.get(next.id).then(setChat);

  const steps: readonly Row[] = [
    ...STARTERS.map((key) => ({
      label: message(key),
      // Into the box, not sent: you can still say which bug.
      run: () => write(at(`${message(key)} `)),
    })),
    { label: message('chat.cmd.resume'), run: () => builtin.resume('') },
  ];

  const setMode = async (mode: string): Promise<void> => {
    try {
      await api.patch(id, { mode });
    } catch (e) {
      if (mode !== 'full-auto' || !(e instanceof ServiceCallError) || e.code !== 'mode') throw e;
      return confirm(`${e.message} ${message('chat.worktree')}?`, async () => {
        await api.patch(id, { mode, worktree: true });
        setNote(`${message('chat.fullAuto')} ${message('chat.fullAutoYours')}`);
      });
    }
    setNote(
      mode === 'full-auto'
        ? `${message('chat.fullAuto')} ${message('chat.fullAutoYours')}`
        : `${say('chat.modeNow', { mode: message(modeText(mode).label) })} ${message(modeText(mode).hint)}`
    );
  };
  const setModel = async (model: ModelRow | string): Promise<void> => {
    const name = typeof model === 'string' ? model : model.id;
    await api.patch(id, { model: name });
    const facts = typeof model === 'string' ? [] : modelFacts(model);
    setNote([say('chat.modelNow', { model: name }), ...facts].join('  '));
  };

  const builtin: Record<BuiltinName, (args: string) => void | Promise<void>> = {
    model: async (args) => {
      if (args !== '') return setModel(args);
      const models = await api.models();
      pick(
        message('setup.model'),
        models.map((m) => ({ label: m.id, hint: [m.provider, ...modelFacts(m)].join(' · '), run: () => setModel(m) }))
      );
    },
    mode: (args) =>
      args !== ''
        ? setMode(args)
        : pick(
            message('setup.approvals'),
            MODES.map((m) => ({
              label: message(modeText(m).label),
              hint: message(modeText(m).hint),
              run: () => setMode(m),
            }))
          ),
    new: async () => {
      await open(
        await api.create({ cwd, mode: chat.mode, ...(chat.model !== undefined ? { model: chat.model } : {}) })
      );
      setNote('');
    },
    resume: async () => {
      const chats = (await api.list(cwd)).filter((c) => c.id !== id && c.title !== '');
      if (chats.length === 0) return setNote(message('chat.none'));
      pick(
        message('chat.pick'),
        chats.map((c) => ({
          label: one(c.title, 60),
          hint: new Date(c.updatedAt).toLocaleString(),
          run: () => open(c),
        }))
      );
    },
    compact: async () => {
      setNote(message('chat.compacting'));
      await api.compact(id);
      setNote(message('chat.compacted'));
    },
    undo: async () => {
      const last = [...chat.turns]
        .reverse()
        .find((t) => t.state !== 'undone' && t.items.some((i) => i.type === 'change'));
      if (last === undefined) return setNote(message('chat.undoNone'));
      const run = async (sure: boolean): Promise<void> =>
        setNote(say('chat.undoDone', { files: (await api.undo(id, last.id, sure)).join(', ') }));
      await run(false).catch((e: unknown) => {
        if (!(e instanceof ServiceCallError) || e.code !== 'changed') throw e;
        confirm(e.message, () => run(true));
      });
    },
    cost: () =>
      setNote(`${say('chat.cost', { cost: money(chat.costUsd) })} ${say('chat.memory', { pct: chat.contextPct })}`),
    agents: (args) => {
      if (args !== '')
        return pick(
          message('agents.run'),
          PRESETS.map(([preset, label]) => ({
            label: message(label),
            run: async () => {
              await api.agents(id, { task: args, preset });
              setNote('');
            },
          }))
        );
      const { parent } = chat;
      const back =
        parent === undefined ? [] : [{ label: message('agents.back'), run: () => api.get(parent).then(setChat) }];
      if (chat.agents.length + back.length === 0) return setNote(`${message('agents.none')} /agents <task>`);
      pick(message('nav.agents'), [
        ...back,
        ...chat.agents.map((a) => ({
          label: `${MARK[a.state]} ${roleName(a.role)}`,
          hint: [a.model, money(a.costUsd), a.files > 0 ? message('agents.merge') : ''].filter(Boolean).join(' · '),
          run: () => showAgent(a),
        })),
      ]);
    },
    add: (args) => command(['add', ...(args === '' ? ['superpowers'] : args.split(/\s+/))]),
    skills: () => {
      const skills = commands.filter((c) => c.kind === 'skill');
      if (skills.length === 0) return setNote(`${message('store.empty')} /add superpowers`);
      pick(
        message('chat.cmd.skills'),
        skills.map((s) => ({
          label: `/${s.name}`,
          hint: one(s.description, width - s.name.length - 8),
          run: () => write(at(`/${s.name} `)),
        }))
      );
    },
    help: () => setHelp(true),
    settings: () => command(['serve', '--background']),
    fox: async () => setFox(await api.fox(!fox)),
  };

  /** Its changes and the question, or its chat. */
  const showAgent = async (a: AgentRow): Promise<void> => {
    const openIt = { label: message('agents.open'), run: () => api.get(a.id).then(setChat) };
    if (a.files === 0) return openIt.run();
    const changes = await api.changes(a.id);
    const files = changes.map((c) => `${clean(c.path)} +${c.added} -${c.removed}`).join('\n');
    pick(`${say('agents.mergeAsk', { count: changes.length })}\n${files}`, [
      openIt,
      {
        label: message('agents.merge'),
        run: async () => {
          await api.merge(a.id);
          setNote(message('agents.merged'));
        },
      },
    ]);
  };

  const send = (text: string, sure = false): void => {
    setNote('');
    setHelp(false);
    setUp(0);
    back.current = -1;
    const slash = /^\/([\w-]+)(?:\s+([\s\S]*))?$/.exec(text.trim());
    if (slash !== null && Object.hasOwn(builtin, slash[1]!)) {
      write(empty);
      return act(async () => builtin[slash[1] as BuiltinName]((slash[2] ?? '').trim()));
    }
    if (text.trim() === '') return;
    write(empty);
    queuedFor.current = id;
    if (live.current.turns.some((t) => t.state === 'running'))
      return setQueued((q) => (q === '' ? text : `${q}\n${text}`));
    act(() =>
      api.send(id, text, sure).catch((e: unknown) => {
        // Nothing is lost: the text comes back into the box.
        if (box.current.text === '') write(at(text));
        if (!(e instanceof ServiceCallError) || e.code !== 'big') throw e;
        confirm(e.message, async () => send(text, true));
      })
    );
  };

  const free = running === undefined;
  useEffect(() => {
    if (queued === '') return;
    if (queuedFor.current !== id) {
      // It is for the chat you left: it comes back into the box, and does not go to this chat by itself.
      setQueued('');
      return write(at(box.current.text === '' ? queued : `${queued}\n${box.current.text}`));
    }
    if (!free) return;
    setQueued('');
    send(queued);
  });

  const command = (argv: readonly string[]): void => {
    onExit(live.current); // to come back to this chat, not to the first one
    onCommand(argv);
  };
  const leave = (): void => {
    onExit(live.current);
    app.exit();
  };
  const recall = (step: 1 | -1): void => {
    const next = back.current + step;
    if (next < -1 || next >= history.length) return;
    if (back.current === -1) draft.current = box.current.text;
    back.current = next;
    write(at(next === -1 ? draft.current : history[next]!));
  };

  usePaste((text) => {
    if (picker === undefined && card === undefined) write(insert(box.current, text));
  });
  useInput((input, key) => {
    const mouse = /^\[<(\d+);/.exec(input);
    if (mouse !== null) {
      if (mouse[1] === '64') scroll(WHEEL);
      if (mouse[1] === '65') scroll(-WHEEL);
      return;
    }
    if (key.pageUp || key.pageDown) return scroll((key.pageUp ? 1 : -1) * Math.max(1, height - 10));
    if (key.ctrl && input === 'c') {
      if (picker !== undefined) return setPicker(undefined);
      if (Date.now() - quitAt.current < QUIT_MS) return leave();
      quitAt.current = Date.now();
      write(empty);
      setSearching(false);
      return setNote(message('chat.key.quit'));
    }
    if (picker !== undefined) {
      const list = rank(picker.rows, filter, (r) => r.label);
      if (key.escape) return setPicker(undefined);
      if (key.return) {
        const row = list[menuAt];
        if (row === undefined) return;
        setPicker(undefined);
        return act(async () => row.run());
      }
      if (key.upArrow || key.downArrow)
        return setMenuAt((i) => (list.length === 0 ? 0 : (i + (key.upArrow ? -1 : 1) + list.length) % list.length));
      setMenuAt(0);
      if (key.backspace || key.delete) return setFilter((f) => f.slice(0, -1));
      if (!key.ctrl && !key.meta && input !== '') setFilter((f) => f + input);
      return;
    }
    if (card !== undefined) {
      const answer = (
        { y: 'approve', n: 'deny', ...(card.risk !== 'high' && card.action !== 'gate' ? { a: 'always' } : {}) } as const
      )[input.toLowerCase() as 'y'];
      if (key.escape) return act(() => api.stop(id));
      // The question came while you typed a message: its letters are no answer.
      if (!key.ctrl && !key.meta && input !== '' && performance.now() - typedAt.current < TYPING_MS) {
        typedAt.current = performance.now();
        return key.return ? undefined : write(insert(box.current, input));
      }
      // The next question comes at once: a held key is no answer to it.
      const { by, at: last } = answered.current;
      const held = by === answer && performance.now() - last < TYPING_MS;
      if (answer === undefined) return;
      answered.current = { by: answer, at: performance.now() };
      if (!held) act(() => api.answer(id, card.id, answer));
      return;
    }
    if (searching) {
      if (key.escape) {
        setSearching(false);
        return write(empty);
      }
      if (key.return) {
        const hit = hits[menuAt];
        setSearching(false);
        return write(hit === undefined ? empty : at(hit));
      }
      if (key.upArrow || key.downArrow)
        return setMenuAt((i) => Math.max(0, Math.min(hits.length - 1, i + (key.upArrow ? -1 : 1))));
    } else if (key.escape) {
      if (help) return setHelp(false);
      if (menu.length > 0) return setClosed(true);
      if (running === undefined) return;
      // Stop means stop: what waited comes back into the box.
      if (queued !== '') write(at(queued));
      setQueued('');
      return act(() => api.stop(id));
    }
    if (key.ctrl && input === 'r') {
      setSearching(true);
      return write(empty);
    }
    if (key.tab && key.shift) {
      const here = MODES.indexOf(live.current.mode as Mode);
      // Full auto is a choice of its own (`/mode`), not one key press away.
      return act(() => setMode(MODES[(here + 1) % (MODES.length - 1)]!));
    }
    if (menu.length > 0 && found !== undefined) {
      if (key.upArrow || key.downArrow)
        return setMenuAt((i) => (i + (key.upArrow ? -1 : 1) + menu.length) % menu.length);
      const choice = menu[menuAt];
      const whole = found.kind === '/' && choice?.label === box.current.text;
      if (choice !== undefined && (key.tab || (key.return && !whole))) {
        const next = complete(box.current, found.from, choice.label);
        write(next);
        // Enter on a command that needs nothing more starts it.
        const chosen = commands.find((c) => `/${c.name}` === choice.label);
        if (key.return && found.kind === '/' && chosen?.kind === 'builtin') send(choice.label);
        return;
      }
    }
    if (fresh && box.current.text === '' && !searching && !help) {
      if (key.upArrow || key.downArrow)
        return setStepAt((i) => (i + (key.upArrow ? -1 : 1) + steps.length) % steps.length);
      if (key.return) return act(async () => steps[stepAt]!.run());
    }
    if (input === '\n' || (key.return && (key.shift || key.meta))) return write(insert(box.current, '\n'));
    if (key.return) {
      if (box.current.text.endsWith('\\')) return write(at(`${box.current.text.slice(0, -1)}\n`));
      return send(box.current.text);
    }
    if (key.ctrl && input === 'y') {
      const last = chat.turns.flatMap((t) => t.items.flatMap((i) => (i.type === 'text' ? [i.text] : []))).at(-1);
      if (last === undefined) return;
      tell(`\u001b]52;c;${Buffer.from(last).toString('base64')}\u0007`);
      return setNote(`${message('chat.copy')} ✓`);
    }
    if (input === '?' && box.current.text === '') return setHelp((h) => !h);
    const move: Edit | undefined = key.leftArrow
      ? key.meta || key.ctrl
        ? 'wordLeft'
        : 'left'
      : key.rightArrow
        ? key.meta || key.ctrl
          ? 'wordRight'
          : 'right'
        : key.upArrow
          ? 'up'
          : key.downArrow
            ? 'down'
            : key.home
              ? 'home'
              : key.end
                ? 'end'
                : key.backspace || key.delete
                  ? key.meta
                    ? 'deleteWord'
                    : 'backspace'
                  : key.ctrl
                    ? (
                        {
                          a: 'home',
                          e: 'end',
                          w: 'deleteWord',
                          u: 'deleteToStart',
                          k: 'deleteToEnd',
                          d: 'delete',
                        } as const
                      )[input as 'a']
                    : undefined;
    if (move !== undefined) {
      const next = edit(box.current, move);
      if (next !== undefined) return write(next);
      return recall(move === 'up' ? 1 : -1);
    }
    if (!key.ctrl && !key.meta && input !== '') {
      typedAt.current = performance.now();
      write(insert(box.current, input));
    }
  });

  const before = editor.text.slice(0, editor.cursor);
  const under = [...editor.text.slice(editor.cursor)][0] ?? ' ';
  const after = editor.text.slice(
    editor.cursor + (under === ' ' && editor.cursor >= editor.text.length ? 0 : under.length)
  );
  const side = !fresh && width >= SIDE_FROM;
  const main = side ? width - SIDE : width;
  const text = main - 4;
  const listRows = Math.max(3, Math.min(PICK_ROWS, height - 12));
  // Without colors the picture is only a shape, so the small face shows.
  const drawnFox = colored && (side ? sideRoom(chat, height - 1) >= HEAD_ROWS : fresh && welcomeFox(text, height - 7));
  const picture = drawnFox ? mood : undefined;
  const mode = modeText(chat.mode);
  const place = home(cwd) + (branch !== undefined ? ` (${branch})` : '');
  const { name } = modelParts(chat);

  /** Over the chat, on top of the input: nothing moves when it opens. */
  const menuBox =
    picker !== undefined ? (
      <>
        <Box paddingX={1}>
          <Text bold>
            {clean(picker.title)} <Text {...theme.accent}>{filter}</Text>
          </Text>
        </Box>
        <List rows={rank(picker.rows, filter, (r) => r.label)} index={menuAt} max={listRows} />
      </>
    ) : searching ? (
      <List rows={hits.map((h) => ({ label: one(h, text - 6) }))} index={menuAt} max={listRows} />
    ) : menu.length > 0 ? (
      <List rows={menu} index={menuAt} max={listRows} />
    ) : help ? (
      <Help />
    ) : undefined;

  return (
    <Screen width={width} height={height}>
      <Box flexShrink={0} paddingX={2} columnGap={2} justifyContent="space-between" {...surface.panel}>
        <Text bold wrap="truncate">
          {chat.title === '' ? message('chat.new') : clean(chat.title)}
        </Text>
        <Text {...theme.muted} wrap="truncate-start">
          {place}
        </Text>
      </Box>
      <Box flexGrow={1} flexBasis={0}>
        <Box flexDirection="column" width={main} paddingX={2}>
          <Box flexDirection="column" flexGrow={1} flexBasis={0} overflow="hidden">
            {fresh ? (
              menuBox === undefined && (
                <Welcome width={text} height={height - 7} version={version} mood={picture}>
                  <List rows={steps} index={editor.text === '' ? stepAt : -1} max={steps.length} />
                </Welcome>
              )
            ) : (
              <Scroll key={id} up={up} onSize={onSize}>
                <Box height={1} />
                {chat.turns.slice(oldest).map((turn) => (
                  <Turn key={turn.id} turn={turn} width={text} />
                ))}
              </Scroll>
            )}
            {menuBox !== undefined && (
              <Box
                position="absolute"
                bottom={0}
                left={0}
                width={text}
                flexDirection="column"
                paddingY={1}
                {...surface.panel}
              >
                {menuBox}
              </Box>
            )}
          </Box>
          <Box flexDirection="column" flexShrink={0} minHeight={1}>
            {running !== undefined && card === undefined && (
              <Spinner key={running.id}>
                {running.thinking !== undefined
                  ? one(running.thinking.slice(-300), text - 12)
                  : message('chat.working')}
              </Spinner>
            )}
            {lost && (
              <Text {...theme.err}>
                {message('msg.stopped')} {message('msg.start')}…
              </Text>
            )}
            {!side &&
              chat.agents.some((a) => a.state === 'working' || a.state === 'waiting' || a.state === 'queued') && (
                <Text wrap="truncate">
                  {message('nav.agents')}{' '}
                  <Text {...theme.muted}>
                    {chat.agents.map((a) => `${MARK[a.state]} ${roleName(a.role)}`).join('  ')}
                  </Text>
                </Text>
              )}
            {queued !== '' && (
              <Text {...theme.muted} wrap="truncate">
                {one(queued, text - 40)} {message('chat.queued')}
              </Text>
            )}
            {note !== '' && <Text {...theme.warn}>{clean(note)}</Text>}
          </Box>
          {card !== undefined ? (
            <Question card={card} max={Math.max(2, Math.min(14, height - 12))} />
          ) : (
            <Box flexShrink={0} paddingX={2} paddingY={1} {...surface.raised}>
              {editor.text === '' ? (
                <Text wrap="truncate">
                  <Text inverse> </Text>
                  <Text {...theme.muted}>{message(searching ? 'chat.key.search' : 'chat.placeholder')}</Text>
                </Text>
              ) : (
                <Text>
                  {before}
                  <Text inverse>{under === '\n' ? ' ' : under}</Text>
                  {under === '\n' ? `\n${after}` : after}
                </Text>
              )}
            </Box>
          )}
          <Box flexShrink={0} columnGap={3} justifyContent="space-between">
            <Box columnGap={2} flexShrink={0}>
              <Chip fill={chat.mode === 'full-auto' ? 'err' : 'accent'}>{message(mode.label)}</Chip>
              {mood !== undefined && !drawnFox && <FoxFace mood={mood} />}
              {(side || fresh || main >= 75) && <Key name="Shift+Tab">{message('chat.key.mode')}</Key>}
              {(side || fresh) && main >= 80 && <Key name="?">{message('chat.cmd.help')}</Key>}
            </Box>
            {up > 0 ? (
              <Key name="PgDn">↓</Key>
            ) : (
              !side && (
                <Text {...theme.muted} wrap="truncate">
                  {name}
                  {!fresh && `  ${money(chat.costUsd)}  ${say('chat.memory', { pct: chat.contextPct })}`}
                </Text>
              )
            )}
          </Box>
        </Box>
        {side && <Side chat={chat} height={height - 1} mood={picture} />}
      </Box>
    </Screen>
  );
}

const STEPS_WIDTH = 38;
const welcomeFox = (width: number, height: number): boolean =>
  width >= FOX_WIDTH + STEPS_WIDTH + 6 && height >= FOX_ROWS;

/** A new chat: the logo, and the first steps. A small window has only the steps. */
function Welcome({
  width,
  height,
  version,
  mood,
  children,
}: {
  width: number;
  height: number;
  version: string | undefined;
  mood: Mood | undefined;
  children: ReactNode;
}) {
  return (
    <Box flexGrow={1} alignItems="center" justifyContent="center" columnGap={6}>
      {mood !== undefined && <Fox mood={mood} />}
      <Box flexDirection="column" width={Math.min(width, STEPS_WIDTH)} flexShrink={0}>
        {height >= 15 && width >= WORDMARK_WIDTH && (
          <Box flexDirection="column" marginBottom={2}>
            <Wordmark />
            <Text {...theme.muted}>{version}</Text>
          </Box>
        )}
        {children}
      </Box>
    </Box>
  );
}

/** A model file on this computer has a folder before its name, not a maker. */
function modelParts(chat: ChatView): { readonly name: string; readonly maker: string } {
  const model = clean(chat.model ?? message('msg.provider'));
  const cut = model.lastIndexOf('/');
  const maker = model.slice(0, Math.max(0, cut));
  return { name: model.slice(cut + 1), maker: maker.startsWith('/') ? '' : maker };
}

const modelFacts = (m: ModelRow): string[] => [
  ...(m.price !== undefined ? [`$${m.price.in} / $${m.price.out} (1M)`] : []),
  ...(m.context !== undefined ? [`${Math.round(m.context / 1000)}k`] : []),
];

function Help() {
  const keys: readonly (readonly [string, string])[] = [
    ['Enter', 'chat.key.send'],
    ['Ctrl+J', 'chat.key.newline'],
    ['↑', 'chat.key.history'],
    ['Ctrl+R', 'chat.key.search'],
    ['Tab', 'chat.key.complete'],
    ['Shift+Tab', 'chat.key.mode'],
    ['Esc', 'chat.key.stop'],
    ['Ctrl+Y', 'chat.copy'],
    ['PgUp PgDn', 'chat.key.history'],
    ['Ctrl+C', 'chat.key.quit'],
  ];
  return (
    <Box flexWrap="wrap" paddingX={1}>
      {keys.map(([key, text]) => (
        <Box key={key} width="50%">
          <Text wrap="truncate">
            <Text>{key.padEnd(11)}</Text>
            <Text {...theme.muted}>{message(text)}</Text>
          </Text>
        </Box>
      ))}
    </Box>
  );
}
