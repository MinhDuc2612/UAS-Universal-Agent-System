import type { StickToBottomContext } from 'use-stick-to-bottom';
import { Conversation, ConversationContent } from '@/components/ai-elements/conversation';
import { Task, TaskTrigger, TaskContent, TaskItem, TaskItemFile } from '@/components/ai-elements/task';
import { Tool, ToolHeader, ToolContent } from '@/components/ai-elements/tool';
import {
  Confirmation,
  ConfirmationTitle,
  ConfirmationRequest,
  ConfirmationActions,
  ConfirmationAction,
} from '@/components/ai-elements/confirmation';
import { Queue, QueueSection, QueueItem } from '@/components/ai-elements/queue';
import { Reasoning } from '@/components/ai-elements/reasoning';
import { CodeBlock } from '@/components/ai-elements/code-block';
import { Terminal } from '@/components/ai-elements/terminal';
import { toolState, type ToolItem } from '@/components/ai-elements/types';
import RunCheck from '@/components/RunCheck';
import { Badge } from '@/components/ui/badge';
import { Popover, PopoverTrigger, PopoverContent } from '@/components/ui/popover';
import { Bug, FolderSearch, ListChecks, Package } from 'lucide-react';
import { createPortal } from 'react-dom';
import type { ModelInfo } from '../api/types';
import { Dialog, DialogContent, DialogTitle } from '@/components/ui/dialog';
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  type AgentRow,
  type LimitRow,
  applyEvent,
  isMakeTool,
  type ApprovalCard,
  type ChatItem,
  type ChatSummary,
  type ChatView as Chat,
  type FileChange,
  type SlashCommand,
  speedText,
  type TurnView,
} from '../../../src/control/chat/contract';
import { modeText } from '../../../src/control/modes';
import { api, ApiError, type PictureRequest } from '../api/client';
import { AgentBoard, limitLine, MergeCard, Offers, RunAgents } from '../components/Agents';
import { Tip } from '../components/Tip';
import { Composer, unsent } from '../components/Composer';
import { ChatFox, saveFox, useFox } from '../components/Fox';
import { lockedProps } from '../components/gate';
import { Markdown } from '../components/Markdown';
import { Picture, type PictureActions } from '../components/Picture';
import { Sound } from '../components/Sound';
import type { ConnectionState } from '../hooks/useConnection';
import { useI18n } from '../i18n';
import { explain } from '../i18n/explain';
import { composing } from '../lib/utils';

export type AppCommand = 'models' | 'add' | 'skills' | 'help' | 'settings';
interface Props {
  connection: ConnectionState;
  /** The chat to show, from the command bar, a link, or the notch. */
  openId?: string | undefined;
  onOpen: (id: string | undefined) => void;
  /** `/add x`, `/settings`: other pages of the app. */
  onCommand: (name: AppCommand, args: string) => void;
  /** A company user has no chats here. */
  onForbidden: () => void;
  onRecent?: (list: readonly ChatSummary[]) => void;
  listOpen?: boolean;
  onList?: (open: boolean) => void;
  newChat?: boolean;
  onNewChat?: (create: boolean) => void;
}
interface Ask {
  question: string;
  yes: () => Promise<void>;
}
export const money = (usd: number): string => (usd === 0 ? '$0' : usd < 0.01 ? '<$0.01' : `$${usd.toFixed(2)}`);
const folder = (cwd: string): string => cwd.split(/[/\\]/).filter(Boolean).at(-1) ?? cwd;

/** A diff, line by line. The sign stays, so color is not the only difference. */
function Diff({ change }: { change: FileChange }) {
  return (
    <pre className="diff" dir="ltr" tabIndex={0}>
      {change.diff.split('\n').map((l, i) => (
        <span key={i} className={l.startsWith('+') ? 'add' : l.startsWith('-') ? 'del' : undefined}>
          {l}
          {'\n'}
        </span>
      ))}
    </pre>
  );
}

function isLookup(item: ChatItem): item is ToolItem {
  return item.type === 'tool' && ['read', 'search', 'grep'].includes(item.name);
}
/** The picture says more than the row of its tool. A call without a picture was refused, so it stays. */
const isPictureCall = (item: ChatItem, next?: ChatItem): boolean =>
  item.type === 'tool' && isMakeTool(item.name) && (item.ok === undefined || next?.type === 'picture');
