/**
 * `uas add`, `uas list`, `uas remove`, and `uas update <item>`: the Store in the terminal.
 *
 *   uas add superpowers
 *   uas add github.com/owner/repo
 *   uas add ./my-skills --only skill:notes
 *   uas add context7 --yes --on mcp:context7      for scripts
 *   uas add <x> --dry-run --json                  the safety card as data
 */
import { createInterface } from 'node:readline/promises';
import { resolve } from 'node:path';
import {
  webParts,
  type AddPlan,
  type CatalogPack,
  type InstalledItem,
  type PlanPart,
  type PluginChoice,
} from '../../../ecosystem/store/contract.js';
import { explain, message, say } from '../../messages/index.js';
import { connect, ServiceCallError, type Call } from '../client.js';
import { ask, Cancelled } from '../prompt.js';
import type { CliContext, Command, ParsedArgs } from '../index.js';

/** A download can take a minute. */
const SLOW_MS = 90_000;
const SWITCHES = new Set(['yes', 'json', 'dry-run', 'all', 'verbose']);

/** `--yes thing` means the switch `--yes` and the word `thing`, not a value. */
function read(args: ParsedArgs): {
  words: string[];
  on: (name: string) => boolean;
  list: (name: string) => string[] | undefined;
} {
  const words = [...args.positionals];
  const flags = new Map(args.flags);
  for (const [name, value] of args.flags) {
    if (!SWITCHES.has(name) || typeof value !== 'string') continue;
    if (value !== 'true') words.push(value);
    flags.set(name, true);
  }
  return {
    words,
    on: (name) => flags.get(name) === true,
    list: (name) => {
      const v = flags.get(name);
      return typeof v === 'string'
        ? v
            .split(',')
            .map((s) => s.trim())
            .filter((s) => s !== '')
        : undefined;
    },
  };
}

const interactive = (): boolean => process.stdin.isTTY === true && process.stdout.isTTY === true;

/** Text from a downloaded project must not control the terminal. */
const clean = (s: string): string => s.replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, ' ');
const short = (s: string, n = 90): string => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

export function cardLines(plan: AddPlan): string[] {
  const row = (key: string, text: string): string => `  ${message(`store.${key}`)}: ${clean(text)}`;
  const can = [
    message('store.canRead'),
    ...(plan.can.run ? [message('store.canRun')] : []),
    ...(plan.can.internet ? [message('store.canInternet')] : []),
    ...(plan.can.keys.length > 0 ? [say('store.canKeys', { keys: plan.can.keys.join(', ') })] : []),
  ];
  const part = (p: PlanPart): string => {
    const note =
      p.blocked !== undefined
        ? say('store.blocked', { reason: p.blocked })
        : p.runs !== undefined
          ? `${say('store.runs', { command: p.runs })} (${message('store.off')})`
          : p.risky
            ? message('store.off')
            : (p.site ?? short(p.description));
    return `    ${p.blocked !== undefined ? '✗' : '•'} ${clean(p.id)}${note !== '' ? `  ${clean(note)}` : ''}`;
  };
  const u = plan.update;
  return [
    clean(plan.name),
    ...(plan.description !== '' ? [`  ${clean(short(plan.description, 160))}`] : []),
    row('from', plan.from),
    row('version', plan.version),
    row('license', plan.licenseOk ? plan.license : message('store.licenseNone')),
    row('signature', message(`store.${plan.signature === 'trusted' ? 'signed' : plan.signature}`)),
    row('can', can.join(' · ')),
    row('scan', message(plan.scan.ok ? 'store.scanOk' : 'store.scanBad')),
    ...plan.scan.findings
      .filter((f) => f.severity === 'block')
      .slice(0, 5)
      .map((f) => `    ! ${clean(f.file)}:${f.line} ${clean(f.message)}`),
    ...(u !== undefined
      ? [`  ${say('store.changes', { added: u.added.length, changed: u.changed.length, removed: u.removed.length })}`]
      : []),
    ...(u !== undefined && u.newRisks.length > 0 ? [row('newRisk', u.newRisks.join(', '))] : []),
    `  ${message('store.inside')} (${plan.parts.length})`,
    ...plan.parts.slice(0, 25).map(part),
    ...(plan.parts.length > 25 ? [`    … +${plan.parts.length - 25}`] : []),
  ];
}

/** Tick parts on and off until the user says "Add". */
async function pick(parts: readonly PlanPart[]): Promise<string[]> {
  const chosen = new Set(parts.map((p) => p.id));
  let index = 0;
  for (;;) {
    const done = `${message('store.add')} (${chosen.size})`;
    const rows = parts.map((p) => `${chosen.has(p.id) ? '[x]' : '[ ]'} ${clean(p.id)}`);
    const answer = await ask(message('store.pick'), [done, ...rows], false, { index });
    if (answer === done) return [...chosen];
    // The next question starts on the same row.
    index = rows.indexOf(answer) + 1;
    const id = parts[index - 1]!.id;
    if (!chosen.delete(id)) chosen.add(id);
  }
}

