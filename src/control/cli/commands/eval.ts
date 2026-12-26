/**
 * UAS — `uas eval` (EV-001): run the scenarios in `evals/` on one model and
 * grade them, or list past runs. Exit 0 when every scenario passed, 1 when one
 * failed, 2 for a usage or scenario-file problem.
 *
 * `uas eval bench` (EV-002) runs them on several models and prints the
 * `uas models bench` table, best first. Exit 0 when a model answered.
 *
 * `uas eval from-commit` (EV-006) writes a scenario from a past commit of the
 * project: the model redoes the change, and the project's tests grade it.
 *
 * `uas eval self` (EV-001, ECC agent-self-evaluation) rates an answer on 5
 * axes. It is a reflection step, not a gate: it always exits 0 once rated.
 */
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { flagString, runtimeFor } from '../index.js';
import type { Command, ParsedArgs, CliContext } from '../index.js';
import { getBenchRun, listBenchRuns, runBenchmark } from '../../../evaluation/benchmarks.js';
import { checkLines, runScheduledCheck, setBaseline } from '../../../evaluation/continuous.js';
import { listEvalRuns, loadScenarios, parseScenario, runEval } from '../../../evaluation/eval-harness.js';
import { rateWithModel, selfEvaluate, type Scorecard } from '../../../evaluation/self-eval.js';
import { benchTable } from './models.js';

const USAGE =
  'uas eval run [scenario...] --model <id> [--judge <id>] | uas eval bench <model,model,...> [scenario...] [--judge <id>] | uas eval from-commit <commit> [--test <command>] [--name <id>] | uas eval baseline [bench-id] | uas eval check | uas eval list | uas eval self --output <file> [--task <text>] [--model <id>]';
const message = (err: unknown): string => (err instanceof Error ? err.message : String(err));

async function run(args: ParsedArgs, ctx: CliContext): Promise<number> {
  const model = flagString(args, 'model');
  if (model === undefined) {
    ctx.err(`--model <id> is required: pick the model to test.\nusage: ${USAGE}`);
    return 2;
  }
  const judge = flagString(args, 'judge');
  let scenarios;
  try {
    scenarios = loadScenarios(join(ctx.cwd, 'evals'), args.positionals.slice(1));
  } catch (err) {
    ctx.err(message(err));
    return 2;
  }
  const { runtime, close } = runtimeFor(ctx);
  try {
    ctx.out(`${scenarios.length} scenario(s) on ${model}:`);
    const result = await runEval(runtime, scenarios, { model, judge });
    const w = Math.max(...result.results.map((r) => r.scenario.length));
    for (const r of result.results) {
      ctx.out(
        `${r.passed ? 'PASS' : 'FAIL'}  ${r.scenario.padEnd(w)}  ${(r.ms / 1000).toFixed(1)}s  ${r.inputTokens + r.outputTokens} tokens  $${r.costUsd.toFixed(4)}`
      );
      if (r.error !== undefined) ctx.out(`      error: ${r.error}`);
      for (const g of r.grades) if (!g.passed) ctx.out(`      ${g.grader}: ${g.detail}`);
    }
    ctx.out(`${result.passed}/${result.total} passed. Saved as run ${result.id}.`);
    return result.passed === result.total ? 0 : 1;
  } catch (err) {
    ctx.err(message(err));
    return 2;
  } finally {
    if (close) runtime.close();
  }
}

async function bench(args: ParsedArgs, ctx: CliContext): Promise<number> {
  const models = (args.positionals[1] ?? '')
    .split(',')
    .map((m) => m.trim())
    .filter((m) => m !== '');
  if (models.length === 0) {
    ctx.err(`usage: ${USAGE}`);
    return 2;
  }
  let scenarios;
  try {
    scenarios = loadScenarios(join(ctx.cwd, 'evals'), args.positionals.slice(2));
  } catch (err) {
    ctx.err(message(err));
    return 2;
  }
  const { runtime, close } = runtimeFor(ctx);
  try {
    const result = await runBenchmark(runtime, scenarios, { models, judge: flagString(args, 'judge') });
    ctx.out(`${scenarios.length} scenario(s) per model, best first:`);
    for (const line of benchTable(result.rows)) ctx.out(line);
    ctx.out(`Saved as ${result.id}.`);
    return result.rows.some((r) => r.errors < r.calls) ? 0 : 1;
  } catch (err) {
    ctx.err(message(err));
    return 2;
  } finally {
    if (close) runtime.close();
  }
}

/** EV-005: save a benchmark (the newest by default) as the baseline scheduled runs compare with. */
function baseline(args: ParsedArgs, ctx: CliContext): number {
  const { runtime, close } = runtimeFor(ctx);
  try {
    const id = args.positionals[1];
    const bench = id !== undefined ? getBenchRun(runtime.storage, id) : listBenchRuns(runtime.storage)[0];
    if (bench === undefined) {
      ctx.err(
        id !== undefined ? `No benchmark ${id}.` : 'No benchmark yet. Run one first: uas eval bench <model,model>'
      );
      return 2;
    }
    const saved = setBaseline(runtime.storage, bench);
    const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;
    const scenarios = new Set(Object.values(saved.results).flatMap((r) => Object.keys(r))).size;
    ctx.out(
      `Baseline: ${bench.id} (${plural(Object.keys(saved.results).length, 'model')}, ${plural(scenarios, 'scenario')}).`
    );
    return 0;
  } finally {
    if (close) runtime.close();
  }
}

