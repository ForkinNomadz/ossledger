import { test } from "node:test";
import assert from "node:assert/strict";
import { FakeGitHub } from "./fake-github.ts";
import { sqliteDb, seedMember, dumpTable } from "./sqlite-d1.ts";
import { createGithubClient, newBudget } from "../../src/github.ts";
import { runSyncChunk, type Member } from "../../src/sync.ts";
import { computeMetrics, type MetricsResult } from "../../src/metrics.ts";
import { EXPECTED, MEMBER, NOW, applyTo } from "../../fixtures/metrics-fixture.ts";

/**
 * The metrics must equal the hand-computed values for a fixture that contains every
 * row of the worked-examples table plus the closed -> reopened -> merged case
 * (build plan M2 acceptance). The fixture is GitHub-shaped and goes through the sync
 * engine, so a wrong mapper, a wrong state rule or a wrong round rule all show up
 * here rather than being papered over by hand-written rows.
 */

const MEMBER_ROW: Member = { id: MEMBER.id, githubId: MEMBER.githubId, login: MEMBER.login };

async function imported() {
  const handle = sqliteDb();
  seedMember(handle, MEMBER_ROW);
  const gh = new FakeGitHub();
  applyTo(gh);

  for (let i = 0; i < 20; i += 1) {
    const client = createGithubClient({
      base: "http://fake.local",
      token: "x",
      budget: newBudget(1000),
      fetchImpl: gh.fetch as unknown as typeof fetch,
      sleep: async () => {},
    });
    const result = await runSyncChunk({
      db: handle.db,
      github: client,
      member: MEMBER_ROW,
      now: () => NOW,
      queryBudget: 1000,
    });
    if (result.status === "ok" && result.passComplete) break;
  }
  return handle;
}

function bucketsOf(result: MetricsResult) {
  return result.buckets;
}

test("the fixture imports every worked-example PR exactly once", async () => {
  const handle = await imported();
  const prs = dumpTable(handle, "pull_requests");
  assert.equal(prs.length, 8, "the fixture did not import 8 PRs");

  const byNumber = new Map(prs.map((row) => [`${row["repo_id"]}:${row["number"]}`, row]));
  assert.equal(byNumber.size, 8, "two PRs share a repo+number");

  const events = dumpTable(handle, "pr_events");
  assert.equal(events.length, 23, "not every timeline event was stored");
  handle.close();
});

test("metrics by repo and language equal the hand-computed values (window=all)", async () => {
  const handle = await imported();

  const byRepo = await computeMetrics(handle.db, MEMBER_ROW, "repo", "all", new Date(NOW));
  assert.deepEqual(byRepo.totals, EXPECTED.all.totals, "totals differ from the hand-computed values");
  assert.deepEqual(bucketsOf(byRepo), EXPECTED.all.byRepo, "per-repo buckets differ");

  const byLanguage = await computeMetrics(handle.db, MEMBER_ROW, "language", "all", new Date(NOW));
  assert.deepEqual(bucketsOf(byLanguage), EXPECTED.all.byLanguage, "per-language buckets differ");

  handle.close();
});

test("metrics honour the 30d and 90d windows", async () => {
  const handle = await imported();

  const thirty = await computeMetrics(handle.db, MEMBER_ROW, "repo", "30d", new Date(NOW));
  assert.deepEqual(thirty.totals, EXPECTED["30d"].totals);

  const ninety = await computeMetrics(handle.db, MEMBER_ROW, "repo", "90d", new Date(NOW));
  assert.deepEqual(ninety.totals, EXPECTED["90d"].totals);

  handle.close();
});

test("a bot's comment does not count as reaching review, a maintainer's merge does", async () => {
  const handle = await imported();
  const rows = dumpTable(handle, "pull_requests");
  const lockfile = rows.find((row) => row["title"] === "Bump the lockfile");
  assert.ok(lockfile !== undefined);
  assert.equal(lockfile["reached_review"], 1, "a merge by another person must count as reaching review");

  const ownMerge = rows.find((row) => row["title"] === "Release 0.2.0");
  assert.ok(ownMerge !== undefined);
  assert.equal(ownMerge["reached_review"], 0);
  assert.equal(ownMerge["self_merged_own_repo"], 1, "the self-merge was not recognised");
  handle.close();
});

test("review rounds follow the changes-requested passes, not the review count", async () => {
  const handle = await imported();
  const rounds = handle.raw
    .prepare(
      "SELECT r.owner || '/' || r.name || '#' || p.number AS pr, COUNT(rr.pr_id) AS rounds " +
        "FROM pull_requests p JOIN repos r ON r.id = p.repo_id " +
        "LEFT JOIN review_rounds rr ON rr.pr_id = p.id GROUP BY p.id ORDER BY pr",
    )
    .all() as { pr: string; rounds: number }[];

  const byPr = new Map(rounds.map((row) => [row.pr, Number(row.rounds)]));
  assert.equal(byPr.get("acme/rocket#1"), 0, "an approval-only PR has no rounds");
  assert.equal(byPr.get("acme/rocket#2"), 1, "two change requests with one push between them are one round");
  assert.equal(byPr.get("acme/rocket#3"), 2, "two change requests with a push between them are two rounds");
  assert.equal(byPr.get("acme/rocket#5"), 1, "the reopened PR keeps its one round");
  assert.equal(byPr.get("acme/docs#1"), 0, "a reviewed-then-closed PR has no rounds");
  assert.equal(byPr.get("fixture-dev/own-project#1"), 0, "a self-merge has no rounds");
  handle.close();
});

test("an unconfirmed row counts toward nothing", async () => {
  const handle = await imported();

  handle.exec(`
    INSERT INTO pull_requests (id, user_id, repo_id, number, title, state, is_draft, confirmed,
      self_merged_own_repo, reached_review, opened_at, closed_at, merged_at, base_branch, pr_url, final_synced_at)
    VALUES ('pending-1', '${MEMBER.id}', '5001', 999, 'posted by the member, authored by someone else',
      'merged', 0, 0, 0, 1, '2026-12-01T00:00:00Z', '2026-12-01T10:00:00Z', '2026-12-01T10:00:00Z', 'main',
      'https://example.invalid/pr/999', '2026-12-11T00:00:00.000Z');
  `);

  const metrics = await computeMetrics(handle.db, MEMBER_ROW, "repo", "all", new Date(NOW));
  assert.deepEqual(metrics.totals, EXPECTED.all.totals, "an unconfirmed row changed the totals");
  handle.close();
});
