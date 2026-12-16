import { test } from "node:test";
import assert from "node:assert/strict";
import { FakeGitHub } from "./fake-github.ts";
import { sqliteDb, seedMember, type SqliteDb } from "./sqlite-d1.ts";
import { createGithubClient, newBudget } from "../../src/github.ts";
import { runSyncChunk, type Member, type SyncChunkResult } from "../../src/sync.ts";
import { computeMetrics } from "../../src/metrics.ts";
import { MEMBER, NOW, applyTo } from "../../fixtures/metrics-fixture.ts";

/**
 * Follow-up job 2 (owner decision on AUD-13): the member's authored public issues are fetched.
 *
 * One `author:<login> type:issue is:public` search per member per sync pass - ONE GitHub call
 * when every issue's repository is already known; a repository the ledger has not seen costs the
 * one call `resolveRepo` always costs. They are stored with their created date, and the
 * contribution count windows them like a pull request. No live call: the fake answers.
 */

const MEMBER_ROW: Member = { id: MEMBER.id, githubId: MEMBER.githubId, login: MEMBER.login };

function issueItem(input: { number: number; repo: string; state?: string; created: string; authorId?: number; pull?: boolean }): Record<string, unknown> {
  return {
    id: 700000 + input.number,
    number: input.number,
    title: `Issue ${input.number}`,
    state: input.state ?? "open",
    html_url: `https://github.com/${input.repo}/issues/${input.number}`,
    created_at: input.created,
    repository_url: `https://api.github.com/repos/${input.repo}`,
    user: { id: input.authorId ?? Number(MEMBER.githubId), login: MEMBER.login, type: "User" },
    ...(input.pull === true ? { pull_request: { merged_at: null } } : {}),
  };
}

function setup(issues: Record<string, unknown>[]): { handle: SqliteDb; gh: FakeGitHub } {
  const handle = sqliteDb();
  seedMember(handle, MEMBER_ROW);
  const gh = new FakeGitHub();
  applyTo(gh);
  gh.issueSearchPages = [issues];
  gh.issueTotalCount = issues.length;
  return { handle, gh };
}

// A clock that moves a minute per chunk, as a real one does: a pass's marker is its end time.
let tick = 0;
const clock = (): string => new Date(Date.parse(NOW) + tick * 60_000).toISOString();

async function chunk(handle: SqliteDb, gh: FakeGitHub, budget = 1000, queryBudget?: number): Promise<SyncChunkResult> {
  tick += 1;
  const client = createGithubClient({
    base: "http://fake.local",
    token: "x",
    budget: newBudget(budget),
    fetchImpl: gh.fetch as unknown as typeof fetch,
    sleep: async () => {},
  });
  return runSyncChunk({ db: handle.db, github: client, member: MEMBER_ROW, now: clock, queryBudget });
}

async function drain(handle: SqliteDb, gh: FakeGitHub, rounds = 12, queryBudget?: number): Promise<SyncChunkResult[]> {
  const results: SyncChunkResult[] = [];
  for (let i = 0; i < rounds; i += 1) {
    const result = await chunk(handle, gh, 1000, queryBudget);
    results.push(result);
    if (result.status !== "ok" && result.status !== "budget_exhausted") break;
  }
  return results;
}

const issueSearches = (gh: FakeGitHub): number => gh.calls.filter((url) => url.includes("/search/issues") && url.includes("type%3Aissue")).length;

test("follow-up 2: the sync stores the member's authored public issues with their created date", async () => {
  const { handle, gh } = setup([
    issueItem({ number: 31, repo: "acme/rocket", created: "2026-12-01T10:00:00Z" }),
    issueItem({ number: 32, repo: "acme/rocket", state: "closed", created: "2026-08-01T10:00:00Z" }),
  ]);
  await drain(handle, gh);

  const rows = handle.raw
    .prepare("SELECT number, state, url, created_at FROM issues_authored WHERE user_id = ? ORDER BY number")
    .all(MEMBER.id) as { number: number; state: string; url: string; created_at: string }[];
  assert.equal(rows.length, 2, "the authored issues were not stored");
  assert.deepEqual({ ...rows[0] }, { number: 31, state: "open", url: "https://github.com/acme/rocket/issues/31", created_at: "2026-12-01T10:00:00Z" });
  assert.equal(rows[1]?.state, "closed");
  assert.equal(rows[1]?.created_at, "2026-08-01T10:00:00Z");
  handle.close();
});

