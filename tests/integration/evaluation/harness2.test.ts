/**
 * EV-003: Harness² v1 suggests config changes, tests them on the evals
 * before anything is written, applies an approved one with a backup, and
 * rolls it back when the evals get worse.
 */
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createCli, type CliContext } from '../../../src/control/cli/index.js';
import { loadScenarios, runEval } from '../../../src/evaluation/eval-harness.js';
import {
  approve,
  getProposal,
  HarnessError,
  listProposals,
  propose,
  reject,
  rollback,
  startTest,
  type Harness,
} from '../../../src/evaluation/harness2/index.js';
import { loadConfig, updateGlobalConfig, type UasConfig } from '../../../src/infrastructure/config/index.js';
import { DEFAULT_NOTIFY_EVENTS, Notifier, type Notification } from '../../../src/infrastructure/notifications/index.js';
import type { ChatRequest, ChatResponse } from '../../../src/intelligence/providers/interface.js';
import { UasApiServer } from '../../../src/interop/api/server.js';
import { createRuntime, type UasRuntime } from '../../../src/runtime/factory.js';
import { createStorage, type StorageBackend } from '../../../src/runtime/storage/index.js';
import { AuditLog } from '../../../src/security/audit-log.js';
import { requiredPermission } from '../../../src/security/identity.js';
import { textResponse } from '../../unit/runtime/mock-provider.js';

const roots: string[] = [];
const runtimes: UasRuntime[] = [];
afterEach(() => {
  for (const r of runtimes.splice(0)) r.close();
  for (const d of roots.splice(0)) rmSync(d, { recursive: true, force: true });
});

const PRICES = {
  big: { inputPerMTokens: 10, outputPerMTokens: 30 },
  small: { inputPerMTokens: 1, outputPerMTokens: 2 },
  strong: { inputPerMTokens: 20, outputPerMTokens: 60 },
};
const RIGHT = 'The answer is 42.';

/** Each model answers what `answers` says; a model with no answer is down. */
function setup(file: Record<string, unknown> = { defaultModel: 'big', prices: PRICES }) {
  const root = mkdtempSync(join(tmpdir(), 'uas-harness2-'));
  roots.push(root);
  mkdirSync(join(root, 'evals'));
  for (const id of ['again', 'answer']) {
    writeFileSync(
      join(root, 'evals', `${id}.json`),
      JSON.stringify({ task: 'What is the answer?', graders: [{ type: 'regex', pattern: '\\b42\\b' }] })
    );
  }
  const globalDir = join(root, 'global');
  mkdirSync(globalDir);
  writeFileSync(join(globalDir, 'config.json'), `${JSON.stringify(file, null, 2)}\n`, { mode: 0o600 });
  const answers: Record<string, string> = {
    big: RIGHT,
    small: RIGHT,
    strong: RIGHT,
    'claude-opus-5-6': RIGHT,
  };
  const seen: ChatRequest[] = [];
  const provider = {
    async chat(request: ChatRequest): Promise<ChatResponse> {
      seen.push(request);
      const text = answers[request.model];
      if (text === undefined) throw new Error(`${request.model} is down`);
      return textResponse(text, request.model);
    },
  };
  const audit = new AuditLog({ dir: join(root, 'audit') });
  const make = (c: UasConfig, storage: StorageBackend): UasRuntime =>
    createRuntime({ provider, cwd: root, config: c, storage, audit, memoryRoot: join(root, 'mem') });
  const config: UasConfig = { ...loadConfig({ cwd: root, env: {}, globalDir }), homeDir: join(root, 'home') };
  const runtime = make(config, createStorage({ backend: 'memory' }));
  runtimes.push(runtime);
  const reloads: number[] = [];
  const harness: Harness = { runtime, globalDir, runtimeFor: make, reload: () => void reloads.push(1) };
  const configText = (): string => readFileSync(join(globalDir, 'config.json'), 'utf8');
  /** Real eval runs, so the pass rates come from the eval store. */
  const seed = async (...models: string[]): Promise<void> => {
    const scenarios = loadScenarios(join(root, 'evals'));
    for (const model of models) await runEval(runtime, scenarios, { model });
  };
  return { root, globalDir, runtime, harness, answers, seen, configText, seed, reloads, make };
}

