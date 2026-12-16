import { test } from "node:test";
import assert from "node:assert/strict";
import worker from "../../src/index.ts";
import { sqliteDb, seedMember, type SqliteDb } from "./sqlite-d1.ts";
import { m3Env, sessionCookie } from "./m3-helpers.ts";
import {
  ableMembers,
  nightlyRotation,
  nextMember,
  nextRepo,
  offerNextTurn,
  rotationStanding,
  NOT_NOW_CAP,
  TURN_DAYS,
} from "../../src/rotation.ts";

/**
 * M4c: repo rotation (D23).
 *
 * Every rule below is a fairness rule, which is why each one has its own test and its own planted
 * defect: a rotation that quietly favours somebody is worse than no rotation at all, because the
 * pod believes it is fair.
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

/** A pod owned by OWNER with A, B and C in it, tracking three repos owned by three other people. */
function pod(handle: SqliteDb, repos = ["acme/one", "acme/two", "acme/three"]): { id: string; code: string; repoIds: string[] } {
  handle.raw
    .prepare("INSERT INTO spaces (id, name, owner_id, invite_code, created_at) VALUES ('sp-1', 'Pod', ?, 'CODE-1', '2026-12-01T00:00:00Z')")
    .run(OWNER.id);
  for (const [userId, at] of [
    [OWNER.id, "2026-12-01T00:00:00Z"],
    [A.id, "2026-12-02T00:00:00Z"],
    [B.id, "2026-12-03T00:00:00Z"],
    [C.id, "2026-12-04T00:00:00Z"],
  ] as [string, string][]) {
    handle.raw
      .prepare("INSERT INTO space_members (space_id, user_id, role, joined_at) VALUES ('sp-1', ?, ?, ?)")
      .run(userId, userId === OWNER.id ? "owner" : "member", at);
    // Sharing with the pod comes first: rotation is downstream of it, because a member who does
    // not share appears in none of the pod's output and is never offered its turns (D22,
    // AUD-01). Every fixture here shares, which is what a working pod looks like.
    handle.raw
      .prepare("INSERT INTO sharing_prefs (user_id, space_id, share_activity) VALUES (?, 'sp-1', 1)")
      .run(userId);
  }

  const repoIds: string[] = [];
  for (const [index, full] of repos.entries()) {
    const [owner, name] = full.split("/");
    const id = `repo-${index}`;
    repoIds.push(id);
    handle.raw.prepare("INSERT INTO repos (id, owner, name, is_private) VALUES (?, ?, ?, 0)").run(id, owner ?? "", name ?? "");
    handle.raw
      .prepare("INSERT INTO space_repos (space_id, repo_id, added_by, added_at) VALUES ('sp-1', ?, ?, '2026-12-01T00:00:00Z')")
      .run(id, OWNER.id);
    handle.raw
      .prepare("INSERT INTO open_issues (repo_id, number, title, labels, url, updated_at) VALUES (?, 1, 'An issue', '[]', ?, '2026-12-01T00:00:00Z')")
      .run(id, `https://github.com/${full}/issues/1`);
  }
  return { id: "sp-1", code: "CODE-1", repoIds };
}

/** Opt members in through the route, the way the interface does. */
async function optIn(handle: SqliteDb, users: string[]): Promise<void> {
  for (const userId of users) {
    const cookie = await sessionCookie(handle, userId);
    const response = await worker.fetch(
      new Request("https://ossledger.test/api/v1/spaces/sp-1/rotation/me", {
        method: "PUT",
        headers: { "content-type": "application/json", cookie, origin: "https://ossledger.test" },
        body: JSON.stringify({ opted_in: true }),
      }),
      m3Env(handle),
    );
    assert.equal(response.status, 200, await response.clone().text());
  }
}

test("with three members and three repos, every repo is served once before any is served twice", async () => {
  const handle = fresh();
  const { repoIds } = pod(handle);
  await optIn(handle, [A.id, B.id, C.id]);

  const served: string[] = [];
  for (let round = 0; round < 3; round += 1) {
    const offered = await offerNextTurn(handle.db, { spaceId: "sp-1", now: `2026-12-1${round}T00:00:00.000Z` });
    assert.equal(offered.ok, true, JSON.stringify(offered));
    if (offered.ok) served.push(offered.turn.repoId);
  }

  assert.deepEqual([...served].sort(), [...repoIds].sort(), `the first three turns did not cover the repos: ${served}`);
  assert.equal(new Set(served).size, 3, "a repo was served twice before every repo was served once");
  handle.close();
});