test("follow-up 2: one issue search per sync pass, and no GitHub call added when the repos are known", async () => {
  const withIssues = setup([issueItem({ number: 31, repo: "acme/rocket", created: "2026-12-01T10:00:00Z" })]);
  const without = setup([]);
  const a = await drain(withIssues.handle, withIssues.gh, 20);
  await drain(without.handle, without.gh, 20);

  // Same account, same ticks: the only difference is whether the search found an issue. If
  // storing it cost a call beyond the search, the two call logs would differ in length.
  assert.equal(withIssues.gh.calls.length, without.gh.calls.length, "storing a known repo's issue cost a call beyond the search");
  assert.equal(issueSearches(withIssues.gh), issueSearches(without.gh));
  assert.ok(issueSearches(without.gh) >= 1, "a member with no issues is still searched once per pass");

  // The search runs once per completed pass, never once per tick.
  const passes = 1 + a.filter((result) => result.passComplete).length;
  assert.ok(issueSearches(withIssues.gh) <= passes, `${issueSearches(withIssues.gh)} issue searches over ${passes} passes`);
  assert.ok(issueSearches(withIssues.gh) < a.length, "the issue search ran on every tick");
  withIssues.handle.close();
  without.handle.close();
});

test("follow-up 2: running again does not duplicate a stored issue and updates its state", async () => {
  const { handle, gh } = setup([issueItem({ number: 31, repo: "acme/rocket", created: "2026-12-01T10:00:00Z" })]);
  await drain(handle, gh);
  gh.issueSearchPages = [[issueItem({ number: 31, repo: "acme/rocket", state: "closed", created: "2026-12-01T10:00:00Z" })]];
  await drain(handle, gh);
  const rows = handle.raw.prepare("SELECT state FROM issues_authored").all() as { state: string }[];
  assert.equal(rows.length, 1);
  assert.equal(rows[0]?.state, "closed", "the issue's new state did not reach the ledger");
  handle.close();
});

test("follow-up 2: another person's issue, and a pull request in the issue results, are not stored", async () => {
  const { handle, gh } = setup([
    issueItem({ number: 41, repo: "acme/rocket", created: "2026-12-01T10:00:00Z", authorId: 424242 }),
    issueItem({ number: 42, repo: "acme/rocket", created: "2026-12-01T10:00:00Z", pull: true }),
    issueItem({ number: 43, repo: "acme/rocket", created: "2026-12-01T10:00:00Z" }),
  ]);
  await drain(handle, gh);
  const rows = handle.raw.prepare("SELECT number FROM issues_authored").all() as { number: number }[];
  assert.deepEqual(rows.map((row) => row.number), [43]);
  handle.close();
});

test("follow-up 2: an issue in a repository the ledger has not seen resolves it with the one call every unseen repo costs", async () => {
  const { handle, gh } = setup([issueItem({ number: 7, repo: "other/newrepo", created: "2026-12-01T10:00:00Z" })]);
  gh.repos.set("other/newrepo", { id: 555, full_name: "other/newrepo", language: "Go" });
  await drain(handle, gh);
  assert.ok(gh.calls.some((url) => url.endsWith("/repos/other/newrepo")), "the unseen repo was never looked up");
  const rows = handle.raw.prepare("SELECT repo_id FROM issues_authored").all() as { repo_id: string }[];
  assert.deepEqual(rows.map((row) => row.repo_id), ["555"]);
  handle.close();
});

test("follow-up 2: authored issues count toward contribution, inside the window by their created date", async () => {
  const { handle, gh } = setup([
    issueItem({ number: 31, repo: "acme/rocket", created: "2026-12-01T10:00:00Z" }),
    issueItem({ number: 32, repo: "acme/rocket", state: "closed", created: "2026-06-01T10:00:00Z" }),
  ]);
  await drain(handle, gh);
  const now = new Date(NOW);

  const noIssues = setup([]);
  await drain(noIssues.handle, noIssues.gh);

  const count = async (db: SqliteDb, window: "all" | "30d"): Promise<number> =>
    (await computeMetrics(db.db, MEMBER_ROW, "repo", window, now)).totals.contribution_count;
  assert.equal((await count(handle, "all")) - (await count(noIssues.handle, "all")), 2, "both authored issues count in the all-time window");
  assert.equal((await count(handle, "30d")) - (await count(noIssues.handle, "30d")), 1, "only the December issue is inside a 30-day window");
  handle.close();
  noIssues.handle.close();
});

test("follow-up 2: an issue in a repository that is private does not count", async () => {
  const { handle, gh } = setup([issueItem({ number: 31, repo: "acme/rocket", created: "2026-12-01T10:00:00Z" })]);
  await drain(handle, gh);
  assert.equal(Number((handle.raw.prepare("SELECT COUNT(*) AS n FROM issues_authored").get() as { n: number }).n), 1, "the issue was not stored, so the test would prove nothing");
  handle.raw.prepare("UPDATE repos SET is_private = 1 WHERE owner = 'acme' AND name = 'rocket'").run();
  const noIssues = setup([]);
  await drain(noIssues.handle, noIssues.gh);
  const now = new Date(NOW);
  const withPrivate = await computeMetrics(handle.db, MEMBER_ROW, "repo", "all", now);
  const base = await computeMetrics(noIssues.handle.db, MEMBER_ROW, "repo", "all", now);
  assert.equal(withPrivate.totals.contribution_count, base.totals.contribution_count);
  handle.close();
  noIssues.handle.close();
});