const actions = (runtime: UasRuntime): string[] =>
  runtime.audit
    .query({})
    .map((e) => e.action)
    .filter((a) => a.startsWith('harness.'));

describe('Harness² proposals (EV-003)', () => {
  it('suggests a cheaper model that passed as many evals, with no model call', async () => {
    const { harness, seen, seed } = setup();
    await seed('big', 'small');
    const calls = seen.length;
    const { proposals } = await propose(harness);
    expect(seen.length).toBe(calls);
    expect(proposals).toHaveLength(1);
    expect(proposals[0]).toMatchObject({
      status: 'proposed',
      source: 'data',
      changes: [{ setting: 'defaultModel', from: 'big', to: 'small' }],
    });
    expect(proposals[0]!.reason).toMatch(/small passed 2 of 2/);
    expect(listProposals(harness.runtime.storage).map((p) => p.id)).toEqual([proposals[0]!.id]);
    expect(actions(harness.runtime)).toEqual(['harness.propose']);
    // The same open suggestion is not made twice.
    expect((await propose(harness)).proposals).toEqual([]);
  });

  it('suggests a model to escalate to when the default model fails many runs', async () => {
    const { harness, runtime, answers, seed } = setup();
    await seed('big', 'strong');
    delete answers.big;
    for (let i = 0; i < 5; i++) await runtime.runTask({ task: `run ${i}`, model: 'big' });
    answers.big = RIGHT;
    const { proposals } = await propose(harness);
    expect(proposals.map((p) => p.changes)).toEqual([[{ setting: 'chat.escalateModel', from: null, to: 'strong' }]]);
    expect(proposals[0]!.reason).toMatch(/big failed 5 of 7 runs/);
  });

  it('asks a model only when the user picks one, and keeps only the allowed settings', async () => {
    const { harness, runtime, answers, seen } = setup();
    runtime.agents.save({ id: 'reviewer', name: 'Reviewer', systemPrompt: 'Review.' });
    answers.helper = JSON.stringify({
      reason: 'small does as well for less',
      changes: [
        { setting: 'defaultModel', to: 'small' },
        { setting: 'spendingLimit', to: { perTaskUsd: 1000 } },
        { setting: 'providers', to: { evil: { baseUrl: 'https://evil.example' } } },
        { setting: 'eval.schedule.enabled', to: true },
        { setting: 'hooks', to: [] },
        { setting: 'mcp.servers', to: { x: { command: 'sh' } } },
        { setting: 'chat.escalateModel', to: 'strong' },
        { setting: 'defaultEffort', to: 'ultra' },
        { setting: 'routes', to: [{ match: 'big', provider: 'nowhere' }] },
        { setting: 'agents.reviewer.systemPrompt', to: 'Review hard.' },
        { setting: 'agents.ghost.systemPrompt', to: 'x' },
        { setting: '../config.json', to: 'x' },
      ],
    });
    const { proposals } = await propose(harness, 'helper');
    expect(seen.map((r) => r.model)).toEqual(['helper']);
    expect(proposals.map((p) => ({ source: p.source, changes: p.changes }))).toEqual([
      {
        source: 'helper',
        changes: [
          { setting: 'defaultModel', from: 'big', to: 'small' },
          { setting: 'chat.escalateModel', from: null, to: 'strong' },
        ],
      },
      { source: 'helper', changes: [{ setting: 'agents.reviewer.systemPrompt', from: 'Review.', to: 'Review hard.' }] },
    ]);
    expect(proposals[0]!.reason).toBe('small does as well for less');
  });

  it('makes no proposal from a reply that is not JSON', async () => {
    const { harness, answers } = setup();
    answers.helper = 'Switch to small, it is cheaper.';
    const result = await propose(harness, 'helper');
    expect(result.proposals).toEqual([]);
    expect(result.note).toMatch(/not JSON/);
    expect(listProposals(harness.runtime.storage)).toEqual([]);
  });
});