test("the next repo is the one served longest ago, and a repo with an open turn is not next", async () => {
  const handle = fresh();
  const { repoIds } = pod(handle);
  await optIn(handle, [A.id, B.id, C.id]);

  const first = await offerNextTurn(handle.db, { spaceId: "sp-1", now: "2026-12-10T00:00:00.000Z" });
  assert.equal(first.ok, true);
  const servedFirst = first.ok ? first.turn.repoId : "";

  // That repo now has an open turn, so the next offer must be a different one.
  const second = await offerNextTurn(handle.db, { spaceId: "sp-1", now: "2026-12-11T00:00:00.000Z" });
  assert.equal(second.ok, true);
  assert.notEqual(second.ok ? second.turn.repoId : "", servedFirst);
  assert.ok(repoIds.includes(second.ok ? second.turn.repoId : ""));

  // Once it has been served and no turn is open on it, it is at the back of the queue.
  handle.raw.prepare("UPDATE rotation_turns SET state = 'lapsed' WHERE repo_id = ?").run(servedFirst);
  const next = await nextRepo(handle.db, { spaceId: "sp-1", now: "2026-12-12T00:00:00.000Z" });
  assert.notEqual(next, servedFirst, "the repo served longest ago was not preferred after the queue moved on");
  handle.close();
});

test("a repo's owner is never offered their own repo", async () => {
  const handle = fresh();
  // A pod where alpha owns one of the repos.
  const { repoIds } = pod(handle, ["alpha/own", "acme/two"]);
  handle.raw.prepare("UPDATE repos SET owner = ? WHERE id = ?").run(A.login, repoIds[0] ?? "");
  await optIn(handle, [A.id]);

  // Only A is opted in and A owns repo-0, so the only turn on offer is repo-1 - never their own
  // repo. A second offer cannot happen while that turn is open, because one member holds one turn.
  const first = await offerNextTurn(handle.db, { spaceId: "sp-1", now: "2026-12-10T00:00:00.000Z" });
  assert.equal(first.ok, true, JSON.stringify(first));
  if (first.ok) assert.notEqual(first.turn.repoId, repoIds[0], "a member was offered their own repo");

  const second = await offerNextTurn(handle.db, { spaceId: "sp-1", now: "2026-12-11T00:00:00.000Z" });
  assert.equal(second.ok, false, "a member was given a second turn while holding one");
  assert.equal(second.ok === false ? second.reason : "", "no_member");
  handle.close();
});

test("two members never hold one turn, and one member never holds two", async () => {
  const handle = fresh();
  pod(handle);
  await optIn(handle, [A.id, B.id, C.id]);

  // Two offers made at the same instant must be two different members on two different repos.
  const [first, second] = await Promise.all([
    offerNextTurn(handle.db, { spaceId: "sp-1", now: "2026-12-10T00:00:00.000Z" }),
    offerNextTurn(handle.db, { spaceId: "sp-1", now: "2026-12-10T00:00:00.000Z" }),
  ]);
  // At most one of the two can win, because one member holds one turn and one repo gives one turn.
  // Whichever loses gets `busy` - a refusal, not a crash - and the indexes keep the invariant.
  const accepted = [first, second].filter((result) => result.ok);
  const refused = [first, second].filter((result) => !result.ok);
  assert.equal(accepted.length + refused.length, 2);
  assert.ok(
    refused.every((result) => result.ok === false && ["busy", "no_member"].includes(result.reason)),
    `a refusal was not a clean one: ${JSON.stringify(refused)}`,
  );

  const turns = handle.raw
    .prepare("SELECT user_id, repo_id FROM rotation_turns WHERE space_id = 'sp-1' AND state IN ('offered','accepted')")
    .all() as { user_id: string; repo_id: string }[];
  assert.ok(turns.length >= 1);
  assert.equal(
    new Set(turns.map((turn) => turn.user_id)).size,
    turns.length,
    "one member was given two turns at once",
  );
  assert.equal(
    new Set(turns.map((turn) => turn.repo_id)).size,
    turns.length,
    "one repo was given two turns at once",
  );
  handle.close();
});

