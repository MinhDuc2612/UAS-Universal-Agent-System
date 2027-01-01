/** UAS — What the chat engine sends to the terminal, the app and the notch. Types only, plus small pure helpers. */
import type { ChatProblem, TurnState } from '../../runtime/chat-run.js';

export interface FileChange {
  readonly path: string;
  readonly added: number;
  readonly removed: number;
  /** Lines that start with `+`, `-` or a space. Cut when it is very long. */
  readonly diff: string;
}
export type ChatItem =
  | { readonly type: 'text'; readonly text: string }
  | {
      readonly type: 'tool';
      readonly id: string;
      readonly name: string;
      /** The path, command or address it is about. */
      readonly target: string;
      /** Missing while it runs. */
      readonly ok?: boolean;
      readonly output?: string;
    }
  | { readonly type: 'change'; readonly change: FileChange }
  /** Something that may help with the task. It is added only after a look at its card, and a click. */
  | { readonly type: 'offers'; readonly offers: readonly Offer[] }
  | { readonly type: 'picture'; readonly picture: Picture };

export const PICTURE_SHAPES = ['square', 'wide', 'tall'] as const;
export type PictureShape = (typeof PICTURE_SHAPES)[number];
export const PICTURE_TOOL = 'make_picture';
export const VOICE_TOOL = 'make_voice';
export const SONG_TOOL = 'make_song';
/** What these make says more than their row, so the row is hidden. */
export const isMakeTool = (name: string): boolean => [PICTURE_TOOL, VOICE_TOOL, SONG_TOOL].includes(name);
/** A voice reads the prompt out loud. For a song, the prompt is the style. */
export type Sound =
  | { readonly kind: 'voice' }
  | {
      readonly kind: 'song';
      /** Without them nobody sings. */
      readonly lyrics?: string | undefined;
      readonly seconds?: number | undefined;
      readonly bpm?: number | undefined;
      /** `en`, `vi`: the language of the lyrics. */
      readonly language?: string | undefined;
    };
/** A picture, or a sound: it is made, stopped, kept and saved in the same way. */
export interface Picture {
  readonly id: string;
  readonly state: 'making' | 'done' | 'stopped' | 'failed';
  readonly prompt: string;
  readonly shape: PictureShape;
  readonly sound?: Sound;
  /** Another computer made it (see `share.ts`). */
  readonly there?: boolean;
  /** The same words and shape with this number give a similar picture. */
  readonly seed: number;
  readonly big?: boolean;
  /** The picture or photo it was changed from. */
  readonly from?: string;
  readonly step?: number;
  readonly steps?: number;
  /** The file, when it is done. */
  readonly path?: string;
  readonly problem?: string;
  /** Too little free memory: the user can say yes to it. */
  readonly memory?: boolean;
  /** The safety filter of the online service blocked it. Only the user can send it to this computer. */
  readonly refused?: boolean;
  /** The model that made it. Absent: ComfyUI on this computer. */
  readonly by?: string | undefined;
  /** Why this computer made it and not the chosen model. */
  readonly note?: string;
  /** The chosen model, when it cannot make this. The user can ask for one last try. */
  readonly cannot?: string;
}

export interface Offer {
  /** What `uas add` takes. */
  readonly input: string;
  readonly name: string;
  readonly description: string;
  readonly from: 'store' | 'github';
  readonly stars?: number;
  readonly license?: string;
}

/** One agent of a chat, for the board. */
export interface AgentRow {
  readonly id: string;
  readonly role: string;
  readonly model?: string | undefined;
  readonly state: ChatSummary['state'] | 'queued' | 'done' | 'failed';
  readonly costUsd: number;
  /** Changed files that can go into the project now. */
  readonly files: number;
  readonly merged: boolean;
}
const ROLES = {
  planner: 'agents.r.planner',
  coder: 'agents.r.coder',
  reviewer: 'agents.r.reviewer',
  judge: 'agents.r.judge',
  bugs: 'agents.r.bugs',
  security: 'agents.r.security',
  simple: 'agents.r.simple',
} as const;
type RoleKey = (typeof ROLES)[keyof typeof ROLES] | 'agents.r.try';
/** The text key of a built-in role: `coder`, `try-2`. `undefined`: the user's own words, shown as they are. */
export function roleText(role: string): { readonly key: RoleKey; readonly values: { readonly n: string } } | undefined {
  const n = /^try-(\d+)$/.exec(role)?.[1];
  if (n !== undefined) return { key: 'agents.r.try', values: { n } };
  return Object.hasOwn(ROLES, role) ? { key: ROLES[role as keyof typeof ROLES], values: { n: '' } } : undefined;
}
export type AgentPreset = 'tries' | 'plan-code-review' | 'angles' | 'custom';
export interface AgentPlan {
  readonly task: string;
  readonly preset?: AgentPreset | undefined;
  /** How many tries. */
  readonly count?: number | undefined;
  readonly mode?: string | undefined;
  readonly model?: string | undefined;
  /** For `custom`. */
  readonly agents?: readonly { readonly role: string; readonly model?: string; readonly mode?: string }[] | undefined;
}

