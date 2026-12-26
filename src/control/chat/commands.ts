/** The one list of built-in `/` commands. The terminal and the app both use it, and each does the action itself. */
import type { SlashCommand } from './contract.js';

const list = [
  ['model', 'chat.cmd.model', '<name>'],
  ['mode', 'chat.cmd.mode', '<ask|auto-edit|auto|plan|full-auto>'],
  ['new', 'chat.cmd.new'],
  ['resume', 'chat.cmd.resume'],
  ['compact', 'chat.cmd.compact'],
  ['undo', 'chat.cmd.undo'],
  ['cost', 'chat.cmd.cost'],
  ['agents', 'chat.cmd.agents', '<task>'],
  ['add', 'chat.cmd.add', '<name or link>'],
  ['skills', 'chat.cmd.skills'],
  ['help', 'chat.cmd.help'],
  ['settings', 'chat.cmd.settings'],
  ['fox', 'chat.cmd.fox'],
] as const;
export type BuiltinName = (typeof list)[number][0];

/** `description` is a message key. */
export const BUILTIN_COMMANDS: readonly SlashCommand[] = list.map(([name, description, args]) => ({
  name,
  kind: 'builtin',
  description,
  ...(args !== undefined ? { args } : {}),
}));
