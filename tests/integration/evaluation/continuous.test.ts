/** EV-005: benchmarks on a schedule, compared with a saved baseline; a regression raises a notification. */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createCli, type CliContext } from '../../../src/control/cli/index.js';
import { listBenchRuns, runBenchmark } from '../../../src/evaluation/benchmarks.js';
import {
  getBaseline,
  lastCheck,
  runScheduledCheck,
  startEvalSchedule,
  type EvalSchedule,
} from '../../../src/evaluation/continuous.js';
import { loadScenarios } from '../../../src/evaluation/eval-harness.js';
import { loadConfig, type UasConfig } from '../../../src/infrastructure/config/index.js';
import { DEFAULT_NOTIFY_EVENTS, Notifier, type Notification } from '../../../src/infrastructure/notifications/index.js';
import type { ChatRequest, ChatResponse } from '../../../src/intelligence/providers/interface.js';
import { createRuntime, type UasRuntime } from '../../../src/runtime/factory.js';
import { createStorage } from '../../../src/runtime/storage/index.js';
import { mockProvider, textResponse, toolCallResponse } from '../../unit/runtime/mock-provider.js';

const roots: string[] = [];
const runtimes: UasRuntime[] = [];
afterEach(() => {
  for (const r of runtimes.splice(0)) r.close();
  for (const d of roots.splice(0)) rmSync(d, { recursive: true, force: true });
});

const pass = (): ChatResponse[] => [
  toolCallResponse('t1', 'write', { path: 'answer.txt', content: '42\n' }),
  textResponse('Done. The answer is 42.'),
];
const fail = (): ChatResponse[] => [textResponse('I do not know.')];

function setup(responses: ChatResponse[], seen: ChatRequest[] = []) {
  const root = mkdtempSync(join(tmpdir(), 'uas-ci-eval-'));
  roots.push(root);
  mkdirSync(join(root, 'evals'));
  writeFileSync(
    join(root, 'evals', 'answer.json'),
    JSON.stringify({ task: 'Write the answer to answer.txt.', graders: [{ type: 'regex', pattern: '\\b42\\b' }] })
  );
  const config: UasConfig = {
    ...loadConfig({ cwd: root, env: {}, globalDir: join(root, 'no-global') }),
    homeDir: join(root, 'home'),
  };
  const runtime = createRuntime({
    provider: mockProvider({ responses, onCall: (r) => seen.push(r) }),
    cwd: root,
    config,
    storage: createStorage({ backend: 'memory' }),
    memoryRoot: join(root, 'mem'),
  });
  runtimes.push(runtime);
  return { root, runtime, config };
}

const schedule = (extra: Partial<EvalSchedule> = {}): EvalSchedule => ({
  enabled: true,
  everyHours: 24,
  models: ['m'],
  scenarios: [],
  tolerance: 0,
  ...extra,
});

