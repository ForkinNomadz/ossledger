import { test } from "node:test";
import assert from "node:assert/strict";
import { maySpend, runBudgetedTicks } from "../../scripts/live_sync_budget.mjs";

/**
 * Gap A15 from the auditor's reconciliation: "scripts/m2_live_sync.mjs can spend more calls than
 * its stated cap." Two ways, both fixed and both proved here against a FAKE tick - the script is
 * never run live:
 *
 *   1. the cap was checked with `calls >= CALL_CAP` BEFORE a tick, so the last tick could take the
 *      total a whole tick past the cap;
 *   2. the replay phase was allowed `CALL_CAP + 15`, so a stated cap of 130 could spend 155.
 *
 * A tick's cost is only known after it runs, so the planner refuses a tick that could not fit:
 * spent + (the most one tick can spend) <= cap.
 */

/** A fake tick that spends a fixed number of calls and never finishes the pass. */
function ticker(cost: number, status = "budget_exhausted") {
  let count = 0;
  const tick = async () => {
    count += 1;
    return { n: count, status, calls: cost, inserted: { events: 0 }, updated: { prs: 0 }, passComplete: false };
  };
  return { tick, spent: () => count };
}

test("A15: the run never exceeds the stated cap, even when a tick costs its maximum", async () => {
  const { tick } = ticker(10);
  const result = await runBudgetedTicks({ cap: 130, perTickMax: 10, maxTicks: 40, tick });

  assert.equal(result.calls, 130);
  assert.equal(result.ticks.length, 13);
  assert.equal(result.withinCap, true);
  // And the cap is actually reached rather than abandoned early: the last tick was allowed
  // because 120 + 10 <= 130.
  assert.equal(result.stopReason, "call-cap");
});

test("A15: a cap that is not a whole number of ticks stops BEFORE the cap, not past it", async () => {
  const { tick } = ticker(10);
  const result = await runBudgetedTicks({ cap: 135, perTickMax: 10, maxTicks: 40, tick });
  assert.equal(result.calls, 130, "the run spent past the cap");
  assert.equal(result.calls <= 135, true);
  assert.equal(result.withinCap, true);
});

test("A15: the old rule would have overshot - the same ticks under `calls < cap`", async () => {
  // This is the defect, reproduced: checking `calls >= cap` before the tick, as the script did.
  // With a cap that is not a whole number of ticks, the last tick takes the total past it.
  const old = ticker(10);
  let calls = 0;
  for (let i = 0; i < 40; i += 1) {
    if (calls >= 135) break;
    calls += (await old.tick()).calls;
  }
  assert.equal(calls, 140, "the old rule no longer overshoots, so this proof is stale");
  assert.ok(calls > 135);

  // The planner, on the same ticks and the same cap, cannot overshoot: it stops at 130.
  const planned = await runBudgetedTicks({ cap: 135, perTickMax: 10, maxTicks: 40, tick: ticker(10).tick });
  assert.equal(planned.calls, 130);
  assert.ok(planned.calls <= 135);
});

test("A15: the replay phase is planned against the SAME cap, so 130 cannot become 145", async () => {
  const firstPass = await runBudgetedTicks({ cap: 130, perTickMax: 10, maxTicks: 40, tick: ticker(10).tick });
  assert.equal(firstPass.calls, 130);

  // Nothing is left for the replay, and the planner says so rather than spending 15 more.
  const replay = await runBudgetedTicks({
    cap: 130,
    perTickMax: 10,
    maxTicks: 3,
    calls: firstPass.calls,
    tick: ticker(10).tick,
  });
  assert.equal(replay.ticks.length, 0, "the replay spent calls the cap did not allow");
  assert.equal(replay.calls, firstPass.calls);
  assert.equal(replay.withinCap, true);

  // With room left, the replay uses only what fits.
  const roomy = await runBudgetedTicks({ cap: 130, perTickMax: 10, maxTicks: 3, calls: 100, tick: ticker(10).tick });
  assert.equal(roomy.ticks.length, 3);
  assert.equal(roomy.calls, 130);
});

test("A15: a tick that costs MORE than the declared maximum is reported, not absorbed", async () => {
  // If the route's per-invocation budget ever changed and the script's figure went stale, a tick
  // could cost more than the planner reserved. The run is then over its cap, and it is reported as
  // such instead of being trusted: 120 already spent, a tick of 25, and a cap of 130.
  const result = await runBudgetedTicks({ cap: 130, perTickMax: 10, maxTicks: 5, calls: 120, tick: ticker(25).tick });
  assert.equal(result.withinCap, false, "an over-cap run was reported as within the cap");
  assert.equal(result.calls, 145);
  // And the script turns that into a hard error rather than a printed number (see m2_live_sync):
  // `if (!replay.withinCap) throw`.
  const honest = await runBudgetedTicks({ cap: 130, perTickMax: 10, maxTicks: 5, calls: 120, tick: ticker(10).tick });
  assert.equal(honest.withinCap, true);
  assert.equal(honest.calls, 130);
});

test("A15: the planner honours a stop reason from a tick, and the tick limit", async () => {
  const complete = await runBudgetedTicks({
    cap: 130,
    perTickMax: 10,
    maxTicks: 40,
    tick: async () => ({ status: "ok", calls: 3, passComplete: true, inserted: { events: 0 }, updated: { prs: 0 } }),
    stopWhen: (tick) => (tick.passComplete ? "complete" : null),
  });
  assert.equal(complete.stopReason, "complete");
  assert.equal(complete.ticks.length, 1);

  const failed = await runBudgetedTicks({
    cap: 130,
    perTickMax: 10,
    maxTicks: 40,
    tick: async () => ({ status: "rate_limited", calls: 1 }),
    stopWhen: (tick) => (tick.status !== "ok" && tick.status !== "budget_exhausted" ? `stopped: ${tick.status}` : null),
  });
  assert.equal(failed.stopReason, "stopped: rate_limited");

  const limited = await runBudgetedTicks({ cap: 130, perTickMax: 10, maxTicks: 2, tick: ticker(1).tick });
  assert.equal(limited.ticks.length, 2);
  assert.equal(limited.stopReason, "tick-limit");
});

test("A15: maySpend is the rule, stated once", () => {
  assert.equal(maySpend(120, 130, 10), true);
  assert.equal(maySpend(121, 130, 10), false);
  assert.equal(maySpend(0, 10, 10), true);
  assert.equal(maySpend(0, 9, 10), false, "a cap below one tick's maximum can never be respected");
});
