import { test } from "node:test";
import assert from "node:assert/strict";
import { A, B, C, OUT, OWNER, OTHER_POD, POD, REPO, ask, bodyOf, call, fresh, iso, ownPr, request, row, stopSharing } from "./feat2-helpers.ts";
import { createToken } from "../../src/tokens.ts";
import worker from "../../src/index.ts";
import { m3Env } from "./m3-helpers.ts";
import { NOTE_MAX } from "../../src/reviews.ts";
import { REQUEST_LAPSE_DAYS } from "../../src/reviews-lifecycle.ts";

/**
 * Feature lane 2 (FEAT-2): asking a pod for a review, the two lists of the Reviews tab, taking a
 * request back, and the seven-day lapse.
 *
 * The members: OWNER owns the pod; A, B and C are members who share; OUT is in no pod. Pull
 * requests are the members' own, in `acme/rocket`.
 */

async function listed(handle: ReturnType<typeof fresh>, as: { id: string }, spaceId = POD): Promise<Record<string, any>> {
  const response = await call(handle, "GET", `/api/v1/spaces/${spaceId}/reviews`, as);
  assert.equal(response.status, 200, await response.clone().text());
  return bodyOf(response);
}

test("F2-R1: a member who shares asks the pod to review their own open pull request, with an optional note", async () => {
  const handle = fresh();
  const pr = ownPr(handle, A.id, 1);

  const response = await ask(handle, A, pr, "  Mostly the error paths; the parser change is small.  ");
  const body = await bodyOf(response);
  assert.equal(response.status, 201, JSON.stringify(body));

  const stored = handle.raw
    .prepare("SELECT space_id, pr_id, requester_id, note, state, reviewer_id, requested_at, lapse_at FROM pod_review_requests")
    .get() as Record<string, unknown>;
  assert.equal(stored["space_id"], POD);
  assert.equal(stored["pr_id"], pr);
  assert.equal(stored["requester_id"], A.id);
  assert.equal(stored["state"], "open");
  assert.equal(stored["reviewer_id"], null, "a fresh request already names a reviewer");
  // The note is the member's own words, trimmed, kept as text.
  assert.equal(stored["note"], "Mostly the error paths; the parser change is small.");
  // The lapse time is fixed when the request is made: seven days from then, to the millisecond.
  assert.equal(Date.parse(String(stored["lapse_at"])) - Date.parse(String(stored["requested_at"])), REQUEST_LAPSE_DAYS * 86_400_000);

  assert.equal(body.request.state, "open");
  assert.equal(body.request.status_display, "Waiting for a reviewer");
  assert.equal(body.request.can_withdraw, true);
  assert.equal(body.request.pr.id, pr, "the member's own request names their pull request id, for the drawer");

  // No note is fine too.
  const second = ownPr(handle, A.id, 2);
  const plain = await bodyOf(await ask(handle, A, second));
  assert.equal(plain.request.note, "");
  handle.close();
});

test("F2-R1: a pull request that is not the caller's is not found; a closed or unconfirmed one is refused", async () => {
  const handle = fresh();
  const closed = ownPr(handle, A.id, 1, { state: "closed" });
  const unconfirmed = ownPr(handle, A.id, 2, { confirmed: 0 });
  const foreign = ownPr(handle, B.id, 3);

  // Somebody else's pull request: "not found", never "forbidden", so an id cannot be probed (A1).
  const notMine = await ask(handle, A, foreign);
  assert.equal(notMine.status, 404, await notMine.clone().text());

  const gone = await bodyOf(await ask(handle, A, closed));
  assert.equal(gone.error, "pull_request_not_open");
  // An unconfirmed row is one the sync has not yet seen as theirs (A18); it is never shown to a pod.
  const pending = await bodyOf(await ask(handle, A, unconfirmed));
  assert.equal(pending.error, "not_confirmed");

  const nonsense = await ask(handle, A, "no-such-pr");
  assert.equal(nonsense.status, 404);

  for (const [body, error] of [
    [{ note: "no pull request" }, "pr_required"],
    [{ pr: "", note: "x" }, "pr_required"],
    [{ pr: 12 }, "pr_required"],
    [{ pr: closed, note: "x".repeat(NOTE_MAX + 1) }, "note_too_long"],
  ] as [Record<string, unknown>, string][]) {
    const refused = await bodyOf(await call(handle, "POST", `/api/v1/spaces/${POD}/reviews`, A, body));
    assert.equal(refused.error, error);
  }
  const broken = await call(handle, "POST", `/api/v1/spaces/${POD}/reviews`, A, undefined);
  assert.equal(broken.status, 400, "a body that is not JSON was accepted");

  const count = handle.raw.prepare("SELECT COUNT(*) AS n FROM pod_review_requests").get() as { n: number };
  assert.equal(Number(count.n), 0, "a refused ask still stored a request");
  handle.close();
});