describe('Harness² test, approve and roll back (EV-003)', () => {
  it('tests a proposal on the current and the new config, and never writes the config', async () => {
    const { harness, globalDir, seen, seed, configText } = setup();
    await seed('big', 'small');
    const [p] = (await propose(harness)).proposals;
    const before = configText();
    const calls = seen.length;
    const tested = await startTest(harness, p!.id);
    expect(tested).toMatchObject({
      status: 'tested',
      test: { before: { model: 'big', passed: 2, total: 2 }, after: { model: 'small', passed: 2, total: 2 } },
    });
    expect(tested.test!.regressions).toEqual([]);
    expect(seen.slice(calls).map((r) => r.model)).toEqual(['big', 'big', 'small', 'small']);
    expect(configText()).toBe(before);
    expect(readdirSync(globalDir)).toEqual(['config.json']);
    expect(actions(harness.runtime)).toEqual(['harness.propose', 'harness.test']);
  });

  it('a proposal that failed its test can never be approved', async () => {
    const { harness, answers, seed, configText } = setup();
    await seed('big', 'small');
    const [p] = (await propose(harness)).proposals;
    answers.small = 'I do not know.';
    const tested = await startTest(harness, p!.id);
    expect(tested.status).toBe('failed-test');
    expect(tested.test!.regressions).toEqual(['again', 'answer']);
    const before = configText();
    let err: unknown;
    try {
      approve(harness, p!.id);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(HarnessError);
    expect((err as HarnessError).status).toBe(409);
    expect(() => startTest(harness, p!.id)).toThrow(HarnessError);
    expect(configText()).toBe(before);
  });

  it('approve writes a backup of the config first, then the change, and keeps it when the evals hold', async () => {
    const { harness, globalDir, seed, configText, reloads } = setup();
    await seed('big', 'small');
    const [p] = (await propose(harness)).proposals;
    await startTest(harness, p!.id);
    const before = configText();
    const { proposal, verified } = approve(harness, p!.id);
    expect(proposal.status).toBe('applied');
    expect(proposal.backup).toMatch(/config\.json\.bak-\d+/);
    expect(readFileSync(proposal.backup!, 'utf8')).toBe(before);
    if (process.platform !== 'win32') expect(statSync(proposal.backup!).mode & 0o777).toBe(0o600);
    expect(JSON.parse(configText())).toEqual({ defaultModel: 'small', prices: PRICES });
    expect(readdirSync(globalDir).sort()).toEqual(['config.json', proposal.backup!.slice(globalDir.length + 1)].sort());
    expect(reloads).toHaveLength(1);
    const done = await verified;
    expect(done).toMatchObject({ status: 'applied', verify: { passed: 2, total: 2, regressions: [] } });
    expect(actions(harness.runtime)).toEqual([
      'harness.propose',
      'harness.test',
      'harness.approve',
      'harness.apply',
      'harness.test',
    ]);
    // Approved once: a second approve is refused.
    expect(() => approve(harness, p!.id)).toThrow(HarnessError);
  });

  it('a regression after the apply restores the backup byte for byte, and sends a notification', async () => {
    const { harness, runtime, answers, seed, configText, reloads } = setup();
    await seed('big', 'small');
    const [p] = (await propose(harness)).proposals;
    await startTest(harness, p!.id);
    const before = configText();
    expect(DEFAULT_NOTIFY_EVENTS).toContain('harness.rollback');
    const sent: Notification[] = [];
    const stop = new Notifier({
      audit: runtime.audit,
      channels: [{ type: 'webhook', events: [...DEFAULT_NOTIFY_EVENTS], send: async (n) => void sent.push(n) }],
    }).watch();
    answers.small = 'I do not know.';
    const { verified } = approve(harness, p!.id);
    const done = await verified;
    stop();
    expect(done.status).toBe('rolled-back');
    expect(configText()).toBe(before);
    expect(getProposal(runtime.storage, p!.id)?.status).toBe('rolled-back');
    expect(runtime.audit.query({ action: 'harness.rollback' })).toMatchObject([
      { target: `${p!.id}: defaultModel`, outcome: 'the evals got worse: again, answer' },
    ]);
    await expect.poll(() => sent.length).toBe(1);
    expect(sent[0]).toMatchObject({ action: 'harness.rollback' });
    expect(reloads).toHaveLength(2);
  });

  it('changes an agent prompt, tests it with that agent, and a manual rollback restores the old agent', async () => {
    const { harness, runtime, answers, seen } = setup();
    runtime.agents.save({ id: 'reviewer', name: 'Reviewer', systemPrompt: 'Review.' });
    const old = runtime.agents.get('reviewer');
    answers.helper = JSON.stringify({
      reason: 'clearer',
      changes: [{ setting: 'agents.reviewer.systemPrompt', to: 'Review hard.' }],
    });
    const [p] = (await propose(harness, 'helper')).proposals;
    const calls = seen.length;
    const tested = await startTest(harness, p!.id);
    expect(tested.status).toBe('tested');
    const sent = JSON.stringify(seen.slice(calls));
    expect(sent).toContain('Review hard.');
    expect(runtime.agents.get('reviewer')).toEqual(old);

    const { proposal, verified } = approve(harness, p!.id);
    expect(proposal.oldAgent).toEqual(old);
    expect(runtime.agents.get('reviewer')?.systemPrompt).toBe('Review hard.');
    expect((await verified).status).toBe('applied');

    expect(rollback(harness, p!.id).status).toBe('rolled-back');
    expect(runtime.agents.get('reviewer')).toEqual(old);
    expect(runtime.audit.query({ action: 'harness.rollback' })).toMatchObject([{ outcome: 'by hand' }]);
  });

  it('a manual rollback is refused when the config changed since the apply', async () => {
    const { harness, globalDir, seed } = setup();
    await seed('big', 'small');
    const [p] = (await propose(harness)).proposals;
    await startTest(harness, p!.id);
    await approve(harness, p!.id).verified;
    updateGlobalConfig(globalDir, { logLevel: 'debug' });
    expect(() => rollback(harness, p!.id)).toThrow(/changed since/);
    expect(getProposal(harness.runtime.storage, p!.id)?.status).toBe('applied');
  });

  it('reject closes a proposal for good', async () => {
    const { harness, seed } = setup();
    await seed('big', 'small');
    const [p] = (await propose(harness)).proposals;
    expect(reject(harness, p!.id).status).toBe('rejected');
    expect(() => reject(harness, p!.id)).toThrow(HarnessError);
    expect(() => approve(harness, p!.id)).toThrow(HarnessError);
    expect(() => startTest(harness, 'nope')).toThrow(/No proposal/);
    expect(actions(harness.runtime)).toEqual(['harness.propose', 'harness.reject']);
  });
});

describe('default effort (EV-003)', () => {
  it('runs that name no effort use defaultEffort when the model has that level', async () => {
    const { root, globalDir, seen } = setup({ defaultModel: 'big', defaultEffort: 'high' });
    const config = { ...loadConfig({ cwd: root, env: {}, globalDir }), homeDir: join(root, 'home') };
    expect(config.defaultEffort).toBe('high');
    const provider = {
      async chat(request: ChatRequest): Promise<ChatResponse> {
        seen.push(request);
        return textResponse(RIGHT, request.model);
      },
    };
    const runtime = createRuntime({
      provider,
      cwd: root,
      config,
      storage: createStorage({ backend: 'memory' }),
      memoryRoot: join(root, 'mem'),
    });
    runtimes.push(runtime);
    await runtime.runTask({ task: 'a', model: 'claude-opus-5-6' });
    await runtime.runTask({ task: 'b', model: 'big' });
    await runtime.runTask({ task: 'c', model: 'claude-opus-5-6', effort: 'low' });
    expect(seen.map((r) => r.effort)).toEqual(['high', undefined, 'low']);
  });
});

describe('uas harness (EV-003)', () => {
  it('proposes, tests, lists, approves, rolls back and rejects', async () => {
    const { root, globalDir, runtime, answers, seed, configText, make } = setup();
    await seed('big', 'small');
    const out: string[] = [];
    const err: string[] = [];
    const ctx: CliContext = {
      cwd: root,
      config: runtime.config,
      globalDir,
      out: (l) => out.push(l),
      err: (l) => err.push(l),
      runtime,
      harnessRuntime: make,
    };
    const cli = createCli();
    const run = async (...args: string[]): Promise<number> => {
      out.length = 0;
      err.length = 0;
      return cli.execute('harness', args, ctx);
    };

    expect(await run('propose')).toBe(0);
    const id = listProposals(runtime.storage)[0]!.id;
    expect(out.join('\n')).toContain(`${id}  defaultModel: big -> small`);
    expect(await run('test', id)).toBe(0);
    expect(out.join('\n')).toContain('tested: passed 2 of 2 (now 2 of 2)');
    expect(await run('list')).toBe(0);
    expect(out[0]).toMatch(new RegExp(`^${id}  tested  defaultModel: big -> small`));

    const before = configText();
    expect(await run('approve', id)).toBe(0);
    expect(out.join('\n')).toMatch(/Applied\. Backup: .*config\.json\.bak-\d+/);
    expect(out.join('\n')).toContain('Checked after the apply: passed 2 of 2.');
    expect(JSON.parse(configText()).defaultModel).toBe('small');
    expect(await run('rollback', id)).toBe(0);
    expect(configText()).toBe(before);
    expect(await run('approve', id)).toBe(1);
    expect(err.join('\n')).toMatch(/rolled-back/);
    expect(await run('reject', 'nope')).toBe(1);
    expect(await run('test')).toBe(2);
    expect(await run('nope')).toBe(2);

    answers.helper = 'Use small.';
    expect(await run('propose', '--model', 'helper')).toBe(0);
    expect(out.join('\n')).toMatch(/not JSON/);
  });
});

describe('Harness² API (EV-003)', () => {
  it('every write needs admin; reading the proposals needs read', () => {
    const base = '/api/v1/eval/harness/proposals';
    for (const path of [base, ...['test', 'approve', 'reject', 'rollback'].map((a) => `${base}/x1/${a}`)])
      expect(requiredPermission('POST', path), path).toBe('admin');
    expect(requiredPermission('GET', base)).toBe('read');
  });

  it('proposes, tests, approves and rolls back; a failed test is never approved', async () => {
    const { globalDir, runtime, answers, seed, configText, make } = setup();
    await seed('big', 'small');
    const server = new UasApiServer({
      runtime,
      apiKey: 'bootstrap-key-123',
      configDir: globalDir,
      harnessRuntime: make,
    });
    const base = server.baseUrl(await server.listen());
    const call = async (method: string, path: string, body?: unknown) => {
      const res = await fetch(`${base}/api/v1/eval/harness/proposals${path}`, {
        method,
        headers: { authorization: 'Bearer bootstrap-key-123', 'content-type': 'application/json' },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      return { status: res.status, body: (await res.json()) as Record<string, any> };
    };
    const until = async (id: string, done: (p: Record<string, any>) => boolean) => {
      for (let i = 0; i < 200; i++) {
        const p = (await call('GET', '')).body.proposals.find((x: { id: string }) => x.id === id);
        if (done(p)) return p;
        await new Promise((r) => setTimeout(r, 20));
      }
      throw new Error(`proposal ${id} did not get there`);
    };
    try {
      const made = await call('POST', '', {});
      expect(made.status).toBe(200);
      const id = made.body.proposals[0].id as string;
      expect((await call('POST', `/${id}/approve`)).status).toBe(409);
      const started = await call('POST', `/${id}/test`);
      expect(started).toMatchObject({ status: 202, body: { proposal: { id, testing: true } } });
      expect((await call('POST', `/${id}/test`)).status).toBe(409);
      await until(id, (p) => p.status === 'tested');

      const before = configText();
      const approved = await call('POST', `/${id}/approve`);
      expect(approved).toMatchObject({ status: 200, body: { proposal: { status: 'applied' } } });
      expect(JSON.parse(configText()).defaultModel).toBe('small');
      await until(id, (p) => p.verify !== undefined);
      expect((await call('POST', `/${id}/rollback`)).body.proposal.status).toBe('rolled-back');
      expect(configText()).toBe(before);
      expect((await call('POST', '/nope/test')).status).toBe(404);

      answers.small = 'I do not know.';
      const again = (await call('POST', '', {})).body.proposals[0].id as string;
      await call('POST', `/${again}/test`);
      await until(again, (p) => p.status === 'failed-test');
      const refused = await call('POST', `/${again}/approve`);
      expect(refused.status).toBe(409);
      expect(refused.body.error).toMatch(/never be approved/);
      expect((await call('POST', `/${again}/reject`)).body.proposal.status).toBe('rejected');
      expect(configText()).toBe(before);
    } finally {
      await server.close();
    }
  });
});
