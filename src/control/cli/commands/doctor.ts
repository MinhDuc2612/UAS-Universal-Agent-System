/**
 * UAS — `uas doctor` command (CC-001, Phase 7g).
 *
 * One line first: everything works, or how many problems there are. Then each
 * check. In a terminal it offers each safe fix and asks before it does it;
 * `--fix` does them all. Exits 0 when all checks pass, 1 when any fail.
 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { runDoctorChecks, runDoctorFix, type DoctorCheck } from '../../../runtime/doctor.js';
import { resolveHomeDir } from '../../../runtime/factory.js';
import { unmatchedErrors } from '../../../infrastructure/observability/unmatched.js';
import { loadConfig } from '../../../infrastructure/config/index.js';
import { explain, message, say } from '../../messages/index.js';
import { ensureService, serviceRuns } from '../../service.js';
import { flagBool, type Command, type ParsedArgs, type CliContext } from '../index.js';
import { ask } from '../prompt.js';

/** UAS that stopped by itself leaves its file behind. When it never ran, there is nothing to repair. */
async function serviceCheck(home: string): Promise<DoctorCheck> {
  if (!existsSync(join(home, 'service.json')))
    return { name: 'service', ok: true, detail: 'not running; it starts when you need it' };
  if (await serviceRuns(home)) return { name: 'service', ok: true, detail: 'running' };
  return {
    name: 'service',
    ok: false,
    detail: join(home, 'service.json'),
    key: 'msg.serviceDown',
    action: { label: 'msg.start', fix: 'start-service' },
  };
}

export const doctorCommand: Command = {
  name: 'doctor',
  description: 'Check that everything works, and fix it',
  usage: 'uas doctor [--fix] [--errors] [--json]',
  async run(args: ParsedArgs, ctx: CliContext): Promise<number> {
    const home = ctx.globalDir ?? resolveHomeDir(ctx.config);
    if (flagBool(args, 'errors')) {
      const rows = unmatchedErrors(home).slice(0, 10);
      if (rows.length === 0) ctx.out(message('chat.nothing'));
      for (const r of rows)
        ctx.out(`${String(r.count).padStart(5)}  ${[r.errorClass, r.code, r.step].filter(Boolean).join(' · ')}`);
      return 0;
    }
    const look = async (config = ctx.config): Promise<DoctorCheck[]> => [
      ...(await runDoctorChecks(config, ctx.cwd, { globalDir: home, mcp: true })),
      await serviceCheck(home),
    ];
    let checks = await look();
    const tty = process.stdin.isTTY === true && process.stdout.isTTY === true;
    const all = flagBool(args, 'fix');
    let fixed = false;
    for (const { key, values, action, detail } of checks) {
      if (action?.fix === undefined || !(all || (tty && !flagBool(args, 'json')))) continue;
      const text = key === undefined ? detail : say(key, values);
      if (!all) {
        const yes = message(action.label);
        const answer = await ask(`${text} ${message('status.sure')}`, [yes, message('setup.skip')]);
        if (answer !== yes) continue;
      }
      try {
        if (action.fix === 'start-service') await ensureService(home);
        else await runDoctorFix(action.fix, ctx.config, ctx.cwd, home);
        fixed = true;
        ctx.out(`${text} ${message('status.fixed')}`);
      } catch (error) {
        const { text: why, details } = explain(error, 'doctor');
        ctx.err(why);
        if (details !== undefined) ctx.err(`  ${details}`);
      }
    }
    if (fixed)
      checks = await look(ctx.globalDir === undefined ? ctx.config : loadConfig({ cwd: ctx.cwd, globalDir: home }));
    const problems = checks.filter((c) => !c.ok);
    if (flagBool(args, 'json')) {
      ctx.out(JSON.stringify({ checks }, null, 2));
      return problems.length === 0 ? 0 : 1;
    }
    ctx.out(problems.length === 0 ? message('status.ok') : say('status.problems', { count: problems.length }));
    for (const c of problems) {
      ctx.out(`✗ ${c.key === undefined ? `${c.name}: ${c.detail}` : say(c.key, c.values)}`);
      const next = c.action?.command ?? (c.action?.fix !== undefined ? 'uas doctor --fix' : undefined);
      if (next !== undefined) ctx.out(`  ${message(c.action!.label)}: ${next}`);
    }
    ctx.out('');
    ctx.out(`${message('setup.details')}:`);
    for (const c of checks) ctx.out(`${c.ok ? '✓' : '✗'} ${c.name}: ${c.detail}`);
    return problems.length === 0 ? 0 : 1;
  },
};