test("F2-R1, F2-R12: a member who does not share cannot ask, an outsider sees nothing, and D18a lets a write token ask (a read token cannot)", async () => {
  const handle = fresh();
  const pr = ownPr(handle, A.id, 1);

  stopSharing(handle, A.id);
  const quiet = await bodyOf(await ask(handle, A, pr));
  assert.equal(quiet.error, "sharing_off");

  // In the other pod A still shares, so the same pull request can be asked for there.
  const elsewhere = await ask(handle, A, pr, undefined, OTHER_POD);
  assert.equal(elsewhere.status, 201, await elsewhere.clone().text());

  const outsider = await ask(handle, OUT, pr);
  assert.equal(outsider.status, 404, "an outsider learned that the pod exists");
  const outsideList = await call(handle, "GET", `/api/v1/spaces/${POD}/reviews`, OUT);
  assert.equal(outsideList.status, 404);

  // FEAT-2 kept review writes session-only. D18a (owner, 2026-12-15) widened them to a
  // read-write personal token so the MCP review tools can call these same handlers; the scope
  // rules are unchanged, and a read token is still refused by the route's auth.
  const token = await createToken(handle.db, { id: B.id, githubId: B.githubId, login: B.login }, { name: "agent", permission: "write" }, new Date().toISOString());
  const prB = ownPr(handle, B.id, 2);
  const viaToken = await worker.fetch(
    new Request(`https://ossledger.test/api/v1/spaces/${POD}/reviews`, {
      method: "POST",
      headers: { authorization: `Bearer ${token.token}`, "content-type": "application/json" },
      body: JSON.stringify({ pr: prB }),
    }),
    m3Env(handle),
  );
  assert.equal(viaToken.status, 201, "a write token could not ask for a review under D18a");

  // A read token may read its own member's Reviews tab, and sees what that member sees.
  const read = await createToken(handle.db, { id: B.id, githubId: B.githubId, login: B.login }, { name: "panel", permission: "read" }, new Date().toISOString());
  const readAsk = await worker.fetch(
    new Request(`https://ossledger.test/api/v1/spaces/${POD}/reviews`, {
      method: "POST",
      headers: { authorization: `Bearer ${read.token}`, "content-type": "application/json" },
      body: JSON.stringify({ pr: ownPr(handle, B.id, 3) }),
    }),
    m3Env(handle),
  );
  assert.equal(readAsk.status, 403, "a read token asked for a review");
  assert.equal((await bodyOf(readAsk)).error, "insufficient_permission");
  const readList = await worker.fetch(
    new Request(`https://ossledger.test/api/v1/spaces/${POD}/reviews`, { headers: { authorization: `Bearer ${read.token}` } }),
    m3Env(handle),
  );
  assert.equal(readList.status, 200);
  assert.equal((await bodyOf(readList)).you, "beta");
  handle.close();
});

test("F2-R1: asking makes no GitHub call and no Discord call", async () => {
  const handle = fresh();
  const pr = ownPr(handle, A.id, 1);
  let calls = 0;
  const real = globalThis.fetch;
  globalThis.fetch = (async () => {
    calls += 1;
    throw new Error("a route of this lane called out");
  }) as typeof fetch;
  try {
    const asked = await ask(handle, A, pr, "a note");
    assert.equal(asked.status, 201, await asked.clone().text());
    await listed(handle, B);
    const withdrawn = await call(handle, "POST", `/api/v1/spaces/${POD}/reviews/withdraw`, A, { request: "whatever" });
    assert.equal(withdrawn.status, 404);
  } finally {
    globalThis.fetch = real;
  }
  assert.equal(calls, 0, "a review route left the instance");
  handle.close();
});

test("F2-R2: one live request per pull request per pod; another pod is another request", async () => {
  const handle = fresh();
  const pr = ownPr(handle, A.id, 1);

  assert.equal((await ask(handle, A, pr)).status, 201);
  const again = await bodyOf(await ask(handle, A, pr, "second try"));
  assert.equal(again.error, "already_requested");

  const elsewhere = await ask(handle, A, pr, undefined, OTHER_POD);
  assert.equal(elsewhere.status, 201, "the same pull request could not be asked for in another pod");

  const count = handle.raw.prepare("SELECT COUNT(*) AS n FROM pod_review_requests").get() as { n: number };
  assert.equal(Number(count.n), 2, "a refused second ask was stored");
  handle.close();
});

