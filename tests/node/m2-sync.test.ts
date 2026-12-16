import { test } from "node:test";
import assert from "node:assert/strict";
import { FakeGitHub } from "./fake-github.ts";
import { sqliteDb, seedMember, tableCounts, dumpTable, type SqliteDb } from "./sqlite-d1.ts";
import { createGithubClient, newBudget } from "../../src/github.ts";
import { runSyncChunk, type Member, type SyncChunkResult } from "../../src/sync.ts";
import { computeMetrics } from "../../src/metrics.ts";
import { MEMBER, NOW, PRS, REPOS, applyTo, searchItem } from "../../fixtures/metrics-fixture.ts";

/**
 * A10, A16, A17, A18 and the two token failures, driven through the real sync
 * engine against real SQL.
 *
 * The fixture is GitHub-shaped (search results and timeline pages), so the rows the
 * assertions read are the rows the engine produced from those pages - not rows the
 * test inserted.
 */

const MEMBER_ROW: Member = { id: MEMBER.id, githubId: MEMBER.githubId, login: MEMBER.login };

interface Harness {
  handle: SqliteDb;
  gh: FakeGitHub;
  run(budget?: number, options?: { maxRuns?: number; queryBudget?: number }): Promise<SyncChunkResult[]>;
}

function harness(withFixture = true): Harness {
  const handle = sqliteDb();
  seedMember(handle, MEMBER_ROW);
  const gh = new FakeGitHub();
  if (withFixture) applyTo(gh);

  return {
    handle,
    gh,
    async run(budget = 10, options = {}) {
      const results: SyncChunkResult[] = [];
      const maxRuns = options.maxRuns ?? 40;
      for (let i = 0; i < maxRuns; i += 1) {
        const callBudget = newBudget(budget);
        const client = createGithubClient({
          base: "http://fake.local",
          token: "x",
          budget: callBudget,
          fetchImpl: gh.fetch as unknown as typeof fetch,
          sleep: async () => {},
        });
        const result = await runSyncChunk({
          db: handle.db,
          github: client,
          member: MEMBER_ROW,
          now: () => NOW,
          queryBudget: options.queryBudget,
        });
        results.push(result);
        if (result.status !== "ok" && result.status !== "budget_exhausted") break;
        const quiet =
          result.status === "ok" &&
          result.passComplete &&
          result.inserted.prs === 0 &&
          result.inserted.events === 0 &&
          result.updated.prs === 0;
        if (quiet) break;
      }
      return results;
    },
  };
}

test("A10: the same sync chunk run twice leaves zero duplicate rows in every table", async () => {
  const first = harness();
  await first.run(1000);

  const countsAfterFirst = tableCounts(first.handle);
  const dumpAfterFirst = {
    pull_requests: dumpTable(first.handle, "pull_requests"),
    pr_events: dumpTable(first.handle, "pr_events"),
    review_rounds: dumpTable(first.handle, "review_rounds"),
    repos: dumpTable(first.handle, "repos"),
  };

  assert.equal(countsAfterFirst["pull_requests"], PRS.length, "first run did not import every fixture PR");

  // Replay the identical work from the beginning: the cursors are the only thing
  // that would normally stop it, so they are cleared to force a full re-run.
  first.handle.exec("DELETE FROM sync_cursors");
  await first.run(1000);

  const countsAfterSecond = tableCounts(first.handle);
  // sync_runs is an append-only run log: it grows by one row per chunk by design.
  delete countsAfterFirst["sync_runs"];
  delete countsAfterSecond["sync_runs"];
  assert.deepEqual(countsAfterSecond, countsAfterFirst, "a replayed chunk changed a row count");

  assert.deepEqual(dumpTable(first.handle, "pull_requests"), dumpAfterFirst.pull_requests);
  assert.deepEqual(dumpTable(first.handle, "pr_events"), dumpAfterFirst.pr_events);
  assert.deepEqual(dumpTable(first.handle, "review_rounds"), dumpAfterFirst.review_rounds);
  assert.deepEqual(dumpTable(first.handle, "repos"), dumpAfterFirst.repos);
});