function Lookups({ steps }: { steps: ToolItem[] }) {
  const { t, locale } = useI18n();
  const read = steps.filter((s) => s.name === 'read').length;
  const searches = steps.length - read;
  const files = read === 1 ? t('chat.readOne') : t('chat.readMany', { count: read });
  const search = searches === 1 ? t('chat.searchOne') : t('chat.searchMany', { count: searches });
  const title = read && searches ? files + ', ' + search.toLocaleLowerCase(locale) : read ? files : search;
  return (
    <Task>
      <TaskTrigger title={title} />
      <TaskContent>
        {steps.map((step) => (
          <TaskItem key={step.id}>
            <RunCheck status={toolState(step)} />
            <details className="min-w-0 flex-1">
              <summary className="cursor-pointer">
                {step.name}{' '}
                <TaskItemFile className="inline" dir="ltr">
                  {step.target}
                </TaskItemFile>
              </summary>
              {step.output && <CodeBlock code={step.output} dir="ltr" tabIndex={0} aria-label={t('chat.output')} />}
            </details>
          </TaskItem>
        ))}
      </TaskContent>
    </Task>
  );
}
function Item({
  item,
  onUndo,
  kept,
  onKeep,
  onLook,
  pictures,
}: {
  item: ChatItem;
  onUndo?: (() => void) | undefined;
  kept: boolean;
  onKeep: () => void;
  onLook: (input: string) => void;
  pictures: PictureActions;
}) {
  const { t } = useI18n();
  if (item.type === 'text') return <Markdown text={item.text} />;
  if (item.type === 'change')
    return (
      <Tool key={String(kept)} state="done" defaultOpen={!kept}>
        <ToolHeader>
          <RunCheck status="done" />
          <span className="mono">{item.change.path}</span> <span className="ok">+{item.change.added}</span>{' '}
          <span className="err">-{item.change.removed}</span>
        </ToolHeader>
        <ToolContent>
          <Diff change={item.change} />
          {onUndo !== undefined && !kept && (
            <div className="row-actions">
              <button className="row-btn" onClick={onKeep} aria-label={`${t('chat.keep')}: ${item.change.path}`}>
                {t('chat.keep')}
              </button>
              <button className="row-btn" onClick={onUndo} aria-label={`${t('chat.undo')}: ${item.change.path}`}>
                {t('chat.undo')}
              </button>
            </div>
          )}
        </ToolContent>
      </Tool>
    );
  if (item.type === 'picture')
    return item.picture.sound === undefined ? (
      <Picture picture={item.picture} actions={pictures} />
    ) : (
      <Sound sound={item.picture} actions={pictures} />
    );
  if (item.type === 'offers') return <Offers offers={item.offers} onLook={onLook} />;
  const command = item.name === 'bash';
  const state = toolState(item);
  return (
    <Tool state={state} defaultOpen={command}>
      <ToolHeader>
        <RunCheck status={state} />
        {item.name}{' '}
        <span className="min-w-0 break-all font-mono" dir="ltr">
          {item.target}
        </span>
      </ToolHeader>
      <ToolContent dir="ltr" tabIndex={0} aria-label={t('chat.output')}>
        {command ? (
          <Terminal output={item.output ?? ''} isStreaming={state === 'running'} />
        ) : (
          item.output && <CodeBlock code={item.output} />
        )}
      </ToolContent>
    </Tool>
  );
}

const Turn = memo(function Turn({
  turn,
  onUndo,
  onBranch,
  onRoute,
  onLook,
  onAgent,
  pictures,
}: {
  turn: TurnView;
  pictures: PictureActions;
  onUndo: (turn: TurnView) => void;
  onBranch: (turn: TurnView) => void;
  onRoute: (route: string) => void;
  onLook: (input: string) => void;
  /** Open the chat of an agent. */
  onAgent: (id: string) => void;
}) {
  const { t } = useI18n();
  const [kept, setKept] = useState(false);
  const { problem } = turn;
  const steps = turn.items.filter(isLookup);
  return (
    <article
      className={`chat-turn${turn.state === 'undone' ? ' undone' : ''}${turn.agent !== undefined ? ' from-agent' : ''}`}
    >
      <div className="chat-user" dir="auto">
        {turn.text}
        {turn.files.length > 0 && <span className="sub">@ {turn.files.join(', ')}</span>}
      </div>
      <div className="chat-answer">
        <Reasoning thinking={turn.state === 'running' ? turn.thinking : undefined} />
        {turn.items.map((item, i) =>
          isLookup(item) ? (
            item === steps[0] ? (
              <Lookups key={item.id} steps={steps} />
            ) : null
          ) : isPictureCall(item, turn.items[i + 1]) ? null : (
            <Item
              key={i}
              item={item}
              kept={kept}
              onKeep={() => setKept(true)}
              onLook={onLook}
              pictures={pictures}
              onUndo={
                turn.state === 'done' || turn.state === 'stopped' || turn.state === 'failed'
                  ? () => onUndo(turn)
                  : undefined
              }
            />
          )
        )}

        {problem !== undefined && (
          <div role="alert" className="err">
            {problem.text}{' '}
            {problem.action?.route?.startsWith('https://') === true ? (
              <a href={problem.action.route} target="_blank" rel="noreferrer">
                {problem.action.label}
              </a>
            ) : (
              problem.action?.route?.startsWith('/') === true && (
                <button className="link-btn acc" onClick={() => onRoute(problem.action!.route!)}>
                  {problem.action.label}
                </button>
              )
            )}
            {problem.details !== undefined && (
              <details>
                <summary>{t('setup.details')}</summary>
                <span className="mono small">{problem.details}</span>
              </details>
            )}
          </div>
        )}
        {turn.state === 'stopped' && <p className="warn">{t('chat.stopped')}</p>}
        {turn.state === 'undone' && <p className="dim">{t('chat.undone')}</p>}
        {turn.state !== 'running' && (
          <div className="chat-turn-tools">
            {turn.agent !== undefined && (
              <button className="link-btn acc" onClick={() => onAgent(turn.agent!)}>
                {t('agents.open')}
              </button>
            )}
            <button className="link-btn" onClick={() => onBranch(turn)}>
              {t('chat.branch')}
            </button>
            {turn.speed !== undefined && (
              <span className="chat-speed" title={t('chat.speedHint')}>
                {t('chat.speed', { n: speedText(turn.speed) })}
              </span>
            )}
          </div>
        )}
      </div>
    </article>
  );
});