test("F2-R3: the Reviews tab shows a member the live requests of others and their own requests, and nothing of anybody else's history", async () => {
  const handle = fresh();
  const prA = ownPr(handle, A.id, 1);
  const prA2 = ownPr(handle, A.id, 2);
  const prC = ownPr(handle, C.id, 3);
  await ask(handle, A, prA, "Mind the null case <script>alert(1)</script>");
  await ask(handle, A, prA2);

  // The requester sees both of their own, newest first, and nothing under "Asked of you".
  const mine = await listed(handle, A);
  assert.deepEqual(
    mine.you_asked.rows.map((entry: Record<string, any>) => entry.pr.number),
    [2, 1],
    "the member's own requests are not listed newest first",
  );
  assert.equal(mine.you_asked.rows[0].pr.id, prA2);
  assert.equal(mine.asked_of_you.total, 0, "the member was offered their own request");

  // Another member who shares is offered both, oldest first, with who asked and the note as it
  // was written. The note is text: it is carried as a string and the page renders it as text.
  const theirs = await listed(handle, B);
  assert.equal(theirs.asked_of_you.total, 2);
  assert.equal(theirs.you_asked.rows.length, 0, "another member's request appeared as the caller's own");
  const first = theirs.asked_of_you.rows[0];
  assert.equal(first.requester, "alpha");
  assert.equal(first.note, "Mind the null case <script>alert(1)</script>");
  assert.equal(first.pr.number, 1);
  assert.equal(first.pr.repo, "acme/rocket");
  assert.equal(first.pr.url, "https://github.com/acme/rocket/pull/1");
  assert.equal(first.pr.id, undefined, "another member's pull request id was handed out; the drawer is not theirs to open");
  assert.equal(first.state, "open");
  assert.equal(first.can_take, true);
  assert.equal(first.can_finish, false);
  assert.match(String(first.time_left), /^7 days left$|^6 days left$/);
  assert.equal(theirs.method.name, "oss-evidence-review");
  assert.equal(theirs.lapse_days, 7);

  // A finished request is history for the member who asked, and is not offered to anybody.
  request(handle, { id: "rq-c-done", requester: C.id, prId: prC, state: "done", reviewer: B.id });
  request(handle, { id: "rq-c-withdrawn", requester: C.id, prId: prC, state: "withdrawn" });
  const after = await listed(handle, B);
  assert.equal(after.asked_of_you.total, 2, "a finished request was offered for review");
  const cHistory = await listed(handle, B);
  assert.equal(cHistory.you_asked.rows.length, 0, "a member was shown somebody else's history as their own");

  // The pod's owner is a member like any other here: offered what is live, nothing more.
  const owner = await listed(handle, OWNER);
  assert.equal(owner.asked_of_you.total, 2);
  assert.equal(owner.role, undefined, "the Reviews tab has no owner-only view");
  handle.close();
});

test("F2-R3, F2-R12: a member who does not share is not offered reviews, and neither is a request of theirs", async () => {
  const handle = fresh();
  const prA = ownPr(handle, A.id, 1);
  await ask(handle, A, prA);

  stopSharing(handle, B.id);
  const quiet = await listed(handle, B);
  assert.equal(quiet.sharing, false);
  assert.equal(typeof quiet.not_sharing_note, "string");
  // The row is still in the table (nothing has written to it since), but it is not on offer,
  // because taking it would put a member who does not share on a shared page.
  assert.equal(quiet.asked_of_you.rows[0]?.can_take, false);

  // A request from a member who stopped sharing is not shown to those who still do (AUD-01).
  stopSharing(handle, A.id);
  const gamma = await listed(handle, C);
  assert.equal(gamma.asked_of_you.total, 0, "a request of a member who does not share was offered");
  assert.equal(String(JSON.stringify(gamma)).includes('"alpha"'), false, "the member who does not share was named");
  handle.close();
});

