/**
 * Call-budget planning for the live-sync harness (gap A15).
 *
 * The harness used to decide whether to run another tick with `if (calls >= CALL_CAP)`, checked
 * BEFORE the tick - so the last tick could take the total past the cap by a whole tick's worth
 * (up to 10 calls), and the replay phase was allowed `CALL_CAP + 15` on top. A script whose stated
 * cap is 130 could therefore spend 155.
 *
 * A tick's cost is not known until it has run, so the only way to stay inside a stated cap is to
 * require that the calls ALREADY SPENT plus the most one tick CAN spend still fits. That is what
 * `maySpend` refuses on. The most a tick can spend is the route's own per-invocation budget
 * (`SYNC_CALL_BUDGET` in src/api.ts, 10), which is enforced server-side - not a guess.
 *
 * `withinCap` is reported rather than assumed: if a tick ever costs more than the declared
 * maximum, the total is over the cap and the caller must say so instead of trusting the plan.
 */

/**
 * May a tick start, given what has been spent and the most a tick can spend?
 * @param {number} spent
 * @param {number} cap
 * @param {number} perTickMax
 * @returns {boolean}
 */
export function maySpend(spent, cap, perTickMax) {
  return spent + perTickMax <= cap;
}

/**
 * Run ticks while the cap allows, counting the calls each one reports.
 * @param {object} input
 * @param {number} input.cap                      the stated cap for the WHOLE run
 * @param {number} input.perTickMax               the most one tick can spend
 * @param {number} [input.maxTicks]               a hard limit on ticks, independent of the cap
 * @param {number} [input.calls]                  calls already spent before the first tick
 * @param {() => Promise<{ calls?: unknown }>} input.tick
 * @param {(result: any) => string | null} [input.stopWhen]  return a stop reason, or null
 * @returns {Promise<{ calls: number, ticks: any[], stopReason: string, withinCap: boolean }>}
 */
export async function runBudgetedTicks(input) {
  const cap = input.cap;
  const perTickMax = input.perTickMax;
  const maxTicks = input.maxTicks ?? 40;
  let spent = input.calls ?? 0;
  const ticks = [];
  let stopReason = "tick-limit";

  for (let i = 0; i < maxTicks; i += 1) {
    if (!maySpend(spent, cap, perTickMax)) {
      stopReason = "call-cap";
      break;
    }
    const result = await input.tick();
    spent += Number(result?.calls ?? 0);
    ticks.push(result);
    const stop = input.stopWhen === undefined ? null : input.stopWhen(result);
    if (typeof stop === "string" && stop !== "") {
      stopReason = stop;
      break;
    }
  }

  return { calls: spent, ticks, stopReason, withinCap: spent <= cap };
}
