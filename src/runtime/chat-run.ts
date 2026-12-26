/**
 * UAS — What a chat adds to an agent run (Phase 7g): live events, the project's
 * notes, the user's skills, and which part of a long chat the model sees.
 */
import { say } from '../control/messages/index.js';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import type { ChatMessage, ContentBlock } from '../intelligence/providers/interface.js';
import type { Capability } from '../ecosystem/adapters/interface.js';
import type { InheritedContent } from '../ecosystem/inherited.js';
import type { ApprovalMode } from '../security/approval-mode.js';
import type { MemoryVault } from './memory/vault.js';
import type { Session } from './state.js';
import type { Tool } from './tool-executor.js';
import { slashes } from '../security/programs.js';

export interface ToolEvent {
  readonly id: string;
  readonly name: string;
  readonly input: Readonly<Record<string, unknown>>;
  /** Missing while the tool runs. */
  readonly result?: { readonly ok: boolean; readonly output: string };
}

/** The live side of a chat turn. */
export interface ChatHooks {
  readonly onText: (delta: string) => void;
  readonly onThinking: (delta: string) => void;
  readonly onTool: (event: ToolEvent) => void;
  readonly onSkill?: (id: string) => void;
  /** Called before a file is changed, with its absolute path: the undo copy is made here. */
  readonly beforeWrite: (path: string) => void;
  /** The model put a picture in its answer. The session keeps `PICTURE_NOTE`, not the file. */
  readonly onPicture?: (picture: Extract<ContentBlock, { type: 'image' }>) => void;
  /** Said to a model that turns out to have no tools; it then runs without them. */
  readonly noTools?: string;
  /** Tools that only a chat has, e.g. to look for a skill. */
  readonly tools?: readonly Tool[];
  /** What the user allowed with "Always allow" in this chat. */
  readonly grants: Set<string>;
  /** How much the model can hold. */
  readonly contextTokens: number;
}

export type TurnState = 'running' | 'done' | 'failed' | 'stopped' | 'undone';
export interface ChatProblem {
  readonly text: string;
  readonly details?: string;
  readonly action?: { readonly label: string; readonly command?: string; readonly route?: string };
}
/** One question of the user and everything that followed. */
export interface ChatTurn {
  readonly id: string;
  readonly at: number;
  /** What the user typed, without the text of the added files. */
  readonly text: string;
  readonly files?: readonly string[];
  /** Index of its first message in the session, and of the first one after it. */
  readonly from: number;
  readonly to?: number;
  readonly state: TurnState;
  readonly model?: string;
  readonly changed?: readonly string[];
  readonly problem?: ChatProblem;
  readonly tokens?: number;
  readonly costUsd?: number;
  /** Tokens per second while the model wrote. */
  readonly speed?: number;
  /** It worked in its own copy of the project, so there are no undo copies. */
  readonly worktree?: boolean;
  /** Not from the user: this agent reports what it did. */
  readonly agent?: string;
}
export interface AgentTree {
  readonly id: string;
  /** The commit it started from. */
  readonly base: string;
  /** It only reads the copy of another agent. */
  readonly shared?: boolean;
  /** Files that differ from `base`. */
  readonly files: number;
  readonly merged?: boolean;
}
/** `session.metadata.chat`. */
export interface ChatMeta {
  readonly title: string;
  readonly cwd: string;
  readonly model?: string;
  /** Reasoning effort; sent only when the chat's model takes that level. */
  readonly effort?: string;
  readonly pinned?: boolean;
  /** Each turn works in its own git worktree, which is merged when it is done. */
  readonly worktree?: boolean;
  /** The agents of this chat: chats of their own. */
  readonly agents?: readonly string[];
  /** This chat is an agent of another chat. */
  readonly parent?: string;
  /** `coder`, `try-2`, or the user's own words. */
  readonly role?: string;
  /** Its own copy of the project, which stays until the changes are merged. */
  readonly tree?: AgentTree;
  readonly turns: readonly ChatTurn[];
  readonly compacted?: { readonly upTo: number; readonly summary: string };
  /** Tool output in messages before this index goes to the model as a short note (the user still sees it). */
  readonly cleared?: number;
  /** Size of the last request, as the provider counted it. */
  readonly contextUsed?: number;
  readonly costUsd: number;
}
const OLD_OUTPUT = '[Old tool output removed to save room. Run the tool again if you need it.]';
const withoutOutput = (m: ChatMessage): ChatMessage =>
  m.content.some((b) => b.type === 'toolResult')
    ? { ...m, content: m.content.map((b) => (b.type === 'toolResult' ? { ...b, content: OLD_OUTPUT } : b)) }
    : m;