test("F2-R7: the requester can take back an untaken request, and nobody else can", async () => {
  const handle = fresh();
  const pr = ownPr(handle, A.id, 1);
  const created = await bodyOf(await ask(handle, A, pr, "a note"));
  const id = String(created.request.id);

  // Another member, the pod owner included, cannot withdraw it: the request is "not found" to them.
  for (const other of [B, OWNER]) {
    const refused = await call(handle, "POST", `/api/v1/spaces/${POD}/reviews/withdraw`, other, { request: id });
    assert.equal(refused.status, 404, `${other.id} withdrew somebody else's request`);
  }

  const withdrawn = await call(handle, "POST", `/api/v1/spaces/${POD}/reviews/withdraw`, A, { request: id });
  const body = await bodyOf(withdrawn);
  assert.equal(withdrawn.status, 200, JSON.stringify(body));
  assert.equal(body.request.state, "withdrawn");
  assert.equal(body.request.status_display, "Withdrawn");
  assert.equal(body.request.can_withdraw, false);
  assert.equal(row(handle, id).state, "withdrawn");

  // It is off offer at once...
  assert.equal((await listed(handle, B)).asked_of_you.total, 0);
  // ...the member can ask again, as a new request...
  const again = await bodyOf(await ask(handle, A, pr));
  assert.equal(again.request.state, "open");
  assert.notEqual(again.request.id, id);

  // ...and the first one stays history, which cannot be withdrawn a second time.
  const twice = await bodyOf(await call(handle, "POST", `/api/v1/spaces/${POD}/reviews/withdraw`, A, { request: id }));
  assert.equal(twice.error, "request_not_open");

  // A request somebody holds is theirs to finish or let go, not the requester's to take back.
  const held = String(again.request.id);
  handle.raw.prepare("UPDATE pod_review_requests SET state = 'taken', reviewer_id = ? WHERE id = ?").run(B.id, held);
  const taken = await bodyOf(await call(handle, "POST", `/api/v1/spaces/${POD}/reviews/withdraw`, A, { request: held }));
  assert.equal(taken.error, "request_not_open");
  assert.match(String(taken.detail), /already reviewing/);
  assert.equal(row(handle, held).state, "taken");
  handle.close();
});

test("F2-R8: a request nobody takes lapses after seven days, without any job running", async () => {
  const handle = fresh();
  const pr = ownPr(handle, A.id, 1);
  request(handle, { id: "rq-old", requester: A.id, prId: pr, lapseIn: -1 }); // made eight days ago

  // Nothing has written to the row: it still says "open" in the table.
  assert.equal(row(handle, "rq-old").state, "open");

  // Every read works the real state out.
  const mine = await listed(handle, A);
  assert.equal(mine.you_asked.rows[0].state, "lapsed");
  assert.equal(mine.you_asked.rows[0].status_display, "Lapsed after 7 days without a reviewer");
  assert.equal(mine.you_asked.rows[0].can_withdraw, false);
  assert.equal((await listed(handle, B)).asked_of_you.total, 0, "a lapsed request was still on offer");

  // Taking it back is refused, and that refusal is what settles the stored state.
  const late = await bodyOf(await call(handle, "POST", `/api/v1/spaces/${POD}/reviews/withdraw`, A, { request: "rq-old" }));
  assert.equal(late.error, "request_lapsed");
  assert.equal(row(handle, "rq-old").state, "lapsed");

  // The member can ask again, and the new request does not collide with the old one.
  const freshPr = ownPr(handle, A.id, 3);
  request(handle, { id: "rq-unsettled", requester: A.id, prId: freshPr, lapseIn: -3 });
  const again = await ask(handle, A, freshPr);
  assert.equal(again.status, 201, await again.clone().text());
  assert.equal(row(handle, "rq-unsettled").state, "lapsed", "asking again did not settle the request that had lapsed");
  assert.notEqual(String((await bodyOf(again)).request.id), "rq-unsettled");
  handle.close();
});

/* --------------------------------------------------------------------------- */
/* F2-R4: taking a request                                                     */
/* --------------------------------------------------------------------------- */

