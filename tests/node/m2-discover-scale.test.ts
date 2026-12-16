import { test } from "node:test";
import assert from "node:assert/strict";
import { FakeGitHub } from "./fake-github.ts";
import { sqliteDb, seedMember } from "./sqlite-d1.ts";
import { createGithubClient, newBudget } from "../../src/github.ts";
import { runSyncChunk, syncProgress, type Member } from "../../src/sync.ts";
import { MEMBER, NOW } from "../../fixtures/metrics-fixture.ts";
import type { Db, DbStatement } from "../../src/d1.ts";

/**
 * Shapes the fixture never had, found by running the sync against a real account.
 *
 * A real member's first search page is 100 PRs across dozens of repositories. Two things
 * broke on the live run that an eight-PR fixture could not show:
 *
 *   1. D1 refuses a statement with more than 100 bound parameters ("too many SQL
 *      variables"), and the page-wide `number IN (...)` lookup binds one per PR.
 *   2. Repo resolution costs one GitHub call per unseen repo, so a page whose repos are
 *      all new could spend the whole call budget and still import nothing - the offset
 *      only advanced after the page was written.
 *
 * These tests build that shape synthetically: 100 PRs, 30 repos, one page.
 */

const MEMBER_ROW: Member = { id: MEMBER.id, githubId: MEMBER.githubId, login: MEMBER.login };
/** D1's documented ceiling for bound parameters in one statement. */
const D1_MAX_PARAMS = 100;

function bigPage(prs: number, repos: number) {
  const gh = new FakeGitHub();
  for (let r = 0; r < repos; r += 1) {
    gh.repos.set(`acme/repo-${r}`, { id: 9000 + r, full_name: `acme/repo-${r}`, language: "Rust" });
  }
  const items = [];
  for (let i = 0; i < prs; i += 1) {
    const repo = i % repos;
    items.push({
      id: 700000 + i,
      number: i + 1,
      title: `PR ${i + 1}`,
      state: "closed",
      html_url: `https://github.com/acme/repo-${repo}/pull/${i + 1}`,
      created_at: "2026-12-01T00:00:00Z",
      draft: false,
      repository_url: `https://api.github.com/repos/acme/repo-${repo}`,
      user: { id: Number(MEMBER.githubId), login: MEMBER.login, type: "User" },
      pull_request: { merged_at: "2026-12-02T00:00:00Z", base: { ref: "main" } },
    });
    gh.timelines.set(`acme/repo-${repo}#${i + 1}`, [
      [{ id: 800000 + i, event: "merged", actor: { login: "maint", id: 7, type: "User" }, created_at: "2026-12-02T00:00:00Z" }],
    ]);
  }
  gh.totalCount = prs;
  gh.searchPages = [items];
  return gh;
}

/** Wraps a Db and records the largest number of values bound to one statement. */
function recordParamCounts(db: Db): { db: Db; max(): number } {
  let max = 0;
  const wrap = (statement: DbStatement, bound: number): DbStatement => ({
    bind(...values: unknown[]) {
      max = Math.max(max, bound + values.length);
      return wrap(statement.bind(...values), bound + values.length);
    },
    first<T>() {
      return statement.first<T>();
    },
    all<T>() {
      return statement.all<T>();
    },
    run() {
      return statement.run();
    },
  });

  return {
    db: {
      prepare(sql: string) {
        return wrap(db.prepare(sql), 0);
      },
      batch(statements: DbStatement[]) {
        return db.batch(statements);
      },
    },
    max: () => max,
  };
}

test("a 100-PR search page never binds more parameters than D1 allows", async () => {
  const handle = sqliteDb();
  seedMember(handle, MEMBER_ROW);
  const gh = bigPage(100, 3);
  const recorder = recordParamCounts(handle.db);

  const client = createGithubClient({
    base: "http://fake.local",
    token: "x",
    budget: newBudget(1000),
    fetchImpl: gh.fetch as unknown as typeof fetch,
    sleep: async () => {},
  });
  const result = await runSyncChunk({
    db: recorder.db,
    github: client,
    member: MEMBER_ROW,
    now: () => NOW,
    queryBudget: 1000,
  });

  assert.equal(result.status, "ok", `the chunk failed: ${result.error}`);
  assert.equal(result.inserted.prs, 100, "not every PR on the page was imported");
  assert.ok(
    recorder.max() <= D1_MAX_PARAMS,
    `a statement bound ${recorder.max()} parameters; D1 refuses more than ${D1_MAX_PARAMS}`,
  );
  handle.close();
});

test("a page whose repos are all new still imports PRs within the call budget", async () => {
  const handle = sqliteDb();
  seedMember(handle, MEMBER_ROW);
  const gh = bigPage(100, 30); // 30 unseen repos: 30 calls if resolved before any write

  const client = createGithubClient({
    base: "http://fake.local",
    token: "x",
    budget: newBudget(10),
    fetchImpl: gh.fetch as unknown as typeof fetch,
    sleep: async () => {},
  });
  const result = await runSyncChunk({ db: handle.db, github: client, member: MEMBER_ROW, now: () => NOW });

  assert.equal(result.status, "budget_exhausted");
  assert.ok(result.githubCalls <= 10, `the chunk spent ${result.githubCalls} calls`);
  assert.ok(
    result.inserted.prs > 0,
    "a chunk spent its whole call budget resolving repos and imported nothing",
  );

  // And the next chunk picks up where this one stopped instead of starting the page again.
  const client2 = createGithubClient({
    base: "http://fake.local",
    token: "x",
    budget: newBudget(10),
    fetchImpl: gh.fetch as unknown as typeof fetch,
    sleep: async () => {},
  });
  const second = await runSyncChunk({ db: handle.db, github: client2, member: MEMBER_ROW, now: () => NOW });
  const rows = handle.raw.prepare("SELECT COUNT(*) AS n FROM pull_requests").get() as { n: number };
  assert.ok(
    Number(rows.n) > result.inserted.prs,
    `the second chunk imported nothing new (still ${rows.n} rows) - the offset did not advance`,
  );
  assert.ok(second.githubCalls > 0);
  handle.close();
});

