/**
 * `uas` opens the chat. `uas -c` goes on with the last one here, `uas -r` lets
 * you pick one, and `uas -p "…"` answers once, for scripts.
 */
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { render } from 'ink';
import type { ChatEvent, ChatSummary } from '../chat/contract.js';
import { ServiceCallError } from '../cli/client.js';
import type { CliContext } from '../cli/index.js';
import { ask, Cancelled } from '../cli/prompt.js';
import { explain, message } from '../messages/index.js';
import { App } from './App.js';
import { chatClient, type ChatApi } from './client.js';
import { UAS_VERSION } from '../../runtime/factory.js';

export interface ChatArgs {
  readonly resume?: 'last' | 'pick' | undefined;
  /** Answer this once and end. */
  readonly print?: string | undefined;
  readonly json: boolean;
  readonly verbose: boolean;
  readonly model?: string | undefined;
  readonly mode?: string | undefined;
}
export const CHAT_USAGE = `uas                     chat in this folder
uas -c                  go on with the last chat here
uas -r                  pick an earlier chat
uas -p "<text>"         answer once, for scripts  [--json] [--model <id>] [--mode <mode>]
uas help                all other commands`;

/** `undefined`: these are not chat arguments, or a value is missing. */
export function parseChatArgs(argv: readonly string[]): ChatArgs | undefined {
  const out = { json: false, verbose: false } as { -readonly [K in keyof ChatArgs]: ChatArgs[K] };
  for (let i = 0; i < argv.length; i++) {
    const [flag, joined] = /^(--[a-z]+)=([\s\S]*)$/.exec(argv[i]!)?.slice(1) ?? [argv[i]!];
    const value = (): string | undefined => joined ?? argv[++i];
    if (flag === '-c' || flag === '--continue') out.resume = 'last';
    else if (flag === '-r' || flag === '--resume') out.resume = 'pick';
    else if (flag === '--json') out.json = true;
    else if (flag === '--verbose') out.verbose = true;
    else if (flag === '-p' || flag === '--print') out.print = value();
    else if (flag === '--model') out.model = value();
    else if (flag === '--mode') out.mode = value();
    else return undefined;
    if (['-p', '--print', '--model', '--mode'].includes(flag!)) {
      const given = flag === '--model' ? out.model : flag === '--mode' ? out.mode : out.print;
      if (given === undefined || given === '') return undefined;
    }
  }
  return out;
}

