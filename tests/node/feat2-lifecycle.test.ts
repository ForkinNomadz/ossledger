import { test } from "node:test";
import assert from "node:assert/strict";
import worker from "../../src/index.ts";
import { sqliteDb, seedMember, type SqliteDb } from "./sqlite-d1.ts";
import { m3Env, sessionCookie } from "./m3-helpers.ts";

/**
 * Feature lane 2 (FEAT-2): the life of a pod review request around its edges.
 *
 * Three things are held here, before any route that creates a request exists, because the rows
 * can be seeded directly and the rules are about what happens to rows that already exist:
 *
 *  - F2-R2: the database itself allows one live request per pull request per pod;
 *  - F2-R9: leaving a pod, being removed from it, or turning sharing off ends the member's
 *    unfinished requests and lets go of the ones they hold;
 *  - F2-R13: deleting a pod or an account removes or settles every request that names it.
 *
 * Times are relative to the real clock, because the Worker reads the clock itself: a request
 * "inside its seven days" has a lapse two days ahead, and one "past them" lapsed yesterday.
 */

const OWNER = { id: "u-owner", githubId: "1001", login: "owner" };
const A = { id: "u-a", githubId: "2002", login: "alpha" };
const B = { id: "u-b", githubId: "3003", login: "beta" };
const C = { id: "u-c", githubId: "4004", login: "gamma" };
const OUT = { id: "u-out", githubId: "5005", login: "outsider" };
const ORIGIN = "https://ossledger.test";

const DAY = 86_400_000;
const iso = (offsetDays: number): string => new Date(Date.now() + offsetDays * DAY).toISOString();

function fresh(): SqliteDb {
  const handle = sqliteDb();
  for (const member of [OWNER, A, B, C, OUT]) seedMember(handle, member);
  handle.raw.prepare("INSERT INTO repos (id, owner, name, is_private) VALUES ('r-1', 'acme', 'rocket', 0)").run();

  // Two pods. The second one is there so a deletion in the first can be seen to leave it alone.
  for (const pod of [
    { id: "sp-1", code: "C1" },
    { id: "sp-2", code: "C2" },
  ]) {
    handle.raw
      .prepare("INSERT INTO spaces (id, name, owner_id, invite_code, created_at) VALUES (?, ?, ?, ?, '2026-12-01T00:00:00Z')")
      .run(pod.id, `Pod ${pod.id}`, OWNER.id, pod.code);
    for (const member of [OWNER, A, B, C]) {
      handle.raw
        .prepare("INSERT INTO space_members (space_id, user_id, role, joined_at) VALUES (?, ?, ?, '2026-12-02T00:00:00Z')")
        .run(pod.id, member.id, member.id === OWNER.id ? "owner" : "member");
      handle.raw.prepare("INSERT INTO sharing_prefs (user_id, space_id, share_activity) VALUES (?, ?, 1)").run(member.id, pod.id);
    }
  }
  return handle;
}

/** One of a member's own open pull requests, in `acme/rocket`. */
function ownPr(handle: SqliteDb, userId: string, number: number): string {
  const id = `pr-${userId.replace("u-", "")}-${number}`;
  handle.raw
    .prepare(
      "INSERT INTO pull_requests (id, user_id, repo_id, number, title, state, confirmed, opened_at, pr_url) " +
        "VALUES (?, ?, 'r-1', ?, ?, 'open', 1, '2026-12-01T00:00:00Z', ?)",
    )
    .run(id, userId, number, `Pull request ${number}`, `https://github.com/acme/rocket/pull/${number}`);
  return id;
}

interface RequestInput {
  id: string;
  spaceId?: string;
  requester: string;
  prId: string;
  state?: "open" | "taken" | "done" | "withdrawn" | "lapsed";
  reviewer?: string | null;
  /** Days from now until the request lapses; negative means it has already passed. */
  lapseIn?: number;
  note?: string;
}

function request(handle: SqliteDb, input: RequestInput): void {
  const lapseAt = iso(input.lapseIn ?? 7);
  // The request was made seven days before it lapses, whatever the clock says now.
  const requestedAt = new Date(Date.parse(lapseAt) - 7 * DAY).toISOString();
  handle.raw
    .prepare(
      "INSERT INTO pod_review_requests (id, space_id, pr_id, requester_id, note, state, reviewer_id, requested_at, lapse_at, taken_at, done_at, outcome, closed_at) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, NULL)",
    )
    .run(input.id, input.spaceId ?? "sp-1", input.prId, input.requester, input.note ?? "", input.state ?? "open", input.reviewer ?? null, requestedAt, lapseAt);
}