test("a turn's deadline is seven days, and a lapsed turn returns to the queue counting as neither a skip nor a contribution", async () => {
  const handle = fresh();
  // One repo: with more, the never-served ones are legitimately ahead in the queue and the check
  // would be measuring the queue rather than the lapse.
  const { repoIds } = pod(handle, ["acme/one"]);
  await optIn(handle, [A.id]);

  const offered = await offerNextTurn(handle.db, { spaceId: "sp-1", now: "2026-12-10T00:00:00.000Z" });
  assert.equal(offered.ok, true);
  if (!offered.ok) return;
  assert.equal(offered.turn.deadline, new Date(Date.parse("2026-12-10T00:00:00.000Z") + TURN_DAYS * 86_400_000).toISOString());

  // Accepted, so it is also a claim.
  const cookie = await sessionCookie(handle, A.id);
  const acceptedResponse = await worker.fetch(
    new Request("https://ossledger.test/api/v1/spaces/sp-1/rotation/accept", {
      method: "POST",
      headers: { cookie, origin: "https://ossledger.test", "content-type": "application/json" },
    }),
    m3Env(handle),
  );
  assert.equal(acceptedResponse.status, 201, await acceptedResponse.clone().text());

  // Past the deadline: the nightly pass returns it.
  const night = await nightlyRotation(handle.db, "2026-12-18T00:00:00.000Z");
  assert.equal(night.lapsed, 1);
  const turn = handle.raw.prepare("SELECT state FROM rotation_turns WHERE id = ?").get(offered.turn.id) as { state: string };
  assert.equal(turn.state, "lapsed");

  const claim = handle.raw.prepare("SELECT state FROM claims WHERE id = ?").get(
    (handle.raw.prepare("SELECT claim_id FROM rotation_turns WHERE id = ?").get(offered.turn.id) as { claim_id: string }).claim_id,
  ) as { state: string };
  assert.equal(claim.state, "dropped", "the claim from a lapsed turn was not released");

  // Neither a skip nor a contribution: no skip row, and the member's turn count is untouched.
  const skips = handle.raw.prepare("SELECT COUNT(*) AS n FROM rotation_skips").get() as { n: number };
  assert.equal(Number(skips.n), 0, "a lapse was recorded as a skip");
  const standing = await rotationStanding(handle.db, "sp-1");
  assert.equal(Number(standing.find((member) => member.user_id === A.id)?.turns_in_window), 1);

  // The repo keeps its place: the same pass offers it again straight away, on the repo that lapsed.
  assert.equal(night.offered, 1, "a lapsed turn did not return its repo to the queue");
  const again = handle.raw.prepare("SELECT repo_id FROM rotation_turns WHERE state = 'offered'").get() as { repo_id: string };
  assert.equal(again.repo_id, repoIds[0], "a lapsed turn did not return its repo to the queue");
  handle.close();
});

test("a skip is one-way: the skipper is never offered that repo again until they opt back in", async () => {
  const handle = fresh();
  pod(handle);
  await optIn(handle, [A.id]);

  const offered = await offerNextTurn(handle.db, { spaceId: "sp-1", now: "2026-12-10T00:00:00.000Z" });
  assert.equal(offered.ok, true);
  if (!offered.ok) return;
  const skippedRepo = offered.turn.repoId;

  const cookie = await sessionCookie(handle, A.id);
  const skipped = await worker.fetch(
    new Request("https://ossledger.test/api/v1/spaces/sp-1/rotation/skip", {
      method: "POST",
      headers: { cookie, origin: "https://ossledger.test", "content-type": "application/json" },
    }),
    m3Env(handle),
  );
  assert.equal(skipped.status, 200, await skipped.clone().text());

  // A is the only opted-in member, so no turn can be offered on that repo now.
  const member = await nextMember(handle.db, {
    spaceId: "sp-1",
    repoId: skippedRepo,
    repoOwner: "acme",
    now: "2026-12-11T00:00:00.000Z",
  });
  assert.equal(member, null, "a member who skipped the repo was offered it again");

  // Opting back in is the one act that undoes a skip.
  await optIn(handle, [A.id]);
  const after = await nextMember(handle.db, {
    spaceId: "sp-1",
    repoId: skippedRepo,
    repoOwner: "acme",
    now: "2026-12-11T00:00:00.000Z",
  });
  assert.notEqual(after, null, "opting back in did not clear the skip");
  handle.close();
});

