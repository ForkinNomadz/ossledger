import { test } from "node:test";
import assert from "node:assert/strict";
import { A, B, POD, call, claimWithPullRequest, optIn, turn, view, world } from "./featcr-helpers.ts";
import { MAX_EXTENSIONS } from "../../src/rotation.ts";

/**
 * FEAT-CR, row CR-14: the member holding an accepted turn extends it by a week, twice at most, and
 * only while it has a pull request linked to its claim.
 *
 * The condition is the point: an extension is for visible work that needs longer, not for a promise
 * that work will start. A draft counts, because that is what "started" looks like.
 */

const NOW = "2026-12-14T12:00:00.000Z";

/** A turn taken by alpha, with a draft pull request on its claim. */
async function takenTurn(w: ReturnType<typeof world>, options: { withPullRequest?: boolean; draft?: boolean; deadlineAt?: string } = {}) {
  await optIn(w, [A, B]);
  if (options.withPullRequest !== false) {
    claimWithPullRequest(w, { claimId: "cl-1", repoId: "repo-0", userId: A.id, number: 1, draft: options.draft ?? true });
  }
  turn(w, {
    id: "t-1",
    repoId: "repo-0",
    userId: A.id,
    state: "accepted",
    offeredAt: "2026-12-12T00:00:00.000Z",
    deadlineAt: options.deadlineAt ?? "2026-12-19T00:00:00.000Z",
    claimId: options.withPullRequest === false ? null : "cl-1",
  });
}

test("CR-14: the holder extends by a week, twice, and the third is refused with the reason", async () => {
  const w = world(["acme/one"]);
  await takenTurn(w);

  const first = await call(w, "POST", `/api/v1/spaces/${POD}/rotation/extend`, A);
  assert.equal(first.status, 200, "the first extension was refused");
  assert.equal(first.body.extensions_used, 1);
  assert.equal(first.body.extension_days, 7);
  assert.equal(first.body.deadline, "2026-12-26T00:00:00.000Z", "a week was not added to the deadline");

  const second = await call(w, "POST", `/api/v1/spaces/${POD}/rotation/extend`, A);
  assert.equal(second.status, 200, "the second extension was refused");
  assert.equal(second.body.extensions_used, 2);
  assert.equal(second.body.deadline, "2027-01-02T00:00:00.000Z");

  const third = await call(w, "POST", `/api/v1/spaces/${POD}/rotation/extend`, A);
  assert.equal(third.status, 409, "a third extension was allowed");
  assert.equal(third.body.error, "limit");
  assert.match(String(third.body.detail), /both extensions/, "the refusal does not say what the limit is");

  // The turn's span and count are what the row shows.
  const body = await view(w, A);
  const row = (body.turns as { id: string; extensions_used: number; extensions_left: number; span_days: number }[])[0];
  assert.equal(row?.extensions_used, 2, "the row does not carry the extensions used");
  assert.equal(row?.extensions_left, 0);
  assert.equal(row?.span_days, 7 + MAX_EXTENSIONS * 7, "the row's span does not include the extension weeks");
  w.handle.close();
});

test("CR-14: no pull request, no extension - and the refusal says what is missing", async () => {
  const w = world(["acme/one"]);
  await takenTurn(w, { withPullRequest: false });

  const refused = await call(w, "POST", `/api/v1/spaces/${POD}/rotation/extend`, A);
  assert.equal(refused.status, 409, "an extension was allowed with no pull request");
  assert.equal(refused.body.error, "no_pull_request");
  assert.match(String(refused.body.detail), /draft is fine/, "the refusal does not say a draft counts");

  // The row offers the control, disabled, with the same reason.
  const body = await view(w, A);
  const row = (body.turns as { can_extend: boolean; pull_request: unknown }[])[0];
  assert.equal(row?.pull_request, null, "a turn with no pull request shows one");
  assert.equal(row?.can_extend, false, "the row offers Extend with no pull request");
  w.handle.close();
});

test("CR-14: a draft pull request counts, and an open one counts", async () => {
  for (const draft of [true, false]) {
    const w = world(["acme/one"]);
    await takenTurn(w, { draft });
    const answer = await call(w, "POST", `/api/v1/spaces/${POD}/rotation/extend`, A);
    assert.equal(answer.status, 200, `a ${draft ? "draft" : "open"} pull request did not allow an extension`);
    const body = await view(w, A);
    const row = (body.turns as { pull_request: { draft: boolean; number: number } }[])[0];
    assert.equal(row?.pull_request?.draft, draft);
    assert.equal(row?.pull_request?.number, 1);
    w.handle.close();
  }
});

test("CR-14 (reviewer): a closed pull request that was not merged does not allow an extension", async () => {
  // The brief says "an open pull request (a draft counts)". A closed, unmerged one is not visible
  // work in progress: it must not buy another week.
  const w = world(["acme/one"]);
  await takenTurn(w);
  w.handle.raw.prepare("UPDATE pull_requests SET state = 'closed', closed_at = ? WHERE id IN (SELECT pr_id FROM claims WHERE id = 'cl-1')").run(NOW);
  const refused = await call(w, "POST", `/api/v1/spaces/${POD}/rotation/extend`, A);
  assert.equal(refused.status, 409, "a closed, unmerged pull request allowed an extension");
  assert.equal(refused.body.error, "no_pull_request");
  w.handle.close();
});

test("CR-14: the turn must be taken first, and nobody else can extend it", async () => {
  const w = world(["acme/one"]);
  // An offered turn (not accepted) for alpha: there is nothing to extend yet.
  await optIn(w, [A, B]);
  turn(w, { id: "t-offered", repoId: "repo-0", userId: A.id, state: "offered" });
  const offered = await call(w, "POST", `/api/v1/spaces/${POD}/rotation/extend`, A);
  assert.equal(offered.status, 409, "an offered turn was extended");
  assert.equal(offered.body.error, "not_taken");

  // A turn alpha holds, extended by beta: refused, and beta has no turn of their own to extend.
  w.handle.raw.prepare("DELETE FROM rotation_turns WHERE id = 't-offered'").run();
  await takenTurn(w, {});
  const other = await call(w, "POST", `/api/v1/spaces/${POD}/rotation/extend`, B);
  assert.equal(other.status, 404, "a member extended somebody else's turn");
  assert.equal(other.body.error, "no_turn");
  w.handle.close();
});

test("CR-14: an outsider cannot extend anything", async () => {
  const w = world(["acme/one"]);
  await takenTurn(w, {});
  // A user who exists but is in no pod: the answer is the same 404 a stranger gets, and nothing is
  // written either way.
  const { seedMember } = await import("./sqlite-d1.ts");
  seedMember(w.handle, { id: "u-stranger", githubId: "9191", login: "stranger" });
  const answer = await call(w, "POST", `/api/v1/spaces/${POD}/rotation/extend`, { id: "u-stranger" });
  assert.equal(answer.status, 404, "an outsider reached the extend route");
  w.handle.close();
});
