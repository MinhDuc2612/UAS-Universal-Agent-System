#!/usr/bin/env node
/**
 * UAS — `uas` CLI entry point (CC-001).
 *
 * The executable entry. Parses `process.argv`, dispatches to a command, and
 * sets the process exit code. Build with `npm run compile`, then
 * `node dist/src/control/cli/main.js <command> [args]` or, once linked
 * (`npm link`), `uas <command> [args]`.
 */
import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createCli, defaultCwd, loadCliConfig, type CliContext } from './index.js';
import { useFirst, useShare } from '../setup.js';
import { CHAT_USAGE, parseChatArgs, startChat } from '../tui/index.js';
import { UAS_VERSION } from '../../runtime/factory.js';
import { countUnmatchedIn } from '../../infrastructure/observability/unmatched.js';
import { explain, message } from '../messages/index.js';
import { Cancelled } from './prompt.js';
import { loadEnvFile } from '../../infrastructure/config/env-file.js';
import { UasConfigSchema } from '../../infrastructure/config/index.js';

export async function main(argv: readonly string[]): Promise<number> {
  countUnmatchedIn(join(homedir(), '.uas'));
  try {
    return await dispatch(argv);
  } catch (error) {
    if (error instanceof Cancelled) return 1;
    const { text, details } = explain(error, argv[0] ?? 'chat');
    process.stderr.write(`${text}\n${details === undefined ? '' : `${message('setup.details')}: ${details}\n`}`);
    return 1;
  }
}

async function dispatch(argv: readonly string[]): Promise<number> {
  const [command, ...rest] = argv;
  for (const warning of loadEnvFile(join(homedir(), '.uas', '.env'))) process.stderr.write(`Warning: ${warning}\n`);
  useFirst(join(homedir(), '.uas'));
  useShare(join(homedir(), '.uas'));
  const cwd = defaultCwd();
  let config;
  try {
    config = loadCliConfig(cwd);
  } catch (err) {
    if (command !== 'stop') {
      const { text } = explain({ code: 'invalidRequest' }, 'setup');
      process.stderr.write(`${text}\n${message('setup.details')}: ${String(err)}\n`);
      return 1;
    }
    config = UasConfigSchema.parse({}); // Bad settings must not keep UAS running: the desktop app quits this way.
  }
  const ctx: CliContext = {
    cwd,
    config,
    globalDir: join(homedir(), '.uas'),
    out: (line) => process.stdout.write(line + '\n'),
    err: (line) => process.stderr.write(line + '\n'),
  };
  const cli = createCli();
  if (command === '-v' || command === '--version') {
    ctx.out(UAS_VERSION);
    return 0;
  }
  if (command === undefined || command.startsWith('-')) {
    const chat = parseChatArgs(argv);
    const tty = process.stdin.isTTY === true && process.stdout.isTTY === true;
    if (chat === undefined || (!tty && chat.print === undefined)) {
      const help = command === undefined || command === '-h' || command === '--help';
      (help ? ctx.out : ctx.err)(`UAS — Universal Agent System\n\n${CHAT_USAGE}`);
      return help ? 0 : 2;
    }
    return startChat(chat, ctx, ([name = '', ...more]) => cli.execute(name, more, ctx));
  }
  return cli.execute(command, rest, ctx);
}

// Run directly when executed as a script (not when imported). Compare real
// paths so symlinked bin links still resolve to this module.
export function isDirectRun(entry = process.argv[1], module = import.meta.url): boolean {
  if (entry === undefined) return false;
  try {
    return realpathSync(entry) === fileURLToPath(module);
  } catch {
    return false;
  }
}

if (isDirectRun()) {
  void main(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
