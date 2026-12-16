import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import worker from "../../src/index.ts";
import { sqliteDb, seedMember, type SqliteDb } from "./sqlite-d1.ts";
import { seedPod, seedRocketRepo } from "./pod-seed.ts";
import { m3Env, sessionCookie } from "./m3-helpers.ts";
import { deletionPlan, scopedTableNames } from "../../src/deletion.ts";

/**
 * AUD-02, AUD-03, AUD-21: deletion is one transaction over every table the schema says belongs
 * to what is being deleted.
 *
 * The three findings are one defect with three faces: a hand-written list of six children. A pod
 * with an issue-sync row, a credit row or a rotation turn answered 500 *after* its members were
 * gone (AUD-02); an account that had earned a credit could not be deleted at all, and neither
 * could the last owner of a synced pod (AUD-03); and the same gap was written twice, in
 * `spacesDelete` and `deleteAccount` (AUD-21). So the list is not fixed here - it is read from
 * the schema, and these tests are what say so.
 */

const OWNER = { id: "u-owner", githubId: "1001", login: "owner" };
const A = { id: "u-a", githubId: "2002", login: "alpha" };
const B = { id: "u-b", githubId: "3003", login: "beta" };

const ROOT = fileURLToPath(new URL("../..", import.meta.url).toString());

function fresh(): SqliteDb {
  const handle = sqliteDb();
  for (const member of [OWNER, A, B]) seedMember(handle, member);
  return handle;
}

/** A pod owned by OWNER with A and B in it, tracking `acme/rocket`, plus a merged pull request by A. */
function pod(handle: SqliteDb): void {
  seedPod(handle, [OWNER, A, B]);
  seedRocketRepo(handle);
  handle.raw
    .prepare("INSERT INTO space_repos (space_id, repo_id, added_by, added_at) VALUES ('sp-1', 'r-acme', ?, '2026-12-01T00:00:00Z')")
    .run(OWNER.id);
}

/** A merged, confirmed pull request by a member, and (optionally) a credit entry for it. */
function mergedPr(handle: SqliteDb, userId: string): void {
  handle.raw
    .prepare(
      "INSERT INTO pull_requests (id, user_id, repo_id, number, title, state, confirmed, opened_at, merged_at, pr_url, body_excerpt) " +
        "VALUES ('pr-1', ?, 'r-acme', 31, 'Fix the parser', 'merged', 1, '2026-12-01T00:00:00Z', '2026-12-08T10:00:00Z', " +
        "'https://github.com/acme/rocket/pull/31', '#1')",
    )
    .run(userId);
  handle.raw
    .prepare("INSERT INTO open_issues (repo_id, number, title, labels, url, updated_at, points) VALUES ('r-acme', 1, 'A task', '[]', 'u1', '2026-12-01T00:00:00Z', 5)")
    .run();
}

function creditRow(handle: SqliteDb): void {
  handle.raw
    .prepare(
      "INSERT INTO credit_entries (id, space_id, user_id, pr_id, points, rounds, earned, reason, week, created_at) " +
        "VALUES ('ce-1', 'sp-1', ?, 'pr-1', 5, 0, 5, 'points', '2026-W50', '2026-12-09T00:00:00Z')",
    )
    .run(A.id);
}

function counts(handle: SqliteDb): Record<string, number> {
  return handle.raw
    .prepare(
      "SELECT (SELECT COUNT(*) FROM space_members) AS members, (SELECT COUNT(*) FROM spaces) AS pods, " +
        "(SELECT COUNT(*) FROM space_repos) AS repos, (SELECT COUNT(*) FROM credit_entries) AS credits, " +
        "(SELECT COUNT(*) FROM users) AS users",
    )
    .get() as Record<string, number>;
}