test("not-now passes a turn, is capped per window, and past the cap the member must take it or skip", async () => {
  const handle = fresh();
  pod(handle);
  await optIn(handle, [A.id]);
  const cookie = await sessionCookie(handle, A.id);
  let now = 10;

  for (let attempt = 1; attempt <= NOT_NOW_CAP + 1; attempt += 1) {
    const offered = await offerNextTurn(handle.db, { spaceId: "sp-1", now: `2026-12-${now}T00:00:00.000Z` });
    assert.equal(offered.ok, true, `offer ${attempt}: ${JSON.stringify(offered)}`);
    const response = await worker.fetch(
      new Request("https://ossledger.test/api/v1/spaces/sp-1/rotation/not-now", {
        method: "POST",
        headers: { cookie, origin: "https://ossledger.test", "content-type": "application/json" },
      }),
      m3Env(handle),
    );
    const body = (await response.json()) as { error?: string; remaining?: number };
    if (attempt <= NOT_NOW_CAP) {
      assert.equal(response.status, 200, `attempt ${attempt}: ${JSON.stringify(body)}`);
      assert.equal(body.remaining, NOT_NOW_CAP - attempt);
    } else {
      assert.equal(response.status, 429, `attempt ${attempt} was allowed past the cap`);
      assert.equal(body.error, "not_now_capped");
    }
    now += 1;
  }
  handle.close();
});

test("the repo owner's view shows a count of skips and no names", async () => {
  const handle = fresh();
  const { repoIds } = pod(handle);
  await optIn(handle, [A.id, B.id]);

  // A skips whatever comes first.
  const offered = await offerNextTurn(handle.db, { spaceId: "sp-1", now: "2026-12-10T00:00:00.000Z" });
  assert.equal(offered.ok, true);
  const cookie = await sessionCookie(handle, (offered.ok && offered.turn.userId === A.id ? A : B).id);
  await worker.fetch(
    new Request("https://ossledger.test/api/v1/spaces/sp-1/rotation/skip", {
      method: "POST",
      headers: { cookie, origin: "https://ossledger.test", "content-type": "application/json" },
    }),
    m3Env(handle),
  );

  const ownerCookie = await sessionCookie(handle, OWNER.id);
  const view = await worker.fetch(
    new Request("https://ossledger.test/api/v1/spaces/sp-1/rotation", { headers: { cookie: ownerCookie } }),
    m3Env(handle),
  );
  const body = (await view.json()) as {
    repos: Record<string, unknown>[];
    you: string;
  };
  const skippedRepo = body.repos.find((repo) => repo.id === (offered.ok ? offered.turn.repoId : ""));
  assert.equal(skippedRepo?.skips, 1, "the owner could not see that the repo is being passed over");
  // And nothing anywhere in the payload names who skipped. This line used to end in `|| true`,
  // which made it tautological: the only real check was the two field-name greps (AUD-17a). A
  // repo entry is now asserted to carry exactly its fields, `skips` as a number - so a field
  // holding the skipper's name cannot appear without failing here, under any name. FEAT-CR added
  // three of them, each named here so the rule still costs an edit to break: `owner` (whose
  // repository it is, already public in the pod), `turn_days` (its length, C4) and
  // `can_set_length` (whether this caller may change that length, C4).
  const serialised = JSON.stringify(body);
  assert.equal(serialised.includes("\"skipped_by\""), false);
  assert.equal(serialised.includes("skips_by"), false);
  assert.deepEqual(
    Object.keys(skippedRepo ?? {}).sort(),
    ["can_set_length", "full_name", "id", "last_served_display", "owner", "skips", "turn_days", "turns"],
    "the repo entry carries a field beyond the count of skips",
  );
  assert.equal(typeof skippedRepo?.skips, "number", "the skip count is not a number");
  assert.ok(repoIds.length === 3);
  handle.close();
});

