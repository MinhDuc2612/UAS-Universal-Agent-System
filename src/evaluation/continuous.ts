/**
 * UAS — Continuous benchmarking (EV-005).
 *
 * `eval.schedule` in the config (off by default) makes `uas serve` run a
 * benchmark (EV-002) every few hours and compare it with a saved baseline. A
 * scenario that passed in the baseline and fails now is a regression: it is
 * recorded in the audit log as `eval.regression`, and the notification
 * channels (IF-004) send it on. Each run is a normal benchmark, so the budget
 * and the per-task cap apply to every scenario.
 *
 * The baseline moves only with `uas eval baseline`; a scheduled run only adds
 * the (model, scenario) pairs it does not have yet.
 */
import { join } from 'node:path';
import type { UasRuntime } from '../runtime/factory.js';
import type { StorageBackend } from '../runtime/storage/index.js';
import { runBenchmark, type BenchRun } from './benchmarks.js';
import { getEvalRun, loadScenarios } from './eval-harness.js';

/** The `eval.schedule` config section. */
export interface EvalSchedule {
  readonly enabled: boolean;
  readonly everyHours: number;
  readonly models: readonly string[];
  /** Scenario ids in `evals/`; empty = all. */
  readonly scenarios: readonly string[];
  readonly judge?: string | undefined;
  /** How much of a model's compared scenarios may newly fail (0 to 1) before it is a regression. */
  readonly tolerance: number;
}

/** Per model, per scenario: passed. Only graded results (a run that stopped with an error is left out). */
type Results = Record<string, Record<string, boolean>>;

export interface Baseline {
  readonly benchId: string;
  readonly savedAt: string;
  readonly results: Results;
}

export interface Regression {
  readonly model: string;
  /** Passed in the baseline, fail now. */
  readonly scenarios: readonly string[];
  /** Scenarios graded both in the baseline and now. */
  readonly compared: number;
}

export interface CheckResult {
  readonly at: string;
  readonly benchId: string;
  readonly baseline: 'new' | 'kept';
  readonly regressions: readonly Regression[];
  /** Failed in the baseline, pass now: `uas eval baseline` keeps them. */
  readonly improved: number;
  /** Scenarios that stopped with an error (no answer to grade). */
  readonly unanswered: number;
}

const BASELINE = 'eval/baseline';
const LAST = 'eval/schedule/last';
const ACTOR = 'eval-schedule';

export const getBaseline = (storage: StorageBackend): Baseline | undefined => storage.get<Baseline>(BASELINE);
export const lastCheck = (storage: StorageBackend): CheckResult | undefined => storage.get<CheckResult>(LAST);

function results(storage: StorageBackend, bench: BenchRun): { results: Results; unanswered: number } {
  const out: Results = {};
  let unanswered = 0;
  for (const row of bench.rows) {
    for (const r of getEvalRun(storage, row.evalRun)?.results ?? []) {
      if (r.error !== undefined) unanswered += 1;
      else (out[row.model] ??= {})[r.scenario] = r.passed;
    }
  }
  return { results: out, unanswered };
}

/** Save `bench` as the baseline. */
export function setBaseline(storage: StorageBackend, bench: BenchRun): Baseline {
  const baseline: Baseline = {
    benchId: bench.id,
    savedAt: new Date().toISOString(),
    results: results(storage, bench).results,
  };
  storage.set(BASELINE, baseline);
  return baseline;
}

/** The regressions of `now` against `base`, and how many scenarios improved. */
export function compareResults(
  base: Results,
  now: Results,
  tolerance: number
): { regressions: Regression[]; improved: number } {
  const regressions: Regression[] = [];
  let improved = 0;
  for (const [model, scenarios] of Object.entries(now)) {
    const was = base[model] ?? {};
    const compared = Object.keys(scenarios).filter((s) => s in was);
    const failing = compared.filter((s) => was[s] === true && scenarios[s] === false).sort();
    improved += compared.filter((s) => was[s] === false && scenarios[s] === true).length;
    if (failing.length > 0 && failing.length / compared.length > tolerance) {
      regressions.push({ model, scenarios: failing, compared: compared.length });
    }
  }
  return { regressions, improved };
}

