/** EV-004: queries and totals over the run traces: decisions, context size, tool calls, handoffs, failures. */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { analyzeTraces, findTraceEvents } from '../../../src/evaluation/observability-analytics.js';
import { RunObserver } from '../../../src/infrastructure/observability/observer.js';
import { listTraces, readTrace } from '../../../src/infrastructure/observability/tracer.js';
import { UasApiServer } from '../../../src/interop/api/server.js';
import { createRuntime } from '../../../src/runtime/factory.js';
import { createStorage } from '../../../src/runtime/storage/index.js';
import { requiredPermission } from '../../../src/security/identity.js';
import { mockProvider, textResponse } from '../../unit/runtime/mock-provider.js';

const roots: string[] = [];
afterEach(() => {
  for (const d of roots.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** Two traced runs: a coder on m-a that fails a tool, hands off and fails; a reviewer on m-b that works. */
function traces(): string {
  const root = mkdtempSync(join(tmpdir(), 'uas-obs-'));
  roots.push(root);
  const traceDir = join(root, '.uas', 'traces');
  const audit = { recordAction: () => undefined } as never;
  const a = new RunObserver({ runId: 'run-a', traceDir, audit });
  a.start('fix the bug', { model: 'm-a', agent: 'coder' });
  a.iteration({ iteration: 1, toolCalls: ['read'], inputTokens: 1200, outputTokens: 50, costUsd: 0.01 });
  a.record('tool.call', { tool: 'read', input: { path: 'x' } });
  a.record('tool.result', { tool: 'read', ok: false, output: '', error: 'ENOENT' });
  a.handoff({ from: 'coder', to: 'reviewer', task: 'check it' });
  a.iteration({ iteration: 2, toolCalls: [], inputTokens: 3000, outputTokens: 20, costUsd: 0.02 });
  a.end(false, 'gave up');
  const b = new RunObserver({ runId: 'run-b', traceDir, audit });
  b.start('review', { model: 'm-b', agent: 'reviewer' });
  b.iteration({ iteration: 1, toolCalls: ['read'], inputTokens: 800, outputTokens: 40, costUsd: 0 });
  b.record('tool.call', { tool: 'read', input: { path: 'y' } });
  b.record('tool.result', { tool: 'read', ok: true, output: 'ok' });
  b.end(true);
  return root;
}

describe('trace analytics (EV-004)', () => {
  it('sums each run: decisions, largest context, tokens, cost, tool calls and failures, handoffs', () => {
    const root = traces();
    const { runs } = analyzeTraces(join(root, '.uas', 'traces'));
    const a = runs.find((r) => r.id === 'run-a');
    expect(a).toMatchObject({
      note: 'fix the bug',
      model: 'm-a',
      agent: 'coder',
      state: 'failed',
      error: 'gave up',
      decisions: 2,
      maxContextTokens: 3000,
      inputTokens: 4200,
      outputTokens: 70,
      toolCalls: 1,
      toolFailures: 1,
      handoffs: 1,
    });
    expect(a?.costUsd).toBeCloseTo(0.03);
    expect(runs.find((r) => r.id === 'run-b')).toMatchObject({ state: 'completed', toolFailures: 0, handoffs: 0 });
  });

  it('totals: failure rate per tool and per model, cost per agent', () => {
    const { totals } = analyzeTraces(join(traces(), '.uas', 'traces'));
    expect(totals).toMatchObject({ runs: 2, failed: 1, failureRate: 0.5 });
    expect(totals.tools).toEqual([{ tool: 'read', calls: 2, failures: 1, failureRate: 0.5 }]);
    expect(totals.models.map((m) => [m.model, m.runs, m.failed, m.failureRate])).toEqual([
      ['m-a', 1, 1, 1],
      ['m-b', 1, 0, 0],
    ]);
    expect(totals.agents.map((g) => [g.agent, g.runs])).toEqual([
      ['coder', 1],
      ['reviewer', 1],
    ]);
    expect(totals.agents[0]?.costUsd).toBeCloseTo(0.03);
  });

  it('filters by model, agent, tool, state and start time', () => {
    const dir = join(traces(), '.uas', 'traces');
    const ids = (filter: Parameters<typeof analyzeTraces>[1]) => analyzeTraces(dir, filter).runs.map((r) => r.id);
    expect(ids({ model: 'm-b' })).toEqual(['run-b']);
    expect(ids({ agent: 'coder' })).toEqual(['run-a']);
    expect(ids({ state: 'failed' })).toEqual(['run-a']);
    expect(ids({ tool: 'read' }).sort()).toEqual(['run-a', 'run-b']);
    expect(ids({ tool: 'write' })).toEqual([]);
    expect(ids({ since: '2999-01-01T00:00:00.000Z' })).toEqual([]);
    expect(analyzeTraces(dir, { model: 'm-a' }).totals.tools).toEqual([
      { tool: 'read', calls: 1, failures: 1, failureRate: 1 },
    ]);
  });

  it('finds the events of one kind, with the run, model and agent they belong to', () => {
    const dir = join(traces(), '.uas', 'traces');
    const failures = findTraceEvents(dir, 'failure');
    expect(failures.map((e) => [e.runId, e.kind, e.model])).toEqual([
      ['run-a', 'tool.result', 'm-a'],
      ['run-a', 'run.end', 'm-a'],
    ]);
    expect(findTraceEvents(dir, 'handoff')).toMatchObject([
      { runId: 'run-a', agent: 'coder', data: { to: 'reviewer' } },
    ]);
    expect(findTraceEvents(dir, 'context').map((e) => e.data['inputTokens'])).toEqual([1200, 3000, 800]);
    expect(findTraceEvents(dir, 'decision', { model: 'm-b' })).toHaveLength(1);
    expect(findTraceEvents(dir, 'tool', { agent: 'reviewer' }).map((e) => e.kind)).toEqual([
      'tool.call',
      'tool.result',
    ]);
  });

  it('a real run records its model, agent and the cost of each step', async () => {
    const root = mkdtempSync(join(tmpdir(), 'uas-obs-run-'));
    roots.push(root);
    const runtime = createRuntime({
      provider: mockProvider({ responses: [textResponse('done')] }),
      cwd: root,
      storage: createStorage({ backend: 'memory' }),
      memoryRoot: join(root, 'mem'),
    });
    try {
      await runtime.runTask({ task: 'say done', model: 'm-x' });
      const dir = join(root, '.uas', 'traces');
      const [id] = listTraces(dir);
      const events = readTrace(join(dir, `${id}.jsonl`));
      expect(events.find((e) => e.kind === 'run.start')?.data).toMatchObject({ model: 'm-x', agent: 'uas' });
      expect(typeof events.find((e) => e.kind === 'iteration')?.data['costUsd']).toBe('number');
      expect(analyzeTraces(dir).totals.models.map((m) => m.model)).toEqual(['m-x']);
    } finally {
      runtime.close();
    }
  });
});

describe('trace analytics API (EV-004)', () => {
  it('serves runs with totals and the events of one kind, filtered, to readers', async () => {
    expect(requiredPermission('GET', '/api/v1/observability')).toBe('read');
    expect(requiredPermission('GET', '/api/v1/observability/events')).toBe('read');
    const root = traces();
    const runtime = createRuntime({
      provider: mockProvider({ responses: [] }),
      cwd: root,
      storage: createStorage({ backend: 'memory' }),
      memoryRoot: join(root, 'mem'),
    });
    const server = new UasApiServer({ runtime, apiKey: 'bootstrap-key-123' });
    const base = server.baseUrl(await server.listen());
    const get = async (path: string) => {
      const r = await fetch(`${base}${path}`, { headers: { authorization: 'Bearer bootstrap-key-123' } });
      return { status: r.status, json: (await r.json()) as Record<string, any> };
    };
    try {
      const all = await get('/api/v1/observability');
      expect(all.json['totals']).toMatchObject({ runs: 2, failed: 1 });
      const mb = await get('/api/v1/observability?model=m-b&state=completed');
      expect(mb.json['runs'].map((r: { id: string }) => r.id)).toEqual(['run-b']);
      const failures = await get('/api/v1/observability/events?kind=failure&agent=coder');
      expect(failures.json['events']).toHaveLength(2);
      expect((await get('/api/v1/observability/events?kind=nope')).status).toBe(400);
      expect((await get('/api/v1/observability?state=nope')).status).toBe(400);
    } finally {
      await server.close();
      runtime.close();
    }
  });
});