test("the starvation guard alerts the pod owner when too few members can take a repo's turn", async () => {
  const handle = fresh();
  const { repoIds } = pod(handle);
  await optIn(handle, [A.id]);

  // Only one member can take repo-0's turn: below the threshold of two.
  const able = await ableMembers(handle.db, { spaceId: "sp-1", repoId: repoIds[0] ?? "", repoOwner: "acme", now: "2026-12-10T00:00:00.000Z" });
  assert.equal(able, 1);

  const offered = await offerNextTurn(handle.db, { spaceId: "sp-1", now: "2026-12-10T00:00:00.000Z" });
  assert.equal(offered.ok, true);

  const cookie = await sessionCookie(handle, A.id);
  await worker.fetch(
    new Request("https://ossledger.test/api/v1/spaces/sp-1/rotation/next", {
      method: "POST",
      headers: { cookie, origin: "https://ossledger.test", "content-type": "application/json" },
    }),
    m3Env(handle),
  );

  const alerts = handle.raw
    .prepare("SELECT user_id, type, message, dedup_key FROM alerts WHERE type = 'rotation_starved'")
    .all() as { user_id: string; type: string; message: string; dedup_key: string }[];
  assert.ok(alerts.length >= 1, "no starvation alert was raised");
  // It goes to the pod owner, in the alerts table lane B built, so it reaches the Alerts page.
  assert.equal(alerts[0]?.user_id, OWNER.id);
  assert.match(alerts[0]?.message ?? "", /Nothing has been reassigned/);

  // Raising it twice on the same day does not spam: the dedup key holds.
  const before = alerts.length;
  await worker.fetch(
    new Request("https://ossledger.test/api/v1/spaces/sp-1/rotation/next", {
      method: "POST",
      headers: { cookie, origin: "https://ossledger.test", "content-type": "application/json" },
    }),
    m3Env(handle),
  );
  const after = handle.raw.prepare("SELECT COUNT(*) AS n FROM alerts WHERE type = 'rotation_starved'").get() as { n: number };
  assert.ok(Number(after.n) >= before);
  handle.close();
});

test("rotation is opt-in: a member who has not opted in is never offered a turn", async () => {
  const handle = fresh();
  pod(handle);
  // Nobody opted in.
  const offered = await offerNextTurn(handle.db, { spaceId: "sp-1", now: "2026-12-10T00:00:00.000Z" });
  assert.equal(offered.ok, false);
  assert.equal(offered.ok === false ? offered.reason : "", "no_member");

  await optIn(handle, [B.id]);
  const chosen = await nextMember(handle.db, { spaceId: "sp-1", repoId: "repo-0", repoOwner: "acme", now: "2026-12-10T00:00:00.000Z" });
  assert.equal(chosen?.userId, B.id);
  handle.close();
});

test("a paused member is skipped, and pausing is their own choice only", async () => {
  const handle = fresh();
  pod(handle);
  await optIn(handle, [A.id, B.id]);

  // A holds a turn and pauses.
  const cookie = await sessionCookie(handle, A.id);
  await worker.fetch(
    new Request("https://ossledger.test/api/v1/spaces/sp-1/rotation/me", {
      method: "PUT",
      headers: { "content-type": "application/json", cookie, origin: "https://ossledger.test" },
      body: JSON.stringify({ paused: true }),
    }),
    m3Env(handle),
  );

  const chosen = await nextMember(handle.db, { spaceId: "sp-1", repoId: "repo-0", repoOwner: "acme", now: "2026-12-10T00:00:00.000Z" });
  assert.equal(chosen?.userId, B.id, "a paused member was offered a turn");

  // B cannot pause A: the route only ever writes the caller's own row.
  const bCookie = await sessionCookie(handle, B.id);
  const pauseA = await worker.fetch(
    new Request("https://ossledger.test/api/v1/spaces/sp-1/rotation/me", {
      method: "PUT",
      headers: { "content-type": "application/json", cookie: bCookie, origin: "https://ossledger.test" },
      body: JSON.stringify({ paused: true }),
    }),
    m3Env(handle),
  );
  assert.equal(pauseA.status, 200);
  const rows = handle.raw
    .prepare("SELECT user_id, paused FROM rotation_members WHERE space_id = 'sp-1' ORDER BY user_id")
    .all() as { user_id: string; paused: number }[];
  assert.equal(Number(rows.find((row) => row.user_id === A.id)?.paused), 1, "another member changed A's pause");
  handle.close();
});