test("F2-R4: a member takes a request; the requester cannot take their own, and a second taker is refused", async () => {
  const handle = fresh();
  const pr = ownPr(handle, A.id, 1);
  const created = await bodyOf(await ask(handle, A, pr, "please look"));
  const id = String(created.request.id);

  // The requester's own request: refused, and the refusal says which rule (409, not "not found").
  const own = await bodyOf(await call(handle, "POST", `/api/v1/spaces/${POD}/reviews/take`, A, { request: id }));
  assert.equal(own.error, "own_request");
  assert.equal(row(handle, id).state, "open");

  // B takes it. The answer is the request as B sees it, and the row records B.
  const taken = await call(handle, "POST", `/api/v1/spaces/${POD}/reviews/take`, B, { request: id });
  const body = await bodyOf(taken);
  assert.equal(taken.status, 200, JSON.stringify(body));
  assert.equal(body.request.state, "taken");
  assert.equal(body.request.taken_by, "beta");
  assert.equal(body.request.taken_by_you, true);
  assert.equal(body.request.can_take, false);
  assert.equal(body.request.can_finish, true);
  const stored = row(handle, id);
  assert.equal(stored.state, "taken");
  assert.equal(stored.reviewer_id, B.id);
  const stamped = handle.raw.prepare("SELECT taken_at FROM pod_review_requests WHERE id = ?").get(id) as { taken_at: string | null };
  assert.notEqual(stamped.taken_at, null, "the take was not stamped");

  // A second member cannot take it: the request is held.
  const second = await bodyOf(await call(handle, "POST", `/api/v1/spaces/${POD}/reviews/take`, C, { request: id }));
  assert.equal(second.error, "request_taken");
  assert.equal(row(handle, id).reviewer_id, B.id, "a refused take changed the holder");

  // Somebody else's id, and a request that is not there, are "not found" (A1).
  assert.equal((await call(handle, "POST", `/api/v1/spaces/${POD}/reviews/take`, C, { request: "nope" })).status, 404);
  const fromOtherPod = await bodyOf(await call(handle, "POST", `/api/v1/spaces/${OTHER_POD}/reviews/take`, C, { request: id }));
  assert.equal(fromOtherPod.error, "not_found", "a request was taken through a pod it is not in");

  const missing = await bodyOf(await call(handle, "POST", `/api/v1/spaces/${POD}/reviews/take`, B, {}));
  assert.equal(missing.error, "request_required");
  handle.close();
});

test("F2-R4: two members taking at the same instant: exactly one wins", async () => {
  const handle = fresh();
  const pr = ownPr(handle, A.id, 1);
  const id = String((await bodyOf(await ask(handle, A, pr))).request.id);

  const [first, second] = await Promise.all([
    call(handle, "POST", `/api/v1/spaces/${POD}/reviews/take`, B, { request: id }),
    call(handle, "POST", `/api/v1/spaces/${POD}/reviews/take`, C, { request: id }),
  ]);
  const statuses = [first.status, second.status].sort();
  assert.deepEqual(statuses, [200, 409], "both takers won, or neither did");
  const holder = row(handle, id).reviewer_id;
  assert.ok(holder === B.id || holder === C.id);
  handle.close();
});

test("F2-R4, F2-R12: a member who does not share cannot take, and an outsider gets 404", async () => {
  const handle = fresh();
  const pr = ownPr(handle, A.id, 1);
  const id = String((await bodyOf(await ask(handle, A, pr))).request.id);

  stopSharing(handle, C.id);
  const quiet = await bodyOf(await call(handle, "POST", `/api/v1/spaces/${POD}/reviews/take`, C, { request: id }));
  assert.equal(quiet.error, "sharing_off");
  assert.equal(row(handle, id).state, "open");

  const outsider = await call(handle, "POST", `/api/v1/spaces/${POD}/reviews/take`, OUT, { request: id });
  assert.equal(outsider.status, 404);
  handle.close();
});

test("F2-R4, F2-R8: a request past its seven days cannot be taken, and the refusal settles it", async () => {
  const handle = fresh();
  const pr = ownPr(handle, A.id, 1);
  request(handle, { id: "rq-late", requester: A.id, prId: pr, lapseIn: -1 });

  const late = await bodyOf(await call(handle, "POST", `/api/v1/spaces/${POD}/reviews/take`, B, { request: "rq-late" }));
  assert.equal(late.error, "request_lapsed");
  assert.equal(row(handle, "rq-late").state, "lapsed");
  handle.close();
});

/* --------------------------------------------------------------------------- */
/* F2-R5: finishing a review                                                   */
/* --------------------------------------------------------------------------- */