async function install(ctx: CliContext, call: Call, plan: AddPlan, args: ReturnType<typeof read>): Promise<number> {
  const open = plan.parts.filter((p) => p.blocked === undefined);
  let only = args.list('only') ?? open.map((p) => p.id);
  const on = args.list('on') ?? [];
  const values: Record<string, string> = {};
  const talk = interactive() && !args.on('yes');
  if (!talk && !args.on('yes')) {
    ctx.err('Add --yes to confirm.');
    return 2;
  }
  if (talk) {
    const [add, some, cancel] = [message('store.add'), message('store.pick'), message('store.cancel')];
    const answer = await ask(plan.name, open.length > 1 ? [add, some, cancel] : [add, cancel], false, {
      lines: cardLines(plan),
    });
    if (answer === cancel) return 1;
    if (answer === some) only = await pick(open);
    for (const p of open) {
      if (!only.includes(p.id) || on.includes(p.id) || p.kind !== 'mcp') continue;
      const question =
        p.site !== undefined
          ? say('store.site', { site: p.site })
          : say('store.runs', { command: clean(p.runs ?? '') });
      // Off is the first answer: a quick Enter never starts a program.
      const yes = `${message('store.on')}: ${p.name}`;
      if ((await ask(question, [message('store.off'), yes])) === yes) on.push(p.id);
    }
  }
  const needs = plan.needs.filter((n) => only.includes(n.part) && on.includes(n.part));
  if (needs.length > 0 && !talk) {
    // For scripts: one line per value on stdin, in the order of the card.
    const lines = createInterface({ input: ctx.stdio?.input ?? process.stdin });
    const given: string[] = [];
    for await (const line of lines) if (given.push(line) >= needs.length) break;
    lines.close();
    needs.forEach((n, i) => (values[n.id] = given[i] ?? ''));
  } else
    for (const n of needs) values[n.id] = await ask(say('store.value', { label: clean(n.label) }), undefined, n.secret);

  const { item } = await call<{ item: InstalledItem }>(
    'store/add',
    'POST',
    { token: plan.token, only, on, values },
    SLOW_MS
  );
  if (args.on('json')) ctx.out(JSON.stringify(item, null, 2));
  else {
    ctx.out(say('store.done', { name: clean(item.name) }));
    for (const p of item.parts.filter((x) => !x.on)) ctx.out(`  ${message('store.off')}: ${clean(p.id)}`);
  }
  return 0;
}

/** Add everything in a starter pack that is not there yet. `confirm` sees all the cards first. */
export async function addPack(
  call: Call,
  pack: CatalogPack,
  confirm: (plans: readonly AddPlan[]) => Promise<boolean>
): Promise<string[]> {
  const { items } = await call<{ items: InstalledItem[] }>('store/installed');
  const plans: AddPlan[] = [];
  for (const input of pack.entries.filter((e) => !items.some((i) => i.id === e)))
    plans.push((await call<{ plan: AddPlan }>('store/add', 'POST', { input, dryRun: true }, SLOW_MS)).plan);
  if (plans.length === 0 || !(await confirm(plans))) return [];
  for (const plan of plans) await call('store/add', 'POST', { token: plan.token, on: webParts(plan) }, SLOW_MS);
  return plans.map((p) => p.name);
}

/** Run a Store command, and turn any failure into one plain line. */
async function safely(ctx: CliContext, verbose: boolean, work: () => Promise<number>): Promise<number> {
  try {
    return await work();
  } catch (err) {
    if (err instanceof Cancelled) return 1;
    if (err instanceof ServiceCallError && err.status === 400) {
      ctx.err(err.message);
      if (err.details !== undefined) ctx.err(verbose ? err.details : `${message('setup.details')}: --verbose`);
      return 1;
    }
    const problem = explain(err, 'store');
    ctx.err(problem.text);
    if (verbose && problem.details !== undefined) ctx.err(problem.details);
    return 1;
  }
}

