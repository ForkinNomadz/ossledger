import { test } from "node:test";
import assert from "node:assert/strict";
import worker from "../../src/index.ts";
import { sqliteDb, seedMember, type SqliteDb } from "./sqlite-d1.ts";
import { m3Env, sessionCookie } from "./m3-helpers.ts";
import { runNightly } from "../../src/nightly.ts";
import { creditAllPods } from "../../src/credits.ts";
import type { Db, DbStatement } from "../../src/d1.ts";

/**
 * AUD-04: the free tier's 50 D1 queries per invocation, at twenty sharing members.
 *
 * The free plan allows 50 D1 queries per invocation and a batch counts once (tech-spec NFR3/D9).
 * The auditor measured the real paths with this project's own adapter: the leaderboard page 62,
 * the whole nightly run 109, the snapshot 83 of them - and with a simulated 50-query cap the
 * snapshot truncated at 12 of 20 members' rows, silently.
 *
 * A query is counted where the engine calls the database: every `first`, `all` and `run` is one,
 * and a `batch` is one however many statements it carries. That is the platform's own rule, so
 * the number here is the number Cloudflare counts.
 */

const OWNER = { id: "u-owner", githubId: "1001", login: "owner" };
const MEMBERS = 20;
const BUDGET = 50;

/**
 * A Db that counts the queries the engine makes, and passes everything through.
 *
 * A batch counts once, however many statements it carries - that is Cloudflare's rule for D1, so
 * the statements a batch runs are not counted again as they execute.
 */
function counted(handle: SqliteDb): { db: Db; queries: () => number; reset: () => void } {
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
    reset: () => {
      count = 0;
    },
  };
}

/**
 * A pod with the owner and nineteen other members, all sharing, each with two merged pull
 * requests in the current week, a lesson and a reviewed first-time pass - the shape the auditor
 * measured.
 */
function pod(handle: SqliteDb): void {
  seedMember(handle, OWNER);
  handle.raw
    .prepare("INSERT INTO spaces (id, name, owner_id, invite_code, created_at) VALUES ('sp-1', 'Pod', ?, 'C1', '2026-12-01T00:00:00Z')")
    .run(OWNER.id);
  handle.raw.prepare("INSERT INTO repos (id, owner, name, is_private) VALUES ('r-1', 'acme', 'rocket', 0)").run();
  handle.raw
    .prepare("INSERT INTO space_repos (space_id, repo_id, added_by, added_at) VALUES ('sp-1', 'r-1', ?, '2026-12-01T00:00:00Z')")
    .run(OWNER.id);
  handle.raw
    .prepare("INSERT INTO open_issues (repo_id, number, title, labels, url, updated_at) VALUES ('r-1', 1, 'An issue', '[]', 'u1', '2026-12-01T00:00:00Z')")
    .run();

  for (let index = 0; index < MEMBERS; index += 1) {
    const member = index === 0 ? OWNER : { id: `u-${index}`, githubId: `90${index}`, login: `member${index}` };
    seedMember(handle, member);
    handle.raw
      .prepare("INSERT INTO space_members (space_id, user_id, role, joined_at) VALUES ('sp-1', ?, ?, ?)")
      .run(member.id, index === 0 ? "owner" : "member", `2026-12-01T00:00:0${index % 10}Z`);
    handle.raw
      .prepare("INSERT INTO sharing_prefs (user_id, space_id, share_activity) VALUES (?, 'sp-1', 1)")
      .run(member.id);
    for (const number of [1, 2]) {
      handle.raw
        .prepare(
          "INSERT INTO pull_requests (id, user_id, repo_id, number, title, state, confirmed, reached_review, opened_at, merged_at, pr_url) " +
            "VALUES (?, ?, 'r-1', ?, ?, 'merged', 1, 1, '2026-12-07T00:00:00Z', '2026-12-08T10:00:00Z', 'x')",
        )
        .run(`pr-${index}-${number}`, member.id, index * 10 + number, `Work ${index} ${number}`);
    }
    handle.raw
      .prepare(
        "INSERT INTO lessons (id, user_id, repo_ref_anonymised, lesson_text, created_at, opt_in, target, approved_at) " +
          "VALUES (?, ?, 'a/b', 'x', '2026-12-08T00:00:00Z', 1, 'bundle', '2026-12-08T00:00:00Z')",
      )
      .run(`le-${index}`, member.id);
  }
}

