/**
 * UAS — Pick the best model for one workflow step (auto model).
 *
 * Before a step runs, one short call to the cheapest model that fits asks
 * which listed model suits the step best. Only models whose estimated step
 * cost fits the user's limits are offered (the budget left in policy.json and
 * the per-task cap in Settings), so the choice never goes over them. The hard
 * stop is still the runtime's budget wrapper; this only keeps the choice inside it.
 *
 * EV-006: a model's pass rate on this project's evals shows next to its
 * price, so the picker can weigh how well a model did here against its cost.
 */
import { SHORT_ANSWER_TOKENS } from '../../intelligence/providers/capabilities.js';
import type { ModelInfo } from '../../intelligence/providers/interface.js';
import type { ModelPrice } from '../../intelligence/providers/router.js';
import type { BudgetLimits, BudgetUsage } from '../../infrastructure/resource-cost/budget.js';
import { evalPassRates } from '../../evaluation/eval-harness.js';
import type { UasRuntime } from '../factory.js';

// ponytail: one fixed size per step, not a per-task estimate; tune it if picks hit the limit often.
const STEP_INPUT_TOKENS = 50_000;
const STEP_OUTPUT_TOKENS = 5_000;

export interface PickDeps {
  readonly models: readonly ModelInfo[];
  readonly prices: Readonly<Record<string, ModelPrice>>;
  /** USD one step may spend; undefined = no limit. */
  readonly budgetUsd: number | undefined;
  /** One plain call to `model`; resolves to its reply text. */
  readonly ask: (model: string, prompt: string) => Promise<string>;
  /** Graded eval scenarios per model on this project (EV-006). */
  readonly passRates?: Readonly<Record<string, { readonly passed: number; readonly total: number }>>;
}

/** USD a step may spend: the smaller of the money left and the per-task cap. Undefined = no limit. */
export function stepBudget(
  used: Pick<BudgetUsage, 'costUsd'>,
  limits: Pick<BudgetLimits, 'maxCostUsd'>,
  perTaskUsd: number | undefined
): number | undefined {
  const left = limits.maxCostUsd !== undefined ? Math.max(0, limits.maxCostUsd - used.costUsd) : undefined;
  const caps = [left, perTaskUsd].filter((n): n is number => n !== undefined);
  return caps.length > 0 ? Math.min(...caps) : undefined;
}

/** USD one step of a fixed size costs on a model; unpriced = 0. */
export function stepCost(price: ModelPrice | undefined): number {
  if (price === undefined) return 0;
  return (STEP_INPUT_TOKENS * price.inputPerMTokens + STEP_OUTPUT_TOKENS * price.outputPerMTokens) / 1_000_000;
}

function describe(m: ModelInfo, price: ModelPrice | undefined, rate?: { passed: number; total: number }): string {
  const cost =
    (price === undefined ? 'free' : `$${price.inputPerMTokens} in / $${price.outputPerMTokens} out per 1M tokens`) +
    (rate !== undefined && rate.total > 0 ? `, passed ${rate.passed} of ${rate.total} evals on this project` : '');
  const ctx = m.maxContextTokens !== undefined ? `, ${Math.round(m.maxContextTokens / 1000)}k context` : '';
  const can = [m.capabilities.toolCalling && 'tools', m.capabilities.multimodal && 'images'].filter(Boolean).join(', ');
  return `- ${m.id}: ${cost}${ctx}${can !== '' ? `, ${can}` : ''}`;
}

/** The listed model the reply names last (after any thinking); the longest id wins a tie. */
function named(reply: string, models: readonly ModelInfo[]): string | undefined {
  const text = reply.replace(/<think>[\s\S]*?<\/think>/g, '');
  let best: { id: string; end: number } | undefined;
  for (const { id } of models) {
    const at = text.lastIndexOf(id);
    if (at >= 0 && (best === undefined || at + id.length > best.end)) best = { id, end: at + id.length };
  }
  return best?.id;
}

/**
 * The model for this step, or undefined to keep the default. Throws when
 * models exist but none fits the limit, so the step stops instead of overspending.
 */
export async function chooseModel(task: string, deps: PickDeps): Promise<string | undefined> {
  if (deps.models.length === 0) return undefined;
  const fits = deps.models.filter((m) => deps.budgetUsd === undefined || stepCost(deps.prices[m.id]) <= deps.budgetUsd);
  if (fits.length === 0) {
    throw new Error(
      'No model fits your spending limit for this step. Raise the limit in Settings or add a free model.'
    );
  }
  if (fits.length === 1) return fits[0]!.id;
  const judge = fits.reduce((a, b) => (stepCost(deps.prices[b.id]) < stepCost(deps.prices[a.id]) ? b : a));
  const lines = [
    'Pick the best model for one step of a workflow.',
    'Use a strong model for hard work (code, planning, review) and a cheap or free one for simple work.',
    ...(deps.budgetUsd !== undefined ? [`Money left for this step: $${deps.budgetUsd.toFixed(2)}.`] : []),
    ...(fits.some((m) => (deps.passRates?.[m.id]?.total ?? 0) > 0)
      ? ['Eval pass rates are from tests on this project: prefer the model that passed more, if the cost is worth it.']
      : []),
    'Models:',
    ...fits.map((m) => describe(m, deps.prices[m.id], deps.passRates?.[m.id])),
    '',
    `Step: ${task}`,
    '',
    'Reply with the model id only.',
  ];
  try {
    return named(await deps.ask(judge.id, lines.join('\n')), fits);
  } catch {
    return undefined; // the picker is down: keep the user's default model
  }
}

/** `chooseModel` with the runtime's models, prices and limits. */
export async function pickModelFor(
  runtime: Pick<UasRuntime, 'listModels' | 'config' | 'usage' | 'infer' | 'storage'>,
  task: string
): Promise<string | undefined> {
  const { used, limits } = runtime.usage();
  return chooseModel(task, {
    models: await runtime.listModels(),
    prices: runtime.config.prices,
    budgetUsd: stepBudget(used, limits, runtime.config.spendingLimit.perTaskUsd),
    passRates: evalPassRates(runtime.storage),
    ask: async (model, prompt) => {
      const res = await runtime.infer({
        model,
        messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
        maxTokens: SHORT_ANSWER_TOKENS,
      });
      return res.content.map((b) => (b.type === 'text' ? b.text : '')).join('');
    },
  });
}
