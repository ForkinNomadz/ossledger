import { test } from "node:test";
import assert from "node:assert/strict";
import { sqliteDb, seedMember, type SqliteDb } from "./sqlite-d1.ts";
import { m3Env } from "./m3-helpers.ts";
import { runNightly } from "../../src/nightly.ts";
import type { Db, DbStatement } from "../../src/d1.ts";

/**
 * AUD-23, the nightly part: every phase records its own error, and a later phase never overwrites
 * an earlier one.
 *
 * The run had one `result.error` string and four identical catch blocks writing to it (the
 * auditor's grep found them by line). So a night where the snapshot failed and the credit pass
 * also failed reported only the credit pass; a phase that failed and then recovered left no trace
 * at all. A nightly job whose whole purpose is to run unattended had no record of what went wrong
 * unless it happened to be the last thing that did.
 */

const A = { id: "u-a", githubId: "1001", login: "alpha" };

function fixture(): SqliteDb {
  const handle = sqliteDb();
  seedMember(handle, A);
  return handle;
}

/**
 * A Db where the statements matching a rule throw, and everything else works.
 *
 * Each rule carries its own message, so a test can tell which phase's failure it is looking at
 * rather than relying on position (two phases failing with the same text would prove nothing).
 */
function breaking(handle: SqliteDb, rules: { on: RegExp; message: string }[]): Db {
  const messageFor = (sql: string): string | null => rules.find((rule) => rule.on.test(sql))?.message ?? null;
  const wrap = (statement: DbStatement, sql: string): DbStatement => {
    const failure = (): Promise<never> => Promise.reject(new Error(messageFor(sql) ?? "not broken"));
    return {
      bind: (...values: unknown[]) => wrap(statement.bind(...values), sql),
      first: async <T>() => (messageFor(sql) === null ? statement.first<T>() : failure()),
      all: async <T>() => (messageFor(sql) === null ? statement.all<T>() : failure()),
      run: async () => (messageFor(sql) === null ? statement.run() : failure()),
    };
  };
  return {
    prepare: (sql: string) => wrap(handle.db.prepare(sql), sql),
    batch: async (statements: DbStatement[]) => handle.db.batch(statements),
  };
}

test("AUD-23: a failure in one phase does not erase another phase's failure", async () => {
  const handle = fixture();
  // The snapshot's own query fails, and so does the claim pass's: two different phases, two
  // different reasons, one run.
  const db = breaking(handle, [
    { on: /leaderboard_snapshots/, message: "the snapshot table is unavailable" },
    { on: /FROM claims c WHERE c.state IN/, message: "the claims table is unavailable" },
  ]);
  const result = await runNightly({ ...m3Env(handle), DB: db }, "2026-12-12T02:00:00.000Z");

  assert.ok(Object.keys(result.errors).length >= 2, `only ${Object.keys(result.errors).length} failure(s) survived`);
  assert.equal(result.errors["leaderboards"], "the snapshot table is unavailable", "the snapshot's failure was not recorded");
  assert.equal(result.errors["claims"], "the claims table is unavailable", "the claim pass's failure was not recorded");
  // The first failure is still what `error` reports - the snapshot's, not the claim pass's, which
  // came later. With one shared string the later message would have overwritten it.
  assert.equal(result.error, "the snapshot table is unavailable", "`error` is not the first failure");
  handle.close();
});

test("AUD-23: a run with nothing wrong records no errors, and one phase failing leaves the rest alone", async () => {
  const clean = fixture();
  const cleanResult = await runNightly(m3Env(clean), "2026-12-12T02:00:00.000Z");
  assert.deepEqual(cleanResult.errors, {}, `a clean run recorded errors: ${JSON.stringify(cleanResult.errors)}`);
  assert.equal(cleanResult.error, null);
  clean.close();

  const broken = fixture();
  const onePhase = await runNightly(
    {
      ...m3Env(broken),
      DB: breaking(broken, [{ on: /INSERT INTO leaderboard_snapshots|SELECT DISTINCT space_id/, message: "no such table" }]),
    },
    "2026-12-12T02:00:00.000Z",
  );
  assert.deepEqual(Object.keys(onePhase.errors), ["leaderboards"], "a single failure was recorded under another phase too");
  // And the night carried on: everything after the snapshot still has its own result.
  assert.ok(onePhase.alerts !== null, "the alert sweep did not run after the snapshot failed");
  assert.equal(typeof onePhase.claims, "object", "the claim pass did not run after the snapshot failed");
  broken.close();
});
