import { test } from "node:test";
import assert from "node:assert/strict";
import worker from "../../src/index.ts";
import { sqliteDb, seedMember, type SqliteDb } from "./sqlite-d1.ts";
import { m3Env, sessionCookie } from "./m3-helpers.ts";
import { seedPod, seedRocketRepo } from "./pod-seed.ts";
import type { Db, DbStatement } from "../../src/d1.ts";
import type { Env } from "../../src/env.ts";

/**
 * FIX-PAGES FP-4 (audit bug B4): Overview's "Your pod" strip showed labels, not state - the
 * rotation line said "Take it, pass it, or skip the repository" and the credits line said "And
 * every entry behind it" whatever the truth was.
 *
 * The figures are added to the existing Overview read, in its existing scope rules (the caller's
 * own turn and their own balance, in the pod the Pods page opens), and the read's query count is
 * pinned here so the strip costs what it was measured at.
 */

const A = { id: "u-a", githubId: "1001", login: "fixture-dev" };
const B = { id: "u-b", githubId: "2002", login: "other-dev" };
const ORIGIN = "https://ossledger.test";
/**
 * The Overview read's D1 queries: pinned, not a ceiling. The fourteen without a pod are the
 * read's own; the seventeen with one are those plus the strip's three - the turn (one) and the
 * Credits tab's own balance computation (the ledger and the finished reviews, two).
 */
const QUERIES_NO_POD = 14;
const QUERIES_WITH_POD = 17;

interface Counted {
  db: Db;
  queries: () => number;
}

/** A Db that counts the queries the engine makes, the same way the platform counts them. */
function counted(handle: SqliteDb): Counted {
  let count = 0;
  const inBatch = new Set<DbStatement>();
  const wrap = (statement: DbStatement): DbStatement => {
    const wrapper: DbStatement = {
      bind: (...values: unknown[]) => wrap(statement.bind(...values)),
      first: async <T>() => {
        if (!inBatch.has(wrapper)) count += 1;
        return statement.first<T>();
      },
      all: async <T>() => {
        if (!inBatch.has(wrapper)) count += 1;
        return statement.all<T>();
      },
      run: async () => {
        if (!inBatch.has(wrapper)) count += 1;
        return statement.run();
      },
    };
    return wrapper;
  };
  return {
    db: {
      prepare: (sql: string) => wrap(handle.db.prepare(sql)),
      batch: async (statements: DbStatement[]) => {
        count += 1;
        for (const statement of statements) inBatch.add(statement);
        return handle.db.batch(statements);
      },
    },
    queries: () => count,
  };
}

function baseWorld(): { handle: SqliteDb; env: Env } {
  const handle = sqliteDb();
  seedMember(handle, A);
  seedMember(handle, B);
  seedRocketRepo(handle);
  return { handle, env: m3Env(handle) };
}

function addPod(handle: SqliteDb, withTurnFor: { userId: string; state: string } | null = null): void {
  seedPod(handle, [A, B]);
  handle.raw
    .prepare("INSERT INTO space_repos (space_id, repo_id, added_by, added_at) VALUES ('sp-1', 'r-acme', ?, '2026-12-01T00:00:00Z')")
    .run(A.id);
  if (withTurnFor !== null) {
    // Relative to the real clock, because the Overview read measures "days left" from it: a fixed
    // date here passed on the day it was written and failed the day after (reviewer, 15 Dec).
    const hour = 3_600_000;
    const offered = new Date(Date.now() - 24 * hour).toISOString();
    const deadline = new Date(Date.now() + 3 * 24 * hour - hour).toISOString();
    handle.raw
      .prepare(
        "INSERT INTO rotation_turns (id, space_id, repo_id, user_id, state, offered_at, deadline_at) " +
          "VALUES ('turn-1', 'sp-1', 'r-acme', ?, ?, ?, ?)",
      )
      .run(withTurnFor.userId, withTurnFor.state, offered, deadline);
  }
}

/** One earned credit entry for the member, on a merged pull request of the pod's repo. */
function addCredit(handle: SqliteDb, userId: string, earned: number, number = 9): void {
  handle.raw
    .prepare(
      "INSERT INTO pull_requests (id, user_id, repo_id, number, title, state, is_draft, confirmed, opened_at, closed_at, merged_at, pr_url) " +
        "VALUES (?, ?, 'r-acme', ?, 'A merged pull request', 'merged', 0, 1, '2026-12-01T00:00:00Z', '2026-12-05T00:00:00Z', '2026-12-05T00:00:00Z', 'https://github.com/acme/rocket/pull/9')",
    )
    .run(`pr-${userId}`, userId, number);
  handle.raw
    .prepare(
      "INSERT INTO credit_entries (id, space_id, user_id, pr_id, merge_commit, points, rounds, earned, reason, week, created_at) " +
        "VALUES (?, 'sp-1', ?, ?, 'abc123', ?, 0, ?, 'earned', '2026-W49', '2026-12-05T00:00:00Z')",
    )
    .run(`ce-${userId}`, userId, `pr-${userId}`, earned, earned);
}

