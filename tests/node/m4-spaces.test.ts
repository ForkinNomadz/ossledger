import { test } from "node:test";
import assert from "node:assert/strict";
import worker from "../../src/index.ts";
import { sqliteDb, seedMember, type SqliteDb } from "./sqlite-d1.ts";
import { m3Env, sessionCookie, storeToken } from "./m3-helpers.ts";
import { isoWeek, memberScore, normaliseTitle, snapshotLeaderboards, foldNearIdentical } from "../../src/spaces.ts";

/**
 * M4: pods, sharing and the leaderboard.
 *
 * A4 - an outsider gets 404 from every pod route, never a 403 that would confirm the pod exists.
 * A5 - a member who stops sharing disappears from the ranking, and from activity and metrics.
 * Plus the phase's other two: the ISO week boundary (23:59:59 Sunday vs 00:00:00 Monday), and a
 * self-merged pull request in the author's own repo scoring zero.
 */

const A = { id: "u-a", githubId: "1001", login: "alpha" };
const B = { id: "u-b", githubId: "2002", login: "beta" };
const C = { id: "u-c", githubId: "3003", login: "gamma" };

function fresh(): SqliteDb {
  const handle = sqliteDb();
  seedMember(handle, A);
  seedMember(handle, B);
  seedMember(handle, C);
  return handle;
}

async function call(
  handle: SqliteDb,
  userId: string,
  path: string,
  init: RequestInit = {},
): Promise<{ status: number; body: any }> {
  const cookie = await sessionCookie(handle, userId);
  const response = await worker.fetch(
    new Request(`https://ossledger.test${path}`, {
      ...init,
      headers: {
        "content-type": "application/json",
        cookie,
        origin: "https://ossledger.test",
        ...(init.headers ?? {}),
      },
    }),
    m3Env(handle),
  );
  const text = await response.text();
  return { status: response.status, body: text === "" ? null : JSON.parse(text) };
}

/**
 * A repo row and a merged pull request for a member. `ownRepo` makes the repo's owner the
 * member themselves, which is the case that must score zero.
 */
function addMergedPr(
  handle: SqliteDb,
  input: {
    id: string;
    userId: string;
    login: string;
    repo: string;
    repoOwner: string;
    number: number;
    title: string;
    mergedAt: string;
    firstTime?: boolean;
    state?: "merged" | "open" | "closed";
  },
): void {
  const repoId = `repo-${input.repo.replace("/", "-")}`;
  handle.raw
    .prepare("INSERT OR IGNORE INTO repos (id, owner, name) VALUES (?, ?, ?)")
    .run(repoId, input.repoOwner, input.repo.split("/")[1] ?? input.repo);
  handle.raw
    .prepare(
      "INSERT INTO pull_requests (id, user_id, repo_id, number, title, state, confirmed, reached_review, " +
        "opened_at, merged_at, pr_url, final_synced_at, self_merged_own_repo) " +
        "VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?)",
    )
    .run(
      input.id,
      input.userId,
      repoId,
      input.number,
      input.title,
      input.state ?? "merged",
      input.firstTime === true ? 1 : 0,
      "2026-11-30T00:00:00Z",
      (input.state ?? "merged") === "merged" ? input.mergedAt : null,
      `https://github.com/${input.repo}/pull/${input.number}`,
      "2026-12-02T00:00:00Z",
      input.repoOwner.toLowerCase() === input.login.toLowerCase() ? 1 : 0,
    );
}

/**
 * A pod, and - because sharing is opt-in - the owner choosing to share with it. The choice is
 * made through the API the interface uses, so a test that wants the pod's pages populated has
 * to do what a member does: opt in.
 */