/** The next question comes at the same place: the second click of a double-click is no answer to it. */
const DOUBLE_CLICK_MS = 600;
let answeredAt = -Infinity;

/** What, why and risk, in plain words, with two or three answers. */
export function Question({
  card,
  onAnswer,
  disabled = false,
}: {
  card: ApprovalCard;
  disabled?: boolean;
  onAnswer: (decision: 'approve' | 'always' | 'deny') => void;
}) {
  const { t } = useI18n();
  const { target } = card;
  const [early, setEarly] = useState(() => performance.now() - answeredAt < DOUBLE_CLICK_MS);
  useEffect(() => {
    if (!early) return;
    const timer = setTimeout(() => setEarly(false), DOUBLE_CLICK_MS);
    return () => clearTimeout(timer);
  }, [early]);
  const answer = (decision: 'approve' | 'always' | 'deny'): void => {
    // A question that was there already moves up to the same place.
    if (performance.now() - answeredAt < DOUBLE_CLICK_MS) return;
    answeredAt = performance.now();
    onAnswer(decision);
  };
  const what =
    card.kind === 'file'
      ? t('chat.askFile', { target })
      : card.kind === 'command'
        ? t('chat.askCommand')
        : card.kind === 'network'
          ? t('chat.askNetwork', { target })
          : card.action === 'gate'
            ? t('chat.askGate', { target })
            : t('chat.askOther', { target });
  return (
    <Tool state="waiting" className="approval">
      <Confirmation role="group" aria-label={what}>
        <ConfirmationTitle>
          <strong dir="auto" className="break-all">
            {what}
          </strong>
          <Badge variant="secondary" className="whitespace-normal">
            {t(card.risk === 'high' ? 'chat.riskHigh' : card.risk === 'medium' ? 'chat.riskMedium' : 'chat.riskLow')}
          </Badge>
        </ConfirmationTitle>
        {(card.kind === 'command' || card.change) && (
          <ConfirmationRequest>
            {card.kind === 'command' && <CodeBlock code={target} dir="ltr" tabIndex={0} />}
            {card.change && <Diff change={card.change} />}
          </ConfirmationRequest>
        )}
        <ConfirmationActions>
          <ConfirmationAction variant="outline" disabled={disabled || early} onClick={() => answer('deny')}>
            {t('chat.deny')}
          </ConfirmationAction>
          {card.risk !== 'high' && card.action !== 'gate' && (
            <ConfirmationAction variant="ghost" disabled={disabled || early} onClick={() => answer('always')}>
              {t('chat.always')}
            </ConfirmationAction>
          )}
          <ConfirmationAction disabled={disabled || early} onClick={() => answer('approve')}>
            {t('chat.allow')}
          </ConfirmationAction>
        </ConfirmationActions>
      </Confirmation>
    </Tool>
  );
}

/** The last list of steps that the model wrote with checkboxes. */
export function planOf(chat: Chat): { done: boolean; text: string }[] {
  for (const turn of [...chat.turns].reverse())
    for (const item of [...turn.items].reverse()) {
      if (item.type !== 'text') continue;
      const steps = [...item.text.matchAll(/^\s*(?:[-*]|\d+[.)])\s+\[([ xX])\]\s+(.+)$/gm)];
      if (steps.length > 0) return steps.map((m) => ({ done: m[1] !== ' ', text: m[2]! }));
    }
  return [];
}