/** The git branch of a folder, without running git. */
export function gitBranch(cwd: string): string | undefined {
  for (let dir = cwd; ; dir = dirname(dir)) {
    const git = join(dir, '.git');
    if (existsSync(git)) {
      try {
        // In a worktree `.git` is a file that names the real folder.
        const link = /^gitdir: (.+)$/m.exec(existsSync(join(git, 'HEAD')) ? '' : readFileSync(git, 'utf8'))?.[1];
        const head = readFileSync(join(link ?? git, 'HEAD'), 'utf8').trim();
        return head.replace(/^ref: refs\/heads\//, '').slice(0, 40);
      } catch {
        return undefined;
      }
    }
    if (dirname(dir) === dir) return undefined;
  }
}

/** One answer, no screen. Whatever would ask is denied, so a script never waits for a person. */
export async function printOnce(
  api: ChatApi,
  args: ChatArgs,
  cwd: string,
  ctx: Pick<CliContext, 'out' | 'err'>
): Promise<number> {
  const chat = await api.create({
    cwd,
    ...(args.model !== undefined ? { model: args.model } : {}),
    ...(args.mode !== undefined ? { mode: args.mode } : {}),
  });
  const stop = new AbortController();
  let sent = false;
  let code = 1;
  let failure: unknown;
  const onEvent = (event: ChatEvent): void => {
    if (args.json) ctx.out(JSON.stringify(event));
    if (event.type === 'snapshot' && !sent) {
      sent = true;
      api.send(chat.id, args.print!, true).catch((e: unknown) => {
        failure = e;
        stop.abort();
      });
    } else if (event.type === 'approval.requested')
      void api.answer(chat.id, event.approval.id, 'deny').catch(() => undefined);
    else if (event.type === 'turn.done' || event.type === 'turn.error') {
      const { turn } = event;
      const text = turn.items.flatMap((i) => (i.type === 'text' ? [i.text] : [])).at(-1) ?? '';
      if (!args.json && text !== '') ctx.out(text);
      if (turn.problem !== undefined && !args.json) {
        ctx.err(turn.problem.text);
        if (args.verbose && turn.problem.details !== undefined) ctx.err(turn.problem.details);
      }
      code = event.type === 'turn.done' && turn.state === 'done' ? 0 : 1;
      stop.abort();
    }
  };
  const onInterrupt = (): void => void api.stop(chat.id).finally(() => stop.abort());
  process.once('SIGINT', onInterrupt);
  try {
    await api.follow(chat.id, onEvent, () => undefined, stop.signal);
  } finally {
    process.off('SIGINT', onInterrupt);
  }
  if (failure !== undefined) throw failure;
  return code;
}

async function choose(api: ChatApi, args: ChatArgs, cwd: string): Promise<ChatSummary> {
  const old = args.resume === undefined ? [] : (await api.list(cwd)).filter((c) => c.title !== '');
  const made = (): Promise<ChatSummary> =>
    api.create({
      cwd,
      ...(args.model !== undefined ? { model: args.model } : {}),
      ...(args.mode !== undefined ? { mode: args.mode } : {}),
    });
  if (args.resume === 'last') {
    const last = [...old].sort((a, b) => b.updatedAt - a.updatedAt)[0];
    return last ?? made();
  }
  if (args.resume === 'pick' && old.length > 0) {
    const rows = old.map((c) => `${c.title}  ${new Date(c.updatedAt).toLocaleString()}`);
    return old[rows.indexOf(await ask(message('chat.pick'), rows))]!;
  }
  return made();
}

/** The wheel scrolls the chat. Not from inside the screen: what it writes while it closes is lost, and the mouse would stay on in the user's shell. */
const mouse = (on: boolean): void => {
  if (process.stdout.isTTY) process.stdout.write(`\u001b[?1000${on ? 'h' : 'l'}\u001b[?1006${on ? 'h' : 'l'}`);
};
const mouseOff = (): void => mouse(false);

/** `run` starts another `uas` command, e.g. when the user types `/add x`. */
export async function startChat(
  args: ChatArgs,
  ctx: CliContext,
  run: (argv: readonly string[]) => Promise<number>
): Promise<number> {
  try {
    const api = await chatClient(ctx);
    if (args.print !== undefined) return await printOnce(api, args, ctx.cwd, ctx);
    let id = (await choose(api, args, ctx.cwd)).id;
    for (;;) {
      const chat = await api.get(id);
      let next: readonly string[] | undefined;
      mouse(true);
      process.once('exit', mouseOff); // also after a crash
      const screen = render(
        <App
          api={api}
          chat={chat}
          cwd={ctx.cwd}
          branch={gitBranch(ctx.cwd)}
          version={UAS_VERSION}
          onCommand={(argv) => {
            next = argv;
            screen.unmount();
          }}
          onExit={(c) => (id = c.id)}
        />,
        { alternateScreen: true, exitOnCtrlC: false, kittyKeyboard: { mode: 'auto' } }
      );
      await screen.waitUntilExit().finally(mouseOff);
      process.off('exit', mouseOff);
      if (next === undefined) break;
      await run(next);
      // The chat covers the terminal again: first let the user read what the command said.
      await ask(message('setup.enter'), [message('setup.next')], false, { inline: true }).catch(() => undefined);
    }
    const last = await api.get(id);
    if (last.turns.length > 0) ctx.out(message('chat.bye'));
    else await api.remove(id).catch(() => undefined); // an empty chat is no chat
    return 0;
  } catch (error) {
    if (error instanceof Cancelled) return 1;
    const known = error instanceof ServiceCallError && error.status < 500;
    const problem = known ? { text: error.message, details: undefined } : explain(error, 'chat');
    ctx.err(problem.text);
    if (problem.details !== undefined)
      ctx.err(args.verbose ? problem.details : `${message('setup.details')}: --verbose`);
    return 1;
  }
}
