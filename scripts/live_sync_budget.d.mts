/**
 * Types for scripts/live_sync_budget.mjs (gap A15).
 *
 * The planner is plain JavaScript so the harness can import it without a build step; the tests are
 * TypeScript, so the shapes it returns are declared here rather than left as `any`.
 */

/**
 * What a tick reports. The planner itself only reads `calls`; everything else is carried through to
 * the caller's `stopWhen`, which knows what its own ticks look like.
 */
export interface TickResult {
  calls: number;
  [key: string]: unknown;
}

export interface BudgetPlan {
  calls: number;
  ticks: TickResult[];
  stopReason: string;
  withinCap: boolean;
}

export function maySpend(spent: number, cap: number, perTickMax: number): boolean;

export function runBudgetedTicks(input: {
  cap: number;
  perTickMax: number;
  maxTicks?: number;
  calls?: number;
  tick: () => Promise<TickResult & { calls?: unknown }>;
  stopWhen?: (result: TickResult) => string | null | undefined;
}): Promise<BudgetPlan>;