test("follow-up 2: a spent GitHub budget stops the issue search cleanly and the next pass retries it", async () => {
  const { handle, gh } = setup([issueItem({ number: 31, repo: "acme/rocket", created: "2026-12-01T10:00:00Z" })]);
  // A budget of one call is spent by the pull-request search itself, so the issue search cannot run.
  const first = await chunk(handle, gh, 1);
  assert.ok(first.status === "budget_exhausted" || first.status === "ok");
  assert.equal(Number((handle.raw.prepare("SELECT COUNT(*) AS n FROM issues_authored").get() as { n: number }).n), 0);
  await drain(handle, gh);
  assert.equal(Number((handle.raw.prepare("SELECT COUNT(*) AS n FROM issues_authored").get() as { n: number }).n), 1, "the issue was never fetched once budget came back");
  handle.close();
});

test("follow-up 2: when a pass takes many ticks the search still runs once for the pass, not on every tick", async () => {
  const { handle, gh } = setup([issueItem({ number: 31, repo: "acme/rocket", created: "2026-12-01T10:00:00Z" })]);
  // A small query budget makes a pass last several ticks.
  const results = await drain(handle, gh, 30, 16);
  const passes = 1 + results.filter((result) => result.passComplete).length;
  assert.ok(results.length > passes + 2, `the passes were not multi-tick (${results.length} ticks, ${passes} passes), so this test proves nothing`);
  assert.ok(issueSearches(gh) <= passes, `${issueSearches(gh)} issue searches over ${passes} passes and ${results.length} ticks`);
  handle.close();
});

test("follow-up 2: a failed issue search is retried on the very next tick, not at the next pass", async () => {
  const { handle, gh } = setup([issueItem({ number: 31, repo: "acme/rocket", created: "2026-12-01T10:00:00Z" })]);
  gh.failures = [{ status: 500, pathIncludes: "/search/issues", queryIncludes: "type:issue", times: 50 }];
  // Run until the one failing search has happened.
  let failedAt = -1;
  for (let i = 0; i < 30 && failedAt < 0; i += 1) {
    const result = await chunk(handle, gh, 1000, 16);
    if (result.status === "error") failedAt = i;
  }
  assert.ok(failedAt >= 0, "the issue search never ran, so this test proves nothing");
  assert.equal(Number((handle.raw.prepare("SELECT COUNT(*) AS n FROM issues_authored").get() as { n: number }).n), 0);
  gh.failures = [];
  const next = await chunk(handle, gh, 1000, 16);
  assert.equal(next.status === "ok" || next.status === "budget_exhausted", true, `the retry reported ${next.status}`);
  assert.equal(Number((handle.raw.prepare("SELECT COUNT(*) AS n FROM issues_authored").get() as { n: number }).n), 1, "the failed search was not retried on the next tick");
  handle.close();
});

test("follow-up 2 (hermaguard): an issue in a repository GitHub no longer finds is skipped, not a failure of every tick", async () => {
  const { handle, gh } = setup([
    issueItem({ number: 31, repo: "acme/rocket", created: "2026-12-01T10:00:00Z" }),
    issueItem({ number: 32, repo: "gone/vanished", created: "2026-12-01T10:00:00Z" }),
  ]);
  // gone/vanished is not in the fake's repos, so GET /repos/gone/vanished answers 404.
  const results = await drain(handle, gh, 12);
  assert.ok(results.every((result) => result.status === "ok" || result.status === "budget_exhausted"), `a tick failed: ${results.map((result) => result.status).join(",")}`);
  const rows = handle.raw.prepare("SELECT number FROM issues_authored ORDER BY number").all() as { number: number }[];
  assert.deepEqual(rows.map((row) => row.number), [31], "the issue in the findable repository was not stored");
  handle.close();
});

test("follow-up 2 (hermaguard): an account with issues in many unseen repositories converges across ticks", async () => {
  const repos = Array.from({ length: 25 }, (_, index) => `org${index}/proj${index}`);
  const { handle, gh } = setup(repos.map((repo, index) => issueItem({ number: 100 + index, repo, created: "2026-12-01T10:00:00Z" })));
  repos.forEach((repo, index) => gh.repos.set(repo, { id: 7000 + index, full_name: repo, language: "Go" }));
  // Each unseen repository costs a call and three queries, far more than one tick's room: the
  // work must be spread over ticks, never retried from the start for ever.
  await drain(handle, gh, 60);
  const stored = Number((handle.raw.prepare("SELECT COUNT(*) AS n FROM issues_authored").get() as { n: number }).n);
  assert.equal(stored, 25, `only ${stored} of 25 issues were stored after 60 ticks`);
  handle.close();
});
