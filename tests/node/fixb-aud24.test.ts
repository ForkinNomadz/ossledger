import { seedRocketRepo } from "./pod-seed.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { sqliteDb, seedMember, type SqliteDb } from "./sqlite-d1.ts";
import { decideCredits, writeCredits, CREDIT_REASON } from "../../src/credits.ts";
import { isoWeek, memberScore } from "../../src/spaces.ts";

/**
 * AUD-24: the credits repeat-fold was POD-WIDE and ALL-TIME, while the leaderboard fold it is
 * required to mirror (D24: "the same fold the leaderboard applies") is per member and bounded to
 * the ISO week.
 *
 * Consequence, from the audit: member B's first legitimate contribution earned 0 (`repeat`)
 * whenever any member's similar-titled pull request had merged earlier — and with no week bound
 * the poisoning never expired.
 *
 * The last test here is the real guard: it takes the same fixture through BOTH folds and asserts
 * they agree, member by member and week by week. If somebody changes one fold and not the other,
 * it fails.
 */

const OWNER = { id: "u-owner", githubId: "1001", login: "owner" };
const A = { id: "u-a", githubId: "2002", login: "alpha" };
const B = { id: "u-b", githubId: "3003", login: "beta" };

const NOW = "2026-12-20T00:00:00Z";

function pod(): SqliteDb {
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
    // Every member shares: the leaderboard scores only members who share (AUD-01), and this
    // file compares the credits fold with the leaderboard's.
    handle.raw
      .prepare("INSERT INTO sharing_prefs (user_id, space_id, share_activity) VALUES (?, 'sp-1', 1)")
      .run(userId);
  }
  seedRocketRepo(handle);
  handle.raw
    .prepare("INSERT INTO space_repos (space_id, repo_id, added_by, added_at) VALUES ('sp-1', 'r-acme', ?, '2026-12-01T00:00:00Z')")
    .run(OWNER.id);
  // One task worth 5, linked from every description below.
  handle.raw
    .prepare("INSERT INTO open_issues (repo_id, number, title, labels, url, updated_at, points) VALUES ('r-acme', 1, 'A task', '[]', 'u1', '2026-12-01T00:00:00Z', 5)")
    .run();
  return handle;
}

let seq = 0;

/** A merged pull request by `userId`, merged at `mergedAt`, into acme/rocket. */
function merged(handle: SqliteDb, userId: string, title: string, mergedAt: string): string {
  seq += 1;
  const id = `pr-${seq}`;
  handle.raw
    .prepare(
      "INSERT INTO pull_requests (id, user_id, repo_id, number, title, state, confirmed, opened_at, merged_at, pr_url, body_excerpt) " +
        "VALUES (?, ?, 'r-acme', ?, ?, 'merged', 1, '2026-12-01T00:00:00Z', ?, ?, 'Closes #1')",
    )
    .run(id, userId, 100 + seq, title, mergedAt, `https://github.com/acme/rocket/pull/${100 + seq}`);
  // A merge by somebody else, so the self-merge rule is not what the test is measuring.
  handle.raw
    .prepare("INSERT INTO pr_events (github_event_id, pr_id, type, actor_login, at) VALUES (?, ?, 'merged', 'maintainer-ana', ?)")
    .run(`ev-${id}`, id, mergedAt);
  return id;
}

const decisionFor = (decisions: { pr_id: string; earned: number; reason: string; week: string }[], id: string) => {
  const found = decisions.find((decision) => decision.pr_id === id);
  assert.ok(found !== undefined, `no decision for ${id}`);
  return found;
};

test("AUD-24: one member's earlier work never makes another member's work a repeat", async () => {
  const handle = pod();
  // Alpha's change merges first, in the same week and the same repository.
  const alphaPr = merged(handle, A.id, "Bump lodash 1.0 to 1.1", "2026-12-08T10:00:00Z");
  // Beta's own, quite separate change with a near-identical title.
  const betaPr = merged(handle, B.id, "Bump lodash 1.1 to 1.2", "2026-12-09T10:00:00Z");

  const decisions = await decideCredits(handle.db, { spaceId: "sp-1", now: NOW });
  assert.equal(decisionFor(decisions, alphaPr).earned, 5, "the first of the run should earn");
  assert.equal(decisionFor(decisions, betaPr).reason, "earned", "beta's work was folded into alpha's");
  assert.equal(decisionFor(decisions, betaPr).earned, 5);
  handle.close();
});