test("A16: a chunk needing more than the budget stops at the budget, resumes, and totals match", async () => {
  const budget = 10;
  const bounded = harness();
  const results = await bounded.run(budget);

  const first = results[0];
  assert.ok(first !== undefined, "no chunk ran");
  assert.equal(first.status, "budget_exhausted", "the first chunk did not report a spent budget");
  assert.ok(
    first.githubCalls <= budget,
    `the first chunk spent ${first.githubCalls} calls against a budget of ${budget}`,
  );
  assert.ok(
    bounded.gh.callCount() > budget,
    "the sequence did not continue past the first chunk's calls",
  );
  for (const result of results) {
    assert.ok(result.githubCalls <= budget, `a chunk spent ${result.githubCalls} calls against a budget of ${budget}`);
  }

  // The unbounded control: one chunk whose budgets are much larger than the whole
  // fixture needs, so the whole import happens in a single pass.
  const unbounded = harness();
  const unboundedResults = await unbounded.run(1000, { queryBudget: 1000 });
  assert.equal(unboundedResults[0]?.status, "ok", "the control chunk did not finish");

  for (const table of ["pull_requests", "pr_events", "review_rounds", "repos"]) {
    assert.deepEqual(
      dumpTable(bounded.handle, table),
      dumpTable(unbounded.handle, table),
      `${table} differs between chunked and unbounded runs`,
    );
  }
});

test("A16: no chunk ever spends more than the budget, including retries and pagination", async () => {
  const bounded = harness();
  const results = await bounded.run(6);
  for (const result of results) {
    assert.ok(result.githubCalls <= 6, `a chunk spent ${result.githubCalls} calls against a budget of 6`);
  }
});

test("A16: the call budget binds on its own when D1 queries are plentiful", async () => {
  // With the default query budget the detail phase usually runs out of queries
  // first, which would hide a call-budget defect. Here queries are made plentiful so
  // the call budget is the only thing that can stop the chunk.
  const bounded = harness();
  const results = await bounded.run(6, { queryBudget: 1000, maxRuns: 1 });
  const first = results[0];
  assert.ok(first !== undefined);
  assert.equal(first.githubCalls, 6, `the chunk spent ${first.githubCalls} calls against a budget of 6`);
  assert.equal(first.status, "budget_exhausted", "a chunk that used its whole budget did not say so");
  assert.equal(first.passComplete, false, "a budget-stopped chunk claimed a finished pass");
});

test("A16: a retry is counted as a call", async () => {
  const handle = sqliteDb();
  seedMember(handle, MEMBER_ROW);
  const gh = new FakeGitHub();
  applyTo(gh);
  gh.failures = [{ status: 500, pathIncludes: "/search/issues", times: 1 }];

  const budget = newBudget(10);
  const client = createGithubClient({
    base: "http://fake.local",
    token: "x",
    budget,
    fetchImpl: gh.fetch as unknown as typeof fetch,
    sleep: async () => {},
  });

  const result = await runSyncChunk({ db: handle.db, github: client, member: MEMBER_ROW, now: () => NOW });
  assert.ok(
    result.status === "ok" || result.status === "budget_exhausted",
    `unexpected status ${result.status}: ${result.error ?? ""}`,
  );
  // 1 failed search + 1 retried search = 2 calls before anything else happened.
  assert.ok(budget.used >= 2, "the failed attempt was not counted");
  assert.equal(result.githubCalls, budget.used, "the run record and the budget disagree");
});

