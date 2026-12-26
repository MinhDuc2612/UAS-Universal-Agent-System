/**
 * UAS — How much of a plan is used, where the provider reports it (Phase 7g).
 * Only GitHub Copilot does today. One list for the process: a plan belongs to
 * the user's account, not to one runtime.
 */
export interface PlanUsage {
  readonly id: string;
  readonly name: string;
  /** 0 to 100. */
  readonly pct: number;
  /** ISO date. */
  readonly resetsAt?: string | undefined;
  readonly usageUrl?: string | undefined;
}

const seen = new Map<string, PlanUsage>();

export function notePlanUsage(usage: PlanUsage): void {
  if (Number.isFinite(usage.pct))
    seen.set(usage.id, { ...usage, pct: Math.min(100, Math.max(0, Math.round(usage.pct))) });
}
export const planUsage = (): readonly PlanUsage[] => [...seen.values()];
export const forgetPlanUsage = (): void => seen.clear();