test("AUD-24: the fold is one week wide, so a similar change next week earns again", async () => {
  const handle = pod();
  const weekOne = merged(handle, B.id, "Bump lodash 1.0 to 1.1", "2026-12-08T10:00:00Z");
  const weekTwo = merged(handle, B.id, "Bump lodash 1.1 to 1.2", "2026-12-15T10:00:00Z");

  const decisions = await decideCredits(handle.db, { spaceId: "sp-1", now: NOW });
  assert.equal(decisionFor(decisions, weekOne).earned, 5);
  assert.equal(decisionFor(decisions, weekTwo).reason, "earned", "last week's change poisoned this week's");
  assert.equal(decisionFor(decisions, weekTwo).earned, 5);
  assert.equal(isoWeek("2026-12-08T10:00:00Z").key, "2026-W50");
  assert.equal(isoWeek("2026-12-15T10:00:00Z").key, "2026-W51");
  handle.close();
});

test("AUD-24: a run inside one member's week still counts once, and says why", async () => {
  const handle = pod();
  const first = merged(handle, B.id, "Bump lodash 1.0 to 1.1", "2026-12-08T10:00:00Z");
  const second = merged(handle, B.id, "Bump lodash 1.1 to 1.2", "2026-12-08T12:00:00Z");
  const thirdSameWeek = merged(handle, B.id, "Bump lodash 1.2 to 1.3", "2026-12-09T12:00:00Z");

  const decisions = await decideCredits(handle.db, { spaceId: "sp-1", now: NOW });
  assert.equal(decisionFor(decisions, first).reason, "earned");
  assert.equal(decisionFor(decisions, second).reason, "repeat");
  assert.equal(decisionFor(decisions, thirdSameWeek).reason, "repeat");

  // And the entry says so rather than being absent: a member can see why it did not count.
  await writeCredits(handle.db, { spaceId: "sp-1", now: NOW });
  const rows = handle.raw
    .prepare("SELECT reason, earned FROM credit_entries WHERE space_id = 'sp-1' ORDER BY pr_id")
    .all() as { reason: string; earned: number }[];
  assert.deepEqual(rows.map((row) => row.reason), ["earned", "repeat", "repeat"]);
  assert.equal(CREDIT_REASON.repeat, "A repeat of a change already counted");
  handle.close();
});

test("AUD-24: the credits fold and the leaderboard fold agree, member by member and week by week", async () => {
  const handle = pod();
  // Two members, two weeks, a run inside each, and a cross-member collision.
  merged(handle, A.id, "Add retry budget 1", "2026-12-08T09:00:00Z");
  merged(handle, A.id, "Add retry budget 2", "2026-12-09T09:00:00Z"); // same week, repeat for A
  merged(handle, B.id, "Add retry budget 3", "2026-12-10T09:00:00Z"); // B, same week: B's first
  merged(handle, A.id, "Add retry budget 4", "2026-12-15T09:00:00Z"); // A, next week: earns again
  merged(handle, B.id, "Add retry budget 5", "2026-12-16T09:00:00Z"); // B, next week: earns again
  handle.raw.exec("UPDATE pull_requests SET reached_review = 1");

  const decisions = await decideCredits(handle.db, { spaceId: "sp-1", now: NOW });
  const weekOf = (at: string): string => isoWeek(at).key;

  for (const [member, weekStart] of [
    [A, "2026-12-08T00:00:00Z"],
    [A, "2026-12-15T00:00:00Z"],
    [B, "2026-12-08T00:00:00Z"],
    [B, "2026-12-15T00:00:00Z"],
  ] as [{ id: string; login: string }, string][]) {
    const week = isoWeek(weekStart);
    const score = await memberScore(handle.db, { spaceId: "sp-1", userId: member.id, week });
    const mine = decisions.filter(
      (decision) =>
        decision.user_id === member.id &&
        decision.week === weekOf(weekStart) &&
        decision.reason !== "own_repo" &&
        decision.reason !== "self_merged",
    );
    const repeats = mine.filter((decision) => decision.reason === "repeat").length;
    const counted = mine.filter((decision) => decision.reason === "earned").length;
    assert.equal(repeats, score.folded, `${member.login} ${week.key}: credits fold ${repeats} repeats, leaderboard folds ${score.folded}`);
    assert.equal(counted, score.merged, `${member.login} ${week.key}: credits count ${counted}, leaderboard counts ${score.merged}`);
  }
  handle.close();
});