test("F2-R5: the taker marks it done with an outcome and an optional link", async () => {
  const handle = fresh();
  const pr = ownPr(handle, A.id, 1);
  const id = String((await bodyOf(await ask(handle, A, pr))).request.id);
  await call(handle, "POST", `/api/v1/spaces/${POD}/reviews/take`, B, { request: id });

  const done = await call(handle, "POST", `/api/v1/spaces/${POD}/reviews/done`, B, {
    request: id,
    outcome: "  One blocking comment on the retry loop; addressed.  ",
    url: "https://github.com/acme/rocket/pull/1#pullrequestreview-1",
  });
  const body = await bodyOf(done);
  assert.equal(done.status, 200, JSON.stringify(body));
  assert.equal(body.request.state, "done");
  assert.equal(body.request.can_finish, false);

  const stored = handle.raw
    .prepare("SELECT state, outcome, review_url, done_at, closed_at FROM pod_review_requests WHERE id = ?")
    .get(id) as Record<string, unknown>;
  assert.equal(stored["state"], "done");
  assert.equal(stored["outcome"], "One blocking comment on the retry loop; addressed.");
  assert.equal(stored["review_url"], "https://github.com/acme/rocket/pull/1#pullrequestreview-1");
  assert.notEqual(stored["done_at"], null);
  assert.notEqual(stored["closed_at"], null);

  // The requester's own view says who finished it, with the outcome and the link.
  const mine = await bodyOf(await call(handle, "GET", `/api/v1/spaces/${POD}/reviews`, A));
  const entry = mine.you_asked.rows.find((candidate: Record<string, any>) => candidate.id === id);
  assert.equal(entry.state, "done");
  assert.equal(entry.status_display, "Done: One blocking comment on the retry loop; addressed.");
  assert.equal(entry.reviewer, "beta");
  assert.equal(entry.outcome, "One blocking comment on the retry loop; addressed.");
  assert.equal(entry.review_url, "https://github.com/acme/rocket/pull/1#pullrequestreview-1");
  handle.close();
});

test("F2-R5: nobody else can mark it done, the requester included; bad input is refused", async () => {
  const handle = fresh();
  const pr = ownPr(handle, A.id, 1);
  const id = String((await bodyOf(await ask(handle, A, pr))).request.id);
  await call(handle, "POST", `/api/v1/spaces/${POD}/reviews/take`, B, { request: id });

  // The requester, another member, the owner and an outsider: all "not found".
  for (const other of [A, C, OWNER, OUT]) {
    const refused = await call(handle, "POST", `/api/v1/spaces/${POD}/reviews/done`, other, { request: id, outcome: "done" });
    assert.equal(refused.status, 404, `${other.id} finished somebody's review`);
  }
  assert.equal(row(handle, id).state, "taken");

  // The taker's own bad input.
  for (const [payload, error] of [
    [{ request: id }, "outcome_required"],
    [{ request: id, outcome: "   " }, "outcome_required"],
    [{ request: id, outcome: "x".repeat(301) }, "outcome_too_long"],
    [{ request: id, outcome: "ok", url: "javascript:alert(1)" }, "invalid_url"],
    [{ request: id, outcome: "ok", url: "not a url" }, "invalid_url"],
    [{ request: id, outcome: "ok", url: 7 }, "invalid_url"],
  ] as [Record<string, unknown>, string][]) {
    const refused = await bodyOf(await call(handle, "POST", `/api/v1/spaces/${POD}/reviews/done`, B, payload));
    assert.equal(refused.error, error);
  }
  assert.equal(row(handle, id).state, "taken", "a refused finish changed the request");

  // A single-line outcome is the whole of what a 300-character bound means: newlines are text.
  const done = await bodyOf(await call(handle, "POST", `/api/v1/spaces/${POD}/reviews/done`, B, { request: id, outcome: "line one\nline two" }));
  assert.equal(done.request.state, "done");

  // Finished once; a second finish is refused, and it stays the first outcome.
  const again = await bodyOf(await call(handle, "POST", `/api/v1/spaces/${POD}/reviews/done`, B, { request: id, outcome: "second" }));
  assert.equal(again.error, "request_not_taken");
  handle.close();
});

/* --------------------------------------------------------------------------- */
/* F2-R6: letting go                                                           */
/* --------------------------------------------------------------------------- */