export const addCommand: Command = {
  name: 'add',
  description: 'Add skills, plugins and MCP servers',
  usage: `uas add <name | GitHub link | folder>

Examples:
  uas add superpowers
  uas add github.com/owner/repo
  uas add ./my-skills

For scripts: [--yes] [--only <part,...>] [--on <part,...>] [--dry-run] [--json] [--verbose]`,
  run(raw, ctx) {
    const args = read(raw);
    return safely(ctx, args.on('verbose'), async () => {
      const [word, ...more] = args.words;
      if (word === undefined || more.length > 0) {
        ctx.err(this.usage);
        return 2;
      }
      const call = await connect(ctx);
      let input = /^\.{1,2}(?:[/\\]|$)/.test(word) ? resolve(ctx.cwd, word) : word;
      let plan: AddPlan | PluginChoice;
      for (;;) {
        ({ plan } = await call<{ plan: AddPlan | PluginChoice }>(
          'store/add',
          'POST',
          { input, dryRun: true },
          SLOW_MS
        ));
        if (!('choose' in plan)) break;
        const { choose } = plan;
        if (args.on('json')) {
          ctx.out(JSON.stringify(plan, null, 2));
          return args.on('dry-run') ? 0 : 2;
        }
        if (!interactive()) {
          ctx.err(message('store.choose'));
          for (const c of choose) ctx.err(`  uas add ${clean(c.input)}  ${clean(short(c.description))}`);
          return 2;
        }
        const rows = choose.map((c) => `${c.name}  ${clean(short(c.description))}`);
        input = choose[rows.indexOf(await ask(message('store.choose'), rows))]!.input;
      }
      if (args.on('json') && args.on('dry-run')) {
        ctx.out(JSON.stringify({ ...plan, token: undefined }, null, 2));
        return 0;
      }
      if (!args.on('json')) for (const line of cardLines(plan)) ctx.out(line);
      return args.on('dry-run') ? 0 : install(ctx, call, plan, args);
    });
  },
};

export const listCommand: Command = {
  name: 'list',
  description: 'Show what is added',
  usage: 'uas list [--json]',
  run(raw, ctx) {
    const args = read(raw);
    return safely(ctx, args.on('verbose'), async () => {
      const { items } = await (await connect(ctx))<{ items: InstalledItem[] }>('store/installed');
      if (args.on('json')) ctx.out(JSON.stringify(items, null, 2));
      else if (items.length === 0) ctx.out(`${message('store.empty')}  uas add superpowers`);
      else
        for (const i of items) {
          ctx.out(`${i.on ? '●' : '○'} ${clean(i.id)}  ${clean(i.version)}  ${clean(i.from)}`);
          if (i.blocked !== undefined) ctx.out(`    ! ${clean(i.blocked)}`);
          for (const p of i.parts)
            if (i.parts.length > 1 || p.on !== i.on) ctx.out(`    ${p.on ? '●' : '○'} ${clean(p.id)}`);
        }
      return 0;
    });
  },
};

export const removeCommand: Command = {
  name: 'remove',
  description: 'Remove something you added',
  usage: 'uas remove <name> [--yes]',
  run(raw, ctx) {
    const args = read(raw);
    return safely(ctx, args.on('verbose'), async () => {
      const [id, ...more] = args.words;
      if (id === undefined || more.length > 0) {
        ctx.err(this.usage);
        return 2;
      }
      if (!args.on('yes')) {
        if (!interactive()) {
          ctx.err('Add --yes to confirm.');
          return 2;
        }
        const [no, yes] = [message('store.cancel'), message('store.remove')];
        if ((await ask(`${id}: ${message('store.confirmRemove')}`, [no, yes])) !== yes) return 1;
      }
      await (
        await connect(ctx)
      )(`store/installed/${encodeURIComponent(id)}`, 'DELETE');
      ctx.out(say('store.removed', { name: id }));
      return 0;
    });
  },
};

/** `uas update <item>` and `uas update --all`. The words `apply`, `build` and `rollback` update UAS itself. */
export function updateItems(raw: ParsedArgs, ctx: CliContext, usage: string): Promise<number> {
  const args = read(raw);
  return safely(ctx, args.on('verbose'), async () => {
    const call = await connect(ctx);
    let ids = args.words;
    if (args.on('all')) {
      const { items } = await call<{ items: InstalledItem[] }>('store/installed');
      ids = items.filter((i) => i.manual !== true).map((i) => i.id);
    }
    if (ids.length === 0) {
      ctx.err(args.on('all') ? message('store.empty') : usage);
      return args.on('all') ? 0 : 2;
    }
    let code = 0;
    for (const id of ids) {
      const path = `store/installed/${encodeURIComponent(id)}/update`;
      const { plan } = await call<{ plan?: AddPlan }>(path, 'POST', {}, SLOW_MS);
      if (plan === undefined) {
        ctx.out(`${id}: ${message('store.latest')}`);
        continue;
      }
      for (const line of cardLines(plan)) ctx.out(line);
      code = (await install(ctx, call, plan, args)) || code;
    }
    return code;
  });
}