/** How much of a plan or of the user's own budget is used. */
export interface LimitRow {
  /** `budget`: the user's own limit. Else the provider. */
  readonly id: string;
  readonly name: string;
  readonly pct: number;
  readonly resetsAt?: string | undefined;
  readonly usageUrl?: string | undefined;
}

export interface TurnView {
  readonly id: string;
  readonly at: number;
  readonly text: string;
  readonly files: readonly string[];
  readonly state: TurnState;
  readonly model?: string | undefined;
  readonly items: readonly ChatItem[];
  /** The end of what the model thinks now. Only in a live window. */
  readonly thinking?: string | undefined;
  readonly problem?: ChatProblem | undefined;
  readonly costUsd?: number | undefined;
  /** Tokens per second while the model wrote. Missing: it could not be measured. */
  readonly speed?: number | undefined;
  /** Not from the user: the chat of the agent that reports here. */
  readonly agent?: string | undefined;
}
export interface ApprovalCard {
  readonly id: string;
  readonly kind: string;
  readonly action?: string | undefined;
  readonly target: string;
  /** High: keys, money, installs, deletes, settings. It asks every time. */
  readonly risk: 'low' | 'medium' | 'high';
  readonly change?: FileChange | undefined;
}
export interface ChatSummary {
  readonly id: string;
  readonly title: string;
  readonly cwd: string;
  readonly model?: string | undefined;
  /** The chosen reasoning effort, when one was chosen. */
  readonly effort?: string;
  readonly mode: string;
  readonly pinned: boolean;
  readonly state: 'working' | 'waiting' | 'idle';
  readonly updatedAt: number;
  readonly costUsd: number;
  /** How full the model's memory is, 0 to 100. */
  readonly contextPct: number;
  /** An agent: the chat it works for, and its role there. */
  readonly parent?: string | undefined;
  readonly role?: string | undefined;
}
export interface ChatView extends ChatSummary {
  readonly turns: readonly TurnView[];
  readonly approvals: readonly ApprovalCard[];
  /** Earlier turns are replaced by a summary for the model. */
  readonly compacted: boolean;
  readonly agents: readonly AgentRow[];
}
export type ChatEvent =
  | { readonly type: 'snapshot'; readonly chat: ChatView }
  | { readonly type: 'chat.updated'; readonly chat: ChatSummary }
  | { readonly type: 'turn.started'; readonly turn: TurnView }
  | { readonly type: 'text.delta'; readonly turnId: string; readonly text: string }
  /** A reasoning model thinks. It is shown while it happens, and not kept. */
  | { readonly type: 'thinking'; readonly turnId: string; readonly text: string }
  | {
      readonly type: 'tool.started';
      readonly turnId: string;
      readonly id: string;
      readonly name: string;
      readonly target: string;
    }
  | {
      readonly type: 'tool.finished';
      readonly turnId: string;
      readonly id: string;
      readonly ok: boolean;
      readonly output: string;
    }
  | { readonly type: 'file.changed'; readonly turnId: string; readonly change: FileChange }
  | { readonly type: 'approval.requested'; readonly approval: ApprovalCard }
  | { readonly type: 'approval.resolved'; readonly id: string; readonly decision: string }
  | { readonly type: 'usage'; readonly tokens: number; readonly costUsd: number; readonly contextPct: number }
  | { readonly type: 'offers'; readonly turnId: string; readonly offers: readonly Offer[] }
  /** New, or the same picture (by id) a step further. */
  | { readonly type: 'picture'; readonly turnId: string; readonly picture: Picture }
  | { readonly type: 'agents'; readonly agents: readonly AgentRow[] }
  /** A plan or the budget is nearly used up. */
  | { readonly type: 'limit'; readonly limit: LimitRow }
  | { readonly type: 'turn.done'; readonly turn: TurnView }
  | { readonly type: 'turn.error'; readonly turn: TurnView };

export interface SlashCommand {
  readonly name: string;
  readonly description: string;
  readonly kind: 'builtin' | 'skill' | 'command';
  /** What can follow it, e.g. `<name>`. */
  readonly args?: string | undefined;
}

export const speedText = (speed: number): string => (speed < 10 ? speed.toFixed(1) : String(Math.round(speed)));

/** Put a picture into the list, or replace the one with the same id. */
export function withPicture(items: readonly ChatItem[], picture: Picture): ChatItem[] {
  const item: ChatItem = { type: 'picture', picture };
  return items.some((i) => i.type === 'picture' && i.picture.id === picture.id)
    ? items.map((i) => (i.type === 'picture' && i.picture.id === picture.id ? item : i))
    : [...items, item];
}

