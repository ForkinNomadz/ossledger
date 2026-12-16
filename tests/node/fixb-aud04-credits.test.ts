import { seedRocketRepo } from "./pod-seed.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { sqliteDb, seedMember, type SqliteDb } from "./sqlite-d1.ts";
import { writeCredits } from "../../src/credits.ts";
import type { Db, DbStatement } from "../../src/d1.ts";

/**
 * AUD-04, this lane's share. The round's findings put the nightly query budget with lane A, and
 * lane A's report closes with the residual cost named: `creditAllPods` is 42 queries and lives in
 * this file. The cause was one INSERT per entry — a pod with 20 merged pull requests cost 20
 * separate queries against a free-tier allowance of 50 per invocation for the whole night.
 *
 * The writes are one batch now. D1 runs a batch's statements in order inside one transaction and
 * counts it as one query, so the earn-only rule (which compares against the row the previous
 * statement wrote) behaves exactly as before.
 */

const OWNER = { id: "u-owner", githubId: "1001", login: "owner" };
const NOW = "2026-12-12T00:00:00Z";

/**
 * A Db that counts the way D1 does: a batch of statements is ONE query, and every statement run
 * outside a batch is one. (Counting the batch's inner runs as well would report 20 queries for a
 * 20-statement batch, which is the number the real platform does not charge — and the number this
 * fix is about.)
 */
function counting(handle: SqliteDb): { db: Db; queries: () => number } {
  let queries = 0;
  const raw = new WeakMap<DbStatement, DbStatement>();
  const wrap = (statement: DbStatement): DbStatement => {
    const wrapped: DbStatement = {
      bind: (...values: unknown[]) => wrap(statement.bind(...values)),
      first: () => {
        queries += 1;
        return statement.first();
      },
      all: () => {
        queries += 1;
        return statement.all();
      },
      run: () => {
        queries += 1;
        return statement.run();
      },
    };
    raw.set(wrapped, statement);
    return wrapped;
  };
  return {
    db: {
      prepare: (sql: string) => wrap(handle.db.prepare(sql)),
      batch: async (statements: DbStatement[]) => {
        queries += 1;
        return handle.db.batch(statements.map((statement) => raw.get(statement) ?? statement));
      },
    } as unknown as Db,
    queries: () => queries,
  };
}

/** A pod with one member and `count` merged pull requests, each worth 5 points. */
function pod(count: number): SqliteDb {
  const handle = sqliteDb();
  seedMember(handle, OWNER);
  handle.raw
    .prepare("INSERT INTO spaces (id, name, owner_id, invite_code, created_at) VALUES ('sp-1', 'Pod', ?, 'C1', '2026-12-01T00:00:00Z')")
    .run(OWNER.id);
  handle.raw
    .prepare("INSERT INTO space_members (space_id, user_id, role, joined_at) VALUES ('sp-1', ?, 'owner', '2026-12-01T00:00:00Z')")
    .run(OWNER.id);
  seedRocketRepo(handle);
  handle.raw
    .prepare("INSERT INTO space_repos (space_id, repo_id, added_by, added_at) VALUES ('sp-1', 'r-acme', ?, '2026-12-01T00:00:00Z')")
    .run(OWNER.id);
  handle.raw
    .prepare("INSERT INTO open_issues (repo_id, number, title, labels, url, updated_at, points) VALUES ('r-acme', 1, 'A task', '[]', 'u1', '2026-12-01T00:00:00Z', 5)")
    .run();
  for (let i = 0; i < count; i += 1) {
    const id = `pr-${i}`;
    // Titles that stay distinct once numbers are stripped: `normaliseTitle` removes digits, so
    // "Change 0" and "Change 1" would fold into one contribution and this fixture would be
    // measuring the fold instead of the query count.
    const title = `Change ${String.fromCharCode(97 + Math.floor(i / 26))}${String.fromCharCode(97 + (i % 26))}`;
    handle.raw
      .prepare(
        "INSERT INTO pull_requests (id, user_id, repo_id, number, title, state, confirmed, opened_at, merged_at, pr_url, body_excerpt) " +
          "VALUES (?, ?, 'r-acme', ?, ?, 'merged', 1, '2026-12-01T00:00:00Z', '2026-12-08T10:00:00Z', ?, 'Closes #1')",
      )
      .run(id, OWNER.id, 200 + i, title, `https://github.com/acme/rocket/pull/${200 + i}`);
    handle.raw
      .prepare("INSERT INTO pr_events (github_event_id, pr_id, type, actor_login, at) VALUES (?, ?, 'merged', 'maintainer-ana', '2026-12-08T10:00:00Z')")
      .run(`ev-${id}`, id);
  }
  return handle;
}

test("AUD-04: writing a pod's ledger is a fixed number of queries, not one per entry", async () => {
  const handle = pod(20);
  const counted = counting(handle);
  const result = await writeCredits(counted.db, { spaceId: "sp-1", now: NOW });

  assert.equal(result.written, 20, "the fixture did not produce twenty entries");
  // Two reads (the pull requests, the pod's tasks) and one batch for all twenty writes.
  assert.ok(counted.queries() <= 3, `writing 20 entries cost ${counted.queries()} queries`);
  const rows = handle.raw.prepare("SELECT COUNT(*) AS n FROM credit_entries").get() as { n: number };
  assert.equal(Number(rows.n), 20);
  handle.close();
});

test("AUD-04: the batch did not change what the ledger says - each entry earned its task's points", async () => {
  const handle = pod(20);
  await writeCredits(handle.db, { spaceId: "sp-1", now: NOW });
  const totals = handle.raw
    .prepare("SELECT SUM(earned) AS total, COUNT(*) AS n, COUNT(DISTINCT pr_id) AS prs FROM credit_entries")
    .get() as { total: number; n: number; prs: number };
  assert.equal(Number(totals.n), 20);
  assert.equal(Number(totals.prs), 20, "the batch wrote the same pull request twice");
  assert.equal(Number(totals.total), 100, "twenty entries at five points each");
  handle.close();
});

test("AUD-04: batched writes keep D24 earn-only - a later recompute in the same batch cannot lower an entry", async () => {
  const handle = pod(2);
  await writeCredits(handle.db, { spaceId: "sp-1", now: NOW });
  assert.equal((handle.raw.prepare("SELECT SUM(earned) AS t FROM credit_entries").get() as { t: number }).t, 10);

  // The task loses its points (a refresh after the issue closed): the recompute must not reprice.
  handle.raw.prepare("DELETE FROM open_issues").run();
  const counted = counting(handle);
  const second = await writeCredits(counted.db, { spaceId: "sp-1", now: "2026-12-13T00:00:00Z" });
  assert.equal(second.earned, 0, "the recompute decided zero");
  const after = handle.raw.prepare("SELECT SUM(earned) AS t, COUNT(*) AS n FROM credit_entries").get() as { t: number; n: number };
  assert.equal(Number(after.t), 10, "the batch lowered an earned entry");
  assert.equal(Number(after.n), 2, "the batch duplicated an entry instead of updating it");
  assert.ok(counted.queries() <= 3, `the second run cost ${counted.queries()} queries`);
  handle.close();
});