async function deletePod(handle: SqliteDb, userId: string): Promise<Response> {
  const cookie = await sessionCookie(handle, userId);
  return worker.fetch(
    new Request("https://ossledger.test/api/v1/spaces/sp-1", {
      method: "DELETE",
      headers: { cookie, origin: "https://ossledger.test" },
    }),
    m3Env(handle),
  );
}

async function deleteAccount(handle: SqliteDb, userId: string): Promise<Response> {
  const cookie = await sessionCookie(handle, userId);
  return worker.fetch(
    new Request("https://ossledger.test/api/v1/me", {
      method: "DELETE",
      headers: { cookie, origin: "https://ossledger.test" },
    }),
    m3Env(handle),
  );
}

test("AUD-02: a pod is deleted whole - members, credits, rotation and the issue-sync row", async () => {
  // The auditor's `life credit` and `life synced` modes: one credit row, or only a pod_issue_sync
  // row, used to leave {members: 0, pods: 1, repos: 0} behind a 500. A rotation-active pod failed
  // the same way, so all three rows are present here at once.
  const handle = fresh();
  pod(handle);
  mergedPr(handle, A.id);
  creditRow(handle);
  handle.raw.prepare("INSERT INTO pod_issue_sync (space_id, refreshed_at, member_id, outcome) VALUES ('sp-1', '2026-12-09T00:00:00Z', ?, 'ok')").run(OWNER.id);
  handle.raw
    .prepare("INSERT INTO rotation_members (space_id, user_id, opted_in, paused, not_now_count, window_start, turns_in_window, updated_at) VALUES ('sp-1', ?, 1, 0, 0, NULL, 0, '2026-12-09T00:00:00Z')")
    .run(A.id);
  handle.raw
    .prepare("INSERT INTO rotation_turns (id, space_id, repo_id, user_id, state, claim_id, offered_at, deadline_at) VALUES ('rt-1', 'sp-1', 'r-acme', ?, 'offered', NULL, '2026-12-09T00:00:00Z', '2026-12-16T00:00:00Z')")
    .run(A.id);
  handle.raw
    .prepare("INSERT INTO rotation_skips (id, space_id, repo_id, user_id, at) VALUES ('rs-1', 'sp-1', 'r-acme', ?, '2026-12-09T00:00:00Z')")
    .run(B.id);
  handle.raw
    .prepare("INSERT INTO leaderboard_snapshots (space_id, week, member_id, score, computed_at, frozen) VALUES ('sp-1', '2026-W50', ?, 3, '2026-12-09T00:00:00Z', 0)")
    .run(A.id);

  const response = await deletePod(handle, OWNER.id);
  assert.equal(response.status, 204, await response.clone().text());

  const after = counts(handle);
  assert.deepEqual(
    { members: Number(after["members"]), pods: Number(after["pods"]), repos: Number(after["repos"]), credits: Number(after["credits"]) },
    { members: 0, pods: 0, repos: 0, credits: 0 },
    "the pod was only half deleted",
  );
  for (const table of ["pod_issue_sync", "rotation_members", "rotation_turns", "rotation_skips", "leaderboard_snapshots"]) {
    const row = handle.raw.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number };
    assert.equal(Number(row.n), 0, `${table} still holds a row for the deleted pod`);
  }
  // The pull request and the repo are not the pod's: another pod may track the same repo, and the
  // member's ledger of what GitHub says is theirs.
  const prs = handle.raw.prepare("SELECT COUNT(*) AS n FROM pull_requests").get() as { n: number };
  assert.equal(Number(prs.n), 1, "deleting a pod deleted a member's pull request");
  handle.close();
});

