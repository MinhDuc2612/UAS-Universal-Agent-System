/** EV-002: the eval scenarios on several models, ranked by pass rate, then speed; saved, on the CLI and the API. */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createCli, type CliContext } from '../../../src/control/cli/index.js';
import { getBenchRun, listBenchRuns, runBenchmark } from '../../../src/evaluation/benchmarks.js';
import { getEvalRun, type Scenario } from '../../../src/evaluation/eval-harness.js';
import { loadConfig, type UasConfig } from '../../../src/infrastructure/config/index.js';
import type { ChatRequest, ChatResponse } from '../../../src/intelligence/providers/interface.js';
import { UasApiServer } from '../../../src/interop/api/server.js';
import { createRuntime, type UasRuntime } from '../../../src/runtime/factory.js';
import { createStorage } from '../../../src/runtime/storage/index.js';
import { requiredPermission } from '../../../src/security/identity.js';
import { mockProvider, textResponse, toolCallResponse } from '../../unit/runtime/mock-provider.js';

const roots: string[] = [];
const runtimes: UasRuntime[] = [];
const servers: UasApiServer[] = [];
afterEach(async () => {
  for (const s of servers.splice(0)) await s.close();
  for (const r of runtimes.splice(0)) r.close();
  for (const d of roots.splice(0)) rmSync(d, { recursive: true, force: true });
});