test("F2-R6: the taker lets go; inside seven days it returns to the pool, past them it lapses", async () => {
  const handle = fresh();
  const pr = ownPr(handle, A.id, 1);
  const id = String((await bodyOf(await ask(handle, A, pr))).request.id);
  await call(handle, "POST", `/api/v1/spaces/${POD}/reviews/take`, B, { request: id });

  // Nobody but the holder can release it.
  for (const other of [A, C, OWNER]) {
    const refused = await call(handle, "POST", `/api/v1/spaces/${POD}/reviews/release`, other, { request: id });
    assert.equal(refused.status, 404, `${other.id} released somebody's review`);
  }
  assert.equal(row(handle, id).reviewer_id, B.id);

  const released = await call(handle, "POST", `/api/v1/spaces/${POD}/reviews/release`, B, { request: id });
  const body = await bodyOf(released);
  assert.equal(released.status, 200, JSON.stringify(body));
  assert.equal(body.request.state, "open");
  assert.equal(row(handle, id).state, "open");
  assert.equal(row(handle, id).reviewer_id, null);
  const raw = handle.raw.prepare("SELECT taken_at FROM pod_review_requests WHERE id = ?").get(id) as { taken_at: string | null };
  assert.equal(raw.taken_at, null, "letting go left a taken_at behind");

  // It is on offer again, and somebody else can take it.
  assert.equal((await listed(handle, C)).asked_of_you.total, 1);
  assert.equal((await call(handle, "POST", `/api/v1/spaces/${POD}/reviews/take`, C, { request: id })).status, 200);

  // A request whose seven days run out while it is held lapses when the holder lets go.
  const pr2 = ownPr(handle, A.id, 2);
  request(handle, { id: "rq-expired", requester: A.id, prId: pr2, state: "taken", reviewer: B.id, lapseIn: -1 });
  const expired = await bodyOf(await call(handle, "POST", `/api/v1/spaces/${POD}/reviews/release`, B, { request: "rq-expired" }));
  assert.equal(expired.error, "request_lapsed");
  assert.equal(row(handle, "rq-expired").state, "lapsed");

  // A finished review cannot be released.
  await call(handle, "POST", `/api/v1/spaces/${POD}/reviews/done`, C, { request: id, outcome: "LGTM" });
  const finished = await bodyOf(await call(handle, "POST", `/api/v1/spaces/${POD}/reviews/release`, C, { request: id }));
  assert.equal(finished.error, "request_not_taken");
  handle.close();
});

/* --------------------------------------------------------------------------- */
/* F2-R11: the requester's alerts                                              */
/* --------------------------------------------------------------------------- */

