import { test } from "node:test";
import assert from "node:assert/strict";
import { A, B, POD, claimWithPullRequest, optIn, turn, view, world } from "./featcr-helpers.ts";
import { QUIET_DAYS, QUIET_RETURN_DAYS, nightlyRotation } from "../../src/rotation.ts";

/**
 * FEAT-CR, row CR-15: a turn that has gone quiet is shown at a week, and returned to the queue at two.
 *
 * The last activity is the newest of the moment the turn was accepted and the last thing the sync
 * already stored about its pull request - no GitHub call is made to find out. Both thresholds are
 * tested with seeded times, because a rule about seven and fourteen days cannot be verified by waiting.
 */

const DAY = 86_400_000;
// The routes read the clock, so the fixture's times are anchored to it rather than to a fixed date:
// "eight days ago" has to mean eight days before whatever the route thinks now is.
const NOW_MS = Date.now();
const NOW = new Date(NOW_MS).toISOString();
const at = (daysAgo: number): string => new Date(NOW_MS - daysAgo * DAY).toISOString();

/** A turn alpha accepted a while ago, optionally with a pull request last touched at a known time. */
async function quietWorld(options: { acceptedDaysAgo: number; prTouchedDaysAgo?: number }) {
  const w = world(["acme/one"]);
  await optIn(w, [A, B]);
  turn(w, {
    id: "t-1",
    repoId: "repo-0",
    userId: A.id,
    state: "accepted",
    offeredAt: at(options.acceptedDaysAgo + 1),
    deadlineAt: new Date(Date.parse(NOW) + 10 * DAY).toISOString(),
  });
  w.handle.raw
    .prepare("INSERT INTO rotation_turn_extra (turn_id, space_id, accepted_at) VALUES ('t-1', ?, ?)")
    .run(POD, at(options.acceptedDaysAgo));
  if (options.prTouchedDaysAgo !== undefined) {
    claimWithPullRequest(w, { claimId: "cl-1", repoId: "repo-0", userId: A.id, openedAt: at(options.prTouchedDaysAgo) });
    w.handle.raw.prepare("UPDATE rotation_turns SET claim_id = 'cl-1' WHERE id = 't-1'").run();
    w.handle.raw
      .prepare(
        "INSERT INTO pr_events (github_event_id, pr_id, type, actor_login, at) VALUES ('ev-1', 'pr-cl-1', 'committed', 'alpha', ?)",
      )
      .run(at(options.prTouchedDaysAgo));
  }
  return w;
}

test("CR-15: at seven quiet days the pod is shown it, and at fourteen it is not yet returned", async () => {
  const w = await quietWorld({ acceptedDaysAgo: 8 });
  const body = await view(w, B);
  const row = (body.turns as { quiet: boolean; activity_days: number }[])[0];
  assert.equal(row?.quiet, true, "a turn quiet for eight days is not flagged");
  assert.equal(row?.activity_days, 8, "the row does not say how long it has been quiet");

  const night = await nightlyRotation(w.handle.db, NOW);
  assert.equal(night.quiet, 0, "a turn quiet for eight days was returned to the queue");
  const state = w.handle.raw.prepare("SELECT state FROM rotation_turns WHERE id = 't-1'").get() as { state: string };
  assert.equal(state.state, "accepted");
  w.handle.close();
});

test("CR-15: at fourteen quiet days the nightly run returns it exactly like a lapse", async () => {
  const w = await quietWorld({ acceptedDaysAgo: QUIET_RETURN_DAYS });

  const night = await nightlyRotation(w.handle.db, NOW);
  assert.equal(night.quiet >= 1, true, "the quiet turn was not returned");
  const state = w.handle.raw.prepare("SELECT state FROM rotation_turns WHERE id = 't-1'").get() as { state: string };
  assert.equal(state.state, "lapsed", "a quiet turn was not returned to the queue");

  // Neither a skip nor a contribution: no skip row was written, and the repository keeps its place.
  const skips = w.handle.raw.prepare("SELECT COUNT(*) AS n FROM rotation_skips").get() as { n: number };
  assert.equal(Number(skips.n), 0, "a quiet return was recorded as a skip");
  // The pass releases the turn and then offers the freed repository on the same night, so there are
  // two rows: the one that went back (lapsed) and the one just offered. Nothing was counted twice.
  const rows = w.handle.raw
    .prepare("SELECT state FROM rotation_turns WHERE repo_id = 'repo-0' ORDER BY offered_at ASC")
    .all() as { state: string }[];
  assert.deepEqual(rows.map((row) => row.state), ["lapsed", "offered"], `the quiet return left the repository in a strange state: ${JSON.stringify(rows)}`);
  w.handle.close();
});

test("CR-15: a recent pull request event keeps the turn alive, even when it was accepted long ago", async () => {
  // Accepted eighteen days ago, but the pull request moved two days ago: it is not quiet.
  const w = await quietWorld({ acceptedDaysAgo: 18, prTouchedDaysAgo: 2 });
  const body = await view(w, B);
  const row = (body.turns as { quiet: boolean; activity_days: number }[])[0];
  assert.equal(row?.quiet, false, "a turn whose pull request moved two days ago is flagged as quiet");
  assert.equal(row?.activity_days, 2, "the activity is not measured from the pull request's last update");

  const night = await nightlyRotation(w.handle.db, NOW);
  assert.equal(night.quiet, 0, "a turn with recent activity was returned to the queue");
  w.handle.close();
});

test("CR-15: an offered turn is not returned for going quiet, because it has not been started", async () => {
  const w = world(["acme/one"]);
  await optIn(w, [A, B]);
  turn(w, { id: "t-1", repoId: "repo-0", userId: A.id, state: "offered", offeredAt: at(20), deadlineAt: new Date(Date.parse(NOW) + 3 * DAY).toISOString() });
  const night = await nightlyRotation(w.handle.db, NOW);
  assert.equal(night.quiet, 0, "an offered turn was returned for being quiet instead of waiting for its deadline");
  w.handle.close();
});

test("CR-15: a turn whose claim merged is never returned for going quiet", async () => {
  const w = await quietWorld({ acceptedDaysAgo: 20, prTouchedDaysAgo: 20 });
  w.handle.raw.prepare("UPDATE claims SET state = 'merged' WHERE id = 'cl-1'").run();

  // The nightly run closes it as completed, never as returned-for-quiet, and its repository is free
  // the same night.
  const night = await nightlyRotation(w.handle.db, NOW);
  assert.equal(night.completed, 1, "the merged turn was not completed by the night's pass");
  assert.equal(night.quiet, 0, "a merged turn counted as quiet");
  const state = w.handle.raw.prepare("SELECT state FROM rotation_turns WHERE id = 't-1'").get() as { state: string };
  assert.equal(state.state, "completed");
  w.handle.close();
});

test("CR-15: the thresholds the tab states come from the server's own constants", async () => {
  const w = await quietWorld({ acceptedDaysAgo: 1 });
  const body = await view(w, A);
  assert.equal(body.limits.quiet_days, QUIET_DAYS);
  assert.equal(body.limits.quiet_return_days, QUIET_RETURN_DAYS);
  assert.equal(QUIET_RETURN_DAYS, QUIET_DAYS * 2, "the return is not twice the flag");
  w.handle.close();
});
