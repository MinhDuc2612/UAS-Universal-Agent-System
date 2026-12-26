/**
 * UAS — Benchmarks over the eval scenarios (EV-002).
 *
 * Each model runs every scenario as an eval run of its own (EV-001: the same
 * temp folders, graders, budget and per-task cap). One row per model sums
 * that run up in the shape of `uas models bench` (LMH-007), and the rows rank
 * the same way: pass rate, then a model that answered, then speed.
 */
import { rankBench, type BenchResult } from '../intelligence/model-hub/benchmark.js';
import type { UasRuntime } from '../runtime/factory.js';
import type { StorageBackend } from '../runtime/storage/index.js';
import { checkJudges, newEvalId, runEval, type EvalRun, type Scenario } from './eval-harness.js';

/** One model's numbers, and the eval run that holds its grades. */
export interface BenchRow extends BenchResult {
  readonly evalRun: string;
}

export interface BenchRun {
  readonly id: string;
  readonly models: readonly string[];
  readonly judge?: string;
  readonly scenarios: readonly string[];
  readonly startedAt: string;
  readonly finishedAt?: string;
  readonly status: 'running' | 'done';
  /** Best first; a row is added as each model finishes. */
  readonly rows: readonly BenchRow[];
}

export interface BenchRunOptions {
  readonly models: readonly string[];
  readonly judge?: string | undefined;
  readonly id?: string;
}

const RUNS = 'eval/bench/';

export const newBenchId = (): string => `bench-${newEvalId()}`;
export const getBenchRun = (storage: StorageBackend, id: string): BenchRun | undefined =>
  storage.get<BenchRun>(RUNS + id);
/** Saved benchmarks, newest first. */
export const listBenchRuns = (storage: StorageBackend): BenchRun[] =>
  storage
    .keys(RUNS)
    .sort()
    .reverse()
    .flatMap((k) => storage.get<BenchRun>(k) ?? []);

/** One eval run as a row. Time and speed count only the scenarios that ran to the end. */
export function benchRow(run: EvalRun): BenchRow {
  const answered = run.results.filter((r) => r.error === undefined);
  const firstError = run.results.find((r) => r.error !== undefined)?.error;
  const ms = answered.reduce((n, r) => n + r.ms, 0);
  const outputTokens = run.results.reduce((n, r) => n + r.outputTokens, 0);
  return {
    model: run.model,
    calls: run.total,
    errors: run.total - answered.length,
    passed: run.passed,
    scored: run.total,
    avgMs: answered.length > 0 ? ms / answered.length : 0,
    tokensPerSec: ms > 0 ? outputTokens / (ms / 1000) : 0,
    inputTokens: run.results.reduce((n, r) => n + r.inputTokens, 0),
    outputTokens,
    costUsd: run.results.reduce((n, r) => n + r.costUsd, 0),
    ...(firstError !== undefined ? { firstError } : {}),
    evalRun: run.id,
  };
}

/** Run the scenarios on each model in turn. Checks every model's judge before the first call. */
export async function runBenchmark(
  runtime: UasRuntime,
  scenarios: readonly Scenario[],
  options: BenchRunOptions
): Promise<BenchRun> {
  if (options.models.length === 0) throw new Error('Give at least one model to compare.');
  for (const model of options.models) checkJudges(scenarios, model, options.judge);
  let run: BenchRun = {
    id: options.id ?? newBenchId(),
    models: options.models,
    ...(options.judge !== undefined ? { judge: options.judge } : {}),
    scenarios: scenarios.map((s) => s.id),
    startedAt: new Date().toISOString(),
    status: 'running',
    rows: [],
  };
  runtime.storage.set(RUNS + run.id, run);
  for (const model of options.models) {
    const evalRun = await runEval(runtime, scenarios, { model, judge: options.judge });
    run = { ...run, rows: rankBench([...run.rows, benchRow(evalRun)]) };
    runtime.storage.set(RUNS + run.id, run);
  }
  run = { ...run, status: 'done', finishedAt: new Date().toISOString() };
  runtime.storage.set(RUNS + run.id, run);
  return run;
}
