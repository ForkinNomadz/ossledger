import { test } from "node:test";
import assert from "node:assert/strict";
import { sqliteDb, seedMember, type SqliteDb } from "./sqlite-d1.ts";
import { seedPod, seedRocketRepo } from "./pod-seed.ts";
import { decideCredits, writeCredits } from "../../src/credits.ts";
import { computeMetrics } from "../../src/metrics.ts";

/**
 * The three mutants that escaped the whole 306-test suite in the audit
 * (`audit-2026-12-13/mutants/`), each with the test that now kills it:
 *
 *   m8-floor.diff   `earned = points - rounds` loses its floor when rounds !== points + 1
 *   m8-repeat.diff  the third near-identical pull request regains its credit
 *   metrics.diff    a reviewed pull request that was CLOSED leaves the reached-review denominator
 *
 * Each test states the rule in isolation, so the mutant dies on the rule it breaks rather than
 * on a hand-computed total somewhere else.
 */

const OWNER = { id: "u-owner", githubId: "1001", login: "owner" };
const A = { id: "u-a", githubId: "2002", login: "alpha" };
const NOW = "2026-12-12T00:00:00Z";

function pod(): SqliteDb {
  const handle = sqliteDb();
  for (const member of [OWNER, A]) seedMember(handle, member);
  seedPod(handle, [OWNER, A]);
  seedRocketRepo(handle);
  handle.raw
    .prepare("INSERT INTO space_repos (space_id, repo_id, added_by, added_at) VALUES ('sp-1', 'r-acme', ?, '2026-12-01T00:00:00Z')")
    .run(OWNER.id);
  handle.raw
    .prepare("INSERT INTO open_issues (repo_id, number, title, labels, url, updated_at, points) VALUES ('r-acme', 1, 'A task', '[]', 'u1', '2026-12-01T00:00:00Z', 5)")
    .run();
  return handle;
}

let seq = 0;

function merged(handle: SqliteDb, title: string, mergedAt = "2026-12-08T10:00:00Z"): string {
  seq += 1;
  const id = `pr-${seq}`;
  handle.raw
    .prepare(
      "INSERT INTO pull_requests (id, user_id, repo_id, number, title, state, confirmed, opened_at, merged_at, pr_url, body_excerpt) " +
        "VALUES (?, ?, 'r-acme', ?, ?, 'merged', 1, '2026-12-01T00:00:00Z', ?, ?, 'Closes #1')",
    )
    .run(id, A.id, 100 + seq, title, mergedAt, `https://github.com/acme/rocket/pull/${100 + seq}`);
  handle.raw
    .prepare("INSERT INTO pr_events (github_event_id, pr_id, type, actor_login, at) VALUES (?, ?, 'merged', 'maintainer-ana', ?)")
    .run(`ev-${id}`, id, mergedAt);
  return id;
}

test("mutant m8-floor: seven review rounds on a five-point task earn ZERO, never a negative", async () => {
  const handle = pod();
  const prId = merged(handle, "Much-reviewed");
  // Seven rounds against five points: five minus seven is -2. The mutant only floors the
  // off-by-one case (points + 1 === rounds), so it returns -2 here.
  for (let round = 1; round <= 7; round += 1) {
    handle.raw
      .prepare("INSERT INTO review_rounds (pr_id, round_no, requested_at) VALUES (?, ?, ?)")
      .run(prId, round, `2026-12-0${round}T00:00:00Z`);
  }

  const decisions = await decideCredits(handle.db, { spaceId: "sp-1", now: NOW });
  const decision = decisions.find((row) => row.pr_id === prId);
  assert.equal(decision?.rounds, 7);
  assert.equal(decision?.earned, 0, "a balance went below zero");

  await writeCredits(handle.db, { spaceId: "sp-1", now: NOW });
  const rows = handle.raw.prepare("SELECT earned FROM credit_entries WHERE space_id = 'sp-1'").all() as { earned: number }[];
  assert.deepEqual(rows.map((row) => Number(row.earned)), [0], "the ledger stored a negative balance");
  handle.close();
});

test("mutant m8-repeat: a THIRD near-identical pull request still earns nothing", async () => {
  const handle = pod();
  const first = merged(handle, "Upgrade tool 1.1");
  const second = merged(handle, "Upgrade tool 1.2");
  const third = merged(handle, "Upgrade tool 1.3");

  const decisions = await decideCredits(handle.db, { spaceId: "sp-1", now: NOW });
  const byId = new Map(decisions.map((decision) => [decision.pr_id, decision]));
  assert.equal(byId.get(first)?.earned, 5, "the first of the run should earn");
  assert.equal(byId.get(second)?.reason, "repeat");
  assert.equal(byId.get(third)?.reason, "repeat", "the third of a run regained its credit");
  assert.equal(byId.get(third)?.earned, 0);

  await writeCredits(handle.db, { spaceId: "sp-1", now: NOW });
  const rows = handle.raw
    .prepare("SELECT pr_id, earned FROM credit_entries WHERE space_id = 'sp-1' ORDER BY pr_id")
    .all() as { pr_id: string; earned: number }[];
  const total = rows.reduce((sum, row) => sum + Number(row.earned), 0);
  assert.equal(total, 5, "a run of three paid twice");
  handle.close();
});

test("mutant metrics: a reviewed pull request that was CLOSED still counts in the reached-review denominator", async () => {
  const handle = pod();
  // Two finished pull requests that reached review: one merged first-time, one closed unmerged.
  // First-time pass rate = 1 / 2 = 50%. The mutant counts only the MERGED one in the denominator,
  // which turns a 50% rate into 100% — the exact flattery the metric exists to prevent.
  handle.raw
    .prepare(
      "INSERT INTO pull_requests (id, user_id, repo_id, number, title, state, confirmed, reached_review, opened_at, merged_at, pr_url) " +
        "VALUES ('pr-merged', ?, 'r-acme', 201, 'Merged cleanly', 'merged', 1, 1, '2026-12-01T00:00:00Z', '2026-12-02T00:00:00Z', 'https://github.com/acme/rocket/pull/201')",
    )
    .run(A.id);
  handle.raw
    .prepare(
      "INSERT INTO pull_requests (id, user_id, repo_id, number, title, state, confirmed, reached_review, opened_at, closed_at, pr_url) " +
        "VALUES ('pr-closed', ?, 'r-acme', 202, 'Closed unmerged', 'closed', 1, 1, '2026-12-01T00:00:00Z', '2026-12-02T00:00:00Z', 'https://github.com/acme/rocket/pull/202')",
    )
    .run(A.id);

  const metrics = await computeMetrics(handle.db, A, "repo", "all", new Date(NOW));
  assert.equal(metrics.totals.reached_review, 2, "a reviewed-but-closed pull request left the denominator");
  assert.equal(metrics.totals.first_time_passes, 1);
  assert.equal(metrics.totals.first_time_pass_rate, 50);
  handle.close();
});