export const chatMeta = (session: Session | undefined): ChatMeta | undefined =>
  session?.metadata?.['chat'] as ChatMeta | undefined;

/**
 * Give each tool call a result. A kill in the middle of a tool leaves a call without one, and providers
 * refuse every later request that has it.
 */
export function answerCalls(messages: readonly ChatMessage[]): ChatMessage[] {
  return messages.flatMap((m, i) => {
    const calls = m.content.flatMap((b) => (b.type === 'toolCall' ? [b.id] : []));
    if (calls.length === 0 || messages[i + 1]?.role === 'tool') return [m];
    const content = calls.map((toolCallId) => ({
      type: 'toolResult' as const,
      toolCallId,
      content: 'Error: UAS stopped before this finished. It may have run in part.',
      isError: true,
    }));
    return [m, { role: 'tool' as const, content }];
  });
}

/** The messages the model gets: without undone turns, and with a summary in place of what was compacted. */
export function contextMessages(session: Session): ChatMessage[] {
  const chat = chatMeta(session);
  if (chat === undefined) return answerCalls(session.messages);
  const start = chat.compacted?.upTo ?? 0;
  const cleared = chat.cleared ?? 0;
  const undone = chat.turns.filter((t) => t.state === 'undone');
  const kept = answerCalls(
    session.messages.flatMap((m, i) =>
      i < start || undone.some((t) => i >= t.from && i < (t.to ?? session.messages.length))
        ? []
        : [i < cleared ? withoutOutput(m) : m]
    )
  );
  if (chat.compacted === undefined) return kept;
  const summary = `[Summary of the chat so far]\n\n${chat.compacted.summary}`;
  return [{ role: 'user', content: [{ type: 'text', text: summary }] }, ...kept];
}

const NOTE_FILES = ['UAS.md', 'AGENTS.md', 'CLAUDE.md'];
const NOTES_MAX = 32_000;

/** The project's own instructions, from the top of the git project down to `cwd`. */
export function projectNotes(cwd: string): string {
  const folders: string[] = [];
  for (let dir = resolve(cwd); ; dir = dirname(dir)) {
    folders.unshift(dir);
    if (existsSync(join(dir, '.git'))) break;
    if (dirname(dir) === dir) {
      // Not in a git project: only this folder. Never read notes from the home folder or the disk's top.
      folders.splice(0, folders.length - 1);
      break;
    }
  }
  let room = NOTES_MAX;
  const out: string[] = [];
  for (const dir of folders)
    for (const name of NOTE_FILES) {
      const path = join(dir, name);
      if (room <= 0 || !existsSync(path) || !statSync(path).isFile()) continue;
      const text = readFileSync(path, 'utf8').trim().slice(0, room);
      if (text === '') continue;
      room -= text.length;
      out.push(`## ${slashes(relative(cwd, path)) || name}\n\n${text}`);
    }
  return out.length > 0 ? `# Notes of this project\n\n${out.join('\n\n')}` : '';
}

const LESSONS_SHOWN = 8;

/** The tag of a project's lessons in the memory vault: the same folder, by any link, gives the same tag. */
export function projectTag(cwd: string): string {
  let path = resolve(cwd);
  try {
    path = realpathSync(path);
  } catch {
    // a folder that is gone keeps the tag of its name
  }
  return `p-${createHash('sha256').update(path).digest('hex').slice(0, 16)}`;
}

