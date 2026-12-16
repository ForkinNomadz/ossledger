import { test } from "node:test";
import assert from "node:assert/strict";
import { sqliteDb, seedMember, type SqliteDb } from "./sqlite-d1.ts";
import { isoWeek, memberScore, snapshotLeaderboards, weekWindow } from "../../src/spaces.ts";

/**
 * AUD-06: the Monday run finalises the week that actually ended.
 *
 * The auditor's `life freeze` probe: a snapshot at Sunday 02:00, a merge at Sunday 13:00, then the
 * Monday 02:00 snapshot. The live leaderboard scored that merge 3; the history froze the week at
 * 0 and marked it immutable, so the two could never agree again.
 *
 * A frozen week is still final - nothing rewrites it after the fact. What changes is *when* it is
 * frozen: after the week is over, from the record as it then stands, not from what Sunday
 * morning's run happened to see.
 */

const A = { id: "u-a", githubId: "1001", login: "alpha" };
const B = { id: "u-b", githubId: "2002", login: "beta" };

function fresh(): SqliteDb {
  const handle = sqliteDb();
  seedMember(handle, A);
  seedMember(handle, B);
  handle.raw
    .prepare("INSERT INTO spaces (id, name, owner_id, invite_code, created_at) VALUES ('sp-1', 'Pod', ?, 'C1', '2026-12-01T00:00:00Z')")
    .run(A.id);
  for (const [userId, at] of [
    [A.id, "2026-12-01T00:00:00Z"],
    [B.id, "2026-12-02T00:00:00Z"],
  ] as [string, string][]) {
    handle.raw
      .prepare("INSERT INTO space_members (space_id, user_id, role, joined_at) VALUES ('sp-1', ?, ?, ?)")
      .run(userId, userId === A.id ? "owner" : "member", at);
    handle.raw
      .prepare("INSERT INTO sharing_prefs (user_id, space_id, share_activity) VALUES (?, 'sp-1', 1)")
      .run(userId);
  }
  handle.raw.prepare("INSERT INTO repos (id, owner, name, is_private) VALUES ('r-1', 'acme', 'rocket', 0)").run();
  return handle;
}

function merge(handle: SqliteDb, input: { id: string; userId: string; number: number; mergedAt: string; title?: string }): void {
  handle.raw
    .prepare(
      "INSERT INTO pull_requests (id, user_id, repo_id, number, title, state, confirmed, opened_at, merged_at, pr_url) " +
        "VALUES (?, ?, 'r-1', ?, ?, 'merged', 1, '2026-12-01T00:00:00Z', ?, ?)",
    )
    .run(input.id, input.userId, input.number, input.title ?? `Work ${input.number}`, input.mergedAt, `https://github.com/acme/rocket/pull/${input.number}`);
}

function stored(handle: SqliteDb, week: string): { member_id: string; score: number; frozen: number }[] {
  return handle.raw
    .prepare("SELECT member_id, score, frozen FROM leaderboard_snapshots WHERE space_id = 'sp-1' AND week = ? ORDER BY member_id")
    .all(week) as { member_id: string; score: number; frozen: number }[];
}

test("AUD-06: the Monday snapshot freezes the week that ended, with Sunday's work in it", async () => {
  // 2026-12-13 is a Sunday; 2026-12-14 is the Monday after it.
  const handle = fresh();

  // Sunday 02:00: the week so far is empty and gets written.
  await snapshotLeaderboards(handle.db, "2026-12-13T02:00:00.000Z");
  merge(handle, { id: "pr-1", userId: A.id, number: 1, mergedAt: "2026-12-13T13:00:00.000Z" });

  // The live page agrees with itself: the merge scores 3 this week.
  const live = await memberScore(handle.db, { spaceId: "sp-1", userId: A.id, week: isoWeek("2026-12-13T23:59:00.000Z") });
  assert.equal(live.score, 3, "the Sunday merge does not score in its own week");

  // Monday 02:00: the week ends and is finalised.
  await snapshotLeaderboards(handle.db, "2026-12-14T02:00:00.000Z");

  const week50 = stored(handle, "2026-W50");
  const alpha = week50.find((row) => row.member_id === A.id);
  assert.equal(Number(alpha?.score), 3, "the frozen week does not contain Sunday's merge");
  assert.equal(Number(alpha?.frozen), 1, "the finished week was not frozen");

  // And it stays right: a later run cannot rewrite a frozen week, and cannot lose the number.
  await snapshotLeaderboards(handle.db, "2026-12-15T02:00:00.000Z");
  assert.deepEqual(
    stored(handle, "2026-W50").map((row) => [row.member_id, Number(row.score), Number(row.frozen)]),
    week50.map((row) => [row.member_id, Number(row.score), 1]),
    "the frozen week changed after the fact",
  );
  handle.close();
});

test("AUD-06: a Monday merge lands in the new week, not in the one just frozen", async () => {
  const handle = fresh();
  await snapshotLeaderboards(handle.db, "2026-12-13T02:00:00.000Z");
  merge(handle, { id: "pr-sun", userId: A.id, number: 1, mergedAt: "2026-12-13T13:00:00.000Z" });
  merge(handle, { id: "pr-mon", userId: A.id, number: 2, mergedAt: "2026-12-14T00:00:00.000Z" });
  await snapshotLeaderboards(handle.db, "2026-12-14T02:00:00.000Z");

  const alpha = (week: string) => Number(stored(handle, week).find((row) => row.member_id === A.id)?.score ?? -1);
  assert.equal(alpha("2026-W50"), 3, "the Sunday merge is missing from the week it was merged in");
  assert.equal(alpha("2026-W51"), 3, "the Monday merge is not in the new week");
  handle.close();
});

test("AUD-06: a member who started sharing mid-week is in the frozen week's final numbers", async () => {
  // The finalise step recomputes from the record, so it is not limited to the rows Sunday's run
  // happened to write: a member who opted in on Saturday is in the week's final score.
  const handle = fresh();
  await snapshotLeaderboards(handle.db, "2026-12-09T02:00:00.000Z");
  handle.raw.prepare("UPDATE sharing_prefs SET share_activity = 0 WHERE user_id = ?").run(B.id);
  merge(handle, { id: "pr-1", userId: B.id, number: 1, mergedAt: "2026-12-12T10:00:00.000Z" });
  await snapshotLeaderboards(handle.db, "2026-12-12T02:00:00.000Z");

  handle.raw.prepare("UPDATE sharing_prefs SET share_activity = 1 WHERE user_id = ?").run(B.id);
  await snapshotLeaderboards(handle.db, "2026-12-14T02:00:00.000Z");

  const beta = stored(handle, "2026-W50").find((row) => row.member_id === B.id);
  assert.equal(Number(beta?.score), 3, "a member who started sharing before the week ended is missing from it");
  assert.equal(Number(beta?.frozen), 1);
  handle.close();
});

test("AUD-06: weekWindow and isoWeek agree, so a stored key can be recomputed from itself", () => {
  for (const at of ["2026-01-01T00:00:00Z", "2026-12-07T00:00:00Z", "2026-12-13T23:59:59Z", "2027-01-04T12:00:00Z"]) {
    const week = isoWeek(at);
    assert.deepEqual(weekWindow(week.key), week, `weekWindow disagrees with isoWeek at ${at}`);
  }
  // A ISO week straddling New Year keeps its ISO year, not the calendar year.
  assert.equal(isoWeek("2027-01-01T00:00:00Z").key, "2026-W53");
});