export function ChatView({
  connection,
  openId,
  onOpen,
  onCommand,
  onForbidden,
  onRecent,
  listOpen = false,
  onList,
  newChat,
  onNewChat,
}: Props) {
  const { t, locale } = useI18n();
  const locked = lockedProps(connection, t);
  const [chats, setChats] = useState<readonly ChatSummary[]>();
  const [query, setQuery] = useState('');
  const [chat, setChat] = useState<Chat>();
  const [commands, setCommands] = useState<readonly SlashCommand[]>([]);
  const [models, setModels] = useState<readonly ModelInfo[]>([]);
  const [draft, setDraft] = useState<Parameters<typeof Composer>[0]['draft']>({
    text: '',
    n: 0,
  });
  const [note, setNote] = useState('');
  const [problem, setProblem] = useState('');
  const [ask, setAsk] = useState<Ask>();
  const [renaming, setRenaming] = useState(false);
  const [panel, setPanel] = useState(false);
  const [limit, setLimit] = useState<LimitRow>();
  /** The dialog "Run in parallel", with the task that is in the box. */
  const [crew, setCrew] = useState<{ task: string; count: number }>();
  const [merge, setMerge] = useState<{ agent: AgentRow; changes: readonly FileChange[] }>();
  const [merging, setMerging] = useState(false);
  const live = connection === 'connected';
  // A question, a note and a problem belong to their own chat: a "yes" here must never work on another one.
  useEffect(() => {
    setAsk(undefined);
    setMerge(undefined);
    setCrew(undefined);
    setNote('');
    setProblem('');
  }, [openId]);
  const scroll = useRef<StickToBottomContext>(null);
  const fail = useCallback(
    (e: unknown): void => {
      if (e instanceof ApiError && e.status === 403) return onForbidden();
      setProblem(e instanceof ApiError && e.short !== '' && e.status < 500 ? e.short : explain(e, 'chat', locale).text);
    },
    [locale, onForbidden]
  );
  const act = useCallback(
    async (work: () => Promise<unknown>): Promise<void> => {
      setProblem('');
      setNote('');
      try {
        await work();
      } catch (e) {
        fail(e);
      }
    },
    [fail]
  );
  const load = useCallback(async (q = ''): Promise<readonly ChatSummary[]> => {
    const list = (await api.chats(q)).chats;
    setChats(list);
    return list;
  }, []);

  const create = useCallback(
    (cwd?: string): Promise<void> =>
      act(async () => {
        const from = chat ?? chats?.[0];
        const dir = cwd ?? from?.cwd;
        const like = {
          ...(from?.model !== undefined ? { model: from.model } : {}),
          ...(from !== undefined && from.mode !== 'full-auto' ? { mode: from.mode } : {}),
        };
        const { chat: made } = await api
          .chatCreate({ ...(dir !== undefined ? { cwd: dir } : {}), ...like })
          .catch((e: unknown) => {
            // The folder of the last chat is gone: a new chat starts in the home folder.
            if (cwd !== undefined || !(e instanceof ApiError) || e.code !== 'input') throw e;
            return api.chatCreate(like);
          });
        onOpen(made.id);
        await load();
      }),
    [act, chat, chats, load, onOpen]
  );
  useEffect(() => {
    if (chats && !query) onRecent?.(chats);
  }, [chats, query, onRecent]);
  useEffect(() => {
    if (!listOpen) setQuery('');
  }, [listOpen]);
  useEffect(() => {
    if (!live || !newChat) return;
    onNewChat?.(false);
    void create();
  }, [newChat, live, onNewChat, create]);
  // Open the last chat, or start the first one.
  useEffect(() => {
    if (!live) return;
    void act(async () => {
      const list = await load();
      if (newChat) return;
      if (openId !== undefined) {
        if (list.some((c) => c.id === openId)) return;
        // The list has no agents and only the newest chats.
        const there = await api.chatGet(openId).then(
          () => true,
          (e: unknown) => !(e instanceof ApiError) || e.status !== 404
        );
        if (there) return;
      }
      if (list[0] !== undefined) onOpen(list[0].id);
      else onOpen((await api.chatCreate({})).chat.id);
    });
    // Only when the connection comes back: picking a chat must not start this again.
  }, [live]);
  useEffect(() => {
    if (!live || openId === undefined) return;
    const stop = new AbortController();

    void api.chatFollow(
      openId,
      (event) => {
        if (event.type === 'limit') setLimit(event.limit);
        setChat((c) => applyEvent(event.type === 'snapshot' || c?.id === openId ? c : undefined, event) ?? c);
        if (event.type === 'chat.updated')
          setChats((list) => list?.map((x) => (x.id === event.chat.id ? event.chat : x)) ?? list);
      },
      stop.signal
    );
    return () => stop.abort();
  }, [live, openId]);
  useEffect(() => {
    const timer = setTimeout(() => live && void load(query).catch(fail), query === '' ? 0 : 200);
    return () => clearTimeout(timer);
  }, [live, query, load, fail]);
  const cwd = chat?.cwd;
  useEffect(() => {
    if (!live || cwd === undefined) return;
    api.chatCommands(cwd).then(
      (r) => setCommands(r.commands),
      () => undefined
    );
  }, [live, cwd]);
  const loadModels = useCallback(
    () =>
      api.models().then(
        (r) => setModels(r.models),
        () => undefined
      ),
    []
  );
  useEffect(() => {
    if (live) void loadModels();
  }, [live, loadModels]);
  const id = chat?.id;
  const setMode = (mode: string): Promise<void> =>
    act(async () => {
      try {
        await api.chatPatch(id!, { mode });
      } catch (e) {
        if (mode !== 'full-auto' || !(e instanceof ApiError) || e.code !== 'mode') throw e;
        return setAsk({
          question: `${e.short} ${t('chat.worktree')}?`,
          yes: async () => void (await api.chatPatch(id!, { mode, worktree: true })),
        });
      }
      setNote(t(modeText(mode).hint));
    });
  const setModel = (model: string): Promise<void> =>
    act(async () => {
      await api.chatPatch(id!, { model });
      setNote(t('chat.modelNow', { model }));
    });
  const setEffort = (effort: string): Promise<void> =>
    act(async () => {
      await api.chatPatch(id!, { effort });
    });
  const undo = useCallback(
    (turn: TurnView, sure = false): Promise<void> =>
      act(async () => {
        try {
          const { files } = await api.chatUndo(turnChat.current!, turn.id, sure);
          setNote(files.length > 0 ? t('chat.undoDone', { files: files.join(', ') }) : t('chat.undone'));
        } catch (e) {
          if (!(e instanceof ApiError) || e.code !== 'changed') throw e;
          setAsk({ question: e.short, yes: () => undo(turn, true) });
        }
      }),
    [act, t]
  );
  const turnChat = useRef(id);
  turnChat.current = id;
  const onUndo = useCallback(
    (turn: TurnView): void => {
      // Later messages go too: say so before it happens.
      const last = turnList.current.at(-1)?.id === turn.id;
      if (last) void undo(turn);
      else setAsk({ question: `${t('chat.undo')}? ${t('chat.older')}`, yes: () => undo(turn) });
    },
    [t, undo]
  );
  const turnList = useRef<readonly TurnView[]>([]);
  turnList.current = chat?.turns.filter((x) => x.state !== 'undone') ?? [];
  const onBranch = useCallback(
    (turn: TurnView): void =>
      void act(async () => {
        const { chat: made } = await api.chatBranch(turnChat.current!, turn.id);
        onOpen(made.id);
        await load();
      }),
    [act, load, onOpen]
  );
  const onLook = useCallback((input: string): void => onCommand('add', input), [onCommand]);
  const onRoute = useCallback((route: string): void => onCommand('settings', route), [onCommand]);

  const startCrew = (task: string): void =>
    void act(async () => setCrew({ task, count: (await api.settings()).maxParallel }));
  const onMerge = (agent: AgentRow): void =>
    void act(async () => setMerge({ agent, changes: (await api.chatChanges(agent.id)).changes }));

  const send = (text: string, files: readonly string[], confirm = false): void => {
    const slash = /^\/([\w-]+)(?:\s+([\s\S]*))?$/.exec(text.trim());
    const args = (slash?.[2] ?? '').trim();
    switch (commands.find((c) => c.kind === 'builtin' && c.name === slash?.[1])?.name) {
      case 'new':
        return void create();
      case 'resume':
        return onList?.(true);
      case 'model':
        return args !== '' ? void setModel(args) : document.getElementById('chat-model')?.focus();
      case 'mode':
        return args !== '' ? void setMode(args) : document.getElementById('chat-mode')?.focus();
      case 'compact':
        return void act(async () => {
          setNote(t('chat.compacting'));
          await api.chatCompact(id!);
          setNote(t('chat.compacted'));
        });
      case 'undo': {
        const last = [...turnList.current].reverse().find((x) => x.items.some((i) => i.type === 'change'));
        return last === undefined ? setNote(t('chat.undoNone')) : onUndo(last);
      }
      case 'cost':
        return setNote(
          `${t('chat.cost', { cost: money(chat!.costUsd) })} ${t('chat.memory', { pct: chat!.contextPct })}`
        );
      case 'agents':
        return startCrew(args);
      case 'fox':
        return void act(() => saveFox(!fox));
      case 'add':
      case 'skills':
      case 'help':
      case 'settings':
        return onCommand(slash![1] as AppCommand, args);
    }
    void scroll.current?.scrollToBottom('instant');
    void act(async () => {
      try {
        await api.chatSend(id!, { text, files, confirm });
        void load(query);
      } catch (e) {
        // Nothing is lost: the message goes back into the box of its chat.
        const back = { text, files: files.map((path) => ({ path, name: path.split(/[/\\]/).at(-1)! })) };
        unsent.set(id!, back);
        if (turnChat.current === id) setDraft((d) => ({ ...back, n: d.n + 1 }));
        if (!(e instanceof ApiError) || e.code !== 'big') throw e;
        setAsk({
          question: e.short,
          yes: async () => {
            setDraft((d) => ({ text: '', files: [], n: d.n + 1 }));
            send(text, files, true);
          },
        });
      }
    });
  };

  const fox = useFox();
  const running = chat?.turns.find((x) => x.state === 'running');
  const card = chat?.approvals[0];
  const busy = running !== undefined || locked.disabled;
  const pictures = useMemo(
    (): PictureActions => ({
      chatId: id ?? '',
      busy,
      onMake: (request: PictureRequest) => {
        void scroll.current?.scrollToBottom('instant');
        void act(() => api.chatMakePicture(id!, request));
      },
      onStop: () => void act(() => api.chatStop(id!)),
      onSave: (picture) =>
        void act(async () => setNote(t('pic.saved', { path: (await api.chatSavePicture(id!, picture)).path }))),
    }),
    [id, busy, act, t]
  );
  const changes = useMemo(() => {
    const byPath = new Map<string, FileChange>();
    for (const turn of chat?.turns ?? [])
      if (turn.state !== 'undone')
        for (const i of turn.items) if (i.type === 'change') byPath.set(i.change.path, i.change);
    return [...byPath.values()];
  }, [chat]);
  const plan = useMemo(() => (chat === undefined ? [] : planOf(chat)), [chat]);
  const tools = running?.items.filter((i) => i.type === 'tool' && i.ok === undefined) ?? [];
  /** Screen readers hear a finished answer once, not every word. */
  const spoken = chat?.turns.at(-1);
  const spokenText =
    spoken !== undefined && spoken.state !== 'running'
      ? (spoken.items.flatMap((i) => (i.type === 'text' ? [i.text] : [])).at(-1) ?? '')
      : '';

  const empty = chat?.turns.length === 0 && !chat.agents.length && !chat.approvals.length;
  const hour = new Date().getHours();
  const actions = document.getElementById('page-actions');
  const [menuOpen, setMenuOpen] = useState(false);
  const buttons = chat && (
    <>
      {' '}
      <button className="link-btn" disabled={locked.disabled} onClick={() => setRenaming(true)}>
        {t('chat.rename')}
      </button>
      <button
        className="link-btn"
        disabled={locked.disabled}
        onClick={() => void act(() => api.chatPatch(chat.id, { pinned: !chat.pinned }).then(() => load(query)))}
      >
        {t(chat.pinned ? 'chat.unpin' : 'chat.pin')}
      </button>
      <button
        className="link-btn"
        disabled={locked.disabled}
        onClick={() =>
          setAsk({
            question: t('chat.deleteAsk'),
            yes: async () => {
              await api.chatDelete(chat.id);
              const rest = await load(query);
              if (rest[0] !== undefined) onOpen(rest[0].id);
              else await create();
            },
          })
        }
      >
        {t('chat.delete')}
      </button>
      <button className="link-btn acc" aria-expanded={panel} onClick={() => setPanel(!panel)}>
        {t('chat.details')}
      </button>
    </>
  );
  const header = chat && (
    <div className="chat-head">
      {renaming ? (
        <input
          autoFocus
          aria-label={t('chat.rename')}
          disabled={locked.disabled}
          defaultValue={chat.title}
          onBlur={(e) => {
            setRenaming(false);
            const title = e.target.value.trim();
            if (!locked.disabled && title !== '' && title !== chat.title)
              void act(() => api.chatPatch(chat.id, { title }).then(() => load(query)));
          }}
          onKeyDown={(e) => e.key === 'Enter' && !composing(e) && e.currentTarget.blur()}
        />
      ) : (
        <h2 dir="auto">{chat.title || t('chat.new')}</h2>
      )}
      <button
        className="link-btn"
        title={chat.cwd}
        disabled={locked.disabled}
        aria-label={`${t('chat.folder')}: ${chat.cwd}`}
        onClick={() =>
          void act(async () => {
            const { path } = await api.storePickFolder();
            if (path !== null) await create(path);
          })
        }
      >
        {folder(chat.cwd)}
      </button>
      <span className="push" />
      <div className="wide-actions">{buttons}</div>
      <Popover open={menuOpen} onOpenChange={setMenuOpen}>
        <PopoverTrigger className="small-actions">{t('permissionsView.colActions')}</PopoverTrigger>
        <PopoverContent
          align="end"
          className="flex w-auto flex-col items-start gap-3"
          onClick={() => setMenuOpen(false)}
          onCloseAutoFocus={(e) => {
            if (renaming) e.preventDefault();
          }}
        >
          {buttons}
        </PopoverContent>
      </Popover>
    </div>
  );
  return (
    <div className={panel ? 'chat with-panel' : 'chat'}>
      <Dialog open={listOpen} onOpenChange={(open) => onList?.(open)}>
        <DialogContent aria-describedby={undefined}>
          <DialogTitle>{t('chat.search')}</DialogTitle>
          <section className="chat-list" aria-label={t('chat.search')}>
            <button
              className="btn"
              {...locked}
              onClick={() => {
                void create();
                onList?.(false);
              }}
            >
              + {t('chat.new')}
            </button>
            <input
              autoFocus
              id="chat-search"
              type="search"
              aria-label={t('chat.search')}
              placeholder={t('chat.search')}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
            <ul>
              {chats
                ?.filter((c) => c.title !== '' || c.id === openId)
                .map((c) => (
                  <li key={c.id}>
                    <button
                      aria-current={c.id === openId ? 'true' : undefined}
                      onClick={() => {
                        onOpen(c.id);
                        onList?.(false);
                      }}
                    >
                      <span dir="auto">
                        {c.pinned && <span aria-hidden="true">★ </span>}
                        {c.title || t('chat.new')}
                      </span>
                      <span className="sub">
                        {folder(c.cwd)}
                        {c.state === 'working' && ` · ${t('chat.running')}`}
                        {c.state === 'waiting' && <strong className="warn"> · {t('chat.waiting')}</strong>}
                      </span>
                    </button>
                  </li>
                ))}
            </ul>
            {chats?.length === 0 && query !== '' && <p className="line empty">{t('store.none')}</p>}
          </section>
        </DialogContent>
      </Dialog>

      <section className={empty ? 'chat-main chat-home' : 'chat-main'} aria-label={chat?.title || t('chat.title')}>
        {actions && header ? createPortal(header, actions) : header}
        {chat?.parent !== undefined && (
          <p className="chat-back">
            <button className="link-btn acc" onClick={() => onOpen(chat.parent!)}>
              ← {t('agents.back')}
            </button>
          </p>
        )}
        {chat?.mode === 'full-auto' && (
          <p className="chat-full-auto" role="status">
            {t('chat.fullAuto')} {t('chat.fullAutoYours')} <Tip term="sandbox" />
          </p>
        )}
        <Conversation
          key={openId}
          contextRef={scroll}
          className="chat-scroll"
          aria-label={t('chat.title')}
          aria-live="off"
        >
          <ConversationContent tabIndex={0}>
            {chat?.turns.map((turn) => (
              <Turn
                key={turn.id}
                turn={turn}
                onUndo={onUndo}
                onBranch={onBranch}
                onRoute={onRoute}
                onLook={onLook}
                onAgent={onOpen}
                pictures={pictures}
              />
            ))}
            {chat?.compacted === true && (
              <p className="dim">
                {t('chat.compacted')} <Tip term="compact" />
              </p>
            )}
          </ConversationContent>
        </Conversation>
        <p className="sr-only" aria-live="polite">
          {spokenText}
        </p>
        {fox && card !== undefined && (
          <div className="fox-row">
            <ChatFox chat={chat!} />
          </div>
        )}
        {card !== undefined && (
          <Question
            key={card.id}
            card={card}
            disabled={locked.disabled}
            onAnswer={(decision) => void act(() => api.chatAnswer(chat!.id, card.id, decision))}
          />
        )}
        {chat !== undefined && merge === undefined && (
          <AgentBoard
            agents={chat.agents}
            busy={running !== undefined}
            onOpen={onOpen}
            onMerge={onMerge}
            onStop={(agent) => void act(() => api.chatStop(agent))}
          />
        )}
        {merge !== undefined && (
          <MergeCard
            changes={merge.changes}
            busy={merging}
            diff={(c) => <Diff change={c} />}
            onNo={() => setMerge(undefined)}
            onYes={() => {
              setMerging(true);
              void act(async () => {
                await api.chatMerge(merge.agent.id);
                setMerge(undefined);
                setNote(t('agents.merged'));
              }).finally(() => setMerging(false));
            }}
          />
        )}
        {limit !== undefined && (
          <p role="status" className="warn chat-note">
            {limitLine(limit, t)}{' '}
            {limit.usageUrl !== undefined && (
              <a href={limit.usageUrl} target="_blank" rel="noreferrer">
                {t('msg.usage')}
              </a>
            )}{' '}
            <button className="link-btn" aria-label={t('statusView.close')} onClick={() => setLimit(undefined)}>
              ×
            </button>
          </p>
        )}
        {ask !== undefined && (
          <div className="chat-ask" role="alertdialog" aria-label={ask.question}>
            <strong>{ask.question}</strong>
            <div className="form">
              <button className="btn" autoFocus onClick={() => setAsk(undefined)}>
                {t('store.cancel')}
              </button>
              <button
                className="btn"
                disabled={locked.disabled}
                onClick={() => {
                  setAsk(undefined);
                  void act(ask.yes);
                }}
              >
                {t('chat.yes')}
              </button>
            </div>
          </div>
        )}
        {problem !== '' && (
          <p role="alert" className="err">
            {problem}
          </p>
        )}
        <div className="fox-row">
          <p role="status" className="chat-note">
            {note !== '' ? note : running !== undefined && card === undefined ? t('chat.working') : ''}
          </p>
          {/* It has a row of its own, so it never covers a text. */}
          {fox && chat !== undefined && !empty && card === undefined && <ChatFox chat={chat} />}
        </div>
        {chat !== undefined && (
          <>
            {empty && (
              <h2 className="greeting">
                {t(hour < 12 ? 'chat.greet.morning' : hour < 18 ? 'chat.greet.afternoon' : 'chat.greet.evening')}
              </h2>
            )}
            {empty && fox && (
              <div className="fox-seat">
                <ChatFox chat={chat} />
              </div>
            )}
            <Composer
              key={chat.id}
              chat={chat}
              models={models}
              cost={money(chat.costUsd)}
              onMode={setMode}
              onModel={setModel}
              onEffort={setEffort}
              onModelMenu={() => void loadModels()}
              onParallel={() => startCrew('')}
              onAddModel={() => onCommand('models', '')}
              commands={commands}
              running={running !== undefined}
              disabled={locked.disabled}
              draft={draft}
              onSend={send}
              onStop={() => void act(() => api.chatStop(chat.id))}
              onProblem={fail}
            />
            {empty && (
              <div className="suggestions">
                {(
                  [
                    ['chat.explain', FolderSearch],
                    ['chat.fixBug', Bug],
                    ['help.add', Package],
                    ['chat.planChange', ListChecks],
                  ] as const
                ).map(([key, Icon]) => (
                  <button
                    key={key}
                    disabled={locked.disabled}
                    onClick={() => setDraft((d) => ({ text: t(key), n: d.n + 1 }))}
                  >
                    <Icon />
                    {t(key)}
                  </button>
                ))}
              </div>
            )}
          </>
        )}
      </section>

      {crew !== undefined && chat !== undefined && (
        <RunAgents
          task={crew.task}
          models={[...new Set(models.map((m) => m.id))]}
          model={chat.model}
          count={crew.count}
          onClose={() => setCrew(undefined)}
          onStart={(plan) => {
            setCrew(undefined);
            void act(async () => void (await api.chatAgents(chat.id, plan)));
          }}
        />
      )}
      {panel && chat !== undefined && (
        <aside className="chat-panel" aria-label={t('chat.details')}>
          <h3 className="sec-title">
            {t('chat.changed')} <Tip term="diff" />
          </h3>
          {changes.length === 0 && <p className="dim">{t('chat.nothing')}</p>}
          {changes.map((c) => (
            <details key={c.path} className="chat-change">
              <summary>
                <span className="mono">{c.path}</span> <span className="ok">+{c.added}</span>{' '}
                <span className="err">-{c.removed}</span>
              </summary>
              <Diff change={c} />
            </details>
          ))}
          {plan.length > 0 && (
            <>
              <Queue>
                <h3 className="px-3 py-2 font-medium">{t('chat.plan')}</h3>
                <QueueSection>
                  {plan.map((p, i) => (
                    <QueueItem key={i} dir="auto">
                      {p.done ? '☑' : '☐'} {p.text}
                    </QueueItem>
                  ))}
                </QueueSection>
              </Queue>
            </>
          )}
          {tools.length > 0 && (
            <>
              <h3 className="sec-title">{t('chat.running')}</h3>
              {tools.map(
                (i) => i.type === 'tool' && <p key={i.id} className="mono small">{`${i.name} ${i.target}`}</p>
              )}
            </>
          )}
          {chat.approvals.length > 0 && (
            <>
              <h3 className="sec-title">{t('chat.waiting')}</h3>
              {chat.approvals.map((a) => (
                <p key={a.id} className="mono small">{`${a.kind} ${a.target}`}</p>
              ))}
            </>
          )}
        </aside>
      )}
    </div>
  );
}
