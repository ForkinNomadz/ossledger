import { test } from "node:test";
import assert from "node:assert/strict";
import { A, B, OWNER, POD, call, optIn, setLength, turn, view, world } from "./featcr-helpers.ts";
import { forecastTurns, setTurnLength, turnLengths } from "../../src/rotation.ts";

/**
 * FEAT-CR, row CR-13: who sets how long a turn on a repository lasts, and nobody else can.
 *
 * The rule has two halves that are easy to get half-right: who may set it (the repository's owner by
 * GitHub login; the member who added the repository to the pod; or the pod's owner - the second and
 * third exist so an organisation-owned repository, whose owner name is no member's login, can still
 * be set), and when it applies (turns offered after the change; a turn already running keeps its
 * deadline, which is why the deadline is stored on the turn).
 */

const NOW = "2026-12-14T12:00:00.000Z";

test("CR-13: the repository's owner sets 1, 2 or 4 weeks, and the pod reads it back", async () => {
  // beta/mine is owned by beta's GitHub login, so beta is the repository's owner here.
  const w = world(["beta/mine", "acme/two"]);
  const ok = await setLength(w, "repo-0", 28, B);
  assert.equal(ok.status, 200, "the repository's owner could not set the turn length");
  assert.equal((await turnLengths(w.handle.db, POD)).get("repo-0"), 28);

  const body = await view(w, B);
  const repo = (body.repos as { id: string; turn_days: number; can_set_length: boolean }[]).find((row) => row.id === "repo-0");
  assert.equal(repo?.turn_days, 28, "the tab does not show the length it was given");
  assert.equal(repo?.can_set_length, true, "the owner is not offered the control");

  // The three lengths are the whole set: a fourth is refused, and says what the set is.
  const bad = await setLength(w, "repo-0", 21, B);
  assert.equal(bad.status, 400, "a length that is not one of the three was accepted");
  assert.match(String(bad.body.detail), /1, 2 or 4 weeks/);
  w.handle.close();
});

