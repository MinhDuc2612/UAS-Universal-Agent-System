import { describe, expect, it } from 'vitest';
import type { ModelInfo } from '../../../src/intelligence/providers/interface.js';
import { chooseModel, pickModelFor, stepBudget } from '../../../src/runtime/orchestration/model-pick.js';
import { createStorage } from '../../../src/runtime/storage/index.js';
import type { AgentResult } from '../../../src/runtime/agent-loop.js';
import type { RunTaskOptions } from '../../../src/runtime/factory.js';
import { WorkflowManager } from '../../../src/interop/api/workflows.js';

const caps = { toolCalling: true, streaming: true, multimodal: false, structuredOutput: false };
const model = (id: string): ModelInfo => ({ id, name: id, capabilities: caps });
const models = [model('big-pro'), model('mid'), model('local-free')];
const prices = {
  'big-pro': { inputPerMTokens: 10, outputPerMTokens: 50 },
  mid: { inputPerMTokens: 1, outputPerMTokens: 5 },
};

describe('chooseModel', () => {
  it('asks the cheapest model that fits, and uses the model it names', async () => {
    const asked: { model: string; prompt: string }[] = [];
    const picked = await chooseModel('Refactor the auth module', {
      models,
      prices,
      budgetUsd: undefined,
      ask: async (m, prompt) => {
        asked.push({ model: m, prompt });
        return 'big-pro';
      },
    });
    expect(picked).toBe('big-pro');
    expect(asked[0]?.model).toBe('local-free');
    expect(asked[0]?.prompt).toContain('Refactor the auth module');
    expect(asked[0]?.prompt).toContain('mid');
  });

  it('never offers a model that would go over the limit', async () => {
    let prompt = '';
    // A step is costed at 50k tokens in, 5k out: big-pro = $0.75, mid = $0.075.
    const picked = await chooseModel('task', {
      models,
      prices,
      budgetUsd: 0.1,
      ask: async (_m, p) => {
        prompt = p;
        return 'big-pro';
      },
    });
    expect(prompt).not.toContain('big-pro');
    expect(picked).toBeUndefined();
  });

  it('stops when models exist but none fits the limit', async () => {
    await expect(
      chooseModel('task', { models: models.slice(0, 2), prices, budgetUsd: 0.01, ask: async () => 'mid' })
    ).rejects.toThrow(/spending limit/);
  });

  it('keeps the default when the reply names no model, the call fails, or there is nothing to choose', async () => {
    const deps = { models, prices, budgetUsd: undefined };
    expect(await chooseModel('t', { ...deps, ask: async () => 'no idea' })).toBeUndefined();
    expect(
      await chooseModel('t', {
        ...deps,
        ask: async () => {
          throw new Error('offline');
        },
      })
    ).toBeUndefined();
    expect(await chooseModel('t', { ...deps, models: [], ask: async () => 'mid' })).toBeUndefined();
    expect(await chooseModel('t', { ...deps, models: [model('only')], ask: async () => 'x' })).toBe('only');
  });

  it('reads the last model named after the thinking, and the whole id', async () => {
    const two = [model('gpt-5'), model('gpt-5-mini')];
    const reply = '<think>gpt-5 is strong but big-pro</think>For this step: gpt-5-mini';
    expect(await chooseModel('t', { models: two, prices: {}, budgetUsd: undefined, ask: async () => reply })).toBe(
      'gpt-5-mini'
    );
  });
});

describe('chooseModel with eval pass rates (EV-006)', () => {
  it('shows each model pass rate on this project next to its price', async () => {
    let prompt = '';
    await chooseModel('Fix the parser', {
      models,
      prices,
      budgetUsd: undefined,
      passRates: { mid: { passed: 3, total: 4 } },
      ask: async (_m, p) => {
        prompt = p;
        return 'mid';
      },
    });
    expect(prompt).toContain('- mid: $1 in / $5 out per 1M tokens, passed 3 of 4 evals on this project');
    expect(prompt).toMatch(/- big-pro: [^\n]*per 1M tokens(, tools)?\n/); // no evals: no rate
    expect(prompt).toContain('prefer the model that passed more');
  });

  it('never offers a model over the limit, even one that passed every eval', async () => {
    let prompt = '';
    const picked = await chooseModel('task', {
      models,
      prices,
      budgetUsd: 0.1,
      passRates: { 'big-pro': { passed: 9, total: 9 } },
      ask: async (_m, p) => {
        prompt = p;
        return 'big-pro';
      },
    });
    expect(prompt).not.toContain('big-pro');
    expect(picked).toBeUndefined();
  });

  it('pickModelFor reads the pass rates from the saved eval runs', async () => {
    const storage = createStorage({ backend: 'memory' });
    storage.set('eval/runs/a1', {
      id: 'a1',
      model: 'mid',
      startedAt: '',
      status: 'done',
      passed: 1,
      total: 1,
      results: [{ scenario: 'x', passed: true, grades: [], ms: 1, inputTokens: 0, outputTokens: 0, costUsd: 0 }],
    });
    let prompt = '';
    const runtime = {
      listModels: async () => models,
      config: { prices, spendingLimit: {} },
      usage: () => ({ used: { costUsd: 0 }, limits: {} }),
      storage,
      infer: async (req: { messages: { content: { type: string; text?: string }[] }[] }) => {
        prompt = req.messages[0]!.content[0]!.text ?? '';
        return { content: [{ type: 'text', text: 'mid' }] };
      },
    } as unknown as Parameters<typeof pickModelFor>[0];
    expect(await pickModelFor(runtime, 'task')).toBe('mid');
    expect(prompt).toContain('passed 1 of 1 evals on this project');
  });
});

