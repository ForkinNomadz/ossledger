import { seedRocketRepo } from "./pod-seed.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import worker from "../../src/index.ts";
import { sqliteDb, seedMember, type SqliteDb } from "./sqlite-d1.ts";
import { m3Env, sessionCookie } from "./m3-helpers.ts";

/**
 * AUD-01, lane A's part: a member who has not chosen to share appears in no pod output.
 *
 * A5 already asserted that an opted-out member is missing from the *ranking rows*. The auditor's
 * consent probe found what that missed: the payload carried them anyway, under `not_sharing`,
 * with their login - and the rotation's members list, which is a list of people, included them
 * too. The departed case was the same defect a step further on: a member who left the pod was
 * still in its rotation output.
 *
 * So every route this lane owns is now checked the way a leak actually reads: the response body,
 * serialised, must not contain the login or the id, and must not carry a count of the members who
 * are not in it. That is a payload-shape assertion, not a field-by-field one, because a field can
 * be renamed and the leak can come back under a new name.
 */

const OWNER = { id: "u-owner", githubId: "1001", login: "owner" };
const A = { id: "u-a", githubId: "2002", login: "alpha" };
const B = { id: "u-b", githubId: "3003", login: "beta" };
const C = { id: "u-c", githubId: "4004", login: "gamma" };

function fresh(): SqliteDb {
  const handle = sqliteDb();
  for (const member of [OWNER, A, B, C]) seedMember(handle, member);
  return handle;
}

async function call(
  handle: SqliteDb,
  userId: string,
  path: string,
  init: RequestInit = {},
): Promise<{ status: number; body: any; raw: string }> {
  const cookie = await sessionCookie(handle, userId);
  const response = await worker.fetch(
    new Request(`https://ossledger.test${path}`, {
      ...init,
      headers: { "content-type": "application/json", cookie, origin: "https://ossledger.test" },
    }),
    m3Env(handle),
  );
  const raw = await response.text();
  return { status: response.status, body: raw === "" ? null : JSON.parse(raw), raw };
}

/**
 * A pod owned by OWNER with A, B and C in it, tracking `acme/rocket`, every member opted into the
 * rotation, A and C sharing and B not. Each member has a merged pull request, so a leak would have
 * something to leak.
 */
function pod(handle: SqliteDb): void {
  seedRocketRepo(handle);
  handle.raw
    .prepare("INSERT INTO spaces (id, name, owner_id, invite_code, created_at) VALUES ('sp-1', 'Pod', ?, 'C1', '2026-12-01T00:00:00Z')")
    .run(OWNER.id);
  const members: [string, string][] = [
    [OWNER.id, "2026-12-01T00:00:00Z"],
    [A.id, "2026-12-02T00:00:00Z"],
    [B.id, "2026-12-03T00:00:00Z"],
    [C.id, "2026-12-04T00:00:00Z"],
  ];
  for (const [index, [userId, at]] of members.entries()) {
    handle.raw
      .prepare("INSERT INTO space_members (space_id, user_id, role, joined_at) VALUES ('sp-1', ?, ?, ?)")
      .run(userId, userId === OWNER.id ? "owner" : "member", at);
    handle.raw
      .prepare("INSERT INTO sharing_prefs (user_id, space_id, share_activity) VALUES (?, 'sp-1', ?)")
      .run(userId, userId === B.id ? 0 : 1);
    handle.raw
      .prepare(
        "INSERT INTO rotation_members (space_id, user_id, opted_in, paused, not_now_count, window_start, turns_in_window, updated_at) " +
          "VALUES ('sp-1', ?, 1, 0, 0, NULL, 0, '2026-12-09T00:00:00Z')",
      )
      .run(userId);
    handle.raw
      .prepare("INSERT INTO pull_requests (id, user_id, repo_id, number, title, state, confirmed, opened_at, merged_at, pr_url) VALUES (?, ?, 'r-acme', ?, ?, 'merged', 1, '2026-12-07T00:00:00Z', '2026-12-08T10:00:00Z', ?)")
      .run(`pr-${userId}`, userId, index + 1, `Work by ${userId}`, `https://github.com/acme/rocket/pull/${index + 1}`);
  }
  handle.raw
    .prepare("INSERT INTO space_repos (space_id, repo_id, added_by, added_at) VALUES ('sp-1', 'r-acme', ?, '2026-12-01T00:00:00Z')")
    .run(OWNER.id);
  handle.raw
    .prepare("INSERT INTO open_issues (repo_id, number, title, labels, url, updated_at) VALUES ('r-acme', 1, 'An issue', '[]', 'u1', '2026-12-01T00:00:00Z')")
    .run();
}

/** The routes this lane owns that name members. `members` is deliberately not one of them. */
const POD_ROUTES = ["activity", "metrics", "leaderboard", "rotation"];

