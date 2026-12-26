/**
 * UAS — `uas help`: topics in plain words, and examples for every command (Phase 7g).
 * The words come from the message catalog, so help speaks the user's language.
 */
import { message } from '../messages/index.js';

type Line = readonly [command: string, key: string];
export const GUIDES = 'https://github.com/MinhDuc2612/UAS-Universal-Agent-System/blob/main/docs/guides';

interface Topic {
  readonly title: string;
  readonly lines: readonly Line[];
  readonly guide: string;
}

export const TOPICS: Readonly<Record<string, Topic>> = {
  start: {
    title: 'help.start',
    guide: 'start-here.md',
    lines: [
      ['uas setup', 'setup.title'],
      ['uas', 'chat.new'],
      ['uas add superpowers', 'chat.cmd.add'],
      ['uas doctor', 'help.fix'],
    ],
  },
  add: {
    title: 'help.add',
    guide: 'add-a-skill.md',
    lines: [
      ['uas add superpowers', 'chat.cmd.add'],
      ['uas add github.com/owner/repo', 'store.addFrom'],
      ['uas add ./my-skills', 'store.addFrom'],
      ['uas list', 'store.installed'],
      ['uas update --all', 'store.update'],
      ['uas remove superpowers', 'store.remove'],
    ],
  },
  chat: {
    title: 'help.chat',
    guide: 'chat.md',
    lines: [
      ['uas', 'chat.new'],
      ['uas -r', 'chat.cmd.resume'],
      ['/model', 'chat.cmd.model'],
      ['/mode', 'chat.cmd.mode'],
      ['/undo', 'chat.cmd.undo'],
      ['/compact', 'chat.cmd.compact'],
      ['/agents <task>', 'chat.cmd.agents'],
      ['/cost', 'chat.cmd.cost'],
      ['?', 'chat.cmd.help'],
    ],
  },
  models: {
    title: 'setup.model',
    guide: 'provider-sign-in.md',
    lines: [
      ['uas setup', 'setup.model'],
      ['uas provider on ollama', 'setup.enabled'],
      ['uas auth login chatgpt', 'setup.signIn'],
      ['/model', 'chat.cmd.model'],
    ],
  },
  modes: {
    title: 'help.modes',
    guide: 'approval-modes.md',
    lines: [
      ['plan', 'setup.hint.plan'],
      ['ask', 'setup.hint.ask'],
      ['auto-edit', 'setup.hint.auto-edit'],
      ['auto', 'setup.hint.auto'],
      ['full-auto', 'setup.hint.full-auto'],
    ],
  },
  notch: {
    title: 'help.notch',
    guide: 'notch.md',
    lines: [
      ['uas serve --background', 'notch.desktopOnly'],
      ['Cmd/Ctrl+Shift+Space', 'notch.quickAsk'],
    ],
  },
  troubleshoot: {
    title: 'help.fix',
    guide: 'fix-problems.md',
    lines: [
      ['uas doctor', 'help.fix'],
      ['uas doctor --fix', 'status.fix'],
      ['uas serve --background --restart', 'status.restart'],
    ],
  },
};

const rows = (lines: readonly Line[]): string[] => {
  const width = Math.max(...lines.map(([c]) => c.length)) + 3;
  return lines.map(([command, key]) => `  ${command.padEnd(width)}${message(key)}`);
};

/** What to type after the setup. */
export const nextSteps = (): string => rows(TOPICS['start']!.lines.slice(1)).join('\n');

/** `uas help` in groups. A command that is in none goes under "Other". */
const GROUPS: Readonly<Record<string, readonly string[]>> = {
  'Every day': ['setup', 'run', 'chat', 'status', 'session', 'work', 'memory', 'doctor', 'feedback', 'welcome'],
  'Models and providers': ['models', 'provider', 'auth', 'eval', 'harness'],
  'Skills and tools': [
    ...['add', 'list', 'update', 'remove', 'plugins', 'capability', 'ecc', 'compat', 'mcp', 'connect', 'acp'],
    ...['knowledge', 'prompts', 'new', 'schema'],
  ],
  Code: ['review', 'code-review', 'tdd', 'worktree', 'rollback', 'replay', 'provenance', 'artifacts', 'license-scan'],
  'Server and safety': [
    ...['serve', 'stop', 'worker', 'admin', 'secrets', 'policy', 'classify', 'incident', 'kill', 'report'],
    ...['retention', 'backup', 'restore', 'sync', 'env', 'ops', 'notify', 'statusline'],
  ],
};

