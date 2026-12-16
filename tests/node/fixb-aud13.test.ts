import { test } from "node:test";
import assert from "node:assert/strict";
import { sqliteDb, seedMember, type SqliteDb } from "./sqlite-d1.ts";
import { computeMetrics } from "../../src/metrics.ts";

/**
 * AUD-13: the metrics `contribution` figure ignored authored issues, contradicting the tech-spec's
 * own definition — "a PR **or issue** authored by the member on a public GitHub repo". The
 * auditor's `life issue` probe seeded one authored public issue and read `contribution_count 0`.
 *
 * Owner decision for this round: authored public issues count toward contribution, as the spec
 * defines it.
 */

const A = { id: "u-a", githubId: "2002", login: "alpha" };
const NOW = new Date("2026-12-12T00:00:00Z");

function pod(): SqliteDb {
  const handle = sqliteDb();
  seedMember(handle, A);
  handle.raw.prepare("INSERT INTO repos (id, owner, name, is_private, primary_language) VALUES ('r-acme', 'acme', 'rocket', 0, 'TypeScript')").run();
  handle.raw.prepare("INSERT INTO repos (id, owner, name, is_private, primary_language) VALUES ('r-secret', 'acme', 'secret', 1, 'TypeScript')").run();
  return handle;
}

function issue(handle: SqliteDb, input: { id: string; repoId: string; number: number; userId?: string }): void {
  handle.raw
    .prepare("INSERT INTO issues_authored (id, user_id, repo_id, number, state, url) VALUES (?, ?, ?, ?, 'open', ?)")
    .run(input.id, input.userId ?? A.id, input.repoId, input.number, `https://github.com/x/y/issues/${input.number}`);
}

function pr(handle: SqliteDb, number: number, openedAt: string, state: "open" | "closed" | "merged"): void {
  handle.raw
    .prepare(
      "INSERT INTO pull_requests (id, user_id, repo_id, number, title, state, confirmed, opened_at, pr_url) " +
        "VALUES (?, ?, 'r-acme', ?, ?, ?, 1, ?, ?)",
    )
    .run(`pr-${number}`, A.id, number, `Change ${number}`, state, openedAt, `https://github.com/acme/rocket/pull/${number}`);
}

test("AUD-13: an authored public issue counts toward contribution", async () => {
  const handle = pod();
  issue(handle, { id: "i-1", repoId: "r-acme", number: 3 });

  const metrics = await computeMetrics(handle.db, A, "repo", "all", NOW);
  assert.equal(metrics.totals.contribution_count, 1, "an authored public issue contributed nothing");
  assert.equal(metrics.buckets.find((bucket) => bucket.key === "acme/rocket")?.contribution_count, 1);
  handle.close();
});

test("AUD-13: issues and pull requests add up, and a group with only issues still appears", async () => {
  const handle = pod();
  issue(handle, { id: "i-1", repoId: "r-acme", number: 3 });
  issue(handle, { id: "i-2", repoId: "r-acme", number: 4 });
  pr(handle, 10, "2026-12-05T00:00:00Z", "open");

  const metrics = await computeMetrics(handle.db, A, "repo", "all", NOW);
  assert.equal(metrics.totals.contribution_count, 3, "two issues and one pull request is three contributions");
  const bucket = metrics.buckets.find((entry) => entry.key === "acme/rocket");
  assert.equal(bucket?.contribution_count, 3);
  assert.equal(bucket?.open, 1);

  // An issue does not enter any rate: rates are defined over finished pull requests.
  assert.equal(metrics.totals.finished, 0);
  assert.equal(metrics.totals.first_time_pass_rate, null);
  handle.close();
});

test("AUD-13: an issue authored in a PRIVATE repository contributes nothing", async () => {
  const handle = pod();
  issue(handle, { id: "i-private", repoId: "r-secret", number: 9 });

  const metrics = await computeMetrics(handle.db, A, "repo", "all", NOW);
  assert.equal(metrics.totals.contribution_count, 0, "a private repository's issue was counted");
  assert.deepEqual(metrics.buckets, [], "a private repository produced a bucket");
  handle.close();
});

test("AUD-13: another member's authored issue does not count for this member", async () => {
  const handle = pod();
  const B = { id: "u-b", githubId: "3003", login: "beta" };
  seedMember(handle, B);
  issue(handle, { id: "i-b", repoId: "r-acme", number: 11, userId: B.id });

  const metrics = await computeMetrics(handle.db, A, "repo", "all", NOW);
  assert.equal(metrics.totals.contribution_count, 0);
  handle.close();
});
