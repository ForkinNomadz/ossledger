import { test } from "node:test";
import assert from "node:assert/strict";
import { FakeGitHub } from "./fake-github.ts";
import { sqliteDb, seedMember } from "./sqlite-d1.ts";
import { createGithubClient, newBudget } from "../../src/github.ts";
import { countingDb, QueryBudgetExhaustedError, runSyncChunk, type Member } from "../../src/sync.ts";
import { MEMBER, NOW, PRS, applyTo, searchItem } from "../../fixtures/metrics-fixture.ts";

/**
 * The D1 query budget is a hard stop, not a hope.
 *
 * Reviewer finding: mutating `if (used > limit)` to `if (used > limit + 5)` in
 * countingDb left every test green, because the engine's own `remaining()` check
 * usually stops the work before the counter is asked to refuse anything. So these
 * tests drive the counter directly, and drive whole chunks of four different shapes
 * (cold start, mid-import, a multi-page timeline, the reopen case) to prove that no
 * chunk reports more queries than its budget.
 */

const MEMBER_ROW: Member = { id: MEMBER.id, githubId: MEMBER.githubId, login: MEMBER.login };

function clientFor(gh: FakeGitHub, calls = 1000) {
  return createGithubClient({
    base: "http://fake.local",
    token: "x",
    budget: newBudget(calls),
    fetchImpl: gh.fetch as unknown as typeof fetch,
    sleep: async () => {},
  });
}

test("countingDb refuses the (limit + 1)th query and never counts a refused one", async () => {
  const handle = sqliteDb();
  const counted = countingDb(handle.db, 3);

  for (let i = 0; i < 3; i += 1) {
    await counted.db.prepare("SELECT 1 AS one").first();
    assert.equal(counted.used(), i + 1);
  }

  // The fourth attempt is refused, and the counter must still read 3: a query that
  // never ran was not spent.
  await assert.rejects(
    async () => counted.db.prepare("SELECT 1 AS one").first(),
    (error: unknown) => error instanceof QueryBudgetExhaustedError,
    "the (limit + 1)th query was allowed",
  );
  assert.equal(counted.used(), 3, "a refused query was counted as spent");

  // Same for batches, which spend through a different path (spend(), not prepare()).
  const batchHandle = sqliteDb();
  const batchCounted = countingDb(batchHandle.db, 2);
  await batchCounted.db.batch([batchHandle.db.prepare("SELECT 1")]);
  await batchCounted.db.batch([batchHandle.db.prepare("SELECT 1")]);
  await assert.rejects(
    async () => batchCounted.db.batch([batchHandle.db.prepare("SELECT 1")]),
    (error: unknown) => error instanceof QueryBudgetExhaustedError,
    "a third batch was allowed past a budget of two",
  );
  assert.equal(batchCounted.used(), 2);

  handle.close();
  batchHandle.close();
});

test("countingDb counts a batch of many statements as one query", async () => {
  const handle = sqliteDb();
  const counted = countingDb(handle.db, 2);
  const { results } = await counted.db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
    .all<{ name: string }>();
  assert.ok(results.length > 10, "expected the schema's tables");

  // Ten statements in one batch: one query, so a budget of two still has one left.
  const statements = Array.from({ length: 10 }, () => handle.db.prepare("SELECT COUNT(*) AS n FROM users"));
  await counted.db.batch(statements);
  assert.equal(counted.used(), 2);
  handle.close();
});

interface Shape {
  name: string;
  budget: number;
  prepare(gh: FakeGitHub): void;
  runs: number;
}