test("A17: closed -> reopened -> merged is one row, merged, counted once", async () => {
  const handle = sqliteDb();
  seedMember(handle, MEMBER_ROW);
  const gh = new FakeGitHub();
  const target = PRS[7];
  assert.ok(target !== undefined);
  gh.repos.set("acme/rocket", { id: 5001, full_name: "acme/rocket", language: "Rust" });
  gh.totalCount = 1;
  gh.timelines.set("acme/rocket#5", [target.timeline]);

  const asClosed = { ...target, state: "closed" as const, merged: undefined };
  const asOpen = { ...target, state: "open" as const, merged: undefined };
  const merged = { ...target, state: "merged" as const };

  async function syncOnce(): Promise<void> {
    const budget = newBudget(1000);
    const client = createGithubClient({
      base: "http://fake.local",
      token: "x",
      budget,
      fetchImpl: gh.fetch as unknown as typeof fetch,
      sleep: async () => {},
    });
    await runSyncChunk({ db: handle.db, github: client, member: MEMBER_ROW, now: () => NOW });
  }

  gh.searchPages = [[searchItem(asClosed, 0)]];
  await syncOnce();
  let rows = dumpTable(handle, "pull_requests");
  assert.equal(rows.length, 1);
  assert.equal(rows[0]?.["state"], "closed");

  gh.searchPages = [[searchItem(asOpen, 0)]];
  await syncOnce();
  rows = dumpTable(handle, "pull_requests");
  assert.equal(rows.length, 1, "a reopen created a second row");
  assert.equal(rows[0]?.["state"], "open", "GitHub said open and the row did not follow");

  gh.searchPages = [[searchItem(merged, 0)]];
  await syncOnce();
  rows = dumpTable(handle, "pull_requests");
  assert.equal(rows.length, 1, "a re-merge created a second row");
  assert.equal(rows[0]?.["state"], "merged");
  assert.equal(rows[0]?.["merged_at"], target.merged);

  const metrics = await computeMetrics(handle.db, MEMBER_ROW, "repo", "all", new Date(NOW));
  assert.equal(metrics.totals.finished, 1, "the reopened PR was not counted exactly once");
  assert.equal(metrics.totals.contribution_count, 1);
  assert.equal(metrics.totals.review_rounds, 1, "the review round was lost across the reopen");

  // And a second replay of the same final state still leaves one row (A10 alongside A17).
  await syncOnce();
  assert.equal(dumpTable(handle, "pull_requests").length, 1);
});

test("A18: a PR authored by someone else stays unconfirmed and out of the metrics", async () => {
  const handle = sqliteDb();
  seedMember(handle, MEMBER_ROW);
  const gh = new FakeGitHub();
  applyTo(gh);

  const someoneElses = {
    ...searchItem(PRS[0] as (typeof PRS)[number], 99),
    id: 990099,
    number: 42,
    user: { id: 2002, login: "another-contributor", type: "User" },
  };
  gh.searchPages = [[...(PRS.map(searchItem)), someoneElses as unknown as Record<string, unknown>]];
  gh.totalCount = PRS.length + 1;
  gh.timelines.set("acme/rocket#42", [
    [{ id: 301, event: "merged", actor: { login: "another-contributor", id: 2002, type: "User" }, created_at: "2026-12-02T00:00:00Z" }],
  ]);

  const budget = newBudget(1000);
  const client = createGithubClient({
    base: "http://fake.local",
    token: "x",
    budget,
    fetchImpl: gh.fetch as unknown as typeof fetch,
    sleep: async () => {},
  });
  await runSyncChunk({ db: handle.db, github: client, member: MEMBER_ROW, now: () => NOW });

  const posted = handle.raw
    .prepare("SELECT confirmed FROM pull_requests WHERE number = 42")
    .get() as { confirmed: number } | undefined;
  assert.ok(posted !== undefined, "the other author's PR was not recorded at all");
  assert.equal(posted.confirmed, 0, "another author's PR was confirmed");

  const metrics = await computeMetrics(handle.db, MEMBER_ROW, "repo", "all", new Date(NOW));
  assert.equal(metrics.totals.contribution_count, PRS.length, "the unconfirmed PR leaked into the metrics");

  const confirmedRows = handle.raw
    .prepare("SELECT COUNT(*) AS n FROM pull_requests WHERE user_id = ? AND confirmed = 0")
    .get(MEMBER_ROW.id) as { n: number };
  assert.equal(Number(confirmedRows.n), 1);
});