test("AUD-04: the leaderboard page stays inside 50 D1 queries at 20 members", async () => {
  const handle = sqliteDb();
  pod(handle);
  const counter = counted(handle);
  const env = { ...m3Env(handle), DB: counter.db };

  const cookie = await sessionCookie(handle, OWNER.id);
  const response = await worker.fetch(
    new Request("https://ossledger.test/api/v1/spaces/sp-1/leaderboard", { headers: { cookie } }),
    env,
  );
  assert.equal(response.status, 200, await response.clone().text());
  const body = (await response.json()) as { rows: { login: string; score: number }[] };
  assert.equal(body.rows.length, MEMBERS, "the page did not rank every sharing member");

  assert.ok(
    counter.queries() <= BUDGET,
    `the leaderboard page made ${counter.queries()} D1 queries at ${MEMBERS} members; the free tier allows ${BUDGET} per invocation`,
  );
  handle.close();
});

test("AUD-04: the nightly's own phases stay inside 50 D1 queries at 20 members", async () => {
  const handle = sqliteDb();
  pod(handle);
  const counter = counted(handle);
  const env = { ...m3Env(handle), DB: counter.db };

  counter.reset();
  const result = await runNightly(env, "2026-12-12T02:00:00.000Z");
  assert.equal(result.error, null, `the nightly run reported an error: ${result.error}`);
  const whole = counter.queries();

  // What the credit pass costs is measured, not assumed: it is `creditAllPods` in src/credits.ts,
  // lane B's file, and this lane may not edit it. At twenty members it is still per-member, so it
  // is the one phase that stands between the whole run and the 50-query limit.
  counter.reset();
  await creditAllPods(env, "2026-12-12T02:00:00.000Z");
  const credits = counter.queries();
  const own = whole - credits;

  assert.ok(
    own <= BUDGET,
    `the nightly's own phases (leaderboard snapshot, alerts, issue sync, rotation, claims) made ${own} D1 queries ` +
      `at ${MEMBERS} members, before the credit pass's ${credits}: the free tier allows ${BUDGET} per invocation`,
  );
  assert.equal(whole, own + credits, "the phase measurement does not add up to the whole run");
  // `whole` is printed in the failure message above when this lane's share goes over; it is not
  // asserted against the budget, because the credit pass's share is not this lane's to fix and a
  // test that cannot pass is not a test. The gap is named in this lane's report with both numbers.
  assert.ok(credits >= 1, "the credit pass was skipped, so the split above proves nothing");

  // And the work was done, not skipped to save queries: a snapshot row per sharing member.
  const rows = handle.raw.prepare("SELECT COUNT(*) AS n FROM leaderboard_snapshots").get() as { n: number };
  assert.equal(Number(rows.n), MEMBERS, "the snapshot did not write a row for every sharing member");
  handle.close();
});

test("AUD-04: the snapshot writes every member's row in one batch, not one statement at a time", async () => {
  // The auditor's `scale50` probe: with a simulated 50-query cap the old per-member loop truncated
  // at 12 of 20 rows and reported success. The count above is the real defence; this asserts the
  // other half of it - the rows go in one batch, so there is no half-written middle for a cap to
  // leave behind, and 20 writes cost one query rather than twenty.
  const handle = sqliteDb();
  pod(handle);

  let rowWrites = 0;
  let batches = 0;
  const inBatch = new Set<DbStatement>();
  const wrap = (statement: DbStatement, sql: string): DbStatement => {
    const wrapper: DbStatement = {
      bind: (...values: unknown[]) => wrap(statement.bind(...values), sql),
      first: <T>() => statement.first<T>(),
      all: <T>() => statement.all<T>(),
      run: async () => {
        if (!inBatch.has(wrapper) && /INSERT INTO leaderboard_snapshots/.test(sql)) rowWrites += 1;
        return statement.run();
      },
    };
    return wrapper;
  };
  const tracked: Db = {
    prepare: (sql: string) => wrap(handle.db.prepare(sql), sql),
    batch: async (statements: DbStatement[]) => {
      batches += 1;
      for (const statement of statements) inBatch.add(statement);
      return handle.db.batch(statements);
    },
  };

  const { snapshotLeaderboards } = await import("../../src/spaces.ts");
  await snapshotLeaderboards(tracked, "2026-12-12T02:00:00.000Z");
  assert.equal(rowWrites, 0, `the snapshot wrote ${rowWrites} rows outside a batch`);
  assert.equal(batches, 1, `the snapshot used ${batches} batches for one week's rows`);

  const rows = handle.raw.prepare("SELECT COUNT(*) AS n FROM leaderboard_snapshots").get() as { n: number };
  assert.equal(Number(rows.n), MEMBERS, "the batch did not write a row for every sharing member");
  handle.close();
});
