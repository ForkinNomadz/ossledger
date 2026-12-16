import { test } from "node:test";
import assert from "node:assert/strict";
import { sqliteDb, seedMember, type SqliteDb } from "./sqlite-d1.ts";
import { nextMember, WINDOW_DAYS } from "../../src/rotation.ts";

/**
 * AUD-10: rotation fairness counts the live window, at the moment of choosing.
 *
 * The auditor's `tie` probe: member A's rolling window started 1 October with 4 turns in it;
 * member B's started 1 December with 1. Fewest-turns selection read the stored number, so A's
 * stale 4 beat B's current 1 and B was chosen - although A had taken nothing at all in the
 * window that was actually running.
 */

const OWNER = { id: "u-owner", githubId: "1001", login: "owner" };
const A = { id: "u-a", githubId: "2002", login: "alpha" };
const B = { id: "u-b", githubId: "3003", login: "beta" };

function fresh(): SqliteDb {
  const handle = sqliteDb();
  for (const member of [OWNER, A, B]) seedMember(handle, member);
  handle.raw
    .prepare("INSERT INTO spaces (id, name, owner_id, invite_code, created_at) VALUES ('sp-1', 'Pod', ?, 'C1', '2026-12-01T00:00:00Z')")
    .run(OWNER.id);
  for (const [userId, at] of [
    [OWNER.id, "2026-12-01T00:00:00Z"],
    [A.id, "2026-12-02T00:00:00Z"],
    [B.id, "2026-12-03T00:00:00Z"],
  ] as [string, string][]) {
    handle.raw
      .prepare("INSERT INTO space_members (space_id, user_id, role, joined_at) VALUES ('sp-1', ?, ?, ?)")
      .run(userId, userId === OWNER.id ? "owner" : "member", at);
    handle.raw
      .prepare("INSERT INTO sharing_prefs (user_id, space_id, share_activity) VALUES (?, 'sp-1', 1)")
      .run(userId);
  }
  handle.raw.prepare("INSERT INTO repos (id, owner, name, is_private) VALUES ('r-1', 'acme', 'rocket', 0)").run();
  handle.raw
    .prepare("INSERT INTO space_repos (space_id, repo_id, added_by, added_at) VALUES ('sp-1', 'r-1', ?, '2026-12-01T00:00:00Z')")
    .run(OWNER.id);
  return handle;
}

function standing(handle: SqliteDb, userId: string, windowStart: string, turns: number): void {
  handle.raw
    .prepare(
      "INSERT INTO rotation_members (space_id, user_id, opted_in, paused, not_now_count, window_start, turns_in_window, updated_at) " +
        "VALUES ('sp-1', ?, 1, 0, 0, ?, ?, '2026-12-09T00:00:00Z')",
    )
    .run(userId, windowStart, turns);
}

const AT = "2026-12-12T00:00:00.000Z";

test("AUD-10: a member whose window rolled over counts as zero against it", async () => {
  const handle = fresh();
  standing(handle, A.id, "2026-10-01T00:00:00.000Z", 4);
  standing(handle, B.id, "2026-12-01T00:00:00.000Z", 1);

  const chosen = await nextMember(handle.db, { spaceId: "sp-1", repoId: "r-1", repoOwner: "acme", now: AT });
  assert.equal(chosen?.login, A.login, "a member with no turns in the live window lost the tie to a stale count");
  handle.close();
});

test("AUD-10: inside one window, the member with fewer turns still loses", async () => {
  // The rule itself, unchanged: both windows are current, so the counts are compared as stored.
  const handle = fresh();
  standing(handle, A.id, "2026-12-01T00:00:00.000Z", 3);
  standing(handle, B.id, "2026-12-01T00:00:00.000Z", 1);

  const chosen = await nextMember(handle.db, { spaceId: "sp-1", repoId: "r-1", repoOwner: "acme", now: AT });
  assert.equal(chosen?.login, B.login, "the member with more turns in the live window was chosen");
  handle.close();
});

test("AUD-10: a window exactly on the boundary still counts", async () => {
  // The window is WINDOW_DAYS long; on its last day it is still the window, and the count in it
  // still applies. Only once it has run past does the count go.
  const inside = fresh();
  standing(inside, A.id, "2026-11-15T00:00:00.000Z", 5);
  standing(inside, B.id, "2026-12-01T00:00:00.000Z", 1);
  const onBoundary = new Date(Date.parse("2026-11-15T00:00:00.000Z") + WINDOW_DAYS * 86_400_000).toISOString();
  assert.equal(
    (await nextMember(inside.db, { spaceId: "sp-1", repoId: "r-1", repoOwner: "acme", now: onBoundary }))?.login,
    B.login,
    "a window that had not yet rolled over stopped counting",
  );
  inside.close();
});
