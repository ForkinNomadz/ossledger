import { test } from "node:test";
import assert from "node:assert/strict";
import { sqliteDb, seedMember, type SqliteDb } from "./sqlite-d1.ts";
import { memberScore, normaliseTitle, isoWeek, foldNearIdentical } from "../../src/spaces.ts";

/**
 * AUD-08: the near-identical fold must not swallow distinct work.
 *
 * `normaliseTitle` stripped every trailing number, so "Fix issue #120" and "Fix issue #123"
 * became the same string: the second, genuinely different issue merged to the same repo folded
 * into the first and scored 0 with the reason "repeat". The fold exists for version bumps and
 * re-sent branches, not for a member's second piece of work.
 *
 * The same function is the credits fold's key (lane B reads it), so the fix is here, once.
 */

const A = { id: "u-a", githubId: "1001", login: "alpha" };

function fresh(): SqliteDb {
  const handle = sqliteDb();
  seedMember(handle, A);
  handle.raw
    .prepare("INSERT INTO spaces (id, name, owner_id, invite_code, created_at) VALUES ('sp-1', 'Pod', ?, 'C1', '2026-12-01T00:00:00Z')")
    .run(A.id);
  handle.raw
    .prepare("INSERT INTO space_members (space_id, user_id, role, joined_at) VALUES ('sp-1', ?, 'owner', '2026-12-01T00:00:00Z')")
    .run(A.id);
  handle.raw
    .prepare("INSERT INTO sharing_prefs (user_id, space_id, share_activity) VALUES (?, 'sp-1', 1)")
    .run(A.id);
  handle.raw.prepare("INSERT INTO repos (id, owner, name, is_private) VALUES ('r-1', 'acme', 'rocket', 0)").run();
  return handle;
}

function merge(handle: SqliteDb, id: string, number: number, title: string): void {
  handle.raw
    .prepare(
      "INSERT INTO pull_requests (id, user_id, repo_id, number, title, state, confirmed, opened_at, merged_at, pr_url) " +
        "VALUES (?, ?, 'r-1', ?, ?, 'merged', 1, '2026-12-07T00:00:00Z', '2026-12-08T10:00:00Z', ?)",
    )
    .run(id, A.id, number, title, `https://github.com/acme/rocket/pull/${number}`);
}

test("AUD-08: two different issue numbers are two contributions, not a repeat", async () => {
  const handle = fresh();
  merge(handle, "pr-1", 21, "Fix issue #120");
  merge(handle, "pr-2", 22, "Fix issue #123");

  assert.notEqual(
    normaliseTitle("Fix issue #120"),
    normaliseTitle("Fix issue #123"),
    "the normaliser still folds two different issues into one",
  );

  const week = isoWeek("2026-12-08T12:00:00.000Z");
  const score = await memberScore(handle.db, { spaceId: "sp-1", userId: A.id, week });
  assert.equal(score.merged, 2, "the second issue was folded into the first");
  assert.equal(score.folded, 0, "a distinct contribution was counted as a repeat");
  assert.equal(score.score, 6, "two merged contributions are not worth 3 each");
  handle.close();
});

test("AUD-08: a version bump is still one change", async () => {
  // The rule the fold exists for, so the fix cannot be "stop folding".
  assert.equal(
    normaliseTitle("bump lodash 4.17.20 to 4.17.21"),
    normaliseTitle("bump lodash 4.17.19 to 4.17.20"),
    "a version bump is no longer folded",
  );
  assert.equal(normaliseTitle("Fix the parser"), "fix the parser");

  const handle = fresh();
  merge(handle, "pr-1", 31, "bump lodash 4.17.20 to 4.17.21");
  merge(handle, "pr-2", 32, "bump lodash 4.17.19 to 4.17.20");
  const score = await memberScore(handle.db, { spaceId: "sp-1", userId: A.id, week: isoWeek("2026-12-08T12:00:00.000Z") });
  assert.equal(score.merged, 1, "a version bump counted twice");
  assert.equal(score.folded, 1);
  handle.close();
});

test("AUD-08: the #number keeps its place when the title also carries a version", async () => {
  assert.equal(normaliseTitle("Fix #120 in v2.1.0"), "fix in #120");
  assert.notEqual(normaliseTitle("Fix #120 in v2.1.0"), normaliseTitle("Fix #123 in v2.1.0"));
  // And a title that is nothing but a reference still folds to something usable.
  assert.equal(normaliseTitle("#120"), "#120");
});

test("AUD-08: the activity page's fold separates two issues too", () => {
  const rows = [1, 2].map((index) => ({
    user_id: A.id,
    login: A.login,
    id: `pr-${index}`,
    number: index,
    title: `Fix issue #12${index}`,
    state: "open",
    pr_url: `https://github.com/acme/rocket/pull/${index}`,
    repo_full_name: "acme/rocket",
    updated_at: "2026-12-08T10:00:00Z",
    merged_at: null,
    own_repo: 0,
  }));
  assert.equal(foldNearIdentical(rows).length, 2, "the activity page folded two different issues together");
});