const SHAPES: Shape[] = [
  {
    name: "cold start (search plus three unseen repos)",
    budget: 20,
    prepare(gh) {
      applyTo(gh);
    },
    runs: 1,
  },
  {
    name: "mid-import (discovery done, detail continues)",
    budget: 12,
    prepare(gh) {
      applyTo(gh);
    },
    runs: 5,
  },
  {
    name: "a timeline that spans more than one page",
    budget: 14,
    prepare(gh) {
      const target = PRS[7];
      assert.ok(target !== undefined);
      gh.repos.set("acme/rocket", { id: 5001, full_name: "acme/rocket", language: "Rust" });
      gh.totalCount = 1;
      gh.searchPages = [[searchItem(target, 0)]];
      gh.timelines.set("acme/rocket#5", [target.timeline.slice(0, 2), target.timeline.slice(2)]);
    },
    runs: 3,
  },
  {
    name: "the reopen case (state changes between chunks)",
    budget: 12,
    prepare(gh) {
      const target = PRS[7];
      assert.ok(target !== undefined);
      gh.repos.set("acme/rocket", { id: 5001, full_name: "acme/rocket", language: "Rust" });
      gh.totalCount = 1;
      gh.searchPages = [[{ ...searchItem(target, 0), state: "closed", pull_request: { merged_at: null, base: { ref: "main" } } }]];
      gh.timelines.set("acme/rocket#5", [target.timeline]);
    },
    runs: 3,
  },
];

for (const shape of SHAPES) {
  test(`queries stay inside the budget for every chunk: ${shape.name}`, async () => {
    const handle = sqliteDb();
    seedMember(handle, MEMBER_ROW);
    const gh = new FakeGitHub();
    shape.prepare(gh);

    const seen: number[] = [];
    for (let i = 0; i < shape.runs; i += 1) {
      const result = await runSyncChunk({
        db: handle.db,
        github: clientFor(gh),
        member: MEMBER_ROW,
        now: () => NOW,
        queryBudget: shape.budget,
      });
      seen.push(result.queries);
      assert.ok(
        result.queries <= shape.budget,
        `chunk ${i + 1} reported ${result.queries} queries against a budget of ${shape.budget}`,
      );
      if (result.status !== "ok" && result.status !== "budget_exhausted") break;
    }

    assert.ok(seen.length > 0, "no chunk ran");
    handle.close();
  });
}

test("a budget too small to finish one discovery page says so instead of looping silently", async () => {
  const handle = sqliteDb();
  seedMember(handle, MEMBER_ROW);
  const gh = new FakeGitHub();
  applyTo(gh);

  const first = await runSyncChunk({
    db: handle.db,
    github: clientFor(gh),
    member: MEMBER_ROW,
    now: () => NOW,
    queryBudget: 6,
  });
  assert.equal(first.status, "budget_exhausted");
  assert.equal(
    first.error?.startsWith("query budget too small to complete one discovery page"),
    true,
    `expected the explicit diagnostic, got: ${first.error}`,
  );
  assert.equal(first.inserted.prs, 0, "a chunk that could not finish a page still wrote rows");

  const rows = handle.raw.prepare("SELECT COUNT(*) AS n FROM pull_requests").get() as { n: number };
  assert.equal(Number(rows.n), 0);
  handle.close();
});

test("a chunk that runs out of queries mid-import keeps its cursor and resumes", async () => {
  const handle = sqliteDb();
  seedMember(handle, MEMBER_ROW);
  const gh = new FakeGitHub();
  applyTo(gh);

  const first = await runSyncChunk({
    db: handle.db,
    github: clientFor(gh),
    member: MEMBER_ROW,
    now: () => NOW,
    queryBudget: 16,
  });
  assert.equal(first.status, "budget_exhausted");

  const cursor = handle.raw
    .prepare("SELECT COUNT(*) AS n FROM sync_cursors WHERE user_id = ?")
    .get(MEMBER_ROW.id) as { n: number };
  assert.ok(Number(cursor.n) >= 1, "a stopped chunk left no cursor to resume from");

  // Discovery writes the cursor after every sub-chunk, so a stopped run has already
  // banked whatever it managed to import, and the next run continues from there.
  const second = await runSyncChunk({
    db: handle.db,
    github: clientFor(gh),
    member: MEMBER_ROW,
    now: () => NOW,
    queryBudget: 16,
  });
  assert.ok(
    second.inserted.prs + second.inserted.events + second.updated.prs > 0,
    "the resumed chunk made no progress - the cursor did not move",
  );
  handle.close();
});
