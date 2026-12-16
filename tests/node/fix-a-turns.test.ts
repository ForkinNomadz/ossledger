import { test } from "node:test";
import assert from "node:assert/strict";
import { sqliteDb, seedMember, type SqliteDb } from "./sqlite-d1.ts";
import { m3Env } from "./m3-helpers.ts";
import { completeMergedTurns, heldTurn, nextRepo, nightlyRotation, offerNextTurn, rotationAccept } from "../../src/rotation.ts";
import { advanceClaims } from "../../src/tasks.ts";

/**
 * A3: a completed turn never lapses.
 *
 * The auditor's `turn` probe: accept the offered turn (it becomes a claim), merge the pull
 * request, advance the claim, then run the lapse sweep with the deadline passed. The turn went to
 * 'lapsed' - a member's finished work recorded as a turn that expired - and while it stayed
 * 'accepted' the unique indexes kept its repo and its member from being served again.
 *
 * A turn is one of four things now: offered, accepted, lapsed, completed.
 */

const OWNER = { id: "u-owner", githubId: "1001", login: "owner" };
const A = { id: "u-a", githubId: "2002", login: "alpha" };
const B = { id: "u-b", githubId: "3003", login: "beta" };

function fixture(): { handle: SqliteDb; repoIds: string[] } {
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

  const repoIds: string[] = [];
  for (const [index, full] of ["acme/one", "acme/two"].entries()) {
    const id = `repo-${index}`;
    repoIds.push(id);
    handle.raw.prepare("INSERT INTO repos (id, owner, name, is_private) VALUES (?, ?, ?, 0)").run(id, "acme", full.split("/")[1] ?? "");
    handle.raw
      .prepare("INSERT INTO space_repos (space_id, repo_id, added_by, added_at) VALUES ('sp-1', ?, ?, '2026-12-01T00:00:00Z')")
      .run(id, OWNER.id);
    handle.raw
      .prepare("INSERT INTO open_issues (repo_id, number, title, labels, url, updated_at) VALUES (?, 1, 'An issue', '[]', ?, '2026-12-01T00:00:00Z')")
      .run(id, `https://github.com/${full}/issues/1`);
  }
  handle.raw
    .prepare(
      "INSERT INTO rotation_members (space_id, user_id, opted_in, paused, not_now_count, window_start, turns_in_window, updated_at) " +
        "VALUES ('sp-1', ?, 1, 0, 0, NULL, 0, '2026-12-01T00:00:00Z')",
    )
    .run(A.id);
  return { handle, repoIds };
}

test("A3: a turn whose claim merged is completed, and never lapses", async () => {
  const { handle } = fixture();
  const NOW = "2026-12-12T00:00:00.000Z";

  const offered = await offerNextTurn(handle.db, { spaceId: "sp-1", now: NOW });
  assert.equal(offered.ok, true, JSON.stringify(offered));
  const turnRepo = (offered as { turn: { repoId: string } }).turn.repoId;

  const accepted = await rotationAccept({ env: m3Env(handle), member: A, params: { id: "sp-1" }, now: NOW } as never);
  assert.equal(accepted.status, 201, await accepted.clone().text());

  // The pull request that closes the claim is merged, and the claim pass sees it.
  handle.raw
    .prepare(
      "INSERT INTO pull_requests (id, user_id, repo_id, number, title, state, confirmed, opened_at, merged_at, pr_url) " +
        "VALUES ('pr-1', ?, ?, 5, 'fixes #1', 'merged', 1, '2026-12-13T10:00:00.000Z', '2026-12-14T00:00:00.000Z', 'local')",
    )
    .run(A.id, turnRepo);
  await advanceClaims(handle.db, "2026-12-15T00:00:00.000Z");

  assert.equal(await completeMergedTurns(handle.db), 1, "the merged turn was not closed");
  const state = handle.raw.prepare("SELECT state FROM rotation_turns WHERE id = ?").get((offered as { turn: { id: string } }).turn.id) as {
    state: string;
  };
  assert.equal(state.state, "completed", "a completed turn is not marked completed");

  // It is free straight away: both the repo and the member stayed usable. (While the turn sat at
  // 'accepted', the unique indexes refused both.)
  assert.equal(await heldTurn(handle.db, { spaceId: "sp-1", userId: A.id }), null, "a completed turn still blocks its member");
  const next = await nextRepo(handle.db, { spaceId: "sp-1", now: "2026-12-21T00:00:00.000Z" });
  assert.notEqual(next, null, "the queue does not move while a completed turn exists");

  // The deadline passes and the night's pass runs - the rule in production. A completed turn is
  // not work that expired.
  const night = await nightlyRotation(handle.db, "2026-12-21T00:00:00.000Z");
  assert.equal(night.lapsed, 0, "a completed turn lapsed");
  const still = handle.raw.prepare("SELECT state FROM rotation_turns WHERE id = ?").get((offered as { turn: { id: string } }).turn.id) as {
    state: string;
  };
  assert.equal(still.state, "completed");
  handle.close();
});

test("A3: a merge seen by the sync cannot be lapsed before the completion pass runs", async () => {
  // Defence in depth, and the ordering the nightly actually has: the nightly pass runs before the
  // claim pass. A turn whose claim is already merged must survive that pass, and is completed by it.
  const { handle } = fixture();
  const NOW = "2026-12-12T00:00:00.000Z";
  const offered = await offerNextTurn(handle.db, { spaceId: "sp-1", now: NOW });
  assert.equal(offered.ok, true);
  const turnId = (offered as { turn: { id: string } }).turn.id;
  handle.raw.prepare("UPDATE rotation_turns SET state = 'accepted' WHERE id = ?").run(turnId);
  handle.raw
    .prepare(
      "INSERT INTO claims (id, space_id, repo_id, issue_number, user_id, state, pr_id, claimed_at, updated_at) " +
        "VALUES ('cl-1', 'sp-1', 'repo-0', 1, ?, 'merged', NULL, '2026-12-12T00:00:00.000Z', '2026-12-14T00:00:00.000Z')",
    )
    .run(A.id);
  handle.raw.prepare("UPDATE rotation_turns SET claim_id = 'cl-1' WHERE id = ?").run(turnId);

  const night = await nightlyRotation(handle.db, "2026-12-30T00:00:00.000Z");
  assert.equal(night.lapsed, 0, "a merged turn lapsed");
  assert.equal(night.completed, 1, "a merged turn was not completed by the night's pass");
  const state = handle.raw.prepare("SELECT state FROM rotation_turns WHERE id = ?").get(turnId) as { state: string };
  assert.equal(state.state, "completed");
  handle.close();
});

test("A3: an unmerged turn still lapses on its deadline", async () => {
  // The rule that must not be lost while fixing the other one.
  const { handle } = fixture();
  const offered = await offerNextTurn(handle.db, { spaceId: "sp-1", now: "2026-12-12T00:00:00.000Z" });
  assert.equal(offered.ok, true);
  const turnId = (offered as { turn: { id: string } }).turn.id;
  const night = await nightlyRotation(handle.db, "2026-12-19T00:00:00.000Z");
  assert.equal(night.lapsed, 1, "a lapsed turn was not returned to the queue");
  const state = handle.raw.prepare("SELECT state FROM rotation_turns WHERE id = ?").get(turnId) as { state: string };
  assert.equal(state.state, "lapsed");
  handle.close();
});