describe('stepBudget', () => {
  it('is the smaller of the money left and the per-task cap', () => {
    expect(stepBudget({ costUsd: 3 }, { maxCostUsd: 5 }, 1)).toBe(1);
    expect(stepBudget({ costUsd: 4.5 }, { maxCostUsd: 5 }, 1)).toBe(0.5);
    expect(stepBudget({ costUsd: 9 }, { maxCostUsd: 5 }, undefined)).toBe(0);
    expect(stepBudget({ costUsd: 9 }, {}, undefined)).toBeUndefined();
  });
});

describe('workflows with auto model', () => {
  const done = async (m: WorkflowManager, id: string) => {
    for (let i = 0; i < 200 && m.get(id)?.status === 'running'; i++) await new Promise((r) => setTimeout(r, 5));
    return m.get(id)!;
  };
  const result = (task: string): AgentResult => ({
    ok: true,
    finalText: `done: ${task}`,
    iterations: 1,
    usage: { inputTokens: 1, outputTokens: 1 },
    stopReason: 'end',
  });

  it('runs each step on the model picked for it, and shows that model', async () => {
    const ran: RunTaskOptions[] = [];
    const m = new WorkflowManager(
      async (o) => {
        ran.push(o);
        return result(o.task);
      },
      async (task) => (task.includes('code') ? 'big-pro' : 'local-free')
    );
    const wf = m.start({ name: 'w', autoModel: true, stages: [{ kind: 'fanOut', tasks: ['write code', 'say hi'] }] });
    const end = await done(m, wf.id);
    expect(end.status).toBe('completed');
    expect(ran.map((o) => [o.task, o.model])).toEqual([
      ['write code', 'big-pro'],
      ['say hi', 'local-free'],
    ]);
    expect(end.stages[0]?.results?.map((r) => r.model)).toEqual(['big-pro', 'local-free']);
  });

  it('reports the model for each occurrence of identical task text', async () => {
    const picks = ['big-pro', 'mid', 'local-free'];
    let finishFirst!: (model: string) => void;
    const first = new Promise<string>((resolve) => {
      finishFirst = resolve;
    });
    const m = new WorkflowManager(
      async (o) => result(o.task),
      async () => {
        const model = picks.shift();
        if (model === 'big-pro') return first;
        if (model === 'mid') finishFirst('big-pro');
        return model;
      }
    );
    const wf = m.start({
      name: 'duplicates',
      autoModel: true,
      stages: [
        { kind: 'fanOut', tasks: ['review', 'review'] },
        { kind: 'fanOut', tasks: ['review'] },
      ],
    });
    const end = await done(m, wf.id);
    expect(end.status).toBe('completed');
    expect(end.stages.map((stage) => stage.results?.map((r) => r.model))).toEqual([['big-pro', 'mid'], ['local-free']]);
  });

  it('fails the step with the reason when no model fits, and never asks when auto is off', async () => {
    let asked = 0;
    const m = new WorkflowManager(
      async (o) => result(o.task),
      async () => {
        asked++;
        throw new Error('No model fits your spending limit for this step.');
      }
    );
    const off = await done(m, m.start({ name: 'off', stages: [{ kind: 'fanOut', tasks: ['a'] }] }).id);
    expect(off.status).toBe('completed');
    expect(asked).toBe(0);
    const on = await done(m, m.start({ name: 'on', autoModel: true, stages: [{ kind: 'fanOut', tasks: ['a'] }] }).id);
    expect(on.status).toBe('failed');
    expect(on.stages[0]?.results?.[0]?.error).toMatch(/spending limit/);
  });
});