/** Apply one event to a chat. The terminal and the app show the same thing because they both use this. */
export function applyEvent(chat: ChatView | undefined, event: ChatEvent): ChatView | undefined {
  if (event.type === 'snapshot') return event.chat;
  if (chat === undefined) return undefined;
  const turn = (id: string, change: (t: TurnView) => TurnView): ChatView => ({
    ...chat,
    turns: chat.turns.map((t) => (t.id === id ? change(t) : t)),
  });
  switch (event.type) {
    case 'chat.updated':
      return { ...chat, ...event.chat };
    case 'turn.started':
      return { ...chat, turns: [...chat.turns.filter((t) => t.id !== event.turn.id), event.turn] };
    case 'thinking':
      return turn(event.turnId, (t) => ({ ...t, thinking: ((t.thinking ?? '') + event.text).slice(-400) }));
    case 'text.delta':
      return turn(event.turnId, ({ thinking: _done, ...t }) => {
        const last = t.items.at(-1);
        return last?.type === 'text'
          ? { ...t, items: [...t.items.slice(0, -1), { type: 'text', text: last.text + event.text }] }
          : { ...t, items: [...t.items, { type: 'text', text: event.text }] };
      });
    case 'tool.started':
      return turn(event.turnId, (t) => ({
        ...t,
        items: [...t.items, { type: 'tool', id: event.id, name: event.name, target: event.target }],
      }));
    case 'tool.finished':
      return turn(event.turnId, (t) => ({
        ...t,
        items: t.items.map((i) =>
          i.type === 'tool' && i.id === event.id ? { ...i, ok: event.ok, output: event.output } : i
        ),
      }));
    case 'file.changed':
      return turn(event.turnId, (t) => ({ ...t, items: [...t.items, { type: 'change', change: event.change }] }));
    case 'offers':
      return turn(event.turnId, (t) => ({ ...t, items: [...t.items, { type: 'offers', offers: event.offers }] }));
    case 'picture':
      return turn(event.turnId, (t) => ({ ...t, items: withPicture(t.items, event.picture) }));
    case 'agents':
      return { ...chat, agents: event.agents };
    case 'limit':
      return chat; // each window shows it in its own way
    case 'approval.requested':
      return { ...chat, approvals: [...chat.approvals, event.approval] };
    case 'approval.resolved':
      return { ...chat, approvals: chat.approvals.filter((a) => a.id !== event.id) };
    case 'usage':
      return { ...chat, costUsd: event.costUsd, contextPct: event.contextPct };
    case 'turn.done':
    case 'turn.error':
      return turn(event.turn.id, () => event.turn);
  }
}

/** Read `data:` lines from a stream of server-sent events. */
export async function* readEvents<T = ChatEvent>(body: AsyncIterable<Uint8Array>): AsyncGenerator<T> {
  const decoder = new TextDecoder();
  let rest = '';
  for await (const chunk of body) {
    rest += decoder.decode(chunk, { stream: true });
    const blocks = rest.split('\n\n');
    rest = blocks.pop() ?? '';
    for (const block of blocks) {
      const data = /^data: (.*)$/m.exec(block)?.[1];
      if (data !== undefined) yield JSON.parse(data) as T;
    }
  }
}

/** Not `full-auto`: nobody is there to see what it does. */
export const SCHEDULE_MODES = ['auto', 'auto-edit', 'plan', 'ask'] as const;
export interface ScheduleInput {
  readonly text: string;
  readonly cwd: string;
  /** 24 hours, the time of the computer that runs UAS: "08:00". */
  readonly time: string;
  /** 0 is Sunday. */
  readonly days: readonly number[];
  readonly mode: (typeof SCHEDULE_MODES)[number];
  /** `null`: the default model. */
  readonly model: string | null;
}
export interface Schedule extends ScheduleInput {
  readonly id: string;
  readonly on: boolean;
  /** Times up to here are done with. */
  readonly since: number;
  readonly last?: {
    readonly at: number;
    readonly chat?: string;
    /** It did not start. `key`: the text in the language of the user. */
    readonly problem?: { readonly text: string; readonly key?: string };
  };
}
export interface ScheduleRow extends Schedule {
  /** How the last run stands. Absent: it never ran, did not start, or its chat was deleted. */
  readonly state?: TurnState | 'waiting';
}

/** How UAS itself can be updated, and how that goes. */
export interface UpdateState {
  /** A git folder, the installed app, or something else (no button). */
  readonly kind: 'git' | 'app' | 'none';
  readonly version: string;
  /** Another number: another UAS answers. */
  readonly pid: number;
  /** `waiting`: built, but a task still runs. */
  readonly phase: 'idle' | 'working' | 'waiting';
  /** What the last check found. */
  readonly found?: {
    readonly changes: number;
    readonly notes?: readonly string[];
    readonly commit?: string;
    /** The new installer, when the person must open it. */
    readonly url?: string;
    /** Why the button must leave this folder alone. */
    readonly blocked?: 'update.branch' | 'update.changed';
  };
  readonly error?: { readonly key: 'msg.network' | 'update.failed'; readonly details: string };
}