test("a short final page that stops mid-way resumes on the same page, not from page 1", async () => {
  // The real account had 271 PRs: pages 1 and 2 full, page 3 with 71. A run that stops
  // part-way through page 3 must continue at that offset on page 3. The bug this catches:
  // writing the "discovery complete" cursor after every sub-chunk, which sends the next
  // run back to page 1 and never finishes page 3 - every tick re-reads and imports
  // nothing.
  const handle = sqliteDb();
  seedMember(handle, MEMBER_ROW);
  const gh = bigPage(71, 3);

  // Enough calls to get through two sub-chunks, then stop.
  const first = createGithubClient({
    base: "http://fake.local",
    token: "x",
    budget: newBudget(12),
    fetchImpl: gh.fetch as unknown as typeof fetch,
    sleep: async () => {},
  });
  const run1 = await runSyncChunk({ db: handle.db, github: first, member: MEMBER_ROW, now: () => NOW });
  assert.equal(run1.status, "budget_exhausted");
  const importedFirst = run1.inserted.prs;
  assert.ok(importedFirst > 0 && importedFirst < 71, `expected a partial page, imported ${importedFirst}`);

  const progressMid = await syncProgress(handle.db, MEMBER_ROW);
  assert.equal(progressMid.discovery_complete, false, "a half-read page was recorded as complete");

  const second = createGithubClient({
    base: "http://fake.local",
    token: "x",
    budget: newBudget(200),
    fetchImpl: gh.fetch as unknown as typeof fetch,
    sleep: async () => {},
  });
  const run2 = await runSyncChunk({
    db: handle.db,
    github: second,
    member: MEMBER_ROW,
    now: () => NOW,
    queryBudget: 1000,
  });
  assert.ok(run2.inserted.prs > 0, "the resumed run imported nothing - it restarted at page 1");

  const rows = handle.raw.prepare("SELECT COUNT(*) AS n FROM pull_requests").get() as { n: number };
  assert.equal(Number(rows.n), 71, `expected all 71 PRs, got ${rows.n}`);
  const progress = await syncProgress(handle.db, MEMBER_ROW);
  assert.equal(progress.discovery_complete, true, "the page was never finished");
  handle.close();
});

test("once a pass is complete, a run still has budget left for the detail phase", async () => {
  // Found on the live run: after discovery finished, every later run re-read the whole
  // first page again and never reached the detail phase, so no PR ever got its timeline.
  // A completed pass must yield after a bounded amount of re-scanning, not spend the run.
  const handle = sqliteDb();
  seedMember(handle, MEMBER_ROW);
  // 271 PRs over three pages, the shape the live account actually had.
  const gh = bigPage(271, 3);
  const page1 = gh.searchPages[0] ?? [];
  gh.searchPages = [page1.slice(0, 100), page1.slice(100, 200), page1.slice(200)];

  const runOnce = async (budget = 1000, queryBudget = 1000) => {
    const client = createGithubClient({
      base: "http://fake.local",
      token: "x",
      budget: newBudget(budget),
      fetchImpl: gh.fetch as unknown as typeof fetch,
      sleep: async () => {},
    });
    return runSyncChunk({ db: handle.db, github: client, member: MEMBER_ROW, now: () => NOW, queryBudget });
  };

  // Import everything, including the detail pass, at production budgets.
  for (let i = 0; i < 12; i += 1) {
    const chunk = await runOnce();
    if (chunk.status === "ok" && chunk.passComplete) break;
  }
  const progress = await syncProgress(handle.db, MEMBER_ROW);
  assert.equal(progress.discovery_complete, true, "the import never completed");

  const eventsBefore = handle.raw.prepare("SELECT COUNT(*) AS n FROM pr_events").get() as { n: number };

  // One more production-budget run: the re-scan must yield, and the detail phase must work.
  const later = await runOnce();
  assert.ok(
    later.inserted.events > 0 || later.queries < 40,
    `the re-scan consumed the whole run (${later.queries} queries, ${later.inserted.events} events)`,
  );
  const eventsAfter = handle.raw.prepare("SELECT COUNT(*) AS n FROM pr_events").get() as { n: number };
  assert.ok(
    Number(eventsAfter.n) >= Number(eventsBefore.n),
    "events went missing during the re-scan",
  );
  handle.close();
});

test("progress reports the real total on a large account", async () => {
  const handle = sqliteDb();
  seedMember(handle, MEMBER_ROW);
  const gh = bigPage(100, 3);
  gh.totalCount = 271; // the account's real total, far above what one page holds

  for (let i = 0; i < 6; i += 1) {
    const client = createGithubClient({
      base: "http://fake.local",
      token: "x",
      budget: newBudget(1000),
      fetchImpl: gh.fetch as unknown as typeof fetch,
      sleep: async () => {},
    });
    await runSyncChunk({ db: handle.db, github: client, member: MEMBER_ROW, now: () => NOW, queryBudget: 1000 });
  }

  const progress = await syncProgress(handle.db, MEMBER_ROW);
  assert.equal(progress.total, 271);
  assert.ok(progress.imported > 0, "nothing imported");
  assert.equal(progress.capped, false);
  handle.close();
});