describe('scheduled benchmarks (EV-005)', () => {
  it('is off by default', () => {
    const config = loadConfig({ cwd: tmpdir(), env: {}, globalDir: join(tmpdir(), 'uas-no-global') });
    expect(config.eval.schedule).toMatchObject({ enabled: false, models: [] });
  });

  it('saves the first run as the baseline, then flags a scenario that passed and now fails, and notifies', async () => {
    const { runtime } = setup([...pass(), ...fail(), ...pass()]);
    const first = await runScheduledCheck(runtime, schedule());
    expect(first).toMatchObject({ baseline: 'new', regressions: [] });
    expect(getBaseline(runtime.storage)?.results).toEqual({ m: { answer: true } });

    const sent: Notification[] = [];
    const stop = new Notifier({
      audit: runtime.audit,
      channels: [{ type: 'webhook', events: [...DEFAULT_NOTIFY_EVENTS], send: async (n) => void sent.push(n) }],
    }).watch();
    const second = await runScheduledCheck(runtime, schedule());
    stop();
    expect(second).toMatchObject({
      baseline: 'kept',
      regressions: [{ model: 'm', scenarios: ['answer'], compared: 1 }],
    });
    expect(runtime.audit.query({ action: 'eval.regression' })).toMatchObject([
      { actor: 'eval-schedule', target: 'm: answer', outcome: '1 of 1 scenarios now fail' },
    ]);
    await expect.poll(() => sent.length).toBe(1);
    expect(sent[0]).toMatchObject({ action: 'eval.regression', target: 'm: answer' });
    // The baseline stays: only `uas eval baseline` moves it.
    expect(getBaseline(runtime.storage)?.results).toEqual({ m: { answer: true } });
    expect(lastCheck(runtime.storage)).toMatchObject({ benchId: second.benchId, regressions: second.regressions });

    const third = await runScheduledCheck(runtime, schedule());
    expect(third.regressions).toEqual([]);
  });

  it('does not count a scenario the model did not answer, nor add it to the baseline', async () => {
    const { runtime } = setup([...pass()]);
    await runScheduledCheck(runtime, schedule());
    // The mock has no reply left: the run stops with an error, so nothing was graded.
    const broken = await runScheduledCheck(runtime, schedule({ models: ['m', 'm2'] }));
    expect(broken).toMatchObject({ regressions: [], unanswered: 2 });
    expect(runtime.audit.query({ action: 'eval.regression' })).toEqual([]);
    expect(Object.keys(getBaseline(runtime.storage)?.results ?? {})).toEqual(['m']);
  });

  it('allows a drop up to the tolerance', async () => {
    const { root, runtime } = setup([...pass(), ...pass(), ...pass(), ...fail()]);
    writeFileSync(
      join(root, 'evals', 'again.json'),
      JSON.stringify({ task: 'Write the answer to answer.txt.', graders: [{ type: 'regex', pattern: '\\b42\\b' }] })
    );
    await runScheduledCheck(runtime, schedule({ scenarios: ['again', 'answer'] }));
    const half = await runScheduledCheck(runtime, schedule({ scenarios: ['again', 'answer'], tolerance: 0.5 }));
    expect(half.regressions).toEqual([]);
  });

  it('runs from the background service when on, and not again before it is due', async () => {
    const seen: ChatRequest[] = [];
    const { runtime } = setup([...pass()], seen);
    const lines: string[] = [];
    expect(startEvalSchedule(runtime, { ...schedule(), enabled: false }, (l) => lines.push(l))()).toBeUndefined();
    const stop = startEvalSchedule(runtime, schedule(), (l) => lines.push(l));
    await expect.poll(() => lines.length, { timeout: 10_000 }).toBe(1);
    stop();
    expect(lines[0]).toMatch(/^Scheduled eval: saved bench-\S+ as the baseline\.$/);
    expect(seen).toHaveLength(2);
    // Started again (a restart), the last run is recent: nothing runs for 24 h.
    const again = startEvalSchedule(runtime, schedule(), (l) => lines.push(l));
    await new Promise((r) => setTimeout(r, 100));
    again();
    expect(seen).toHaveLength(2);
  });
});

describe('uas eval baseline / check (EV-005)', () => {
  it('sets the baseline from a benchmark and checks the configured models against it', async () => {
    const { root, runtime, config } = setup([...pass(), ...fail()]);
    const out: string[] = [];
    const err: string[] = [];
    const ctx: CliContext = { cwd: root, config, out: (l) => out.push(l), err: (l) => err.push(l), runtime };
    const cli = createCli();
    expect(await cli.execute('eval', ['baseline'], ctx)).toBe(2);
    expect(err.at(-1)).toMatch(/No benchmark yet/);
    expect(await cli.execute('eval', ['check'], ctx)).toBe(2);
    expect(err.at(-1)).toMatch(/eval\.schedule\.models/);

    const bench = await runBenchmark(runtime, loadScenarios(join(root, 'evals')), { models: ['m'] });
    expect(await cli.execute('eval', ['baseline'], ctx)).toBe(0);
    expect(out.at(-1)).toBe(`Baseline: ${bench.id} (1 model, 1 scenario).`);
    expect(getBaseline(runtime.storage)?.benchId).toBe(bench.id);

    const checked = { ...ctx, config: { ...config, eval: { schedule: { ...config.eval.schedule, models: ['m'] } } } };
    expect(await cli.execute('eval', ['check'], checked)).toBe(1);
    expect(out.at(-1)).toBe('Regression: m: answer (1 of 1 scenarios now fail).');
    expect(listBenchRuns(runtime.storage)).toHaveLength(2);
    expect(await cli.execute('eval', ['baseline', 'bench-nope'], ctx)).toBe(2);
  });
});
