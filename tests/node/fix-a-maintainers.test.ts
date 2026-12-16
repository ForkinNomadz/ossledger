import { test } from "node:test";
import assert from "node:assert/strict";
import { sqliteDb, seedMember, type SqliteDb } from "./sqlite-d1.ts";
import { ableMembers, isEligible, nextMember, repoWriters } from "../../src/rotation.ts";

/**
 * A4: rotation never offers a repo's turn to somebody with write access to it.
 *
 * D23's wording is "never the repo's own owner or maintainers". Only the owner was checked, so a
 * maintainer - who can push to the very repo the turn is for - was offered its turn like anybody
 * else. Write access is read from what the sync already recorded: the repo's owner, and any
 * login whose association on one of that repo's pull requests is OWNER, MEMBER or COLLABORATOR
 * (GitHub's own vocabulary for "has write access").
 */

const OWNER = { id: "u-owner", githubId: "1001", login: "owner" };
const A = { id: "u-a", githubId: "2002", login: "alpha" };
const B = { id: "u-b", githubId: "3003", login: "beta" };
const MAINT = { id: "u-maint", githubId: "4004", login: "maintainer-ana" };

function fixture(): SqliteDb {
  const handle = sqliteDb();
  for (const member of [OWNER, A, B, MAINT]) seedMember(handle, member);
  handle.raw.prepare("INSERT INTO repos (id, owner, name, is_private) VALUES ('r-1', 'acme', 'rocket', 0)").run();
  handle.raw
    .prepare("INSERT INTO spaces (id, name, owner_id, invite_code, created_at) VALUES ('sp-1', 'Pod', ?, 'C1', '2026-12-01T00:00:00Z')")
    .run(OWNER.id);
  const members: [string, string][] = [
    [OWNER.id, "2026-12-01T00:00:00Z"],
    [A.id, "2026-12-02T00:00:00Z"],
    [B.id, "2026-12-03T00:00:00Z"],
    [MAINT.id, "2026-12-04T00:00:00Z"],
  ];
  for (const [index, [userId, at]] of members.entries()) {
    handle.raw
      .prepare("INSERT INTO space_members (space_id, user_id, role, joined_at) VALUES ('sp-1', ?, ?, ?)")
      .run(userId, userId === OWNER.id ? "owner" : "member", at);
    handle.raw
      .prepare("INSERT INTO sharing_prefs (user_id, space_id, share_activity) VALUES (?, 'sp-1', 1)")
      .run(userId);
    handle.raw
      .prepare(
        "INSERT INTO rotation_members (space_id, user_id, opted_in, paused, not_now_count, window_start, turns_in_window, updated_at) " +
          "VALUES ('sp-1', ?, 1, 0, 0, NULL, 0, '2026-12-01T00:00:00Z')",
      )
      .run(userId);
    handle.raw
      .prepare("INSERT INTO pull_requests (id, user_id, repo_id, number, title, state, confirmed, opened_at, pr_url) VALUES (?, ?, 'r-1', ?, ?, 'open', 1, '2026-12-01T00:00:00Z', 'x')")
      .run(`pr-${userId}`, userId, index + 1, `Work by ${userId}`);
  }
  handle.raw
    .prepare("INSERT INTO space_repos (space_id, repo_id, added_by, added_at) VALUES ('sp-1', 'r-1', ?, '2026-12-01T00:00:00Z')")
    .run(OWNER.id);
  return handle;
}

/** Record that `login` reviewed this repo's pull requests, with GitHub's association wording. */
function association(handle: SqliteDb, prId: string, login: string, value: string): void {
  handle.raw
    .prepare(
      "INSERT INTO pr_events (github_event_id, pr_id, type, actor_login, actor_association, at) VALUES (?, ?, 'reviewed', ?, ?, '2026-12-05T00:00:00Z')",
    )
    .run(`ev-${prId}-${login}-${value}`, prId, login, value);
}

const NOW = "2026-12-12T00:00:00.000Z";
const INPUT = { spaceId: "sp-1", repoId: "r-1", repoOwner: "acme", now: NOW };

test("A4: a recorded maintainer of the repo is never offered its turn", async () => {
  const handle = fixture();
  // Everyone else steps out of the way, so the choice is binary: the maintainer, or nobody.
  handle.raw.prepare("UPDATE rotation_members SET opted_in = 0").run();
  handle.raw.prepare("UPDATE rotation_members SET opted_in = 1 WHERE user_id = ?").run(MAINT.id);
  association(handle, `pr-${MAINT.id}`, MAINT.login, "MEMBER");

  // Only the repo's owner and the recorded maintainer have write access; the other members'
  // pull requests carry no association at all, which is not write access.
  assert.deepEqual(
    (await repoWriters(handle.db, "r-1")).sort(),
    ["acme", MAINT.login.toLowerCase()].sort(),
    "the recorded write access is not the owner plus the maintainer",
  );
  assert.equal(await nextMember(handle.db, INPUT), null, "a maintainer was offered the turn");
  assert.equal(await ableMembers(handle.db, INPUT), 0, "the starvation count includes a maintainer");
  handle.close();
});

test("A4: a contributor with no recorded write access is still offered the turn", async () => {
  const handle = fixture();
  handle.raw.prepare("UPDATE rotation_members SET opted_in = 0").run();
  handle.raw.prepare("UPDATE rotation_members SET opted_in = 1 WHERE user_id = ?").run(A.id);
  // A review from somebody GitHub calls a CONTRIBUTOR is not write access.
  association(handle, `pr-${A.id}`, A.login, "CONTRIBUTOR");

  const chosen = await nextMember(handle.db, INPUT);
  assert.equal(chosen?.login, A.login, "a contributor was excluded from the rotation");
  handle.close();
});

test("A4: the owner is excluded with or without any recorded event (unchanged rule)", () => {
  const standing = (login: string) => ({
    user_id: `u-${login}`,
    login,
    opted_in: 1,
    paused: 0,
    not_now_count: 0,
    window_start: null,
    turns_in_window: 0,
    joined_at: "2026-12-01T00:00:00Z",
    sharing: 1,
  });

  // The repo's owner is the member whose GitHub login is the repo's owner, and they are excluded
  // even when no event has ever recorded their association.
  assert.equal(isEligible(standing("acme"), { holding: [], skipped: [], repoOwner: "acme" }), false);
  // A collaborator recorded on one pull request is excluded too, even though somebody else owns
  // the repo.
  assert.equal(
    isEligible(standing(B.login), { holding: [], skipped: [], repoOwner: "acme", writers: ["acme", B.login.toLowerCase()] }),
    false,
    "a recorded collaborator is offered the turn",
  );
  // And an ordinary member is not excluded by either rule.
  assert.equal(
    isEligible(standing(A.login), { holding: [], skipped: [], repoOwner: "acme", writers: ["acme"] }),
    true,
    "an ordinary member was excluded from the rotation",
  );
});