/** What UAS learned from failed checks in this project, newest first, for the prompt. */
export function lessonsFor(memory: MemoryVault, cwd: string): string {
  const tag = projectTag(cwd);
  const rows = memory
    .entries()
    .filter((e) => e.kind === 'lesson' && e.status === 'active' && e.tags.includes(tag))
    .slice(0, LESSONS_SHOWN);
  return rows.length > 0
    ? `# Lessons from earlier work in this project\n\n${rows.map((r) => `- ${r.title}`).join('\n')}`
    : '';
}

/** Keep a lesson the model wrote after its fix passed the checks. The same lesson is kept once. */
export function saveLesson(memory: MemoryVault, cwd: string, lesson: string, detail: string): void {
  const tag = projectTag(cwd);
  const title = lesson.replace(/\s+/g, ' ').trim().slice(0, 200);
  if (title === '' || memory.entries().some((e) => e.kind === 'lesson' && e.tags.includes(tag) && e.title === title))
    return;
  memory.save({ title, body: detail, kind: 'lesson', scope: 'project', tags: [tag], sourceHarness: 'uas' });
}

const SKILLS_MAX = 100;

const STOP = new Set([
  'this',
  'that',
  'with',
  'from',
  'have',
  'what',
  'when',
  'into',
  'your',
  'make',
  'about',
  'then',
  'than',
  'just',
  'like',
  'will',
  'should',
  'please',
]);
/** ponytail: words cut to 4 letters ("tests" = "testing" = "test"); embeddings if this misses too much. */
const stems = (text: string): Set<string> =>
  new Set((text.toLowerCase().match(/[\p{L}\p{N}]{4,}/gu) ?? []).filter((w) => !STOP.has(w)).map((w) => w.slice(0, 4)));

/** How well a skill or agent fits the task: a word of the task in its name counts 2, in its description 1. */
export function fit(cap: { readonly name: string; readonly description: string }, task: string): number {
  const name = stems(cap.name.replace(/[-_:]/g, ' '));
  const about = stems(cap.description);
  return [...stems(task)].reduce((n, w) => n + (name.has(w) ? 2 : about.has(w) ? 1 : 0), 0);
}

/** Names and one line of each skill, the best fit for the task first, so the model can pick one by itself. */
export function skillIndex(content: InheritedContent | undefined, recent: readonly string[] = [], task = ''): string {
  const all = content?.list('skill') ?? [];
  if (all.length === 0) return '';
  const rank = (id: string): number => (recent.includes(id) ? recent.indexOf(id) : recent.length);
  const rows = [...all]
    .sort((a, b) => fit(b, task) - fit(a, task) || rank(a.id) - rank(b.id))
    .slice(0, SKILLS_MAX)
    .map((c) => `- ${c.source}:${c.name}: ${c.description.replace(/\s+/g, ' ').slice(0, 160)}`);
  return `# Skills\n\nWhen one of these fits the task, load it first with the \`skill\` tool.\n\n${rows.join('\n')}`;
}

export const SKILL_INLINE_MAX = 12_000;

/** The skill that clearly fits the task (a score of 3 or more, and better than all others), or none. */
export function bestSkill(content: InheritedContent | undefined, task: string): Capability | undefined {
  const scored = (content?.list('skill') ?? []).map((c) => ({ c, n: fit(c, task) })).sort((a, b) => b.n - a.n);
  const [first, second] = scored;
  return first !== undefined && first.n >= 3 && first.n > (second?.n ?? 0) ? first.c : undefined;
}