test("CR-13: everyone else is refused, and the refusal says who may set it", async () => {
  const w = world(["beta/mine"]);
  // alpha is in the pod but does not own the repository, did not add it (the pod's owner did), and
  // is not the pod's owner.
  const notOwner = await setLength(w, "repo-0", 14, A);
  assert.equal(notOwner.status, 403, "a member who is not the repository's owner set its turn length");
  assert.equal(notOwner.body.error, "not_owner");
  assert.match(String(notOwner.body.detail), /repository's owner/);
  assert.match(String(notOwner.body.detail), /pod's owner/);

  // Nothing was written by the attempt.
  assert.equal((await turnLengths(w.handle.db, POD)).get("repo-0"), undefined);
  const body = await view(w, A);
  const repo = (body.repos as { id: string; turn_days: number; can_set_length: boolean }[]).find((row) => row.id === "repo-0");
  assert.equal(repo?.turn_days, 7, "the default is not a week");
  assert.equal(repo?.can_set_length, false, "a member who does not own the repository is offered the control");
  w.handle.close();
});

test("CR-13: the pod's owner may set it even when the repository's owner is someone else", async () => {
  // The fixture's pod is owned by OWNER, and OWNER added beta/mine to it: the pod owner and the
  // member who added it are the two extra people the rule allows, so an organisation-owned
  // repository (whose owner matches no member's login) is never unsettable.
  const w = world(["beta/mine"]);
  const ok = await setLength(w, "repo-0", 14, OWNER);
  assert.equal(ok.status, 200, "the pod's owner could not set the turn length");
  assert.equal((await turnLengths(w.handle.db, POD)).get("repo-0"), 14);

  const body = await view(w, OWNER);
  const repo = (body.repos as { id: string; can_set_length: boolean }[]).find((row) => row.id === "repo-0");
  assert.equal(repo?.can_set_length, true, "the pod's owner is not offered the control");
  w.handle.close();
});

test("CR-13: the member who added an organisation-owned repository to the pod may set it", async () => {
  const w = world(["beta/mine"]);
  // An organisation-owned repository: no member's GitHub login matches 'NousResearch'. A (a plain
  // member) added it to the pod.
  w.handle.raw.prepare("INSERT INTO repos (id, owner, name, is_private) VALUES ('repo-org', 'NousResearch', 'hermes-agent', 0)").run();
  w.handle.raw
    .prepare("INSERT INTO space_repos (space_id, repo_id, added_by, added_at) VALUES (?, 'repo-org', ?, '2026-12-01T00:00:00Z')")
    .run(POD, A.id);

  const ok = await setLength(w, "repo-org", 28, A);
  assert.equal(ok.status, 200, "the member who added the repository could not set its turn length");
  assert.equal((await turnLengths(w.handle.db, POD)).get("repo-org"), 28);

  const body = await view(w, A);
  const repo = (body.repos as { id: string; turn_days: number; can_set_length: boolean }[]).find((row) => row.id === "repo-org");
  assert.equal(repo?.turn_days, 28);
  assert.equal(repo?.can_set_length, true, "the member who added the repository is not offered the control");

  // A different plain member who neither owns it nor added it is still refused.
  const other = await setLength(w, "repo-org", 14, B);
  assert.equal(other.status, 403, "a member with no claim on the repository set its turn length");
  w.handle.close();
});

test("CR-13: a repository outside the pod is not found, so its length cannot be set through this pod", async () => {
  const w = world(["beta/mine"]);
  w.handle.raw.prepare("INSERT INTO repos (id, owner, name, is_private) VALUES ('repo-elsewhere', 'beta', 'other', 0)").run();
  const answer = await setLength(w, "repo-elsewhere", 28, B);
  assert.equal(answer.status, 404, "a repository the pod does not track was given a turn length");
  w.handle.close();
});

test("CR-13: the new length applies to turns offered after the change, and a running turn keeps its deadline", async () => {
  // beta/mine is beta's, so beta may set its length; the running turn is on that same repository.
  const w = world(["beta/mine", "acme/two"]);
  await optIn(w, [A]);
  turn(w, { id: "t-1", repoId: "repo-0", userId: A.id, state: "accepted", deadlineAt: "2026-12-19T00:00:00.000Z" });

  const set = await setTurnLength(w.handle.db, { spaceId: POD, repoId: "repo-0", userId: B.id, login: "beta", days: 28, now: NOW });
  assert.equal(set.ok, true, "the owner could not set the length");

  const deadline = w.handle.raw.prepare("SELECT deadline_at FROM rotation_turns WHERE id = 't-1'").get() as { deadline_at: string };
  assert.equal(deadline.deadline_at, "2026-12-19T00:00:00.000Z", "a turn already running was re-timed by a later change");

  // But the next turn on that repository is offered at the new length.
  const forecast = await forecastTurns(w.handle.db, { spaceId: POD, now: NOW });
  const later = forecast.offers.find((offer) => offer.repo_id === "repo-0");
  assert.equal(later?.days, 28, "the new length did not reach the next turn");
  w.handle.close();
});

test("CR-13: setting the same length twice is one row, and the last write wins", async () => {
  const w = world(["beta/mine"]);
  assert.equal((await setLength(w, "repo-0", 14, B)).status, 200);
  assert.equal((await setLength(w, "repo-0", 28, B)).status, 200);
  const rows = w.handle.raw.prepare("SELECT COUNT(*) AS n FROM rotation_repo_settings WHERE repo_id = 'repo-0'").get() as { n: number };
  assert.equal(Number(rows.n), 1, "the setting was written twice");
  assert.equal((await turnLengths(w.handle.db, POD)).get("repo-0"), 28);
  w.handle.close();
});

test("CR-13: an outsider cannot reach the setting at all", async () => {
  const w = world(["beta/mine"]);
  const { seedMember } = await import("./sqlite-d1.ts");
  seedMember(w.handle, { id: "u-stranger", githubId: "9292", login: "stranger" });
  const answer = await call(w, "PUT", `/api/v1/spaces/${POD}/rotation/repos/repo-0/turn-length`, { id: "u-stranger" }, { turn_days: 28 });
  assert.equal(answer.status, 404, "an outsider reached a pod's rotation settings");
  w.handle.close();
});