export function commandList(commands: readonly { name: string; description: string }[]): string {
  const known = new Set(Object.values(GROUPS).flat());
  const all = Object.entries(GROUPS).map(([title, names]) => ({
    title,
    list: names.flatMap((n) => commands.filter((c) => c.name === n)),
  }));
  all.push({ title: 'Other', list: commands.filter((c) => !known.has(c.name)) });
  return all
    .filter(({ list }) => list.length > 0)
    .map(({ title, list }) =>
      [
        title,
        ...list.map((c) => `  ${c.name.padEnd(13)} ${c.description.charAt(0).toUpperCase()}${c.description.slice(1)}`),
      ].join('\n')
    )
    .join('\n\n');
}

export function topicText(name: string): string | undefined {
  const topic = Object.hasOwn(TOPICS, name) ? TOPICS[name] : undefined;
  if (topic === undefined) return undefined;
  return [
    message(topic.title),
    '',
    ...rows(topic.lines),
    '',
    `${message('help.guides')}: ${GUIDES}/${topic.guide}`,
  ].join('\n');
}

/** One or two real lines for each command. They come before the list of options. */
export const EXAMPLES: Readonly<Record<string, readonly string[]>> = {
  run: ['uas run "add a test for the login page"', 'uas run "explain this project" --model qwen3:8b'],
  chat: ['uas chat "what does this project do?"'],
  memory: ['uas memory list', 'uas memory add "Style" "Use short names"'],
  status: ['uas status'],
  work: ['uas work list', 'uas work add "Write the release notes"'],
  notify: ['uas notify test'],
  session: ['uas session list'],
  feedback: ['uas feedback'],
  setup: ['uas setup'],
  add: ['uas add superpowers', 'uas add github.com/owner/repo'],
  list: ['uas list'],
  remove: ['uas remove superpowers'],
  welcome: ['uas welcome'],
  statusline: ['uas statusline'],
  models: ['uas models'],
  eval: [
    'uas eval run --model qwen3:8b',
    'uas eval bench qwen3:8b,gpt-5.5-mini',
    'uas eval from-commit HEAD~3 --test "npm test"',
    'uas eval baseline',
    'uas eval check',
    'uas eval list',
    'uas eval self --output answer.md --task "Add retry logic"',
  ],
  harness: [
    'uas harness propose',
    'uas harness propose --model gpt-5.5-mini',
    'uas harness list',
    'uas harness test <id>',
    'uas harness approve <id>',
    'uas harness reject <id>',
    'uas harness rollback <id>',
  ],
  knowledge: ['uas knowledge ingest docs', 'uas knowledge search "login"'],
  prompts: ['uas prompts list'],
  compat: ['uas compat summary'],
  ecc: ['uas ecc list'],
  plugins: ['uas plugins'],
  capability: ['uas capability list'],
  schema: ['uas schema config'],
  new: ['uas new plugin my-plugin'],
  auth: ['uas auth list', 'uas auth login chatgpt'],
  provider: ['uas provider list', 'uas provider on ollama'],
  doctor: ['uas doctor', 'uas doctor --fix'],
  acp: ['uas acp'],
  mcp: ['uas mcp list'],
  connect: ['uas connect claude-code'],
  serve: ['uas serve --background', 'uas serve --background --restart'],
  stop: ['uas stop'],
  backup: ['uas backup my-uas.json'],
  restore: ['uas restore my-uas.json'],
  sync: ['uas sync ~/Dropbox/uas'],
  admin: ['uas admin users'],
  secrets: ['uas secrets list'],
  kill: ['uas kill --reason "wrong folder"', 'uas kill --release'],
  incident: ['uas incident list'],
  classify: ['uas classify --list'],
  policy: ['uas policy'],
  report: ['uas report --out evidence'],
  retention: ['uas retention'],
  'license-scan': ['uas license-scan'],
  worktree: ['uas worktree list'],
  provenance: ['uas provenance --file src/index.ts'],
  artifacts: ['uas artifacts'],
  review: ['uas review main'],
  rollback: ['uas rollback abc1234'],
  'code-review': ['uas code-review main'],
  tdd: ['uas tdd "sort by date" --test "npm test"'],
  replay: ['uas replay run_123'],
  worker: ['uas worker --server https://uas.example.com'],
  env: ['uas env snapshot before-upgrade'],
  ops: ['uas ops init github'],
  update: ['uas update --all', 'uas update superpowers'],
};

export function commandHelp(command: { name: string; description: string; usage: string }): string {
  if (command.usage.includes('Examples:')) return command.usage;
  const lines = (EXAMPLES[command.name] ?? []).map((e) => `  ${e}`);
  return [command.description, '', 'Examples:', ...lines, '', 'All options:', command.usage].join('\n');
}
