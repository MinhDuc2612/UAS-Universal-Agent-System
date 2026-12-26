/**
 * UAS — `uas harness` (EV-003): Harness² v1. Suggest setting changes, test
 * them on the evals, approve one (written after a backup, checked again,
 * rolled back when worse), reject one, or roll one back by hand. Nothing runs
 * by itself: each step is a command a person types.
 *
 * Exit 0 when the step worked, 1 when it was refused or the change failed
 * its test or was rolled back, 2 for a usage problem.
 */
import { homedir } from 'node:os';
import { join } from 'node:path';
import {
  approve,
  HarnessError,
  listProposals,
  propose,
  reject,
  rollback,
  startTest,
  type Change,
  type Harness,
  type Proposal,
} from '../../../evaluation/harness2/index.js';
import { flagString, runtimeFor } from '../index.js';
import type { CliContext, Command, ParsedArgs } from '../index.js';

const USAGE =
  'uas harness propose [--model <id>] | uas harness test <id> | uas harness list | uas harness approve <id> | uas harness reject <id> | uas harness rollback <id>';
const ACTIONS = ['propose', 'test', 'list', 'approve', 'reject', 'rollback'];

const value = (v: unknown): string => {
  if (v === null || v === undefined) return '(not set)';
  const text = typeof v === 'string' ? v : JSON.stringify(v);
  return text.length > 60 ? `${text.slice(0, 60)}…` : text;
};
const changes = (list: readonly Change[]): string =>
  list.map((c) => `${c.setting}: ${value(c.from)} -> ${value(c.to)}`).join('; ');
const testLine = (p: Proposal): string => {
  const t = p.test;
  if (t === undefined) return p.error !== undefined ? `stopped: ${p.error}` : p.status;
  return p.status === 'failed-test'
    ? `failed its test: ${t.regressions.length > 0 ? `worse on ${t.regressions.join(', ')}` : 'no scenario passed'}`
    : `tested: passed ${t.after.passed} of ${t.after.total} (now ${t.before.passed} of ${t.before.total})`;
};

async function step(h: Harness, args: ParsedArgs, ctx: CliContext): Promise<number> {
  const [action, id] = args.positionals;
  if (action === 'propose') {
    const { proposals, note } = await propose(h, flagString(args, 'model'));
    if (note !== undefined) ctx.out(note);
    for (const p of proposals) ctx.out(`${p.id}  ${changes(p.changes)}\n    ${p.reason}`);
    if (proposals.length > 0) ctx.out(`Test one before you approve it: uas harness test ${proposals[0]!.id}`);
    return 0;
  }
  if (action === 'list') {
    const all = listProposals(h.runtime.storage);
    if (all.length === 0) ctx.out('(no proposals yet) Make some: uas harness propose');
    for (const p of all) ctx.out(`${p.id}  ${p.status}  ${changes(p.changes)}  (${p.reason})`);
    return 0;
  }
  if (id === undefined) {
    ctx.err(`usage: ${USAGE}`);
    return 2;
  }
  if (action === 'test') {
    const p = await startTest(h, id);
    ctx.out(`${p.id}  ${testLine(p)}`);
    return p.status === 'tested' ? 0 : 1;
  }
  if (action === 'approve') {
    const { proposal, verified } = approve(h, id);
    ctx.out(proposal.backup ? `Applied. Backup: ${proposal.backup}` : 'Applied.');
    ctx.out('Running the evals once more…');
    const done = await verified;
    if (done.status === 'rolled-back') {
      ctx.out(`Rolled back: the evals got worse on ${done.verify?.regressions.join(', ') ?? '?'}.`);
      return 1;
    }
    ctx.out(
      done.verify !== undefined
        ? `Checked after the apply: passed ${done.verify.passed} of ${done.verify.total}.`
        : `Kept, but the check stopped: ${done.error ?? '?'}`
    );
    return 0;
  }
  if (action === 'reject') {
    reject(h, id);
    ctx.out(`Rejected ${id}.`);
    return 0;
  }
  const p = rollback(h, id);
  ctx.out(p.backup ? `Rolled back: ${p.backup} is the config again.` : `Rolled back ${id}.`);
  return 0;
}

export const harnessCommand: Command = {
  name: 'harness',
  description: 'suggest setting changes, test them on the evals, and apply one you approve',
  usage: USAGE,
  async run(args: ParsedArgs, ctx: CliContext): Promise<number> {
    if (!ACTIONS.includes(args.positionals[0] ?? '')) {
      ctx.err(`usage: ${USAGE}`);
      return 2;
    }
    const { runtime, close } = runtimeFor(ctx);
    const h: Harness = {
      runtime,
      globalDir: ctx.globalDir ?? join(homedir(), '.uas'),
      runtimeFor: ctx.harnessRuntime,
      actor: 'cli',
    };
    try {
      return await step(h, args, ctx);
    } catch (err) {
      ctx.err(err instanceof Error ? err.message : String(err));
      return err instanceof HarnessError && err.status !== 400 ? 1 : 2;
    } finally {
      if (close) runtime.close();
    }
  },
};