async function makePod(
  handle: SqliteDb,
  ownerId: string,
  name: string,
  options: { share?: boolean } = {},
): Promise<{ id: string; code: string }> {
  const created = await call(handle, ownerId, "/api/v1/spaces", { method: "POST", body: JSON.stringify({ name }) });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const id = created.body.id as string;

  // Creating a pod is not consent: the creator starts unshared, exactly like a joiner.
  const podRow = handle.raw.prepare("SELECT share_activity FROM sharing_prefs WHERE space_id = ? AND user_id = ?").get(id, ownerId) as
    | { share_activity: number }
    | undefined;
  assert.equal(Number(podRow?.share_activity ?? -1), 0, "creating a pod shared the creator's work");

  if (options.share !== false) {
    const shared = await call(handle, ownerId, `/api/v1/spaces/${id}/sharing`, {
      method: "PUT",
      body: JSON.stringify({ share: true }),
    });
    assert.equal(shared.status, 200, JSON.stringify(shared.body));
  }

  return { id, code: created.body.invite_code };
}

test("A4: an outsider gets 404 from every pod route, never 403", async () => {
  const handle = fresh();
  const pod = await makePod(handle, A.id, "Example pod");
  addMergedPr(handle, { id: "pr-a1", userId: A.id, login: A.login, repo: "acme/rocket", repoOwner: "acme", number: 1, title: "Fix the parser", mergedAt: "2026-12-08T10:00:00Z" });

  for (const [method, path, body] of [
    ["GET", `/api/v1/spaces/${pod.id}/members`],
    ["GET", `/api/v1/spaces/${pod.id}/activity`],
    ["GET", `/api/v1/spaces/${pod.id}/metrics`],
    ["GET", `/api/v1/spaces/${pod.id}/leaderboard`],
    ["POST", `/api/v1/spaces/${pod.id}/invite/rotate`],
    ["PUT", `/api/v1/spaces/${pod.id}/sharing`, { share: true }],
    ["DELETE", `/api/v1/spaces/${pod.id}/members/${A.id}`],
    ["DELETE", `/api/v1/spaces/${pod.id}`],
  ] as [string, string, unknown?][]) {
    const result = await call(handle, B.id, path, {
      method,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    assert.equal(result.status, 404, `${method} ${path} answered ${result.status} to an outsider`);
    assert.deepEqual(result.body, { error: "not_found" }, `${method} ${path} leaked a different error`);
  }

  // And nothing of A's was touched by the attempts.
  const members = handle.raw.prepare("SELECT COUNT(*) AS n FROM space_members WHERE space_id = ?").get(pod.id) as {
    n: number;
  };
  assert.equal(Number(members.n), 1);
  const podRow = handle.raw.prepare("SELECT invite_code FROM spaces WHERE id = ?").get(pod.id) as { invite_code: string };
  assert.equal(podRow.invite_code, pod.code, "an outsider rotated the invite code");
  handle.close();
});

test("A5: a member who stops sharing disappears from the ranking, the activity and the metrics", async () => {
  const handle = fresh();
  const pod = await makePod(handle, A.id, "Example pod");
  // B joins and chooses to share, which is what the interface asks at the join.
  const joined = await call(handle, B.id, "/api/v1/spaces/join", {
    method: "POST",
    body: JSON.stringify({ code: pod.code, share: true }),
  });
  assert.equal(joined.body.share, true);

  addMergedPr(handle, { id: "pr-a1", userId: A.id, login: A.login, repo: "acme/rocket", repoOwner: "acme", number: 1, title: "Fix the parser", mergedAt: "2026-12-08T10:00:00Z", firstTime: true });
  addMergedPr(handle, { id: "pr-b1", userId: B.id, login: B.login, repo: "acme/slowcoach", repoOwner: "acme", number: 2, title: "Speed up the coach", mergedAt: "2026-12-08T11:00:00Z" });
  addMergedPr(handle, { id: "pr-b2", userId: B.id, login: B.login, repo: "acme/slowcoach", repoOwner: "acme", number: 3, title: "Add a cache", mergedAt: "2026-12-09T09:00:00Z", state: "open" });
  addMergedPr(handle, { id: "pr-a2", userId: A.id, login: A.login, repo: "acme/rocket", repoOwner: "acme", number: 4, title: "Still working", mergedAt: "2026-12-09T09:00:00Z", state: "open" });

  const before = await call(handle, A.id, `/api/v1/spaces/${pod.id}/leaderboard`);
  assert.equal(before.status, 200, JSON.stringify(before.body));
  assert.deepEqual(
    before.body.rows.map((row: { login: string }) => row.login),
    [A.login, B.login],
    "both members should be ranked while both share",
  );

  // B opts out.
  const off = await call(handle, B.id, `/api/v1/spaces/${pod.id}/sharing`, {
    method: "PUT",
    body: JSON.stringify({ share: false }),
  });
  assert.equal(off.status, 200);
  assert.equal(off.body.share, false);

  const after = await call(handle, A.id, `/api/v1/spaces/${pod.id}/leaderboard`);
  assert.deepEqual(after.body.rows.map((row: { login: string }) => row.login), [A.login], "B is still ranked");
  // And B is named nowhere at all: not under a list of who is not sharing, not in a count of
  // them (AUD-01). A list of the people who opted out is still a list of people.
  assert.equal("not_sharing" in after.body, false, "the leaderboard still carries a not_sharing list");
  assert.equal(
    JSON.stringify(after.body).includes(B.login),
    false,
    "the opted-out member's login is still in the leaderboard payload",
  );

  const activity = await call(handle, A.id, `/api/v1/spaces/${pod.id}/activity`);
  assert.deepEqual(
    activity.body.members.map((row: { login: string }) => row.login),
    [A.login],
    "B's pull requests are still on the pod's activity page",
  );

  const metrics = await call(handle, A.id, `/api/v1/spaces/${pod.id}/metrics`);
  assert.deepEqual(
    metrics.body.members.map((row: { login: string }) => row.login),
    [A.login],
    "B appears in the pod's figures",
  );
  assert.equal(metrics.body.totals.total, 2, "an opted-out member's work is in the pod's totals");
  assert.equal(metrics.body.totals.open, 1);

  // And B is still listed in the members table, with "not sharing", which is where the choice
  // is visible.
  const members = await call(handle, A.id, `/api/v1/spaces/${pod.id}/members`);
  const bRow = members.body.members.find((row: { login: string }) => row.login === B.login);
  assert.equal(bRow.sharing, false);
  handle.close();
});

test("the week boundary: a merge at Sunday 23:59:59 and one at Monday 00:00:00 are different weeks", () => {
  // 2026-12-13 is a Sunday; the Monday after it is 2026-12-14.
  const sunday = isoWeek("2026-12-13T23:59:59.000Z");
  const monday = isoWeek("2026-12-14T00:00:00.000Z");

  assert.notEqual(sunday.key, monday.key, "the two merges landed in the same week");
  assert.equal(sunday.key, "2026-W50");
  assert.equal(monday.key, "2026-W51");
  assert.equal(sunday.start, "2026-12-07T00:00:00.000Z", "the week does not start on Monday 00:00 UTC");
  assert.equal(sunday.end, monday.start, "the weeks do not meet exactly");

  // A merge exactly on the boundary belongs to the new week: the window is half-open.
  assert.equal(isoWeek("2026-12-07T00:00:00.000Z").key, "2026-W50");
  assert.equal(isoWeek("2026-12-07T00:00:00.000Z").start, "2026-12-07T00:00:00.000Z");
});

test("the week boundary as the score sees it: the Sunday merge scores in the Sunday week, not the Monday one", async () => {
  const handle = fresh();
  const pod = await makePod(handle, A.id, "Example pod");
  addMergedPr(handle, { id: "pr-sun", userId: A.id, login: A.login, repo: "acme/rocket", repoOwner: "acme", number: 1, title: "Sunday merge", mergedAt: "2026-12-13T23:59:59.000Z" });
  addMergedPr(handle, { id: "pr-mon", userId: A.id, login: A.login, repo: "acme/rocket", repoOwner: "acme", number: 2, title: "Monday merge", mergedAt: "2026-12-14T00:00:00.000Z" });

  const sunday = await memberScore(handle.db, { spaceId: pod.id, userId: A.id, week: isoWeek("2026-12-13T12:00:00.000Z") });
  const monday = await memberScore(handle.db, { spaceId: pod.id, userId: A.id, week: isoWeek("2026-12-14T12:00:00.000Z") });

  assert.equal(sunday.merged, 1, "the Sunday merge is not in its own week");
  assert.equal(monday.merged, 1, "the Monday merge is not in its own week");
  assert.equal(sunday.score, 3);
  assert.equal(monday.score, 3);
  handle.close();
});

test("a self-merged pull request in the author's own repo scores zero, and is shown beside the score", async () => {
  const handle = fresh();
  const pod = await makePod(handle, A.id, "Example pod");

  // Seeded at this moment, because the leaderboard route below scores *this* week: a merge dated
  // in a fixed past week would leave the board empty on any other week, and this check failed that
  // way the day after the fixture's own date. (2026-12-14; the tree had not changed.)
  const mergedAt = new Date().toISOString();
  addMergedPr(handle, { id: "pr-own", userId: A.id, login: A.login, repo: `${A.login}/dotfiles`, repoOwner: A.login, number: 1, title: "My own thing", mergedAt });
  addMergedPr(handle, { id: "pr-other", userId: A.id, login: A.login, repo: "acme/rocket", repoOwner: "acme", number: 2, title: "Their thing", mergedAt });

  const breakdown = await memberScore(handle.db, { spaceId: pod.id, userId: A.id, week: isoWeek(mergedAt) });
  assert.equal(breakdown.merged, 1, "the own-repo merge was scored");
  assert.equal(breakdown.own_repo_excluded, 1, "the own-repo merge is not reported");
  assert.equal(breakdown.score, 3, "the score counts the own-repo merge");

  const board = await call(handle, A.id, `/api/v1/spaces/${pod.id}/leaderboard`);
  const row = board.body.rows[0];
  assert.equal(row.own_repo, 1);
  assert.match(row.own_repo_display, /not scored/);
  handle.close();
});

test("a run of near-identical pull requests counts once", async () => {
  const handle = fresh();
  const pod = await makePod(handle, A.id, "Example pod");

  for (const [index, title] of [
    "Bump lodash from 4.17.19 to 4.17.20",
    "Bump lodash from 4.17.20 to 4.17.21",
    "Bump lodash from 4.17.21 to 4.17.22",
  ].entries()) {
    addMergedPr(handle, {
      id: `pr-bump-${index}`,
      userId: A.id,
      login: A.login,
      repo: "acme/rocket",
      repoOwner: "acme",
      number: 10 + index,
      title,
      mergedAt: "2026-12-08T10:00:00Z",
    });
  }

  assert.equal(normaliseTitle("Bump lodash from 4.17.19 to 4.17.20"), "bump lodash from to");
  const breakdown = await memberScore(handle.db, { spaceId: pod.id, userId: A.id, week: isoWeek("2026-12-08T12:00:00.000Z") });
  assert.equal(breakdown.merged, 1, "a run of identical changes scored more than once");
  assert.equal(breakdown.folded, 2, "the folded repeats are not reported");
  assert.equal(breakdown.score, 3);
  handle.close();
});

test("first-time passes add to the score, and only when the review history says so", async () => {
  const handle = fresh();
  const pod = await makePod(handle, A.id, "Example pod");
  addMergedPr(handle, { id: "pr-ft", userId: A.id, login: A.login, repo: "acme/rocket", repoOwner: "acme", number: 1, title: "Clean pass", mergedAt: "2026-12-08T10:00:00Z", firstTime: true });
  addMergedPr(handle, { id: "pr-rr", userId: A.id, login: A.login, repo: "acme/rocket", repoOwner: "acme", number: 2, title: "Two rounds", mergedAt: "2026-12-08T11:00:00Z", firstTime: true });
  // The second one went through a round, so it is not a first-time pass however it was flagged.
  handle.raw
    .prepare("INSERT INTO review_rounds (pr_id, round_no, requested_at) VALUES ('pr-rr', 1, '2026-12-08T10:30:00Z')")
    .run();

  const breakdown = await memberScore(handle.db, { spaceId: pod.id, userId: A.id, week: isoWeek("2026-12-08T12:00:00.000Z") });
  assert.equal(breakdown.merged, 2);
  assert.equal(breakdown.first_time, 1, "a pull request with a review round counted as a first-time pass");
  assert.equal(breakdown.score, 2 * 3 + 1 * 2);
  handle.close();
});

test("sharing is opt-in: a member who has not chosen appears in the member list and nowhere else", async () => {
  const handle = fresh();
  const pod = await makePod(handle, A.id, "Example pod", { share: false });

  // A joins their own pod without sharing, and has a merged pull request in it.
  addMergedPr(handle, { id: "pr-a1", userId: A.id, login: A.login, repo: "acme/rocket", repoOwner: "acme", number: 1, title: "Fix", mergedAt: "2026-12-08T10:00:00Z" });
  addMergedPr(handle, { id: "pr-a2", userId: A.id, login: A.login, repo: "acme/rocket", repoOwner: "acme", number: 2, title: "Open one", mergedAt: "2026-12-09T10:00:00Z", state: "open" });

  // B joins with no answer at all in the body: that is "no".
  const joined = await call(handle, B.id, "/api/v1/spaces/join", { method: "POST", body: JSON.stringify({ code: pod.code }) });
  assert.equal(joined.status, 200);
  assert.equal(joined.body.share, false, "joining without an answer shared the member's work");

  const members = await call(handle, A.id, `/api/v1/spaces/${pod.id}/members`);
  assert.deepEqual(
    members.body.members.map((row: { sharing: boolean }) => row.sharing),
    [false, false],
    "a member who has not chosen is listed as sharing",
  );

  // And nowhere else, even though both members have work.
  const board = await call(handle, A.id, `/api/v1/spaces/${pod.id}/leaderboard`);
  assert.deepEqual(board.body.rows, [], "an unshared member appeared in the ranking");
  assert.equal("not_sharing" in board.body, false, "the leaderboard carries a list of who is not sharing");
  assert.equal(
    JSON.stringify(board.body).includes(A.login) || JSON.stringify(board.body).includes(B.login),
    false,
    "an unshared member is named in the leaderboard payload",
  );

  const activity = await call(handle, A.id, `/api/v1/spaces/${pod.id}/activity`);
  assert.deepEqual(activity.body.members, [], "an unshared member's pull requests are on the activity page");
  assert.equal(activity.body.nobody_sharing, true, "the page cannot tell that nobody is sharing");

  const metrics = await call(handle, A.id, `/api/v1/spaces/${pod.id}/metrics`);
  assert.deepEqual(metrics.body.members, [], "an unshared member is in the pod's figures");
  assert.equal(metrics.body.totals.total, 0);

  // Turning it on is one request, and then the member appears.
  const on = await call(handle, B.id, `/api/v1/spaces/${pod.id}/sharing`, {
    method: "PUT",
    body: JSON.stringify({ share: true }),
  });
  assert.equal(on.status, 200);
  const after = await call(handle, A.id, `/api/v1/spaces/${pod.id}/members`);
  assert.deepEqual(
    after.body.members.map((row: { sharing: boolean }) => row.sharing),
    [false, true],
  );
  handle.close();
});

test("the invite flow works end to end: create, read the code, join, rotate, old code dead", async () => {
  const handle = fresh();
  const pod = await makePod(handle, A.id, "Example pod");
  assert.match(pod.code, /^[A-Z0-9]{10}$/, "the invite code is not a readable ten characters");

  const joined = await call(handle, B.id, "/api/v1/spaces/join", { method: "POST", body: JSON.stringify({ code: pod.code }) });
  assert.equal(joined.status, 200, JSON.stringify(joined.body));
  assert.equal(joined.body.joined, true);

  const members = await call(handle, A.id, `/api/v1/spaces/${pod.id}/members`);
  assert.deepEqual(members.body.members.map((row: { login: string }) => row.login).sort(), [A.login, B.login].sort());

  // Joining twice is not an error and does not duplicate the member.
  const again = await call(handle, B.id, "/api/v1/spaces/join", { method: "POST", body: JSON.stringify({ code: pod.code }) });
  assert.equal(again.status, 200);
  assert.equal(again.body.joined, false);

  // Rotate: the new code works, the old one does not.
  const rotated = await call(handle, A.id, `/api/v1/spaces/${pod.id}/invite/rotate`, { method: "POST" });
  assert.equal(rotated.status, 200);
  assert.notEqual(rotated.body.invite_code, pod.code);

  const oldCode = await call(handle, C.id, "/api/v1/spaces/join", { method: "POST", body: JSON.stringify({ code: pod.code }) });
  assert.equal(oldCode.status, 404, "the old invite code still worked");
  const newCode = await call(handle, C.id, "/api/v1/spaces/join", {
    method: "POST",
    body: JSON.stringify({ code: rotated.body.invite_code }),
  });
  assert.equal(newCode.status, 200);
  handle.close();
});

test("a wrong invite code is rate-limited at five an hour, and the answer stops depending on the code", async () => {
  const handle = fresh();
  const pod = await makePod(handle, A.id, "Example pod");

  for (let attempt = 1; attempt <= 5; attempt += 1) {
    const result = await call(handle, B.id, "/api/v1/spaces/join", {
      method: "POST",
      body: JSON.stringify({ code: `WRONG${attempt}XX` }),
    });
    assert.equal(result.status, 404, `attempt ${attempt} answered ${result.status}`);
  }

  const sixth = await call(handle, B.id, "/api/v1/spaces/join", { method: "POST", body: JSON.stringify({ code: pod.code }) });
  assert.equal(sixth.status, 429, `the sixth attempt answered ${sixth.status}`);
  assert.equal(sixth.body.error, "too_many_attempts");

  // Another member has their own allowance: the limit is per member, not global.
  const other = await call(handle, C.id, "/api/v1/spaces/join", { method: "POST", body: JSON.stringify({ code: pod.code }) });
  assert.equal(other.status, 200, "one member's attempts used up another's allowance");
  handle.close();
});

test("a member may leave; an owner may not (they delete the pod instead)", async () => {
  const handle = fresh();
  const pod = await makePod(handle, A.id, "Example pod");
  await call(handle, B.id, "/api/v1/spaces/join", { method: "POST", body: JSON.stringify({ code: pod.code }) });

  const leaves = await call(handle, B.id, `/api/v1/spaces/${pod.id}/members/${B.id}`, { method: "DELETE" });
  assert.equal(leaves.status, 200);

  const after = await call(handle, A.id, `/api/v1/spaces/${pod.id}/members`);
  assert.deepEqual(after.body.members.map((row: { login: string }) => row.login), [A.login]);

  const ownerLeaves = await call(handle, A.id, `/api/v1/spaces/${pod.id}/members/${A.id}`, { method: "DELETE" });
  assert.equal(ownerLeaves.status, 409, "the owner left a pod nobody could administer");
  assert.equal(ownerLeaves.body.error, "owner_cannot_leave");

  // The owner's removal of someone else works, and only the owner can do it.
  await call(handle, B.id, "/api/v1/spaces/join", { method: "POST", body: JSON.stringify({ code: pod.code }) });
  const notOwner = await call(handle, B.id, `/api/v1/spaces/${pod.id}/members/${A.id}`, { method: "DELETE" });
  assert.equal(notOwner.status, 403, "a member removed the pod owner");
  const removed = await call(handle, A.id, `/api/v1/spaces/${pod.id}/members/${B.id}`, { method: "DELETE" });
  assert.equal(removed.status, 200);
  handle.close();
});

test("only the owner sees the invite code, and only the owner may delete the pod", async () => {
  const handle = fresh();
  const pod = await makePod(handle, A.id, "Example pod");
  await call(handle, B.id, "/api/v1/spaces/join", { method: "POST", body: JSON.stringify({ code: pod.code }) });

  const ownerView = await call(handle, A.id, `/api/v1/spaces/${pod.id}/members`);
  assert.equal(ownerView.body.invite_code, pod.code);
  const memberView = await call(handle, B.id, `/api/v1/spaces/${pod.id}/members`);
  assert.equal(memberView.body.invite_code, null, "a member was shown the invite code");

  const memberDelete = await call(handle, B.id, `/api/v1/spaces/${pod.id}`, { method: "DELETE" });
  assert.equal(memberDelete.status, 403);
  const ownerDelete = await call(handle, A.id, `/api/v1/spaces/${pod.id}`, { method: "DELETE" });
  assert.equal(ownerDelete.status, 204);

  const gone = handle.raw.prepare("SELECT COUNT(*) AS n FROM spaces WHERE id = ?").get(pod.id) as { n: number };
  assert.equal(Number(gone.n), 0);
  const members = handle.raw.prepare("SELECT COUNT(*) AS n FROM space_members WHERE space_id = ?").get(pod.id) as {
    n: number;
  };
  assert.equal(Number(members.n), 0, "the pod's members outlived the pod");
  handle.close();
});

test("the nightly snapshot freezes last week and never rewrites it", async () => {
  const handle = fresh();
  const pod = await makePod(handle, A.id, "Example pod");
  addMergedPr(handle, { id: "pr-a1", userId: A.id, login: A.login, repo: "acme/rocket", repoOwner: "acme", number: 1, title: "Fix", mergedAt: "2026-12-08T10:00:00Z" });

  // A run inside the same week writes this week's row, unfrozen.
  const first = await snapshotLeaderboards(handle.db, "2026-12-08T02:00:00.000Z");
  assert.equal(first.spaces, 1);
  assert.equal(first.rows, 1, "the member who shares was not snapshotted");
  const row = handle.raw
    .prepare("SELECT week, score, frozen FROM leaderboard_snapshots WHERE space_id = ?")
    .get(pod.id) as { week: string; score: number; frozen: number };
  assert.equal(row.week, "2026-W50");
  assert.equal(Number(row.frozen), 0);

  // A run in the next week freezes it...
  const second = await snapshotLeaderboards(handle.db, "2026-12-15T02:00:00.000Z");
  assert.ok(second.frozen >= 1, "no past week was frozen");
  const frozenRow = handle.raw
    .prepare("SELECT score, frozen FROM leaderboard_snapshots WHERE space_id = ? AND week = '2026-W50'")
    .get(pod.id) as { score: number; frozen: number };
  assert.equal(Number(frozenRow.frozen), 1);
  assert.equal(Number(frozenRow.score), 3);

  // ...and never rewrites it. The test has to aim a run AT the frozen week, which is what a
  // late or repeated nightly job does (a clock that stepped back, a retried trigger): the
  // snapshot for W50 must not move even though the data underneath has changed since.
  await handle.db
    .prepare("INSERT INTO pull_requests (id, user_id, repo_id, number, title, state, confirmed, opened_at, merged_at, pr_url) " +
      "SELECT 'pr-late', user_id, repo_id, 99, 'A late merge', 'merged', 1, opened_at, '2026-12-08T20:00:00.000Z', pr_url " +
      "FROM pull_requests WHERE id = 'pr-a1'")
    .run();
  // The same week, run again: without the freeze guard this would write 6 instead of 3.
  await snapshotLeaderboards(handle.db, "2026-12-09T02:00:00.000Z");
  const stillFrozen = handle.raw
    .prepare("SELECT score, frozen FROM leaderboard_snapshots WHERE space_id = ? AND week = '2026-W50'")
    .get(pod.id) as { score: number; frozen: number };
  assert.equal(Number(stillFrozen.frozen), 1, "the frozen week was unfrozen by a later run");
  assert.equal(Number(stillFrozen.score), 3, "a frozen week was rewritten");
  handle.close();
});

test("a finished week reads from the snapshot, and an unknown week is a 404", async () => {
  const handle = fresh();
  const pod = await makePod(handle, A.id, "Example pod");
  addMergedPr(handle, { id: "pr-a1", userId: A.id, login: A.login, repo: "acme/rocket", repoOwner: "acme", number: 1, title: "Fix", mergedAt: "2026-12-08T10:00:00Z" });
  await snapshotLeaderboards(handle.db, "2026-12-08T02:00:00.000Z");

  const past = await call(handle, A.id, `/api/v1/spaces/${pod.id}/leaderboard?week=2026-W50`);
  assert.equal(past.status, 200, JSON.stringify(past.body));
  assert.equal(past.body.week, "2026-W50");
  assert.equal(past.body.rows[0].score, 3);

  const missing = await call(handle, A.id, `/api/v1/spaces/${pod.id}/leaderboard?week=2019-W01`);
  assert.equal(missing.status, 404);
  handle.close();
});

test("the pod's activity folds near-identical pull requests and names who they belong to", async () => {
  const handle = fresh();
  const pod = await makePod(handle, A.id, "Example pod");
  for (const [index, title] of [
    "Bump lodash from 4.17.19 to 4.17.20",
    "Bump lodash from 4.17.20 to 4.17.21",
  ].entries()) {
    addMergedPr(handle, {
      id: `pr-open-${index}`,
      userId: A.id,
      login: A.login,
      repo: "acme/rocket",
      repoOwner: "acme",
      number: 20 + index,
      title,
      mergedAt: "2026-12-08T10:00:00Z",
      state: "open",
    });
  }

  const activity = await call(handle, A.id, `/api/v1/spaces/${pod.id}/activity`);
  assert.equal(activity.status, 200, JSON.stringify(activity.body));
  assert.equal(activity.body.open_total, 2);
  const member = activity.body.members[0];
  assert.equal(member.login, A.login);
  assert.equal(member.shown.length, 1, "the two identical changes were not folded");
  assert.equal(member.shown[0].folded, 1);
  assert.match(member.shown[0].folded_display, /and 1 more like this/);
  handle.close();
});

test("foldNearIdentical groups by repo and normalised title", () => {
  const rows = [
    { repo_full_name: "a/b", title: "Bump x 1.0 to 1.1" },
    { repo_full_name: "a/b", title: "Bump x 1.1 to 1.2" },
    { repo_full_name: "a/c", title: "Bump x 1.1 to 1.2" },
    { repo_full_name: "a/b", title: "Something else" },
  ] as never[];
  const groups = foldNearIdentical(rows);
  assert.deepEqual(groups.map((group) => group.length), [2, 1, 1]);
});

test("a pod's balances are not reachable without a membership, and the route exists for M9", async () => {
  // M9's route is here now; what it must not do is answer for somebody outside the pod.
  const handle = fresh();
  const pod = await makePod(handle, A.id, "Example pod");
  const outsider = await call(handle, B.id, `/api/v1/spaces/${pod.id}/balances`);
  assert.equal(outsider.status, 404, `an outsider read the balances: ${outsider.status}`);
  const member = await call(handle, A.id, `/api/v1/spaces/${pod.id}/balances`);
  assert.equal(member.status, 200);
  handle.close();
});

test("a token may read a pod the member is in, and a read token cannot manage it", async () => {
  const handle = fresh();
  const pod = await makePod(handle, A.id, "Example pod");
  await storeToken(handle, m3Env(handle), A.id, "gho_alpha");

  const created = await call(handle, A.id, "/api/v1/settings/tokens", {
    method: "POST",
    body: JSON.stringify({ name: "read", permission: "read" }),
  });
  const token = created.body.token as string;

  const read = await worker.fetch(
    new Request(`https://ossledger.test/api/v1/spaces/${pod.id}/leaderboard`, { headers: { authorization: `Bearer ${token}` } }),
    m3Env(handle),
  );
  assert.equal(read.status, 200, "a read token could not read the pod's leaderboard");

  const write = await worker.fetch(
    new Request(`https://ossledger.test/api/v1/spaces/${pod.id}/sharing`, {
      method: "PUT",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ share: false }),
    }),
    m3Env(handle),
  );
  assert.equal(write.status, 403, "a read token changed a sharing choice");
  handle.close();
});