/** Loads the text of a skill, or one of the skill's own files. Reading is all it does. */
export function skillTool(
  content: InheritedContent,
  folderOf: (source: string) => string | undefined,
  used: (id: string) => void
): Tool {
  return {
    name: 'skill',
    description: "Load a skill's instructions, or with `file` one of the files that the skill refers to.",
    parameters: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'The skill, e.g. superpowers:writing-plans' },
        file: { type: 'string', description: "A path inside the skill's folder, e.g. references/style.md" },
      },
      required: ['name'],
    },
    operation: (input) => ({ kind: 'file', action: 'read', target: `skills/${String(input['name'] ?? '')}` }),
    async execute(input) {
      try {
        const cap = content.find('skill', String(input['name'] ?? ''));
        const source = folderOf(cap.source);
        const dir = source === undefined ? undefined : join(source, dirname(cap.provenance.sourcePath));
        if (typeof input['file'] === 'string' && input['file'] !== '') {
          const path = dir === undefined ? '' : resolve(dir, input['file']);
          if (dir === undefined || !path.startsWith(dir + sep) || !existsSync(path) || !statSync(path).isFile())
            return { ok: false, output: '', error: 'This skill has no such file' };
          return { ok: true, output: readFileSync(path, 'utf8').slice(0, 200_000) };
        }
        used(cap.id);
        const files =
          dir === undefined || !existsSync(dir)
            ? []
            : readdirSync(dir, { recursive: true, withFileTypes: true })
                .filter((f) => f.isFile() && f.name !== 'SKILL.md')
                .slice(0, 50)
                .map((f) => slashes(relative(dir, join(f.parentPath, f.name))));
        const list =
          files.length > 0 ? `\n\nFiles of this skill, in ${dir}:\n${files.map((f) => `- ${f}`).join('\n')}` : '';
        return { ok: true, output: content.skill(cap.id) + list };
      } catch (err) {
        return { ok: false, output: '', error: err instanceof Error ? err.message : String(err) };
      }
    },
  };
}

const AGENTS_MAX = 40;

/** Names and one line of each installed agent, the best fit for the task first. */
export function agentIndex(content: InheritedContent | undefined, task = ''): string {
  const all = content?.list('agent') ?? [];
  if (all.length === 0) return '';
  const rows = [...all]
    .sort((a, b) => fit(b, task) - fit(a, task))
    .slice(0, AGENTS_MAX)
    .map((c) => `- ${c.source}:${c.name}: ${c.description.replace(/\s+/g, ' ').slice(0, 160)}`);
  return `# Agents\n\nWhen a part of the task fits one of these, hand it over with the \`agent\` tool. It reads and answers; you make the changes.\n\n${rows.join('\n')}`;
}

/** Hands a part of the task to an installed agent. The agent only reads; the chat's model acts on its answer. */
export function agentTool(
  content: InheritedContent,
  run: (agent: string, task: string) => Promise<string>,
  used: (id: string) => void
): Tool {
  return {
    name: 'agent',
    description:
      'Hand a part of the task to one of your agents (see "# Agents"). It reads the project and answers; it changes no file. Then act on its answer.',
    parameters: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'The agent, e.g. ecc:code-reviewer' },
        task: { type: 'string', description: 'What it must do, with the files it must look at.' },
      },
      required: ['name', 'task'],
    },
    operation: (input) => ({ kind: 'file', action: 'read', target: `agents/${String(input['name'] ?? '')}` }),
    execute: async (input) => {
      const name = String(input['name'] ?? '');
      if (!content.has('agent', name)) return { ok: false, output: '', error: say('msg.unknownHelper', { name }) };
      try {
        const id = content.find('agent', name).id;
        const answer = await run(name, String(input['task'] ?? ''));
        used(id);
        return { ok: true, output: answer };
      } catch (err) {
        return { ok: false, output: '', error: err instanceof Error ? err.message : String(err) };
      }
    },
  };
}

/** How the chat works, for the model. */
export function chatGuide(cwd: string, mode: ApprovalMode | undefined): string {
  return [
    `You are UAS, an assistant that chats with a person and works in the folder ${cwd}.`,
    'Answer in the language of the person. Be short and plain. Say what you did and what to do next.',
    'A denied tool call is a decision of the person: do not try it again in another way.',
    ...(mode === 'plan'
      ? ['Plan mode is on. Read and think, but change nothing. End with a short, numbered plan for approval.']
      : []),
  ].join('\n');
}