const describe = (r: Regression): { target: string; outcome: string } => ({
  target: `${r.model}: ${r.scenarios.join(', ')}`,
  outcome: `${r.scenarios.length} of ${r.compared} scenarios now fail`,
});

/** One scheduled run: benchmark the schedule's models, compare with the baseline, and record each regression. */
export async function runScheduledCheck(runtime: UasRuntime, schedule: EvalSchedule): Promise<CheckResult> {
  const scenarios = loadScenarios(join(runtime.cwd, 'evals'), schedule.scenarios);
  const bench = await runBenchmark(runtime, scenarios, { models: schedule.models, judge: schedule.judge });
  const now = results(runtime.storage, bench);
  const saved = getBaseline(runtime.storage);
  let check: CheckResult;
  if (saved === undefined) {
    setBaseline(runtime.storage, bench);
    check = {
      at: bench.startedAt,
      benchId: bench.id,
      baseline: 'new',
      regressions: [],
      improved: 0,
      unanswered: now.unanswered,
    };
  } else {
    const { regressions, improved } = compareResults(saved.results, now.results, schedule.tolerance);
    // New (model, scenario) pairs join the baseline; known ones stay as they were.
    const merged: Results = { ...saved.results };
    for (const [model, scenarios] of Object.entries(now.results))
      merged[model] = { ...scenarios, ...saved.results[model] };
    runtime.storage.set(BASELINE, { ...saved, results: merged });
    for (const r of regressions) runtime.audit.record({ actor: ACTOR, action: 'eval.regression', ...describe(r) });
    check = {
      at: bench.startedAt,
      benchId: bench.id,
      baseline: 'kept',
      regressions,
      improved,
      unanswered: now.unanswered,
    };
  }
  runtime.storage.set(LAST, check);
  return check;
}

/** The result as lines for a person to read. */
export function checkLines(check: CheckResult): string[] {
  if (check.baseline === 'new') return [`saved ${check.benchId} as the baseline.`];
  const lines = check.regressions.map((r) => {
    const d = describe(r);
    return `Regression: ${d.target} (${d.outcome}).`;
  });
  if (lines.length === 0) lines.push(`no regressions against the baseline (${check.benchId}).`);
  if (check.improved > 0) {
    lines.push(
      `${check.improved} scenario(s) now pass that failed in the baseline. To keep them: uas eval baseline ${check.benchId}`
    );
  }
  if (check.unanswered > 0) lines.push(`${check.unanswered} scenario(s) got no answer, so they were not compared.`);
  return lines;
}

/**
 * Run the schedule from the background service (`uas serve`). Off, or with no
 * models, it does nothing. The first run is due `everyHours` after the last
 * one (at once if there was none), so a restart does not run it again early.
 * Returns a function that stops it.
 */
export function startEvalSchedule(
  runtime: UasRuntime,
  schedule: EvalSchedule,
  report: (line: string) => void
): () => void {
  if (!schedule.enabled || schedule.models.length === 0) return () => undefined;
  const every = schedule.everyHours * 3_600_000;
  let busy = false;
  const tick = async (): Promise<void> => {
    if (busy) return;
    busy = true;
    try {
      for (const line of checkLines(await runScheduledCheck(runtime, schedule))) report(`Scheduled eval: ${line}`);
    } catch (err) {
      report(`Scheduled eval failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      busy = false;
    }
  };
  const last = lastCheck(runtime.storage)?.at;
  const wait = last === undefined ? 0 : Math.max(0, Date.parse(last) + every - Date.now());
  let interval: NodeJS.Timeout | undefined;
  const first = setTimeout(() => {
    void tick();
    interval = setInterval(() => void tick(), every).unref();
  }, wait).unref();
  return () => {
    clearTimeout(first);
    if (interval !== undefined) clearInterval(interval);
  };
}
