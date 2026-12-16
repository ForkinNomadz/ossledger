import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

/*
 * FEAT-CR, row CR-20: the database change is additive, and the deploy can run it again.
 *
 * The Worker's deploy applies `schema.sql` to the live D1 on every push and the file only ever uses
 * `CREATE ... IF NOT EXISTS`, so a round that needs new storage must not touch a table that already
 * has rows in it. This test proves that from the file itself rather than by reading the diff: it
 * builds a database from the schema as it stood BEFORE this round (the same file with this round's
 * block cut out), fills every table a pod uses, then applies the whole file twice - the way a second
 * deploy would - and checks that nothing was lost and nothing threw.
 */

const ROOT = fileURLToPath(new URL("../../", import.meta.url).toString());
const SCHEMA = readFileSync(join(ROOT, "schema.sql"), "utf8");

/** This round's block, delimited in schema.sql by its own heading. */
const MARKER = "-- ---------------------------------------------------------------------------\n-- FEAT-CR: long work in the rotation (D23a)";
const cut = SCHEMA.indexOf(MARKER);
if (cut < 0) throw new Error("the FEAT-CR block is not in schema.sql");
const BEFORE = SCHEMA.slice(0, cut);

test("CR-20: the previous schema plus this round's block is what schema.sql holds, in that order", () => {
  assert.ok(BEFORE.length > 0, "the previous schema is empty");
  assert.ok(SCHEMA.slice(cut).includes("rotation_repo_settings"), "this round's tables are not the new block");
  // Additive only: the block may not contain a statement that changes an existing table, and the
  // file as a whole may not either - the deploy would run it against live data.
  assert.doesNotMatch(SCHEMA, /ALTER\s+TABLE/i, "schema.sql alters a table");
  assert.doesNotMatch(SCHEMA, /DROP\s+TABLE/i, "schema.sql drops a table");
  assert.doesNotMatch(SCHEMA, /CREATE\s+TABLE\s+(?!IF\s+NOT\s+EXISTS)/i, "a CREATE without IF NOT EXISTS");
  assert.doesNotMatch(SCHEMA, /CREATE\s+(?:UNIQUE\s+)?INDEX\s+(?!IF\s+NOT\s+EXISTS)/i, "an index CREATE without IF NOT EXISTS");
});

function count(db: DatabaseSync, table: string): number {
  return Number((db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n);
}

test("CR-20: applying the new schema to a database that already holds rows, twice, changes nothing but adds the new tables", () => {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  // One deploy's worth of history: the schema as it stood before this round.
  db.exec(BEFORE);

  const at = "2026-12-01T00:00:00.000Z";
  db.exec(`
    INSERT INTO users (id, github_id, login, created_at) VALUES ('u1', 1001, 'alice', '${at}'), ('u2', 1002, 'bob', '${at}');
    INSERT INTO spaces (id, name, owner_id, invite_code, created_at) VALUES ('sp1', 'Rocket Pod', 'u1', 'ROCKET', '${at}');
    INSERT INTO space_members (space_id, user_id, role, joined_at) VALUES ('sp1', 'u1', 'owner', '${at}'), ('sp1', 'u2', 'member', '${at}');
    INSERT INTO repos (id, owner, name, primary_language, is_private) VALUES ('r1', 'acme', 'rocket', 'TypeScript', 0);
    INSERT INTO space_repos (space_id, repo_id, added_by, added_at) VALUES ('sp1', 'r1', 'u1', '${at}');
    INSERT INTO pull_requests (id, user_id, repo_id, number, title, state, is_draft, opened_at, pr_url)
      VALUES ('p1', 'u2', 'r1', 11, 'Fix the clock', 'merged', 0, '${at}', 'https://github.com/acme/rocket/pull/11');
    INSERT INTO credit_entries (id, space_id, user_id, pr_id, merge_commit, points, rounds, earned, reason, week, created_at)
      VALUES ('c1', 'sp1', 'u2', 'p1', 'abc123', 5, 1, 4, 'earned', '2026-W49', '${at}');
    INSERT INTO rotation_members (space_id, user_id, opted_in, paused, updated_at) VALUES ('sp1', 'u2', 1, 0, '${at}');
    INSERT INTO rotation_turns (id, space_id, repo_id, user_id, state, offered_at, deadline_at)
      VALUES ('t1', 'sp1', 'r1', 'u2', 'offered', '${at}', '2026-12-08T00:00:00.000Z');
    INSERT INTO rotation_skips (id, space_id, repo_id, user_id, at) VALUES ('s1', 'sp1', 'r1', 'u1', '${at}');
  `);

  const tables = ["users", "spaces", "space_members", "repos", "space_repos", "pull_requests", "credit_entries", "rotation_members", "rotation_turns", "rotation_skips"];
  const before = Object.fromEntries(tables.map((table) => [table, count(db, table)]));
  assert.equal(before["credit_entries"], 1, "the fixture did not land");
  assert.equal(before["rotation_turns"], 1, "the fixture did not land");

  // The first deploy after this round, and then a second one - a redeploy, a rollback and forward,
  // or simply the next push. Both must succeed, which is the whole reason the file is IF NOT EXISTS.
  assert.doesNotThrow(() => db.exec(SCHEMA), "the new schema did not apply to a database with rows in it");
  assert.doesNotThrow(() => db.exec(SCHEMA), "the new schema did not apply twice");

  const after = Object.fromEntries(tables.map((table) => [table, count(db, table)]));
  assert.deepEqual(after, before, "a row was lost or duplicated by applying the schema");

  // The new tables are there and empty, and they do not disturb the old ones.
  for (const table of ["rotation_repo_settings", "rotation_turn_extra"]) {
    assert.equal(count(db, table), 0, `${table} did not arrive empty`);
  }

  // A turn that existed before this round has no extra row, and the default turn length needs no
  // row either: both are the "nothing recorded yet" case the reader must handle.
  const extra = db.prepare("SELECT COUNT(*) AS n FROM rotation_turn_extra WHERE turn_id = 't1'").get() as { n: number };
  assert.equal(Number(extra.n), 0, "an old turn gained an extras row");
  const settings = db.prepare("SELECT COUNT(*) AS n FROM rotation_repo_settings WHERE repo_id = 'r1'").get() as { n: number };
  assert.equal(Number(settings.n), 0, "an old repository gained a turn-length row");

  // The new tables are usable and constrained the way the spec says.
  db.exec(`INSERT INTO rotation_repo_settings (space_id, repo_id, turn_days, set_by, set_at) VALUES ('sp1', 'r1', 28, 'u1', '${at}')`);
  assert.throws(
    () => db.exec(`INSERT INTO rotation_repo_settings (space_id, repo_id, turn_days, set_by, set_at) VALUES ('sp1', 'r1', 21, 'u1', '${at}')`),
    /CHECK|constraint/i,
    "a turn length that is not one of the three was accepted",
  );
  db.exec(`INSERT INTO rotation_turn_extra (turn_id, space_id) VALUES ('t1', 'sp1')`);
  assert.throws(
    () => db.exec(`INSERT INTO rotation_turn_extra (turn_id, space_id) VALUES ('t1', 'sp1')`),
    /UNIQUE|PRIMARY|constraint/i,
    "a turn gained two extras rows",
  );
  db.close();
});
