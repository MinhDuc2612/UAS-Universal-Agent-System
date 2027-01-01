/**
 * UAS — Workflows as chat commands. A workflow that the user made on the Workflows page can be kept as a
 * command: `/its-name` runs its steps in the chat, like a command of a plugin. An approval gate asks in the chat.
 */
import { z } from 'zod';
import { WorkflowSpecSchema } from '../../interop/api/workflows.js';
import type { StorageBackend } from '../../runtime/storage/index.js';
import { BUILTIN_COMMANDS } from './commands.js';
import type { SlashCommand } from './contract.js';

export const ChatWorkflowSchema = WorkflowSpecSchema.pick({ name: true, stages: true, agent: true });
export interface ChatWorkflow extends z.infer<typeof ChatWorkflowSchema> {
  /** What the user types after `/`. */
  readonly command: string;
}
export type ChatStep = { readonly task: string } | { readonly gate: string };

const STORED = 'chat-workflows/';
const TAKEN: ReadonlySet<string> = new Set([...BUILTIN_COMMANDS.map((c) => c.name), 'image', 'voice', 'song']);

/** `Kiểm tra & sửa` becomes `kiem-tra-sua`. */
const slug = (name: string): string =>
  name
    .replace(/[đĐ]/g, 'd')
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .replaceAll(' ', '-') || 'workflow';

/** The steps in order. In a chat they share one talk and one folder, so they run one after another. */
export const stepsOf = (workflow: Pick<ChatWorkflow, 'stages'>): ChatStep[] =>
  workflow.stages.flatMap((s): ChatStep[] =>
    s.kind === 'gate' ? [{ gate: s.name }] : s.tasks.map((task) => ({ task }))
  );

export class ChatWorkflows {
  constructor(private readonly storage: StorageBackend) {}

  list(): ChatWorkflow[] {
    return this.storage
      .keys(STORED)
      .flatMap((key) => this.storage.get<ChatWorkflow>(key) ?? [])
      .sort((a, b) => a.command.localeCompare(b.command));
  }

  get(command: string): ChatWorkflow | undefined {
    return this.storage.get<ChatWorkflow>(STORED + command);
  }

  /** Keep a workflow. A name that is in use gets a number: nothing is replaced. */
  add(spec: z.infer<typeof ChatWorkflowSchema>): ChatWorkflow {
    const name = slug(spec.name);
    let command = name;
    for (let n = 2; TAKEN.has(command) || this.get(command) !== undefined; n++) command = `${name}-${n}`;
    const workflow: ChatWorkflow = { ...spec, command };
    this.storage.set(STORED + command, workflow);
    return workflow;
  }

  remove(command: string): boolean {
    if (this.get(command) === undefined) return false;
    this.storage.delete(STORED + command);
    return true;
  }

  commands(): SlashCommand[] {
    return this.list().map((w) => ({
      name: w.command,
      kind: 'command',
      args: '<text>',
      description: stepsOf(w)
        .map((s) => ('gate' in s ? `[${s.gate}]` : s.task))
        .join(' · ')
        .replace(/\s+/g, ' ')
        .slice(0, 160),
    }));
  }
}

/** The start of the message of each step. The chat shows it as a small title. */
const MARK = /^\[Workflow step (\d+) of (\d+)\]\n\n([\s\S]*)$/;
export const stepText = (n: number, of: number, task: string): string => `[Workflow step ${n} of ${of}]\n\n${task}`;
/** The title of a step from its message, or undefined for any other message. */
export function stepTitle(message: string): string | undefined {
  const m = MARK.exec(message);
  return m === null ? undefined : `**${m[1]}/${m[2]} · ${m[3]!.split('\n')[0]!.slice(0, 120).replaceAll('*', '')}**`;
}