async function overview(handle: SqliteDb, env: Env): Promise<{ status: number; body: any }> {
  const cookie = await sessionCookie(handle, A.id);
  const request = new Request(`${ORIGIN}/api/v1/overview`, { headers: { cookie, origin: ORIGIN } });
  const response = await worker.fetch(request, env);
  const text = await response.text();
  return { status: response.status, body: text === "" ? null : JSON.parse(text) };
}

test("FP-4: no pod - the strip sends the member to create or join one, and reads no pod state", async () => {
  const w = baseWorld();
  const meter = counted(w.handle);
  const read = await overview(w.handle, { ...w.env, DB: meter.db });
  assert.equal(read.status, 200);
  assert.equal(read.body.has_pod, false);
  assert.equal(read.body.pod, null, "a member with no pod was given pod state");
  assert.equal(meter.queries(), QUERIES_NO_POD, `the no-pod overview read made ${meter.queries()} queries`);
  w.handle.close();
});

test("FP-4: a pod with nothing happening - no turn, a zero balance, a clean shape", async () => {
  const w = baseWorld();
  addPod(w.handle);
  const read = await overview(w.handle, w.env);
  assert.equal(read.body.has_pod, true);
  assert.equal(read.body.pod?.id, "sp-1");
  assert.equal(read.body.pod?.name, "Pod");
  assert.deepEqual(read.body.pod?.rotation, {
    state: "none",
    repo: null,
    days_left: null,
    display: "No turn right now",
  });
  assert.deepEqual(read.body.pod?.credits, { balance: 0, display: "0" });
  w.handle.close();
});

test("FP-4: an offered turn - the repository and the days left", async () => {
  const w = baseWorld();
  addPod(w.handle, { userId: A.id, state: "offered" });
  const read = await overview(w.handle, w.env);
  assert.equal(read.body.pod?.rotation?.state, "offered");
  assert.equal(read.body.pod?.rotation?.repo, "acme/rocket");
  assert.equal(read.body.pod?.rotation?.days_left, 3);
  assert.equal(read.body.pod?.rotation?.display, "Offered on acme/rocket, 3 days left");
  w.handle.close();
});

test("FP-4: a taken turn - says it is taken on that repository", async () => {
  const w = baseWorld();
  addPod(w.handle, { userId: A.id, state: "accepted" });
  const read = await overview(w.handle, w.env);
  assert.equal(read.body.pod?.rotation?.state, "taken");
  assert.equal(read.body.pod?.rotation?.display, "Taken on acme/rocket");
  w.handle.close();
});

test("FP-4: a non-zero balance is the member's own, and nobody else's turn is shown", async () => {
  const w = baseWorld();
  addPod(w.handle, { userId: B.id, state: "offered" });
  addCredit(w.handle, A.id, 7);
  addCredit(w.handle, B.id, 11, 10);
  const read = await overview(w.handle, w.env);
  assert.deepEqual(read.body.pod?.credits, { balance: 7, display: "7" }, "the balance was not the caller's own");
  assert.equal(read.body.pod?.rotation?.state, "none", "another member's turn was shown as the caller's");
  w.handle.close();
});

test("FP-4: the Overview read's query count is pinned with a pod and without one", async () => {
  const w = baseWorld();
  addPod(w.handle, { userId: A.id, state: "offered" });
  addCredit(w.handle, A.id, 7);
  const meter = counted(w.handle);
  const read = await overview(w.handle, { ...w.env, DB: meter.db });
  assert.equal(read.status, 200);
  assert.ok(read.body.pod !== null, "the fixture has no pod state to measure");
  assert.equal(meter.queries(), QUERIES_WITH_POD, `the overview read with a pod made ${meter.queries()} queries`);
  w.handle.close();
});

test("FP-4: the Overview read is the same answer twice (no clock or order drift in the strip)", async () => {
  const w = baseWorld();
  addPod(w.handle, { userId: A.id, state: "offered" });
  addCredit(w.handle, A.id, 7);
  const first = await overview(w.handle, w.env);
  const second = await overview(w.handle, w.env);
  assert.deepEqual(second.body.pod, first.body.pod);
  w.handle.close();
});