test("F2-R11: the requester is told when their request is taken and finished, and nobody else is told anything", async () => {
  const handle = fresh();
  const pr = ownPr(handle, A.id, 1);
  const id = String((await bodyOf(await ask(handle, A, pr))).request.id);
  await call(handle, "POST", `/api/v1/spaces/${POD}/reviews/take`, B, { request: id });
  await call(handle, "POST", `/api/v1/spaces/${POD}/reviews/done`, B, { request: id, outcome: "Looks good" });

  const rows = handle.raw
    .prepare("SELECT user_id, type, dedup_key, message FROM alerts ORDER BY created_at ASC, type ASC")
    .all() as { user_id: string; type: string; dedup_key: string; message: string }[];
  assert.deepEqual(rows.map((alert) => alert.type).sort(), ["review_done", "review_taken"]);
  for (const alert of rows) {
    assert.equal(alert.user_id, A.id, "an alert about the request went to somebody other than the requester");
    assert.ok(alert.dedup_key.includes(id), "the dedup key does not name the request");
    assert.equal(alert.dedup_key.startsWith(`${alert.type}:${A.id}:`), true);
  }
  assert.match(rows.find((alert) => alert.type === "review_taken")?.message ?? "", /beta took your review request for acme\/rocket#1/);
  assert.match(rows.find((alert) => alert.type === "review_done")?.message ?? "", /beta finished reviewing acme\/rocket#1: Looks good/);

  // Both belong to the Alerts page's "Pod review" filter.
  const { kindOf, kindLabel } = await import("../../src/alerts.ts");
  assert.equal(kindOf("review_taken"), "pod_review");
  assert.equal(kindOf("review_done"), "pod_review");
  assert.equal(kindLabel("pod_review"), "Pod review");
  handle.close();
});

test("F2-R3: Overview carries the live requests other members asked of the pods you share, and your own are not in it", async () => {
  const handle = fresh();
  const pr = ownPr(handle, A.id, 1);
  await ask(handle, A, pr, "one small thing");

  const overview = await bodyOf(await call(handle, "GET", "/api/v1/overview", B));
  assert.equal(overview.reviews.total, 1);
  const row = overview.reviews.rows[0];
  assert.equal(row.repo, "acme/rocket");
  assert.equal(row.number, 1);
  assert.equal(row.requester, "alpha");
  assert.equal(row.note, "one small thing");
  assert.equal(row.pod_id, POD);
  assert.equal(row.can_take, true);
  assert.match(String(row.time_left), /day/);

  // The member who asked does not see their own request as one to take.
  const mine = await bodyOf(await call(handle, "GET", "/api/v1/overview", A));
  assert.equal(mine.reviews.total, 0);

  // A member who does not share is offered nothing on Overview either.
  stopSharing(handle, C.id);
  const quiet = await bodyOf(await call(handle, "GET", "/api/v1/overview", C));
  assert.equal(quiet.reviews.total, 0);
  handle.close();
});

/* --------------------------------------------------------------------------- */
/* F2-R14: a completed review is the reviewer's rotation turn (D23)             */
/* --------------------------------------------------------------------------- */

/** A live rotation turn for one member and repository. */
function turn(handle: ReturnType<typeof fresh>, id: string, userId: string, repoId: string, state: "offered" | "accepted"): void {
  handle.raw
    .prepare(
      "INSERT INTO rotation_turns (id, space_id, repo_id, user_id, state, claim_id, offered_at, deadline_at) " +
        "VALUES (?, ?, ?, ?, ?, NULL, '2026-12-10T00:00:00Z', ?)",
    )
    .run(id, POD, repoId, userId, state, iso(4));
}

test("F2-R14: a completed review completes the reviewer's rotation turn for that repository, and only theirs", async () => {
  const handle = fresh();
  handle.raw.prepare("INSERT INTO repos (id, owner, name, is_private) VALUES ('r-2', 'acme', 'docs', 0)").run();
  handle.raw
    .prepare("INSERT INTO space_repos (space_id, repo_id, added_by, added_at) VALUES (?, 'r-2', ?, '2026-12-02T00:00:00Z')")
    .run(POD, OWNER.id);

  // B is next for the reviewed repository (offered); C is next for another repository; B also
  // holds an offered turn for the other repository and that must stay untouched.
  turn(handle, "turn-b-rocket", B.id, REPO, "offered");
  turn(handle, "turn-c-docs", C.id, "r-2", "offered");

  const pr = ownPr(handle, A.id, 1);
  const id = String((await bodyOf(await ask(handle, A, pr))).request.id);
  await call(handle, "POST", `/api/v1/spaces/${POD}/reviews/take`, B, { request: id });
  const done = await call(handle, "POST", `/api/v1/spaces/${POD}/reviews/done`, B, { request: id, outcome: "LGTM" });
  assert.equal(done.status, 200, await done.clone().text());

  const turns = handle.raw.prepare("SELECT id, state FROM rotation_turns ORDER BY id").all() as { id: string; state: string }[];
  assert.deepEqual(
    turns.map((entry) => [entry.id, entry.state]),
    [
      ["turn-b-rocket", "completed"],
      ["turn-c-docs", "offered"],
    ],
  );

  // The unique index no longer blocks the member or the repository: the turn was closed, not lapsed.
  const open = handle.raw
    .prepare("SELECT COUNT(*) AS n FROM rotation_turns WHERE state IN ('offered', 'accepted') AND (user_id = ? OR repo_id = ?)")
    .get(B.id, REPO) as { n: number };
  assert.equal(Number(open.n), 0, "a completed review left the member's turn open");
  handle.close();
});

test("F2-R14: an accepted turn counts too, and a second review of the same repository changes nothing", async () => {
  const handle = fresh();
  turn(handle, "turn-b-rocket", B.id, REPO, "accepted");

  const prA = ownPr(handle, A.id, 1);
  const prB = ownPr(handle, A.id, 2);
  const first = String((await bodyOf(await ask(handle, A, prA))).request.id);
  const second = String((await bodyOf(await ask(handle, A, prB))).request.id);

  await call(handle, "POST", `/api/v1/spaces/${POD}/reviews/take`, B, { request: first });
  await call(handle, "POST", `/api/v1/spaces/${POD}/reviews/done`, B, { request: first, outcome: "Good" });
  const afterFirst = handle.raw.prepare("SELECT state FROM rotation_turns WHERE id = 'turn-b-rocket'").get() as { state: string };
  assert.equal(afterFirst.state, "completed", "an accepted turn did not count when the review finished");

  await call(handle, "POST", `/api/v1/spaces/${POD}/reviews/take`, B, { request: second });
  const secondDone = await call(handle, "POST", `/api/v1/spaces/${POD}/reviews/done`, B, { request: second, outcome: "Good too" });
  assert.equal(secondDone.status, 200, "a finished turn stopped the member finishing another review");
  const afterSecond = handle.raw.prepare("SELECT state FROM rotation_turns WHERE id = 'turn-b-rocket'").get() as { state: string };
  assert.equal(afterSecond.state, "completed", "the completed turn was changed again");
  handle.close();
});