test("a timeline that spans more than one page is read to the end", async () => {
  const handle = sqliteDb();
  seedMember(handle, MEMBER_ROW);
  const gh = new FakeGitHub();
  const target = PRS[7];
  assert.ok(target !== undefined);
  gh.repos.set("acme/rocket", { id: 5001, full_name: "acme/rocket", language: "Rust" });
  gh.totalCount = 1;
  gh.searchPages = [[searchItem(target, 0)]];

  const events = target.timeline;
  const firstPage = events.slice(0, 2);
  const secondPage = events.slice(2);
  gh.timelines.set("acme/rocket#5", [firstPage, secondPage]);

  const budget = newBudget(1000);
  const client = createGithubClient({
    base: "http://fake.local",
    token: "x",
    budget,
    fetchImpl: gh.fetch as unknown as typeof fetch,
    sleep: async () => {},
  });
  const result = await runSyncChunk({ db: handle.db, github: client, member: MEMBER_ROW, now: () => NOW });
  assert.equal(result.status, "ok");

  const stored = handle.raw
    .prepare("SELECT COUNT(*) AS n FROM pr_events WHERE pr_id = (SELECT id FROM pull_requests WHERE number = 5)")
    .get() as { n: number };
  assert.equal(Number(stored.n), events.length, "the second timeline page was not read");

  const rounds = handle.raw
    .prepare("SELECT COUNT(*) AS n FROM review_rounds WHERE pr_id = (SELECT id FROM pull_requests WHERE number = 5)")
    .get() as { n: number };
  assert.equal(Number(rounds.n), 1, "the review round was not derived from both pages");
});

test("a repo renamed between syncs keeps one repo row and one PR row", async () => {
  const handle = sqliteDb();
  seedMember(handle, MEMBER_ROW);
  const gh = new FakeGitHub();
  const target = PRS[0];
  assert.ok(target !== undefined);
  gh.repos.set("acme/rocket", { id: 5001, full_name: "acme/rocket", language: "Rust" });
  gh.totalCount = 1;
  gh.searchPages = [[searchItem(target, 0)]];

  const sync = async (): Promise<void> => {
    const budget = newBudget(1000);
    const client = createGithubClient({
      base: "http://fake.local",
      token: "x",
      budget,
      fetchImpl: gh.fetch as unknown as typeof fetch,
      sleep: async () => {},
    });
    await runSyncChunk({ db: handle.db, github: client, member: MEMBER_ROW, now: () => NOW });
  };

  await sync();
  assert.equal(dumpTable(handle, "repos").length, 1);

  // GitHub now reports the repo under a new owner; the numeric id is unchanged.
  gh.redirects.set("newco/rocket", "acme/rocket");
  const renamed = {
    ...searchItem(target, 0),
    repository_url: "https://api.github.com/repos/newco/rocket",
  };
  gh.searchPages = [[renamed]];

  await sync();

  const repos = dumpTable(handle, "repos");
  assert.equal(repos.length, 1, "the rename created a second repo row");
  assert.equal(repos[0]?.["id"], "5001");
  assert.equal(repos[0]?.["owner"], "acme");
  assert.equal(repos[0]?.["name"], "rocket");

  const prs = dumpTable(handle, "pull_requests");
  assert.equal(prs.length, 1, "the rename duplicated the PR");
  assert.equal(prs[0]?.["repo_id"], "5001");
});

