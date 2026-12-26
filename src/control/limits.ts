/** UAS — Limits: the user's own budget, and plans that report their use (Phase 7g). UAS warns, and never switches provider. */
import { planUsage } from '../infrastructure/resource-cost/plan-usage.js';
import type { UasRuntime } from '../runtime/factory.js';
import type { LimitRow } from './chat/contract.js';

/** Warn once at each of these. */
const LEVELS = [80, 95];

export function limitsOf(runtime: Pick<UasRuntime, 'usage'>): LimitRow[] {
  const { used, limits } = runtime.usage();
  const parts: [number, number | undefined][] = [
    [used.costUsd, limits.maxCostUsd],
    [used.totalTokens, limits.maxTotalTokens],
    [used.calls, limits.maxCalls],
  ];
  const shares = parts.flatMap(([n, max]) => (max !== undefined && max > 0 ? [(n / max) * 100] : []));
  return [
    ...(shares.length > 0 ? [{ id: 'budget', name: '', pct: Math.min(100, Math.round(Math.max(...shares))) }] : []),
    ...planUsage(),
  ];
}

/** Says each level once. When a plan starts again, its warnings start again too. */
export class LimitWatch {
  private readonly said = new Map<string, number>();

  check(rows: readonly LimitRow[]): LimitRow[] {
    return rows.filter((row) => {
      const level = LEVELS.filter((l) => row.pct >= l).at(-1) ?? 0;
      const before = this.said.get(row.id) ?? 0;
      this.said.set(row.id, level);
      return level > before;
    });
  }
}