test("AUD-01: no pod route names a member who has not opted in to sharing", async () => {
  const handle = fresh();
  pod(handle);

  for (const route of POD_ROUTES) {
    const result = await call(handle, A.id, `/api/v1/spaces/sp-1/${route}`);
    assert.equal(result.status, 200, `${route}: ${result.raw}`);
    assert.equal(result.raw.includes(B.login), false, `${route} still names the member who does not share`);
    assert.equal(result.raw.includes(B.id), false, `${route} still carries the id of a member who does not share`);
    assert.equal(
      "not_sharing" in (result.body ?? {}),
      false,
      `${route} carries a list of the members who are not sharing`,
    );
  }

  // And the member who does share is there, so the check above is not passing because the route
  // answers nothing at all.
  const board = await call(handle, A.id, "/api/v1/spaces/sp-1/leaderboard");
  assert.deepEqual(
    board.body.rows.map((row: { login: string }) => row.login),
    [A.login, C.login, OWNER.login].sort((left, right) => {
      const scoreOf = (login: string) => Number(board.body.rows.find((row: { login: string }) => row.login === login)?.score ?? 0);
      return scoreOf(right) - scoreOf(left) || left.localeCompare(right);
    }),
    "the ranked rows are not the members who share",
  );
  handle.close();
});

test("AUD-01: the rotation lists only members who share, and offers turns only to them", async () => {
  const handle = fresh();
  pod(handle);

  const rotation = await call(handle, A.id, "/api/v1/spaces/sp-1/rotation");
  assert.equal(rotation.status, 200, rotation.raw);
  const listed = rotation.body.members.map((row: { login: string }) => row.login).sort();
  assert.deepEqual(listed, [A.login, C.login, OWNER.login].sort(), "the rotation's member list is not the sharing members");
  assert.equal(
    String(rotation.body.members_display),
    "3",
    "the rotation's member count includes a member who does not share",
  );
  handle.close();
});

test("AUD-01: a turn is never offered to a member who does not share", async () => {
  // B is the only member opted in and is not sharing. Nobody else may be offered the turn either
  // (they are paused), so the honest answer is "no member" - and B's name must not appear.
  const handle = fresh();
  pod(handle);
  handle.raw.prepare("UPDATE rotation_members SET opted_in = 0").run();
  handle.raw.prepare("UPDATE rotation_members SET opted_in = 1 WHERE user_id = ?").run(B.id);

  const offered = await call(handle, OWNER.id, "/api/v1/spaces/sp-1/rotation/next", { method: "POST", body: "{}" });
  assert.equal(offered.status, 409, offered.raw);
  assert.equal(offered.raw.includes(B.login), false, "the answer named the member who does not share");
  const turns = handle.raw.prepare("SELECT COUNT(*) AS n FROM rotation_turns").get() as { n: number };
  assert.equal(Number(turns.n), 0, "a turn was offered to a member who does not share");
  handle.close();
});

test("AUD-01: a member who left the pod appears nowhere in it afterwards", async () => {
  // The auditor's `leave` mode, lane A's part: before the fix the departed member was still in the
  // rotation's standing and could still hold a live turn. Their pull requests stay theirs; the pod
  // is what must not mention them.
  const handle = fresh();
  pod(handle);
  handle.raw
    .prepare(
      "INSERT INTO rotation_turns (id, space_id, repo_id, user_id, state, claim_id, offered_at, deadline_at) " +
        "VALUES ('rt-1', 'sp-1', 'r-acme', ?, 'offered', NULL, '2026-12-09T00:00:00Z', '2026-12-16T00:00:00Z')",
    )
    .run(C.id);

  const left = await call(handle, C.id, `/api/v1/spaces/sp-1/members/${C.id}`, { method: "DELETE" });
  assert.equal(left.status, 200, left.raw);

  for (const route of POD_ROUTES) {
    const result = await call(handle, A.id, `/api/v1/spaces/sp-1/${route}`);
    assert.equal(result.status, 200, `${route}: ${result.raw}`);
    assert.equal(result.raw.includes(C.login), false, `${route} still names the member who left`);
  }
  // The live turn went with them, so the repo is not silently blocked by somebody who is gone.
  const turns = handle.raw.prepare("SELECT COUNT(*) AS n FROM rotation_turns WHERE user_id = ?").get(C.id) as { n: number };
  assert.equal(Number(turns.n), 0, "a departed member still holds a live turn");
  // And the pod's own membership is honest about it.
  const members = await call(handle, A.id, "/api/v1/spaces/sp-1/members");
  assert.deepEqual(
    members.body.members.map((row: { login: string }) => row.login).sort(),
    [A.login, B.login, OWNER.login].sort(),
    "the member list did not lose the member who left",
  );
  handle.close();
});