test("a repo renamed between syncs is followed by the timeline redirect too", async () => {
  const handle = sqliteDb();
  seedMember(handle, MEMBER_ROW);
  const gh = new FakeGitHub();
  const target = PRS[0];
  assert.ok(target !== undefined);
  gh.repos.set("acme/rocket", { id: 5001, full_name: "acme/rocket", language: "Rust" });
  gh.totalCount = 1;
  gh.searchPages = [[searchItem(target, 0)]];
  gh.timelines.set("acme/rocket#1", [target.timeline]);

  const syncOnce = async (): Promise<void> => {
    const client = createGithubClient({
      base: "http://fake.local",
      token: "x",
      budget: newBudget(1000),
      fetchImpl: gh.fetch as unknown as typeof fetch,
      sleep: async () => {},
    });
    await runSyncChunk({ db: handle.db, github: client, member: MEMBER_ROW, now: () => NOW, queryBudget: 1000 });
  };

  await syncOnce();

  // The repo moves after the first sync. Discovery keeps serving the old name (it
  // comes from the search cache), so the timeline call is the one that meets the
  // redirect: a same-origin 302 that the client follows itself.
  // GraphQL resolves the old name to the repository's current one instead of redirecting,
  // so the move shows up as `nameWithOwner` rather than as a 302.
  gh.repos.set("newco/rocket", { id: 5001, full_name: "newco/rocket", language: "Rust" });
  gh.timelines.set("newco/rocket#1", [target.timeline]);
  gh.redirects.set("acme/rocket", "newco/rocket");
  gh.searchPages = [[{ ...searchItem(target, 0), state: "open", pull_request: { merged_at: null, base: { ref: "main" } } }]];
  handle.exec("UPDATE pull_requests SET final_synced_at = NULL, state = 'open'");

  await syncOnce();

  const repos = dumpTable(handle, "repos");
  assert.equal(repos.length, 1, "the rename created a second repo row");
  assert.equal(repos[0]?.["id"], "5001");
  assert.equal(`${repos[0]?.["owner"]}/${repos[0]?.["name"]}`, "newco/rocket", "the row did not follow the redirect");
  assert.equal(dumpTable(handle, "pull_requests").length, 1, "the rename duplicated the PR");
  handle.close();
});

test("a finished PR carries no move state; only an open PR has a move", async () => {
  // The field is defined per OPEN PR. A merged PR that still says "awaiting_merge" would
  // put a finished row in the dashboard's queue.
  const handle = sqliteDb();
  seedMember(handle, MEMBER_ROW);
  const gh = new FakeGitHub();
  applyTo(gh);

  const client = createGithubClient({
    base: "http://fake.local",
    token: "x",
    budget: newBudget(1000),
    fetchImpl: gh.fetch as unknown as typeof fetch,
    sleep: async () => {},
  });
  await runSyncChunk({ db: handle.db, github: client, member: MEMBER_ROW, now: () => NOW, queryBudget: 1000 });

  const merged = handle.raw
    .prepare("SELECT move_state, move_reason FROM pull_requests WHERE state = 'merged' LIMIT 1")
    .get() as { move_state: string | null; move_reason: string | null } | undefined;
  assert.ok(merged !== undefined, "no merged PR in the fixture");
  assert.equal(merged.move_state, null, "a merged PR was given a move state");
  assert.equal(merged.move_reason, null);

  const open = handle.raw
    .prepare("SELECT move_state FROM pull_requests WHERE state = 'open' LIMIT 1")
    .get() as { move_state: string } | undefined;
  assert.ok(open !== undefined, "no open PR in the fixture");
  assert.ok(open.move_state !== null, "an open PR has no move state");
  handle.close();
});

