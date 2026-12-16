import { test } from "node:test";
import assert from "node:assert/strict";
import { sqliteDb, seedMember, type SqliteDb } from "./sqlite-d1.ts";
import { memberScore, isoWeek, podScores } from "../../src/spaces.ts";

/**
 * A10: each bonus is awarded once per contribution.
 *
 * The first-time-pass bonus was counted by its own query over the member's merged pull requests,
 * with no knowledge of the fold. So a fold - two near-identical pull requests in one repo - still
 * earned the bonus twice while the merge itself counted once: one contribution, two bonuses.
 *
 * The score is built from the contributions the fold actually counts, so a bonus cannot outnumber
 * the contribution it belongs to.
 */

const A = { id: "u-a", githubId: "1001", login: "alpha" };

function fixture(): SqliteDb {
  const handle = sqliteDb();
  seedMember(handle, A);
  handle.raw
    .prepare("INSERT INTO spaces (id, name, owner_id, invite_code, created_at) VALUES ('sp-1', 'Pod', ?, 'C1', '2026-12-01T00:00:00Z')")
    .run(A.id);
  handle.raw
    .prepare("INSERT INTO space_members (space_id, user_id, role, joined_at) VALUES ('sp-1', ?, 'owner', '2026-12-01T00:00:00Z')")
    .run(A.id);
  handle.raw.prepare("INSERT INTO sharing_prefs (user_id, space_id, share_activity) VALUES (?, 'sp-1', 1)").run(A.id);
  handle.raw.prepare("INSERT INTO repos (id, owner, name, is_private) VALUES ('r-1', 'acme', 'rocket', 0)").run();
  return handle;
}

/** A merged pull request; `rounds` review rounds, `reachedReview` as the metric's flag. */
function merge(
  handle: SqliteDb,
  input: { id: string; number: number; title: string; rounds?: number; reachedReview?: boolean },
): void {
  handle.raw
    .prepare(
      "INSERT INTO pull_requests (id, user_id, repo_id, number, title, state, confirmed, reached_review, opened_at, merged_at, pr_url) " +
        "VALUES (?, ?, 'r-1', ?, ?, 'merged', 1, ?, '2026-12-07T00:00:00Z', '2026-12-08T10:00:00Z', ?)",
    )
    .run(input.id, A.id, input.number, input.title, input.reachedReview === false ? 0 : 1, `https://github.com/acme/rocket/pull/${input.number}`);
  for (let round = 1; round <= (input.rounds ?? 0); round += 1) {
    handle.raw
      .prepare("INSERT INTO review_rounds (pr_id, round_no, requested_at) VALUES (?, ?, '2026-12-08T00:00:00Z')")
      .run(input.id, round);
  }
}

const WEEK = isoWeek("2026-12-08T12:00:00.000Z");

test("A10: a folded repeat does not earn the first-time bonus a second time", async () => {
  const handle = fixture();
  // Two near-identical version bumps in the same repo: one contribution after the fold.
  merge(handle, { id: "pr-1", number: 1, title: "bump lodash 4.17.20 to 4.17.21" });
  merge(handle, { id: "pr-2", number: 2, title: "bump lodash 4.17.19 to 4.17.20" });

  const score = await memberScore(handle.db, { spaceId: "sp-1", userId: A.id, week: WEEK });
  assert.equal(score.merged, 1, "the fold did not count the pair as one contribution");
  assert.equal(score.first_time, 1, `one contribution earned ${score.first_time} first-time bonuses`);
  assert.equal(score.score, 5, `one contribution with one bonus is worth 5, not ${score.score}`);
  handle.close();
});

test("A10: a repeat that was reviewed on the first look earns nothing of its own", async () => {
  // The counted contribution has a review round, so it is not a first-time pass; the repeat has
  // none. The bonus follows the contribution that counts, not the other row.
  const handle = fixture();
  merge(handle, { id: "pr-1", number: 1, title: "bump lodash 4.17.20 to 4.17.21", rounds: 1 });
  merge(handle, { id: "pr-2", number: 2, title: "bump lodash 4.17.19 to 4.17.20" });

  const score = await memberScore(handle.db, { spaceId: "sp-1", userId: A.id, week: WEEK });
  assert.equal(score.merged, 1);
  assert.equal(score.first_time, 0, "a folded repeat earned the bonus its counted contribution did not");
  assert.equal(score.score, 3);
  handle.close();
});

test("A10: two genuinely different contributions earn the bonus twice", async () => {
  // The rule that must not be lost: a bonus is once *per contribution*, not once per member.
  const handle = fixture();
  merge(handle, { id: "pr-1", number: 1, title: "Fix issue #120" });
  merge(handle, { id: "pr-2", number: 2, title: "Fix issue #123" });

  const score = await memberScore(handle.db, { spaceId: "sp-1", userId: A.id, week: WEEK });
  assert.equal(score.merged, 2);
  assert.equal(score.first_time, 2);
  assert.equal(score.score, 10, "two contributions with their bonuses are worth 10");
  handle.close();
});

test("A10: an own-repo merge earns no bonus either", async () => {
  const handle = fixture();
  handle.raw.prepare("INSERT INTO repos (id, owner, name, is_private) VALUES ('r-own', ?, 'mine', 0)").run(A.login);
  handle.raw
    .prepare(
      "INSERT INTO pull_requests (id, user_id, repo_id, number, title, state, confirmed, reached_review, opened_at, merged_at, pr_url) " +
        "VALUES ('pr-own', ?, 'r-own', 9, 'Own work', 'merged', 1, 1, '2026-12-07T00:00:00Z', '2026-12-08T10:00:00Z', 'x')",
    )
    .run(A.id);

  const score = await memberScore(handle.db, { spaceId: "sp-1", userId: A.id, week: WEEK });
  assert.equal(score.own_repo_excluded, 1);
  assert.equal(score.first_time, 0, "an own-repo merge earned the first-time bonus");
  assert.equal(score.score, 0);
  handle.close();
});

test("A10: the pod-wide scoreboard agrees with the single member's score", async () => {
  // One implementation of the arithmetic, so the page and the snapshot cannot disagree with the
  // member's own figure.
  const handle = fixture();
  merge(handle, { id: "pr-1", number: 1, title: "bump lodash 4.17.20 to 4.17.21" });
  merge(handle, { id: "pr-2", number: 2, title: "bump lodash 4.17.19 to 4.17.20" });
  merge(handle, { id: "pr-3", number: 3, title: "Fix issue #120" });

  const one = await memberScore(handle.db, { spaceId: "sp-1", userId: A.id, week: WEEK });
  const many = (await podScores(handle.db, { spaceId: "sp-1", week: WEEK })).get(A.id);
  assert.deepEqual(many, one, "the pod-wide scoreboard and the single member's score disagree");
  handle.close();
});
