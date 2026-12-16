import { test } from "node:test";
import assert from "node:assert/strict";
import { A, B, C, OWNER, OTHER_POD, POD, bodyOf, call, fresh, ownPr, request, stopSharing } from "./feat2-helpers.ts";
import { REVIEW_POINTS } from "../../src/credits.ts";

/**
 * Feature lane 2 (FEAT-2): the credit a completed pod review earns (F2-R10).
 *
 * A review credit is read from `pod_review_requests`, not stored in `credit_entries`: the finished
 * request is the record. These tests hold the four surfaces that must include it - the member's
 * own entries, the pod's totals, the owner's audit view and the balances route - and the two rules
 * that would quietly cheat somebody: earned once per reviewer per pull request, and never for the
 * reviewer's own request.
 */

test("F2-R10: a completed review earns REVIEW_POINTS for the reviewer, with the pull request and no rounds", async () => {
  const handle = fresh();
  const pr = ownPr(handle, A.id, 1);
  request(handle, { id: "rq-1", requester: A.id, prId: pr, state: "done", reviewer: B.id });

  const credits = await bodyOf(await call(handle, "GET", `/api/v1/spaces/${POD}/credits`, B));
  assert.equal(credits.balance, REVIEW_POINTS);
  assert.equal(credits.entries.length, 1);
  const entry = credits.entries[0];
  assert.equal(entry.kind, "review");
  assert.equal(entry.points, REVIEW_POINTS);
  assert.equal(entry.rounds, 0, "a review credit carried rounds");
  assert.equal(entry.earned, REVIEW_POINTS);
  assert.equal(entry.reason, "review");
  assert.match(String(entry.reason_display), /Reviewed a pod member's pull request/);
  assert.equal(entry.number, 1);
  assert.equal(entry.repo, "acme/rocket");

  // The reviewer is in the pod's totals, and nothing of the requester's is leaked into it.
  assert.deepEqual(credits.totals.map((row: Record<string, unknown>) => [row.login, row.balance]), [["beta", REVIEW_POINTS]]);

  // The owner's audit view lists it, and the balances route reports it.
  const audit = await bodyOf(await call(handle, "GET", `/api/v1/spaces/${POD}/credits/audit`, OWNER));
  assert.equal(audit.rows.length, 1);
  assert.equal(audit.rows[0].login, "beta");
  assert.equal(audit.rows[0].kind, "review");
  assert.equal(audit.rows[0].earned, REVIEW_POINTS);

  const balances = await bodyOf(await call(handle, "GET", `/api/v1/spaces/${POD}/balances`, B));
  assert.deepEqual(balances.balances, [{ login: "beta", balance: REVIEW_POINTS }]);

  // The requester earns nothing for asking.
  const asker = await bodyOf(await call(handle, "GET", `/api/v1/spaces/${POD}/credits`, A));
  assert.equal(asker.balance, 0);
  assert.equal(asker.entries.length, 0);
  handle.close();
});

test("F2-R10: a second review by the same reviewer of the same pull request is listed and earns nothing", async () => {
  const handle = fresh();
  const pr = ownPr(handle, A.id, 1);
  request(handle, { id: "rq-1", requester: A.id, prId: pr, state: "done", reviewer: B.id });
  request(handle, { id: "rq-2", requester: A.id, prId: pr, state: "done", reviewer: B.id });

  const credits = await bodyOf(await call(handle, "GET", `/api/v1/spaces/${POD}/credits`, B));
  assert.equal(credits.balance, REVIEW_POINTS, "the same pull request was counted twice");
  assert.equal(credits.entries.length, 2, "the second review was dropped instead of shown");
  const repeated = credits.entries.find((entry: Record<string, any>) => entry.reason === "review_repeat");
  assert.ok(repeated, "the second review was not listed as a repeat");
  assert.equal(repeated.earned, 0);
  handle.close();
});

test("F2-R10: a request that is not finished earns nothing, and a row that names its own requester earns nothing", async () => {
  const handle = fresh();
  const prA = ownPr(handle, A.id, 1);
  const prC = ownPr(handle, C.id, 2);
  request(handle, { id: "rq-taken", requester: A.id, prId: prA, state: "taken", reviewer: B.id });
  // A hostile or corrupted row: reviewer is the requester. It must never earn.
  handle.raw.prepare("UPDATE pod_review_requests SET requester_id = ? WHERE id = 'rq-taken'").run(B.id);
  request(handle, { id: "rq-own", requester: C.id, prId: prC, state: "done", reviewer: C.id });

  const credits = await bodyOf(await call(handle, "GET", `/api/v1/spaces/${POD}/credits`, B));
  assert.equal(credits.balance, 0);
  assert.equal(credits.entries.length, 0);

  // The member whose row names them as their own reviewer earns nothing either.
  const selfReviewed = await bodyOf(await call(handle, "GET", `/api/v1/spaces/${POD}/credits`, C));
  assert.equal(selfReviewed.balance, 0, "a member was paid for their own review request");
  assert.equal(selfReviewed.entries.length, 0);
  handle.close();
});

test("F2-R10: a review of a member who does not share is not in the totals, the audit or the balances, but is still the reviewer's own entry", async () => {
  const handle = fresh();
  const pr = ownPr(handle, A.id, 1);
  request(handle, { id: "rq-1", requester: A.id, prId: pr, state: "done", reviewer: B.id });
  stopSharing(handle, B.id);

  const own = await bodyOf(await call(handle, "GET", `/api/v1/spaces/${POD}/credits`, B));
  assert.equal(own.balance, REVIEW_POINTS, "a member stopped seeing their own earned credit");
  assert.equal(own.entries.length, 1);

  const quiet = await bodyOf(await call(handle, "GET", `/api/v1/spaces/${POD}/credits`, A));
  assert.deepEqual(quiet.totals, [], "a member who does not share was in the pod's totals");
  const audit = await bodyOf(await call(handle, "GET", `/api/v1/spaces/${POD}/credits/audit`, OWNER));
  assert.deepEqual(audit.rows, [], "a member who does not share was in the owner's audit view");
  const balances = await bodyOf(await call(handle, "GET", `/api/v1/spaces/${POD}/balances`, A));
  assert.deepEqual(balances.balances, [], "a member who does not share was in the balances route");
  handle.close();
});

test("F2-R10: a review in another pod is another pod's credit", async () => {
  const handle = fresh();
  const pr = ownPr(handle, A.id, 1);
  request(handle, { id: "rq-1", spaceId: OTHER_POD, requester: A.id, prId: pr, state: "done", reviewer: B.id });

  const here = await bodyOf(await call(handle, "GET", `/api/v1/spaces/${POD}/credits`, B));
  assert.equal(here.balance, 0, "a review earned in a pod it was not made in");
  const there = await bodyOf(await call(handle, "GET", `/api/v1/spaces/${OTHER_POD}/credits`, B));
  assert.equal(there.balance, REVIEW_POINTS);
  handle.close();
});

test("F2-R10, AUD-01: a reviewer who has left the pod is not in the totals, the audit or the balances", async () => {
  const handle = fresh();
  const pr = ownPr(handle, A.id, 1);
  request(handle, { id: "rq-1", requester: A.id, prId: pr, state: "done", reviewer: B.id });

  // B leaves the pod: the membership row and the sharing preference both go.
  handle.raw.prepare("DELETE FROM space_members WHERE space_id = ? AND user_id = ?").run(POD, B.id);
  handle.raw.prepare("DELETE FROM sharing_prefs WHERE space_id = ? AND user_id = ?").run(POD, B.id);

  const member = await bodyOf(await call(handle, "GET", `/api/v1/spaces/${POD}/credits`, A));
  assert.deepEqual(member.totals, [], "a departed reviewer was still in the pod's totals");
  const audit = await bodyOf(await call(handle, "GET", `/api/v1/spaces/${POD}/credits/audit`, OWNER));
  assert.deepEqual(audit.rows, [], "a departed reviewer was still in the owner's audit view");
  const balances = await bodyOf(await call(handle, "GET", `/api/v1/spaces/${POD}/balances`, A));
  assert.deepEqual(balances.balances, [], "a departed reviewer was still in the balances route");
  handle.close();
});

test("F2-R10: a review is one credit, and asking twice returns the same one", async () => {
  const handle = fresh();
  const pr = ownPr(handle, A.id, 1);
  request(handle, { id: "rq-1", requester: A.id, prId: pr, state: "done", reviewer: B.id });

  const first = await bodyOf(await call(handle, "GET", `/api/v1/spaces/${POD}/credits`, B));
  const second = await bodyOf(await call(handle, "GET", `/api/v1/spaces/${POD}/credits`, B));
  assert.deepEqual(second, first, "the same credit was read twice and answered differently");
  assert.equal(first.entries.filter((entry: Record<string, any>) => entry.kind === "review").length, 1);
  assert.equal(first.balance, REVIEW_POINTS, "a request was counted twice");
  handle.close();
});