test("a 401 marks the run token_invalid and keeps the cursor where it was", async () => {
  const handle = sqliteDb();
  seedMember(handle, MEMBER_ROW);
  const gh = new FakeGitHub();
  applyTo(gh);
  gh.failures = [{ status: 401, pathIncludes: "/search/issues", times: 1 }];

  const budget = newBudget(10);
  const client = createGithubClient({
    base: "http://fake.local",
    token: "x",
    budget,
    fetchImpl: gh.fetch as unknown as typeof fetch,
    sleep: async () => {},
  });
  const result = await runSyncChunk({ db: handle.db, github: client, member: MEMBER_ROW, now: () => NOW });

  assert.equal(result.status, "token_invalid");
  const cursor = handle.raw.prepare("SELECT cursor FROM sync_cursors WHERE user_id = ?").get(MEMBER_ROW.id);
  assert.equal(cursor, undefined, "a cursor was written for a member whose token was refused");

  const run = handle.raw
    .prepare("SELECT status, error FROM sync_runs WHERE user_id = ?")
    .get(MEMBER_ROW.id) as { status: string; error: string } | undefined;
  assert.equal(run?.status, "failed");
  assert.match(run?.error ?? "", /401/);
});

test("a 429 stops the chunk, keeps the cursor, and is recorded", async () => {
  const handle = sqliteDb();
  seedMember(handle, MEMBER_ROW);
  const gh = new FakeGitHub();
  applyTo(gh);

  // One good chunk first, so there is a cursor worth keeping.
  const firstBudget = newBudget(2);
  const firstClient = createGithubClient({
    base: "http://fake.local",
    token: "x",
    budget: firstBudget,
    fetchImpl: gh.fetch as unknown as typeof fetch,
    sleep: async () => {},
  });
  await runSyncChunk({ db: handle.db, github: firstClient, member: MEMBER_ROW, now: () => NOW });

  const before = handle.raw.prepare("SELECT cursor FROM sync_cursors WHERE user_id = ? AND phase = 'discover'").get(MEMBER_ROW.id);
  gh.failures = [{ status: 429, pathIncludes: "/search/issues", times: 1, message: "API rate limit exceeded" }];

  const client = createGithubClient({
    base: "http://fake.local",
    token: "x",
    budget: newBudget(10),
    fetchImpl: gh.fetch as unknown as typeof fetch,
    sleep: async () => {},
  });
  const result = await runSyncChunk({ db: handle.db, github: client, member: MEMBER_ROW, now: () => NOW });

  assert.equal(result.status, "rate_limited");
  const after = handle.raw.prepare("SELECT cursor FROM sync_cursors WHERE user_id = ? AND phase = 'discover'").get(MEMBER_ROW.id);
  assert.deepEqual(after, before, "the cursor moved on a rate-limited run");
});

test("discovery progress reports N of M for the dashboard", async () => {
  const handle = sqliteDb();
  seedMember(handle, MEMBER_ROW);
  const gh = new FakeGitHub();
  applyTo(gh);

  const budget = newBudget(3); // search + one repo, then the budget is spent
  const client = createGithubClient({
    base: "http://fake.local",
    token: "x",
    budget,
    fetchImpl: gh.fetch as unknown as typeof fetch,
    sleep: async () => {},
  });
  const result = await runSyncChunk({ db: handle.db, github: client, member: MEMBER_ROW, now: () => NOW });

  assert.equal(result.status, "budget_exhausted");
  assert.equal(result.progress.total, PRS.length, "the total count from search was not kept");
});

test("every repo the fixture names is stored with its numeric id and language", async () => {
  const harnessed = harness();
  await harnessed.run(1000);

  const repos = dumpTable(harnessed.handle, "repos");
  assert.equal(repos.length, REPOS.length);
  const byId = new Map(repos.map((row) => [String(row["id"]), row]));
  for (const repo of REPOS) {
    const stored = byId.get(String(repo.id));
    assert.ok(stored !== undefined, `repo ${repo.full_name} was not stored`);
    assert.equal(`${stored["owner"]}/${stored["name"]}`, repo.full_name);
    assert.equal(stored["primary_language"], repo.language);
  }
});
