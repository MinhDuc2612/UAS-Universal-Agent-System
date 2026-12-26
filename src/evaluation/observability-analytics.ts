/**
 * UAS — Trace analytics (EV-004).
 *
 * Queries and totals over the run traces (`<project>/.uas/traces`, IF-002):
 * per run its decisions, largest context, tokens, cost, tool calls and
 * failures and handoffs; over runs the failure rate per tool and per model
 * and the cost per agent. Read-only: it never changes a trace.
 */
import { statSync } from 'node:fs';
import { join } from 'node:path';
import { listTraces, readTrace } from '../infrastructure/observability/tracer.js';
import type { TraceEvent } from '../infrastructure/observability/types.js';

/** The newest traces read (by file time). ponytail: a full scan per call, add an index when projects keep thousands. */
const MAX_TRACES = 500;
/** The most events one query returns (the newest). */
const MAX_EVENTS = 500;

export const RUN_STATES = ['completed', 'failed', 'running'] as const;
export type RunState = (typeof RUN_STATES)[number];
export const EVENT_QUERIES = ['decision', 'context', 'tool', 'handoff', 'failure'] as const;
export type EventQuery = (typeof EVENT_QUERIES)[number];

export interface TraceFilter {
  readonly model?: string;
  readonly agent?: string;
  /** Runs that called this tool. */
  readonly tool?: string;
  readonly state?: RunState;
  /** Runs that started at or after this ISO time. */
  readonly since?: string;
}

export interface RunStats {
  readonly id: string;
  readonly note: string;
  readonly model: string;
  readonly agent: string;
  readonly state: RunState;
  readonly error?: string;
  readonly startedAt?: string;
  readonly updatedAt?: string;
  /** Agent-loop turns: each one is a model decision. */
  readonly decisions: number;
  /** The largest input of one turn: the context size the model saw. */
  readonly maxContextTokens: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly costUsd: number;
  readonly toolCalls: number;
  readonly toolFailures: number;
  readonly handoffs: number;
  readonly tools: readonly string[];
}

export interface TraceTotals {
  readonly runs: number;
  readonly failed: number;
  /** Failed of the finished runs (0 when none finished). */
  readonly failureRate: number;
  readonly costUsd: number;
  readonly tools: readonly { tool: string; calls: number; failures: number; failureRate: number }[];
  readonly models: readonly { model: string; runs: number; failed: number; failureRate: number; costUsd: number }[];
  readonly agents: readonly { agent: string; runs: number; tokens: number; costUsd: number }[];
}

export interface FoundEvent extends TraceEvent {
  readonly model: string;
  readonly agent: string;
}

const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
const str = (v: unknown, fallback: string): string => (typeof v === 'string' && v !== '' ? v : fallback);
const rate = (part: number, whole: number): number => (whole > 0 ? part / whole : 0);
const failedTool = (e: TraceEvent): boolean => e.kind === 'tool.result' && e.data['ok'] === false;

function stats(id: string, events: readonly TraceEvent[]): RunStats {
  const start = events.find((e) => e.kind === 'run.start');
  const end = events.find((e) => e.kind === 'run.end');
  const turns = events.filter((e) => e.kind === 'iteration');
  const results = events.filter((e) => e.kind === 'tool.result');
  const state: RunState = end === undefined ? 'running' : end.data['ok'] === true ? 'completed' : 'failed';
  const error = state === 'failed' ? str(end?.data['note'], '') : '';
  return {
    id,
    note: str(start?.data['note'], ''),
    model: str(start?.data['model'], 'unknown'),
    agent: str(start?.data['agent'], 'unknown'),
    state,
    ...(error !== '' ? { error } : {}),
    ...(events[0] !== undefined ? { startedAt: events[0].ts } : {}),
    ...(events.length > 0 ? { updatedAt: events[events.length - 1]!.ts } : {}),
    decisions: turns.length,
    maxContextTokens: Math.max(0, ...turns.map((e) => num(e.data['inputTokens']))),
    inputTokens: turns.reduce((s, e) => s + num(e.data['inputTokens']), 0),
    outputTokens: turns.reduce((s, e) => s + num(e.data['outputTokens']), 0),
    costUsd: turns.reduce((s, e) => s + num(e.data['costUsd']), 0),
    toolCalls: events.filter((e) => e.kind === 'tool.call').length,
    toolFailures: results.filter(failedTool).length,
    handoffs: events.filter((e) => e.kind === 'handoff').length,
    tools: [...new Set(results.map((e) => str(e.data['tool'], '?')))],
  };
}