test("AUD-02: a pod deletion that cannot finish changes nothing at all", async () => {
  // One transaction, and the proof is a trigger that refuses the final `spaces` delete: by then
  // every child table has been emptied inside the batch, so a rollback that restores them all is
  // the only thing that can leave the pod intact.
  const handle = fresh();
  pod(handle);
  mergedPr(handle, A.id);
  creditRow(handle);
  handle.raw.exec(
    "CREATE TRIGGER block_pod BEFORE DELETE ON spaces WHEN old.id = 'sp-1' BEGIN SELECT RAISE(ABORT, 'blocked'); END;",
  );

  const before = counts(handle);
  const response = await deletePod(handle, OWNER.id);
  assert.equal(response.status, 500);
  const body = (await response.json()) as { error: string };
  assert.equal(body.error, "delete_failed");

  assert.deepEqual(counts(handle), before, "a failed deletion left the pod half gone");
  handle.close();
});

test("AUD-03: an account that has earned a credit can be deleted", async () => {
  // The auditor's `eraseCredited` mode: credit_entries references both users and pull_requests,
  // and the old hand order deleted the pull request first - so the batch failed and nothing was
  // deleted. The derived plan empties the credit ledger before the pull request it points at.
  const handle = fresh();
  pod(handle);
  mergedPr(handle, A.id);
  creditRow(handle);

  const response = await deleteAccount(handle, A.id);
  assert.equal(response.status, 204, await response.clone().text());

  for (const [table, sql] of [
    ["users", "SELECT COUNT(*) AS n FROM users WHERE id = 'u-a'"],
    ["credit_entries", "SELECT COUNT(*) AS n FROM credit_entries"],
    ["pull_requests", "SELECT COUNT(*) AS n FROM pull_requests WHERE user_id = 'u-a'"],
  ] as [string, string][]) {
    const row = handle.raw.prepare(sql).get() as { n: number };
    assert.equal(Number(row.n), 0, `${table} still holds a row for the deleted member`);
  }
  // The pod stays: two other members are still in it.
  const pods = counts(handle);
  assert.equal(Number(pods["pods"]), 1, "deleting a member deleted somebody else's pod");
  handle.close();
});

test("AUD-03: the last owner of a synced pod can be deleted, and the pod goes with them", async () => {
  // The auditor's `onlyOwner` mode: the owner is alone in a pod that carries a pod_issue_sync row.
  const handle = fresh();
  pod(handle);
  handle.raw.prepare("DELETE FROM space_members WHERE role = 'member'").run();
  handle.raw.prepare("INSERT INTO pod_issue_sync (space_id, outcome) VALUES ('sp-1', 'skipped')").run();

  const response = await deleteAccount(handle, OWNER.id);
  assert.equal(response.status, 204, await response.clone().text());

  const after = counts(handle);
  assert.equal(Number(after["pods"]), 0, "the pod of a deleted sole owner survived");
  assert.equal(Number(after["members"]), 0);
  handle.close();
});

test("AUD-03: an owner with a successor hands the pod over instead of deleting it", async () => {
  const handle = fresh();
  pod(handle);

  const response = await deleteAccount(handle, OWNER.id);
  assert.equal(response.status, 204, await response.clone().text());

  const podRow = handle.raw.prepare("SELECT owner_id FROM spaces WHERE id = 'sp-1'").get() as { owner_id: string } | undefined;
  assert.equal(podRow?.owner_id, A.id, "the pod did not pass to the longest-standing remaining member");
  const role = handle.raw.prepare("SELECT role FROM space_members WHERE space_id = 'sp-1' AND user_id = ?").get(A.id) as { role: string } | undefined;
  assert.equal(role?.role, "owner", "the successor was not made the owner");
  handle.close();
});