function row(handle: SqliteDb, id: string): { state: string; reviewer_id: string | null; closed_at: string | null } {
  return handle.raw
    .prepare("SELECT state, reviewer_id, closed_at FROM pod_review_requests WHERE id = ?")
    .get(id) as { state: string; reviewer_id: string | null; closed_at: string | null };
}

async function call(
  handle: SqliteDb,
  method: string,
  path: string,
  as: { id: string },
  body?: unknown,
): Promise<Response> {
  const cookie = await sessionCookie(handle, as.id);
  return worker.fetch(
    new Request(`${ORIGIN}${path}`, {
      method,
      headers: { cookie, origin: ORIGIN, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
    m3Env(handle),
  );
}

test("F2-R2: the database allows one live request per pull request per pod, and a new one once the old one has ended", () => {
  const handle = fresh();
  const pr = ownPr(handle, A.id, 1);

  request(handle, { id: "rq-1", requester: A.id, prId: pr });
  // A second live request for the same pull request in the same pod is refused by the index.
  assert.throws(
    () => request(handle, { id: "rq-2", requester: A.id, prId: pr }),
    /UNIQUE|constraint/i,
    "two live requests for one pull request in one pod were both stored",
  );
  // The same pull request in another pod is another request.
  request(handle, { id: "rq-other-pod", requester: A.id, prId: pr, spaceId: "sp-2" });

  // A taken request is still live: the index covers open and taken.
  handle.raw.prepare("UPDATE pod_review_requests SET state = 'taken', reviewer_id = ? WHERE id = 'rq-1'").run(B.id);
  assert.throws(() => request(handle, { id: "rq-3", requester: A.id, prId: pr }), /UNIQUE|constraint/i);

  // Once the first one is finished, the member can ask again.
  for (const state of ["withdrawn", "lapsed", "done"] as const) {
    handle.raw.prepare("UPDATE pod_review_requests SET state = ? WHERE id = 'rq-1'").run(state);
    const again = `rq-after-${state}`;
    request(handle, { id: again, requester: A.id, prId: pr });
    assert.equal(row(handle, again).state, "open", `a new request was refused after the last one was ${state}`);
    // and that new one is live, so the index is back in force
    assert.throws(() => request(handle, { id: `${again}-dup`, requester: A.id, prId: pr }), /UNIQUE|constraint/i);
    handle.raw.prepare("DELETE FROM pod_review_requests WHERE id = ?").run(again);
  }
  handle.close();
});

test("F2-R9: leaving a pod ends the member's unfinished requests and lets go of the ones they hold", async () => {
  const handle = fresh();
  const prA1 = ownPr(handle, A.id, 1);
  const prA2 = ownPr(handle, A.id, 2);
  const prB = ownPr(handle, B.id, 3);
  const prC = ownPr(handle, C.id, 4);

  request(handle, { id: "rq-a-open", requester: A.id, prId: prA1 }); // A asked; nobody took it
  request(handle, { id: "rq-a-taken", requester: A.id, prId: prA2 }); // A asked; C is reviewing it
  handle.raw.prepare("UPDATE pod_review_requests SET state = 'taken', reviewer_id = ? WHERE id = 'rq-a-taken'").run(C.id);
  request(handle, { id: "rq-b-held-by-a", requester: B.id, prId: prB }); // B asked; A holds it, 3 days left
  handle.raw
    .prepare("UPDATE pod_review_requests SET state = 'taken', reviewer_id = ?, lapse_at = ?, taken_at = ? WHERE id = 'rq-b-held-by-a'")
    .run(A.id, iso(3), iso(-1));
  request(handle, { id: "rq-c-held-by-a-late", requester: C.id, prId: prC }); // C asked; A holds it, past its 7 days
  handle.raw
    .prepare("UPDATE pod_review_requests SET state = 'taken', reviewer_id = ?, lapse_at = ?, taken_at = ? WHERE id = 'rq-c-held-by-a-late'")
    .run(A.id, iso(-1), iso(-7));
  request(handle, { id: "rq-c-other-pod", requester: C.id, prId: prC, spaceId: "sp-2" }); // in the other pod: untouched

  const left = await call(handle, "DELETE", "/api/v1/spaces/sp-1/members/u-a", A);
  assert.equal(left.status, 200, await left.clone().text());

  assert.deepEqual(row(handle, "rq-a-open").state, "withdrawn", "the member's untaken request was not withdrawn");
  assert.equal(row(handle, "rq-a-taken").state, "withdrawn", "the request somebody was reviewing for the member was not withdrawn");
  assert.equal(row(handle, "rq-a-taken").reviewer_id, null, "a withdrawn request still names a reviewer");

  const givenBack = row(handle, "rq-b-held-by-a");
  assert.deepEqual(
    { state: givenBack.state, reviewer: givenBack.reviewer_id },
    { state: "open", reviewer: null },
    "a held request inside its seven days did not go back to the pool",
  );
  assert.equal(givenBack.closed_at, null, "a request back in the pool looks closed");

  const late = row(handle, "rq-c-held-by-a-late");
  assert.deepEqual(
    { state: late.state, reviewer: late.reviewer_id },
    { state: "lapsed", reviewer: null },
    "a held request past its seven days did not lapse",
  );

  assert.equal(row(handle, "rq-c-other-pod").state, "open", "leaving one pod touched a request in another");
  handle.close();
});

test("F2-R9: the pod owner removing a member ends that member's requests the same way", async () => {
  const handle = fresh();
  const prA = ownPr(handle, A.id, 1);
  request(handle, { id: "rq-a", requester: A.id, prId: prA });

  // A member who is not the owner cannot remove somebody else.
  const refused = await call(handle, "DELETE", "/api/v1/spaces/sp-1/members/u-a", B);
  assert.equal(refused.status, 403);
  assert.equal(row(handle, "rq-a").state, "open", "a refused removal still changed the request");

  const removed = await call(handle, "DELETE", "/api/v1/spaces/sp-1/members/u-a", OWNER);
  assert.equal(removed.status, 200, await removed.clone().text());
  assert.equal(row(handle, "rq-a").state, "withdrawn", "a removed member's request is still waiting in the pod");
  handle.close();
});

test("F2-R9: turning sharing off ends the member's requests; turning it back on does not bring them back", async () => {
  const handle = fresh();
  const prA = ownPr(handle, A.id, 1);
  const prB = ownPr(handle, B.id, 2);
  request(handle, { id: "rq-a", requester: A.id, prId: prA });
  request(handle, { id: "rq-b", requester: B.id, prId: prB });
  handle.raw.prepare("UPDATE pod_review_requests SET state = 'taken', reviewer_id = ?, taken_at = ? WHERE id = 'rq-b'").run(A.id, iso(-1));

  const off = await call(handle, "PUT", "/api/v1/spaces/sp-1/sharing", A, { share: false });
  assert.equal(off.status, 200, await off.clone().text());

  assert.equal(row(handle, "rq-a").state, "withdrawn", "sharing off left the member's request waiting in the pod");
  assert.deepEqual(
    { state: row(handle, "rq-b").state, reviewer: row(handle, "rq-b").reviewer_id },
    { state: "open", reviewer: null },
    "sharing off left the member holding a request",
  );

  // Sharing with the OTHER pod is untouched: the choice is per pod.
  const stillSharing = handle.raw
    .prepare("SELECT share_activity FROM sharing_prefs WHERE user_id = 'u-a' AND space_id = 'sp-2'")
    .get() as { share_activity: number };
  assert.equal(Number(stillSharing.share_activity), 1, "turning sharing off in one pod turned it off in another");

  // Sharing on again changes nothing that already happened.
  const on = await call(handle, "PUT", "/api/v1/spaces/sp-1/sharing", A, { share: true });
  assert.equal(on.status, 200);
  assert.equal(row(handle, "rq-a").state, "withdrawn", "turning sharing back on revived a withdrawn request");

  // And sharing off for a member who is in the pod but has never opted in is still a plain 200.
  handle.raw.prepare("INSERT INTO space_members (space_id, user_id, role, joined_at) VALUES ('sp-1', ?, 'member', '2026-12-03T00:00:00Z')").run(OUT.id);
  const never = await call(handle, "PUT", "/api/v1/spaces/sp-1/sharing", OUT, { share: false });
  assert.equal(never.status, 200);
  handle.close();
});

test("F2-R9, F2-R13: deleting an account lets go of what it held, keeps finished reviews for who asked, and removes its own requests", async () => {
  const handle = fresh();
  const prA = ownPr(handle, A.id, 1);
  const prB = ownPr(handle, B.id, 2);
  const prC1 = ownPr(handle, C.id, 3);
  const prC2 = ownPr(handle, C.id, 4);
  const prC3 = ownPr(handle, C.id, 5);

  request(handle, { id: "rq-a-asked", requester: A.id, prId: prA }); // A asked, B is reviewing: goes with A
  handle.raw.prepare("UPDATE pod_review_requests SET state = 'taken', reviewer_id = ?, taken_at = ? WHERE id = 'rq-a-asked'").run(B.id, iso(-1));
  request(handle, { id: "rq-b-held", requester: B.id, prId: prB }); // B asked, A holds it, 2 days left: back to the pool
  handle.raw
    .prepare("UPDATE pod_review_requests SET state = 'taken', reviewer_id = ?, lapse_at = ?, taken_at = ? WHERE id = 'rq-b-held'")
    .run(A.id, iso(2), iso(-1));
  request(handle, { id: "rq-c-late", requester: C.id, prId: prC1 }); // C asked, A holds it, past its 7 days: lapses
  handle.raw
    .prepare("UPDATE pod_review_requests SET state = 'taken', reviewer_id = ?, lapse_at = ?, taken_at = ? WHERE id = 'rq-c-late'")
    .run(A.id, iso(-1), iso(-8));
  request(handle, { id: "rq-c-done", requester: C.id, prId: prC2 }); // C asked, A finished it: stays as C's history
  handle.raw
    .prepare(
      "UPDATE pod_review_requests SET state = 'done', reviewer_id = ?, taken_at = ?, done_at = ?, outcome = ?, closed_at = ? WHERE id = 'rq-c-done'",
    )
    .run(A.id, iso(-2), iso(-1), "Two unproven findings, both fixed", iso(-1));
  request(handle, { id: "rq-c-other", requester: C.id, prId: prC3 }); // C asked in the other pod; nobody from A near it

  const deleted = await call(handle, "DELETE", "/api/v1/me", A);
  assert.equal(deleted.status, 204, await deleted.clone().text());

  // Nothing in the table names the member who has gone, in either column.
  const naming = handle.raw
    .prepare("SELECT COUNT(*) AS n FROM pod_review_requests WHERE requester_id = 'u-a' OR reviewer_id = 'u-a'")
    .get() as { n: number };
  assert.equal(Number(naming.n), 0, "a request still names the deleted member");

  const left = handle.raw.prepare("SELECT id FROM pod_review_requests").all() as { id: string }[];
  assert.deepEqual(
    left.map((entry) => entry.id).sort(),
    ["rq-b-held", "rq-c-done", "rq-c-late", "rq-c-other"],
    "the wrong requests were removed",
  );

  const held = row(handle, "rq-b-held");
  assert.deepEqual({ state: held.state, reviewer: held.reviewer_id }, { state: "open", reviewer: null }, "a held request did not go back to the pool");
  const late = row(handle, "rq-c-late");
  assert.deepEqual({ state: late.state, reviewer: late.reviewer_id }, { state: "lapsed", reviewer: null }, "a held request past its seven days did not lapse");
  const done = handle.raw
    .prepare("SELECT state, reviewer_id, outcome FROM pod_review_requests WHERE id = 'rq-c-done'")
    .get() as { state: string; reviewer_id: string | null; outcome: string | null };
  assert.equal(done.state, "done", "a finished review stopped being finished");
  assert.equal(done.reviewer_id, null, "a finished review still names the member who has gone");
  assert.equal(done.outcome, "Two unproven findings, both fixed", "a finished review lost its outcome");
  assert.equal(row(handle, "rq-c-other").state, "open", "deleting a member touched a request in a pod they were not in");
  handle.close();
});

test("F2-R13: deleting a pod removes its review requests and nobody else's", async () => {
  const handle = fresh();
  const prA = ownPr(handle, A.id, 1);
  request(handle, { id: "rq-in", requester: A.id, prId: prA });
  request(handle, { id: "rq-elsewhere", requester: A.id, prId: prA, spaceId: "sp-2" });

  const refused = await call(handle, "DELETE", "/api/v1/spaces/sp-1", B);
  assert.equal(refused.status, 403, "a member who is not the owner deleted the pod");

  const deleted = await call(handle, "DELETE", "/api/v1/spaces/sp-1", OWNER);
  assert.equal(deleted.status, 204, await deleted.clone().text());

  const left = handle.raw.prepare("SELECT id FROM pod_review_requests").all() as { id: string }[];
  assert.deepEqual(left.map((entry) => entry.id), ["rq-elsewhere"], "deleting a pod left a request behind, or removed one from another pod");
  handle.close();
});