/** EV-005: run the configured schedule once now (also for CI). Exit 1 on a regression. */
async function check(ctx: CliContext): Promise<number> {
  const schedule = ctx.config.eval.schedule;
  if (schedule.models.length === 0) {
    ctx.err('Set eval.schedule.models in the config first: the models to check.');
    return 2;
  }
  const { runtime, close } = runtimeFor(ctx);
  try {
    const result = await runScheduledCheck(runtime, schedule);
    for (const line of checkLines(result)) ctx.out(line.charAt(0).toUpperCase() + line.slice(1));
    return result.regressions.length > 0 ? 1 : 0;
  } catch (err) {
    ctx.err(message(err));
    return 2;
  } finally {
    if (close) runtime.close();
  }
}

/** The project's `npm test`, when package.json has a test script. */
function npmTest(cwd: string): string | undefined {
  try {
    const pkg = JSON.parse(readFileSync(join(cwd, 'package.json'), 'utf8')) as { scripts?: { test?: unknown } };
    return typeof pkg.scripts?.test === 'string' ? 'npm test' : undefined;
  } catch {
    return undefined;
  }
}

function fromCommit(args: ParsedArgs, ctx: CliContext): number {
  const ref = args.positionals[1];
  if (ref === undefined) {
    ctx.err(`usage: ${USAGE}`);
    return 2;
  }
  const git = (a: string[]) => spawnSync('git', ['-C', ctx.cwd, ...a], { encoding: 'utf8' });
  const sha = ref.startsWith('-') ? '' : git(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]).stdout.trim();
  if (sha === '') {
    ctx.err(`${ref} is not a commit in this project.`);
    return 2;
  }
  const test = flagString(args, 'test') ?? npmTest(ctx.cwd);
  if (test === undefined) {
    ctx.err("Give --test <command>: the command that runs this project's tests.");
    return 2;
  }
  const id = flagString(args, 'name') ?? `commit-${sha.slice(0, 7)}`;
  const text = git(['log', '-1', '--format=%B', sha]).stdout.trim();
  const scenario = {
    description: `Redo commit ${sha.slice(0, 7)}: ${text.split('\n')[0]}`,
    commit: sha,
    task: `${text}\n\nMake this change. The tests for it are already in place: change the code so that they pass.`,
    graders: [{ type: 'command', run: test }],
  };
  try {
    if (!/^[\w.-]+$/.test(id)) throw new Error(`--name ${id}: use letters, digits, ".", "_" and "-" only`);
    parseScenario(id, scenario);
  } catch (err) {
    ctx.err(message(err));
    return 2;
  }
  mkdirSync(join(ctx.cwd, 'evals'), { recursive: true });
  writeFileSync(join(ctx.cwd, 'evals', `${id}.json`), `${JSON.stringify(scenario, null, 2)}\n`);
  ctx.out(`Wrote evals/${id}.json.`);
  ctx.out(`Compare models on it: uas eval bench <model,model> ${id}`);
  return 0;
}

/** `uas eval self`: a 5-axis scorecard for an answer. Rules by default; a model only with `--model` (a paid call). */
async function self(args: ParsedArgs, ctx: CliContext): Promise<number> {
  const file = flagString(args, 'output');
  if (file === undefined) {
    ctx.err(`--output <file> is required: the answer to rate.\nusage: ${USAGE}`);
    return 2;
  }
  let output: string;
  try {
    output = readFileSync(resolve(ctx.cwd, file), 'utf8');
  } catch (err) {
    ctx.err(message(err));
    return 2;
  }
  const task = flagString(args, 'task');
  const model = flagString(args, 'model');
  let card: Scorecard;
  if (model === undefined) card = selfEvaluate(output, task);
  else {
    const { runtime, close } = runtimeFor(ctx);
    try {
      card = await rateWithModel(runtime, model, output, task);
    } catch (err) {
      ctx.err(message(err));
      return 1;
    } finally {
      if (close) runtime.close();
    }
  }
  ctx.out(`Self-evaluation (${card.source})${card.summary ? `: ${card.summary}` : ''}`);
  for (const a of card.axes) ctx.out(`  ${a.axis.padEnd(14)} ${a.score}/5  ${a.evidence.join('; ')}`);
  ctx.out(`Overall: ${card.overall.toFixed(1)}`);
  ctx.out(card.improvements.length > 0 ? 'Improve:' : 'Improve: nothing found.');
  card.improvements.forEach((text, i) => ctx.out(`  ${i + 1}. ${text}`));
  return 0;
}

export const evalCommand: Command = {
  name: 'eval',
  description: 'run eval scenarios from evals/ and grade them',
  usage: USAGE,
  async run(args: ParsedArgs, ctx: CliContext): Promise<number> {
    const action = args.positionals[0];
    if (action === 'run') return run(args, ctx);
    if (action === 'bench') return bench(args, ctx);
    if (action === 'from-commit') return fromCommit(args, ctx);
    if (action === 'baseline') return baseline(args, ctx);
    if (action === 'check') return check(ctx);
    if (action === 'self') return self(args, ctx);
    if (action !== 'list') {
      ctx.err(`usage: ${USAGE}`);
      return 2;
    }
    const { runtime, close } = runtimeFor(ctx);
    try {
      const runs = listEvalRuns(runtime.storage);
      if (runs.length === 0) ctx.out('(no eval runs yet)');
      for (const r of runs) ctx.out(`${r.id}  ${r.model}  ${r.passed}/${r.total}  ${r.startedAt}  ${r.status}`);
      return 0;
    } finally {
      if (close) runtime.close();
    }
  },
};