test("AUD-21: every table the schema scopes to a pod is in the deletion plan", async () => {
  // The rule the audit is really asking for: the list is not maintained by hand, so a table added
  // to schema.sql is covered the day it is added. This reads the schema FILE and compares it with
  // the plan the handler builds from the live catalogue.
  const schema = readFileSync(join(ROOT, "schema.sql"), "utf8");
  const blocks = [...schema.matchAll(/CREATE TABLE IF NOT EXISTS (\w+) \(([\s\S]*?)\n\);/g)];

  /** table -> the tables it points at. */
  const points: Record<string, string[]> = {};
  for (const block of blocks) {
    const table = block[1] ?? "";
    const body = (block[2] ?? "").replace(/--[^\n]*/g, "");
    points[table] = [...body.matchAll(/REFERENCES\s+(\w+)\s*\(/gi)].map((match) => match[1] ?? "");
  }

  /** Every table that reaches `spaces` through foreign keys, however deep. */
  const podScoped = new Set<string>();
  const reachesPod = (table: string, seen: Set<string>): boolean => {
    if (seen.has(table)) return false;
    seen.add(table);
    return (points[table] ?? []).some((parent) => parent === "spaces" || reachesPod(parent, seen));
  };
  for (const table of Object.keys(points)) {
    if (table !== "spaces" && reachesPod(table, new Set())) podScoped.add(table);
  }
  assert.ok(podScoped.size >= 8, `the schema scan found only ${podScoped.size} pod-scoped tables; the parse is wrong`);

  const handle = sqliteDb();
  const planned = await scopedTableNames(handle.db, "spaces");
  const missed = [...podScoped].filter((table) => !planned.includes(table));
  assert.deepEqual(missed, [], `pod-scoped tables the teardown does not empty: ${missed.join(", ")}`);

  // And the same for an account, which the A15 test asserts from the other direction.
  const memberPlanned = await scopedTableNames(handle.db, "users");
  // `users` itself is not in the plan: the handler deletes it last, after the successor handover
  // and the attribution move that have to run while the row still exists.
  for (const table of ["credit_entries", "rotation_turns", "pull_requests", "pr_events", "review_rounds"]) {
    assert.ok(memberPlanned.includes(table), `the account plan misses ${table}`);
  }
  handle.close();
});

test("AUD-21: a pod-scoped table with no space column of its own is still emptied, and first", async () => {
  // A table added later might reach the pod only through another table (`claim_notes` here points
  // at a claim, which points at the pod). A hand list would miss it; the derived plan nests the
  // route and empties it before the claim it points at.
  const handle = fresh();
  pod(handle);
  mergedPr(handle, A.id);
  handle.raw
    .prepare("INSERT INTO claims (id, space_id, repo_id, issue_number, user_id, state, claimed_at, updated_at) VALUES ('cl-1', 'sp-1', 'r-acme', 1, ?, 'claimed', '2026-12-09T00:00:00Z', '2026-12-09T00:00:00Z')")
    .run(A.id);
  handle.raw.exec("CREATE TABLE claim_notes (id TEXT PRIMARY KEY, claim_id TEXT NOT NULL REFERENCES claims(id), body TEXT NOT NULL);");
  handle.raw.prepare("INSERT INTO claim_notes (id, claim_id, body) VALUES ('n1', 'cl-1', 'a note')").run();

  const plan = await deletionPlan(handle.db, "spaces", "sp-1");
  const order = plan.map((entry) => (/^DELETE FROM (\w+)/.exec(entry.sql)?.[1] ?? "")).filter((table) => table !== "");
  assert.ok(order.includes("claim_notes"), `the plan does not empty a table scoped through a claim: ${order.join(", ")}`);
  assert.ok(
    order.indexOf("claim_notes") < order.indexOf("claims"),
    `a child of a claim is emptied after it: ${order.join(", ")}`,
  );
  const note = handle.raw.prepare("SELECT COUNT(*) AS n FROM claim_notes").get() as { n: number };
  assert.equal(Number(note.n), 1, "the plan was applied while it was being built");

  const response = await deletePod(handle, OWNER.id);
  assert.equal(response.status, 204, await response.clone().text());
  const after = handle.raw.prepare("SELECT COUNT(*) AS n FROM claim_notes").get() as { n: number };
  assert.equal(Number(after.n), 0, "a pod-scoped row survived the teardown");
  handle.close();
});