function setup(responses: ChatResponse[], seen: ChatRequest[] = []) {
  const root = mkdtempSync(join(tmpdir(), 'uas-bench-'));
  roots.push(root);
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

const answer: Scenario = {
  id: 'answer',
  task: 'Write the answer to answer.txt.',
  graders: [{ type: 'regex', pattern: '\\b42\\b' }],
};
/** The first model gives up; the second writes the answer (two calls). */
const badThenGood = (): ChatResponse[] => [
  textResponse('I do not know.'),
  toolCallResponse('t1', 'write', { path: 'answer.txt', content: '42\n' }),
  textResponse('Done. The answer is 42.'),
];
const writeScenario = (root: string): void => {
  mkdirSync(join(root, 'evals'));
  writeFileSync(join(root, 'evals', 'answer.json'), JSON.stringify({ task: answer.task, graders: answer.graders }));
};

describe('benchmarks (EV-002)', () => {
  it('runs the scenarios on each model in turn, ranks the best first, and saves the run', async () => {
    const seen: ChatRequest[] = [];
    const { runtime } = setup(badThenGood(), seen);
    const run = await runBenchmark(runtime, [answer], { models: ['m-bad', 'm-good'] });
    expect(seen.map((r) => r.model)).toEqual(['m-bad', 'm-good', 'm-good']);
    expect(run).toMatchObject({ models: ['m-bad', 'm-good'], scenarios: ['answer'], status: 'done' });
    expect(run.rows.map((r) => [r.model, r.passed, r.scored, r.calls, r.errors])).toEqual([
      ['m-good', 1, 1, 1, 0],
      ['m-bad', 0, 1, 1, 0],
    ]);
    expect(run.rows[0]).toMatchObject({ inputTokens: 20, outputTokens: 10, costUsd: 0 });
    expect(run.rows[1]).toMatchObject({ inputTokens: 10, outputTokens: 5 });
    for (const row of run.rows) {
      expect(row.avgMs).toBeGreaterThanOrEqual(0);
      // Each model's scenarios are an eval run of their own, with every grade.
      expect(getEvalRun(runtime.storage, row.evalRun)).toMatchObject({ model: row.model, total: 1 });
    }
    expect(getBenchRun(runtime.storage, run.id)).toEqual(run);
    expect(listBenchRuns(runtime.storage).map((r) => r.id)).toEqual([run.id]);
  });

  it('counts a run that breaks as an error, and keeps going', async () => {
    const { runtime } = setup([toolCallResponse('t1', 'write', { path: 'answer.txt', content: '42' })]);
    const run = await runBenchmark(runtime, [answer], { models: ['m-a'] });
    expect(run.rows[0]).toMatchObject({ model: 'm-a', errors: 1, passed: 0, avgMs: 0 });
    expect(run.rows[0]!.firstError).toContain('no response queued');
  });

  it('refuses a judge that is one of the models, or no model, before any call', async () => {
    const seen: ChatRequest[] = [];
    const { runtime } = setup(badThenGood(), seen);
    const judged: Scenario = { ...answer, graders: [{ type: 'judge', rubric: 'It says 42.' }] };
    await expect(runBenchmark(runtime, [judged], { models: ['m-a', 'm-b'], judge: 'm-b' })).rejects.toThrow(
      /different model from m-b/
    );
    await expect(runBenchmark(runtime, [answer], { models: [] })).rejects.toThrow(/at least one model/);
    expect(seen).toEqual([]);
    expect(listBenchRuns(runtime.storage)).toEqual([]);
  });

  it('uas eval bench prints a table, best first', async () => {
    const { root, runtime, config } = setup(badThenGood());
    writeScenario(root);
    const out: string[] = [];
    const err: string[] = [];
    const ctx: CliContext = { cwd: root, config, out: (l) => out.push(l), err: (l) => err.push(l), runtime };
    const cli = createCli();
    expect(await cli.execute('eval', ['bench', 'm-bad,m-good'], ctx)).toBe(0);
    expect(out[0]).toBe('1 scenario(s) per model, best first:');
    expect(out[1]).toMatch(/^model\s+pass\s+avg ms\s+tok\/s\s+cost \$\s+errors$/);
    expect(out[2]).toMatch(/^m-good\s+1\/1\s/);
    expect(out[3]).toMatch(/^m-bad\s+0\/1\s/);
    expect(out.at(-1)).toMatch(/^Saved as bench-/);
    expect(await cli.execute('eval', ['bench'], ctx)).toBe(2);
    expect(err.at(-1)).toContain('uas eval bench <model,model,...>');
  });
});

describe('benchmarks API (EV-002)', () => {
  it('starting a benchmark needs admin; reading it does not', () => {
    expect(requiredPermission('POST', '/api/v1/eval/benchmarks')).toBe('admin');
    expect(requiredPermission('GET', '/api/v1/eval/benchmarks')).toBe('read');
    expect(requiredPermission('GET', '/api/v1/eval/benchmarks/bench-1')).toBe('read');
  });

  it('starts a benchmark, then lists and reads it', async () => {
    const { root, runtime } = setup(badThenGood());
    writeScenario(root);
    const server = new UasApiServer({ runtime, apiKey: 'bootstrap-key-123' });
    servers.push(server);
    const base = server.baseUrl(await server.listen());
    const call = async (method: string, path: string, body?: unknown) => {
      const r = await fetch(`${base}${path}`, {
        method,
        headers: { authorization: 'Bearer bootstrap-key-123', 'content-type': 'application/json' },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      return { status: r.status, json: (await r.json()) as Record<string, any> };
    };
    expect((await call('POST', '/api/v1/eval/benchmarks', {})).status).toBe(400);
    expect((await call('POST', '/api/v1/eval/benchmarks', { models: ['m-a'], scenarios: ['nope'] })).status).toBe(400);
    const started = await call('POST', '/api/v1/eval/benchmarks', { models: ['m-bad', 'm-good'] });
    expect(started.status).toBe(202);
    const id = started.json['id'] as string;
    let run: Record<string, any> = {};
    for (let i = 0; i < 100 && run['status'] !== 'done'; i++) {
      run = (await call('GET', `/api/v1/eval/benchmarks/${id}`)).json['run'];
      if (run['status'] !== 'done') await new Promise((r) => setTimeout(r, 20));
    }
    expect(run['rows'].map((r: { model: string }) => r.model)).toEqual(['m-good', 'm-bad']);
    expect((await call('GET', '/api/v1/eval/benchmarks')).json['runs'].map((r: { id: string }) => r.id)).toEqual([id]);
    expect((await call('GET', '/api/v1/eval/benchmarks/bench-none')).status).toBe(404);
  });
});