/** The newest traces as (run stats, events), oldest first. */
function load(dir: string): { run: RunStats; events: TraceEvent[] }[] {
  return listTraces(dir)
    .map((id) => ({ id, mtime: statSync(join(dir, `${id}.jsonl`)).mtimeMs }))
    .sort((a, b) => b.mtime - a.mtime)
    .slice(0, MAX_TRACES)
    .map(({ id }) => {
      const events = readTrace(join(dir, `${id}.jsonl`));
      return { run: stats(id, events), events };
    })
    .sort((a, b) => (a.run.startedAt ?? '').localeCompare(b.run.startedAt ?? '') || a.run.id.localeCompare(b.run.id));
}

const matches = (r: RunStats, f: TraceFilter): boolean =>
  (f.model === undefined || r.model === f.model) &&
  (f.agent === undefined || r.agent === f.agent) &&
  (f.tool === undefined || r.tools.includes(f.tool)) &&
  (f.state === undefined || r.state === f.state) &&
  (f.since === undefined || (r.startedAt ?? '') >= f.since);

function totals(runs: readonly RunStats[], events: readonly TraceEvent[]): TraceTotals {
  const tools = new Map<string, { calls: number; failures: number }>();
  for (const e of events) {
    if (e.kind !== 'tool.result') continue;
    const t = tools.get(str(e.data['tool'], '?')) ?? { calls: 0, failures: 0 };
    t.calls += 1;
    if (failedTool(e)) t.failures += 1;
    tools.set(str(e.data['tool'], '?'), t);
  }
  const group = <K extends 'model' | 'agent'>(key: K) => {
    const m = new Map<string, RunStats[]>();
    for (const r of runs) m.set(r[key], [...(m.get(r[key]) ?? []), r]);
    return [...m.entries()].sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]));
  };
  const finished = (rs: readonly RunStats[]) => rs.filter((r) => r.state !== 'running').length;
  const failed = (rs: readonly RunStats[]) => rs.filter((r) => r.state === 'failed').length;
  const cost = (rs: readonly RunStats[]) => rs.reduce((s, r) => s + r.costUsd, 0);
  return {
    runs: runs.length,
    failed: failed(runs),
    failureRate: rate(failed(runs), finished(runs)),
    costUsd: cost(runs),
    tools: [...tools.entries()]
      .sort((a, b) => b[1].calls - a[1].calls || a[0].localeCompare(b[0]))
      .map(([tool, t]) => ({ tool, ...t, failureRate: rate(t.failures, t.calls) })),
    models: group('model').map(([model, rs]) => ({
      model,
      runs: rs.length,
      failed: failed(rs),
      failureRate: rate(failed(rs), finished(rs)),
      costUsd: cost(rs),
    })),
    agents: group('agent').map(([agent, rs]) => ({
      agent,
      runs: rs.length,
      tokens: rs.reduce((s, r) => s + r.inputTokens + r.outputTokens, 0),
      costUsd: cost(rs),
    })),
  };
}

/** The runs that match `filter` (newest first) and their totals. */
export function analyzeTraces(dir: string, filter: TraceFilter = {}): { runs: RunStats[]; totals: TraceTotals } {
  const picked = load(dir).filter(({ run }) => matches(run, filter));
  const events = picked.flatMap((p) =>
    p.events.filter((e) => filter.tool === undefined || e.data['tool'] === filter.tool)
  );
  return {
    runs: picked.map((p) => p.run).reverse(),
    totals: totals(
      picked.map((p) => p.run),
      events
    ),
  };
}

const QUERIES: Record<EventQuery, (e: TraceEvent) => boolean> = {
  decision: (e) => e.kind === 'iteration' || e.kind === 'decision',
  context: (e) => e.kind === 'iteration',
  tool: (e) => e.kind === 'tool.call' || e.kind === 'tool.result',
  handoff: (e) => e.kind === 'handoff',
  failure: (e) => failedTool(e) || (e.kind === 'run.end' && e.data['ok'] !== true) || e.kind === 'error',
};

/** The events of one kind in the runs that match `filter`, oldest first, with each run's model and agent. */
export function findTraceEvents(dir: string, kind: EventQuery, filter: TraceFilter = {}): FoundEvent[] {
  return load(dir)
    .filter(({ run }) => matches(run, filter))
    .flatMap(({ run, events }) =>
      events.filter(QUERIES[kind]).map((e) => ({
        ...e,
        // The context size only: the model text of a turn can be long.
        ...(kind === 'context'
          ? {
              data: {
                iteration: e.data['iteration'],
                inputTokens: e.data['inputTokens'],
                outputTokens: e.data['outputTokens'],
              },
            }
          : {}),
        model: run.model,
        agent: run.agent,
      }))
    )
    .slice(-MAX_EVENTS);
}
